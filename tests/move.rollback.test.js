// 问题三回归测试：移箱事务失败时，必须同时恢复原堆位、目标堆位和集装箱当前位置。
// 通过在事务中途注入失败，验证 db.transaction 完整回滚三处状态。
const test = require('node:test');
const assert = require('node:assert');
const { useTempDb, cleanupTempDb } = require('./helpers');

const dbFile = useTempDb();
const { db, initDatabase } = require('../src/db');
initDatabase();
const slotService = require('../src/services/slotService');
const containerService = require('../src/services/containerService');
const moveService = require('../src/services/moveService');

test.after(() => cleanupTempDb(dbFile));

function arriveNormal(no) {
  return containerService.containerArrival({
    containerNo: no, containerType: '20GP', isDangerous: false, operator: 't',
  });
}

function emptyTargetIn(zone, exclude) {
  return db.prepare(
    `SELECT slot_code FROM slots WHERE zone = ? AND is_occupied = 0 AND slot_code != ? LIMIT 1`
  ).get(zone, exclude).slot_code;
}

function snapshot(containerNo, sourceSlot, targetSlot) {
  return {
    current: containerService.getContainer(containerNo).current_slot,
    source: slotService.getSlotInfo(sourceSlot),
    target: slotService.getSlotInfo(targetSlot),
  };
}

test('移箱在占用目标堆位阶段失败：三处位置全部恢复', () => {
  arriveNormal('MV-A');
  const c = containerService.getContainer('MV-A');
  const source = c.current_slot;
  const target = emptyTargetIn('A', source);

  const origOccupy = slotService.occupySlot;
  slotService.occupySlot = function () { throw new Error('模拟：占用目标堆位失败'); };
  try {
    assert.throws(() => moveService.moveContainer('MV-A', target, 't', '测试'), /模拟/);
  } finally {
    slotService.occupySlot = origOccupy;
  }

  const s = snapshot('MV-A', source, target);
  assert.strictEqual(s.current, source, '集装箱当前位置未恢复');
  assert.strictEqual(s.source.is_occupied, 1, '原堆位应仍被占用');
  assert.strictEqual(s.source.container_no, 'MV-A', '原堆位应仍绑定该箱');
  assert.strictEqual(s.target.is_occupied, 0, '目标堆位不应被占用');
  assert.strictEqual(s.target.container_no, null, '目标堆位不应绑定箱号');
});

test('移箱在写入移动记录阶段失败：三处位置全部恢复', () => {
  arriveNormal('MV-B');
  const c = containerService.getContainer('MV-B');
  const source = c.current_slot;
  const target = emptyTargetIn('A', source);

  const origPrepare = db.prepare.bind(db);
  db.prepare = function (sql) {
    if (typeof sql === 'string' && sql.includes('INSERT INTO move_records')) {
      throw new Error('模拟：写入移动记录失败');
    }
    return origPrepare(sql);
  };
  try {
    assert.throws(() => moveService.moveContainer('MV-B', target, 't', '测试'), /模拟/);
  } finally {
    db.prepare = origPrepare;
  }

  const s = snapshot('MV-B', source, target);
  assert.strictEqual(s.current, source, '集装箱当前位置未恢复');
  assert.strictEqual(s.source.is_occupied, 1, '原堆位应仍被占用');
  assert.strictEqual(s.source.container_no, 'MV-B', '原堆位应仍绑定该箱');
  assert.strictEqual(s.target.is_occupied, 0, '目标堆位不应被占用');
  assert.strictEqual(s.target.container_no, null, '目标堆位不应绑定箱号');
  // 移动记录也不应残留
  const moveCount = db.prepare(
    `SELECT COUNT(*) c FROM move_records WHERE container_no = 'MV-B' AND move_type = '移箱'`
  ).get().c;
  assert.strictEqual(moveCount, 0, '失败的移箱不应留下移动记录');
});

test('移箱成功时正常更新三处位置', () => {
  arriveNormal('MV-C');
  const c = containerService.getContainer('MV-C');
  const source = c.current_slot;
  const target = emptyTargetIn('A', source);

  const r = moveService.moveContainer('MV-C', target, 't', '正常移箱');
  assert.strictEqual(r.fromSlot, source);
  assert.strictEqual(r.toSlot, target);

  const s = snapshot('MV-C', source, target);
  assert.strictEqual(s.current, target, '集装箱应位于目标堆位');
  assert.strictEqual(s.source.is_occupied, 0, '原堆位应被释放');
  assert.strictEqual(s.source.container_no, null);
  assert.strictEqual(s.target.is_occupied, 1, '目标堆位应被占用');
  assert.strictEqual(s.target.container_no, 'MV-C');
});
