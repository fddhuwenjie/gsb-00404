process.env.YARD_DB_PATH = ':memory:';

const test = require('node:test');
const assert = require('node:assert');
const { db, initDatabase } = require('../src/db');

initDatabase();

const slotService = require('../src/services/slotService');
const containerService = require('../src/services/containerService');

// 保存初始堆区配置，每个用例前恢复，避免用例间互相污染
const originalConfigs = db.prepare('SELECT * FROM zone_configs').all();

function resetState() {
  db.prepare('DELETE FROM containers').run();
  db.prepare('DELETE FROM move_records').run();
  db.prepare('UPDATE slots SET is_occupied = 0, container_no = NULL, is_sealed = 0').run();
  db.prepare('DELETE FROM zone_configs').run();
  const insert = db.prepare(`
    INSERT INTO zone_configs (container_type, is_dangerous, zone, priority, slot_container_type, remark)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const c of originalConfigs) {
    insert.run(c.container_type, c.is_dangerous, c.zone, c.priority, c.slot_container_type, c.remark);
  }
}

function assertNoArrivalTrace(containerNo) {
  const container = db.prepare('SELECT * FROM containers WHERE container_no = ?').get(containerNo);
  assert.strictEqual(container, undefined, `不应留下箱记录 ${containerNo}`);
  const moves = db.prepare('SELECT * FROM move_records WHERE container_no = ?').all(containerNo);
  assert.strictEqual(moves.length, 0, `不应留下进场记录 ${containerNo}`);
  const occupied = db.prepare('SELECT * FROM slots WHERE container_no = ?').all(containerNo);
  assert.strictEqual(occupied.length, 0, `不应留下堆位占用 ${containerNo}`);
}

test('危险品箱正常分配到危险品区', () => {
  resetState();
  const result = containerService.containerArrival({
    containerNo: 'DGR-OK-001', containerType: '20GP', isDangerous: true, operator: 'tester',
  });
  assert.ok(['D', 'E'].includes(result.zone), `危险品箱应进入危险品区，实际: ${result.zone}`);
  const container = containerService.getContainer('DGR-OK-001');
  assert.strictEqual(container.current_slot, result.slot);
});

test('回归：非法配置指向普通区时危险品箱拒绝进入，且不留半条进场记录', () => {
  resetState();
  // 人为制造错误配置：危险品 20GP 优先分配到普通区 A
  db.prepare(`
    INSERT INTO zone_configs (container_type, is_dangerous, zone, priority, slot_container_type, remark)
    VALUES ('20GP', 1, 'A', 0, '20GP', '错误配置-危险品进普通区')
  `).run();

  const result = containerService.containerArrival({
    containerNo: 'DGR-CFG-01', containerType: '20GP', isDangerous: true, operator: 'tester',
  });
  assert.ok(['D', 'E'].includes(result.zone), `错误配置必须被跳过，实际分配: ${result.zone}`);

  // 把合法危险品区全部封掉后，只剩错误配置可用时必须报错而不是分配到 A 区
  slotService.sealZone('D', '测试封区');
  assert.throws(
    () => containerService.containerArrival({
      containerNo: 'DGR-CFG-02', containerType: '20GP', isDangerous: true, operator: 'tester',
    }),
    /非法配置|封闭/,
    '封区且仅剩非法配置时必须抛出明确错误');
  assertNoArrivalTrace('DGR-CFG-02');
});

test('回归：危险品区封闭时返回明确封区错误，且不留半条进场记录', () => {
  resetState();
  slotService.sealZone('D', '消防演练');
  assert.throws(
    () => containerService.containerArrival({
      containerNo: 'DGR-SEAL-1', containerType: '20GP', isDangerous: true, operator: 'tester',
    }),
    /D区已封闭/,
    '错误信息必须明确指出堆区已封闭');
  assertNoArrivalTrace('DGR-SEAL-1');
});

test('回归：危险品区容量不足时返回明确满区错误，且不留半条进场记录', () => {
  resetState();
  // 占满 D 区全部堆位
  db.prepare(`UPDATE slots SET is_occupied = 1, container_no = 'OTHER' WHERE zone = 'D'`).run();
  assert.throws(
    () => containerService.containerArrival({
      containerNo: 'DGR-FULL-1', containerType: '20GP', isDangerous: true, operator: 'tester',
    }),
    /容量不足/,
    '错误信息必须明确指出容量不足');
  assertNoArrivalTrace('DGR-FULL-1');
});

test('回归：危险品区封闭+备选规则箱型不兼容时全部拒绝（40GP 危险品）', () => {
  resetState();
  // 默认配置：40GP 危险品 -> E(p1, 40GP堆位) / D(p2, 20GP堆位，箱型不兼容)
  slotService.sealZone('E', '泄漏处置');
  assert.throws(
    () => containerService.containerArrival({
      containerNo: 'DGR-40GP-1', containerType: '40GP', isDangerous: true, operator: 'tester',
    }),
    /封闭|不兼容/,
    'E 区封闭且 D 区箱型不兼容时必须报错');
  assertNoArrivalTrace('DGR-40GP-1');
});

test('回归：普通箱不会进入危险品区', () => {
  resetState();
  // 人为制造错误配置：普通 20GP 优先分配到危险品区 E
  db.prepare(`
    INSERT INTO zone_configs (container_type, is_dangerous, zone, priority, slot_container_type, remark)
    VALUES ('20GP', 0, 'E', 0, '20GP', '错误配置-普通箱进危险品区')
  `).run();

  const result = containerService.containerArrival({
    containerNo: 'NOR-OK-001', containerType: '20GP', isDangerous: false, operator: 'tester',
  });
  assert.ok(['A', 'B', 'C'].includes(result.zone), `普通箱应进入普通区，实际: ${result.zone}`);
});
