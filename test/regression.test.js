const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const tmpDb = path.join(os.tmpdir(), `yard-regression-${process.pid}-${Date.now()}.db`);
process.env.YARD_DB_PATH = tmpDb;

const { db, initDatabase } = require('../src/db');
initDatabase();

const containerService = require('../src/services/containerService');
const slotService = require('../src/services/slotService');
const moveService = require('../src/services/moveService');
const feeService = require('../src/services/feeService');

function arrive(containerNo, containerType, isDangerous = false) {
  return containerService.containerArrival({
    containerNo,
    containerType,
    isDangerous,
    operator: 'tester',
  });
}

function setArrivalDaysAgo(containerNo, days) {
  db.prepare(`UPDATE containers SET arrival_time = datetime('now', 'localtime', ?) WHERE container_no = ?`)
    .run(`-${days} days`, containerNo);
}

function occupiedCount(zone) {
  return db.prepare('SELECT COUNT(*) AS c FROM slots WHERE zone = ? AND is_occupied = 1').get(zone).c;
}

function slotsHeldBy(containerNo) {
  return db.prepare('SELECT COUNT(*) AS c FROM slots WHERE container_no = ?').get(containerNo).c;
}

function moveRecords(containerNo) {
  return db.prepare('SELECT * FROM move_records WHERE container_no = ? ORDER BY id').all(containerNo);
}

function freeSlotInZone(zone, slotContainerType) {
  return db.prepare(`
    SELECT slot_code FROM slots
    WHERE zone = ? AND container_type = ? AND is_occupied = 0 AND is_sealed = 0
    ORDER BY bay ASC, row ASC, tier ASC
    LIMIT 1
  `).get(zone, slotContainerType).slot_code;
}

function failOnceOnSql(sqlMatch, message) {
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    if (sql.includes(sqlMatch)) {
      return {
        run: () => { throw new Error(message); },
        get: (...args) => stmt.get(...args),
        all: (...args) => stmt.all(...args),
      };
    }
    return stmt;
  };
  return () => { db.prepare = origPrepare; };
}

test.after(() => {
  try { db.close(); } catch (e) {}
  for (const ext of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(tmpDb + ext); } catch (e) {}
  }
});

test('问题一：费用统计与单箱费用计算对免费天数/普通费率/超期费率口径一致', () => {
  arrive('FEE20', '20GP');
  setArrivalDaysAgo('FEE20', 30);
  arrive('FEE40', '40GP');
  setArrivalDaysAgo('FEE40', 5);
  arrive('FEEHQ', '40HQ');
  setArrivalDaysAgo('FEEHQ', 2);

  const single20 = feeService.calculateStorageFee('FEE20');
  assert.strictEqual(single20.freeDays, 3, '免费天数为3天');
  assert.strictEqual(single20.normalDays, 4, '第4-7天共4天按普通费率');
  assert.ok(single20.overtimeDays >= 22, '第8天起全部按超期费率（30天前到场）');
  assert.ok(single20.overtimeDays > 0, '必须产生超期费率计费天数');
  assert.strictEqual(
    single20.storageFee,
    single20.normalDays * 50 + single20.overtimeDays * 100,
    '单箱滞港费 = 普通费率天数*50 + 超期费率天数*100'
  );
  assert.ok(
    single20.storageFee > (single20.totalDays - 3) * 50,
    '超期费率(100/天)必须实际生效，费用应高于全部按普通费率(50/天)'
  );

  const single40 = feeService.calculateStorageFee('FEE40');
  assert.strictEqual(single40.overtimeDays, 0, '在港5天处于普通费率区间，无超期费率天数');
  assert.ok(single40.normalDays >= 2 && single40.normalDays <= 3, '超免费期2-3天按普通费率');
  assert.strictEqual(single40.storageFee, single40.normalDays * 80, '40GP普通费率80/天');

  const singleHQ = feeService.calculateStorageFee('FEEHQ');
  assert.strictEqual(singleHQ.storageFee, 0, '在港2-3天处于免费期，滞港费为0');

  const stats = feeService.getStorageFeeStats('2000-01-01', '2099-12-31');
  const byType = Object.fromEntries(stats.map((s) => [s.container_type, s]));

  assert.strictEqual(
    byType['20GP'].estimated_storage_fee,
    single20.storageFee,
    '统计中20GP滞港费必须与单箱计算一致（含超期费率部分）'
  );
  assert.strictEqual(byType['40GP'].estimated_storage_fee, single40.storageFee, '统计中40GP与单箱一致');
  assert.strictEqual(byType['40HQ'].estimated_storage_fee, 0, '免费期内40HQ统计为0');

  const rows = db.prepare(`
    SELECT container_no, container_type, arrival_time
    FROM containers
    WHERE status IN ('in_yard', 'locked')
      AND arrival_time BETWEEN ? AND ?
  `).all('2000-01-01 00:00:00', '2099-12-31 23:59:59');

  const expectedByType = {};
  for (const row of rows) {
    const days = feeService.computeDaysInYard(row.arrival_time);
    const fee = feeService.computeStorageFeeByDays(row.container_type, days);
    expectedByType[row.container_type] = (expectedByType[row.container_type] || 0) + fee.storageFee;
  }

  for (const [type, expectedFee] of Object.entries(expectedByType)) {
    assert.strictEqual(
      byType[type].estimated_storage_fee,
      expectedFee,
      `统计口径与单箱口径不一致: ${type}`
    );
  }

  const overdue = feeService.getOverdueContainers(1, 100);
  const overdueRow = overdue.list.find((c) => c.container_no === 'FEE20');
  assert.ok(overdueRow, '超期箱应出现在超期列表');
  assert.strictEqual(
    overdueRow.days_in_yard,
    feeService.computeDaysInYard(containerService.getContainer('FEE20').arrival_time),
    '超期列表天数必须与单箱计算同为向上取整口径'
  );
});

test('问题二：危险品区封区时进场返回明确错误且不留半条进场记录', () => {
  slotService.sealZone('D', '封区测试');
  assert.strictEqual(occupiedCount('D'), 0);

  let err;
  try {
    arrive('DGRSEAL', '20GP', true);
  } catch (e) {
    err = e;
  }

  assert.ok(err, '封区后危险品进场必须失败');
  assert.match(err.message, /危险品/, '错误信息必须说明危险品分配规则');
  assert.match(err.message, /封闭|已满|无空闲/, '错误信息必须明确指出封区/容量原因');

  assert.strictEqual(containerService.getContainer('DGRSEAL'), undefined, '不得创建集装箱记录');
  assert.strictEqual(moveRecords('DGRSEAL').length, 0, '不得创建进场移箱记录');
  assert.strictEqual(slotsHeldBy('DGRSEAL'), 0, '不得占用任何堆位');
  assert.strictEqual(occupiedCount('D'), 0, 'D区占用数不变');

  slotService.unsealZone('D');
  const result = arrive('DGR01', '20GP', true);
  assert.strictEqual(result.zone, 'D', '解封后危险品20GP应进入D区');
});

test('问题二：危险品区容量不足时明确报错，且不会错放到不兼容堆位/普通区', () => {
  const E_TOTAL = 36;
  for (let i = 1; i <= E_TOTAL; i += 1) {
    const no = `DGREFULL${String(i).padStart(2, '0')}`;
    const r = arrive(no, '40GP', true);
    assert.strictEqual(r.zone, 'E', '危险品40GP应分配到E区');
  }

  let err;
  try {
    arrive('DGROVER', '40GP', true);
  } catch (e) {
    err = e;
  }

  assert.ok(err, 'E区已满时危险品40GP进场必须失败');
  assert.match(err.message, /危险品/);
  assert.match(err.message, /已满|无兼容|无空闲/, '错误信息必须说明容量不足/不兼容');

  assert.strictEqual(occupiedCount('D'), 1, 'D区只有DGR01，危险品40GP不得错放进20GP的D区');
  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS c FROM slots WHERE zone IN ('A','B','C') AND container_no = 'DGROVER'").get().c,
    0,
    '危险品箱不得错放到普通区'
  );
  assert.strictEqual(containerService.getContainer('DGROVER'), undefined, '不得创建集装箱记录');
  assert.strictEqual(moveRecords('DGROVER').length, 0, '不得创建进场移箱记录');
  assert.strictEqual(slotsHeldBy('DGROVER'), 0, '不得占用任何堆位');
});

test('问题二：分配规则接口拒绝危险品属性与堆区类型不匹配的非法配置', () => {
  assert.throws(
    () => slotService.addZoneConfig({
      container_type: '20GP', is_dangerous: 1, zone: 'A', priority: 9, slot_container_type: '20GP',
    }),
    /危险品/,
    '危险品箱不得配置到普通区'
  );
  assert.throws(
    () => slotService.addZoneConfig({
      container_type: '20GP', is_dangerous: 0, zone: 'D', priority: 9, slot_container_type: '20GP',
    }),
    /普通箱/,
    '普通箱不得配置到危险品区'
  );
  assert.throws(
    () => slotService.addZoneConfig({
      container_type: '40GP', is_dangerous: 1, zone: 'D', priority: 9, slot_container_type: '20GP',
    }),
    /不兼容/,
    '40GP不得配置到20GP物理堆位'
  );
});

test('问题二：进场事务写入失败时回滚已占用堆位，不留半条进场记录', () => {
  const restore = failOnceOnSql('INSERT INTO containers', '模拟集装箱记录写入失败');

  let err;
  try {
    arrive('HALF01', '20GP');
  } catch (e) {
    err = e;
  }
  restore();

  assert.ok(err, '注入写入失败后进场必须报错');
  assert.strictEqual(containerService.getContainer('HALF01'), undefined, '不得留下集装箱记录');
  assert.strictEqual(moveRecords('HALF01').length, 0, '不得留下进场移箱记录');
  assert.strictEqual(slotsHeldBy('HALF01'), 0, '已占用堆位必须随事务回滚释放');
});

test('问题三：移箱在写记录阶段失败后，原堆位/目标堆位/箱位置全部恢复', () => {
  const r = arrive('MOVE01', '20GP');
  const sourceSlot = r.slot;
  const targetSlot = freeSlotInZone('A', '20GP');

  const restore = failOnceOnSql('INSERT INTO move_records', '模拟移箱记录写入失败');

  let err;
  try {
    moveService.moveContainer('MOVE01', targetSlot, 'tester', '故障注入');
  } catch (e) {
    err = e;
  }
  restore();

  assert.ok(err, '注入失败后移箱必须报错');

  const container = containerService.getContainer('MOVE01');
  assert.strictEqual(container.current_slot, sourceSlot, '集装箱当前位置必须恢复为原堆位');

  const src = slotService.getSlotInfo(sourceSlot);
  assert.strictEqual(src.is_occupied, 1, '原堆位必须恢复占用');
  assert.strictEqual(src.container_no, 'MOVE01', '原堆位必须仍挂在本箱名下');

  const tgt = slotService.getSlotInfo(targetSlot);
  assert.strictEqual(tgt.is_occupied, 0, '目标堆位必须恢复空闲');
  assert.strictEqual(tgt.container_no, null, '目标堆位不得挂任何箱号');

  const moves = moveRecords('MOVE01').filter((m) => m.move_type === '移箱');
  assert.strictEqual(moves.length, 0, '失败移箱不得留下移箱记录');
});

test('问题三：移箱在占用目标堆位阶段失败后，目标堆位释放、原堆位不变', () => {
  const r = arrive('MOVE02', '20GP');
  const sourceSlot = r.slot;
  const targetSlot = freeSlotInZone('A', '20GP');

  const origOccupy = slotService.occupySlot;
  slotService.occupySlot = (slotCode, containerNo) => {
    const ret = origOccupy.call(slotService, slotCode, containerNo);
    if (slotCode === targetSlot) {
      throw new Error('模拟目标堆位占用后失败');
    }
    return ret;
  };

  let err;
  try {
    moveService.moveContainer('MOVE02', targetSlot);
  } catch (e) {
    err = e;
  }
  slotService.occupySlot = origOccupy;

  assert.ok(err, '注入占用失败后移箱必须报错');

  const container = containerService.getContainer('MOVE02');
  assert.strictEqual(container.current_slot, sourceSlot, '集装箱位置不变');

  const src = slotService.getSlotInfo(sourceSlot);
  assert.strictEqual(src.is_occupied, 1, '原堆位保持占用');
  assert.strictEqual(src.container_no, 'MOVE02');

  const tgt = slotService.getSlotInfo(targetSlot);
  assert.strictEqual(tgt.is_occupied, 0, '目标堆位必须释放');
  assert.strictEqual(tgt.container_no, null, '目标堆位不得残留本箱箱号');
});

test('问题三：移箱成功路径正确更新三处状态并写入移箱记录', () => {
  const r = arrive('MOVE03', '20GP');
  const sourceSlot = r.slot;
  const targetSlot = freeSlotInZone('A', '20GP');

  const result = moveService.moveContainer('MOVE03', targetSlot, 'tester', '正常移箱');

  assert.strictEqual(result.fromSlot, sourceSlot);
  assert.strictEqual(result.toSlot, targetSlot);
  assert.strictEqual(containerService.getContainer('MOVE03').current_slot, targetSlot, '箱位置更新到目标堆位');

  const src = slotService.getSlotInfo(sourceSlot);
  assert.strictEqual(src.is_occupied, 0, '原堆位已释放');
  assert.strictEqual(src.container_no, null);

  const tgt = slotService.getSlotInfo(targetSlot);
  assert.strictEqual(tgt.is_occupied, 1, '目标堆位已占用');
  assert.strictEqual(tgt.container_no, 'MOVE03');

  assert.ok(
    moveRecords('MOVE03').some((m) => m.move_type === '移箱' && m.from_slot === sourceSlot && m.to_slot === targetSlot),
    '移箱记录必须完整写入'
  );
});

test('问题三：危险品箱移箱到普通区被硬校验拒绝且状态不变', () => {
  const r = arrive('MVGR01', '20GP', true);
  const targetSlot = freeSlotInZone('A', '20GP');

  let err;
  try {
    moveService.moveContainer('MVGR01', targetSlot);
  } catch (e) {
    err = e;
  }

  assert.ok(err, '危险品移箱到普通区必须失败');
  assert.match(err.message, /危险品/);
  assert.strictEqual(containerService.getContainer('MVGR01').current_slot, r.slot, '箱位置不变');
  assert.strictEqual(slotService.getSlotInfo(targetSlot).is_occupied, 0, '目标堆位保持空闲');
});
