// 问题二回归测试：危险品箱只能分配到危险品区(D/E)；封区或容量不足时
// 必须抛出明确错误，且不能在 containers 表留下半条进场记录。
const test = require('node:test');
const assert = require('node:assert');
const { useTempDb, cleanupTempDb } = require('./helpers');

const dbFile = useTempDb();
const { db, initDatabase } = require('../src/db');
initDatabase();
const slotService = require('../src/services/slotService');
const containerService = require('../src/services/containerService');

test.after(() => cleanupTempDb(dbFile));

const DANGEROUS_ZONES = slotService.DANGEROUS_ZONES;

test('危险品箱正常进场时被分配到危险品区', () => {
  const r = containerService.containerArrival({
    containerNo: 'DZ-OK', containerType: '40GP', isDangerous: true, operator: 't',
  });
  assert.ok(DANGEROUS_ZONES.includes(r.zone), `危险品箱被分配到非危险品区 ${r.zone}`);
  const slot = slotService.getSlotInfo(r.slot);
  assert.strictEqual(slot.container_no, 'DZ-OK');
});

test('危险品区封闭/满位时返回明确错误，且不留下半条进场记录', () => {
  // 封闭全部危险品区，制造容量不足
  for (const zone of DANGEROUS_ZONES) slotService.sealZone(zone, '回归测试封区');

  const before = db.prepare(`SELECT COUNT(*) c FROM containers`).get().c;
  const moveBefore = db.prepare(`SELECT COUNT(*) c FROM move_records`).get().c;

  assert.throws(
    () => containerService.containerArrival({
      containerNo: 'DZ-FAIL', containerType: '40GP', isDangerous: true, operator: 't',
    }),
    /危险品|已满|封闭/,
    '危险品区不可用时应抛出明确错误'
  );

  // 不能留下半条记录：containers 与 move_records 均无新增，且该箱号不存在
  const after = db.prepare(`SELECT COUNT(*) c FROM containers`).get().c;
  const moveAfter = db.prepare(`SELECT COUNT(*) c FROM move_records`).get().c;
  assert.strictEqual(after, before, '失败进场不应新增 containers 记录');
  assert.strictEqual(moveAfter, moveBefore, '失败进场不应新增 move_records 记录');
  assert.strictEqual(containerService.getContainer('DZ-FAIL'), undefined);
});

test('危险品箱绝不会因跨区兜底规则落入普通区堆位', () => {
  // 解封 D 区（20GP 危险品区），仅封闭 E 区，
  // 若无危险品区/兼容性过滤，40GP 危险品箱会按兜底规则落入 D 区 20GP 堆位。
  slotService.unsealZone('D');
  // E 区保持封闭
  assert.throws(
    () => containerService.containerArrival({
      containerNo: 'DZ-40-FALLBACK', containerType: '40GP', isDangerous: true, operator: 't',
    }),
    /满或封闭|危险品/,
    '40GP 危险品箱在 E 区封闭时不应回落到 D 区 20GP 堆位'
  );
  assert.strictEqual(containerService.getContainer('DZ-40-FALLBACK'), undefined);
});

test('普通箱不会被分配到危险品区', () => {
  // 解封所有区，普通 40GP 箱应落在普通区(B/C)
  for (const zone of ['D', 'E']) slotService.unsealZone(zone);
  const r = containerService.containerArrival({
    containerNo: 'NORMAL-40', containerType: '40GP', isDangerous: false, operator: 't',
  });
  assert.ok(!DANGEROUS_ZONES.includes(r.zone), `普通箱被错误分配到危险品区 ${r.zone}`);
});
