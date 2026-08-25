process.env.YARD_DB_PATH = ':memory:';

const test = require('node:test');
const assert = require('node:assert');
const { db, initDatabase } = require('../src/db');

initDatabase();

const slotService = require('../src/services/slotService');
const containerService = require('../src/services/containerService');
const moveService = require('../src/services/moveService');

function resetState() {
  db.prepare('DELETE FROM containers').run();
  db.prepare('DELETE FROM move_records').run();
  db.prepare('UPDATE slots SET is_occupied = 0, container_no = NULL, is_sealed = 0').run();
}

function findFreeSlot(zone) {
  return db.prepare(`
    SELECT slot_code FROM slots
    WHERE zone = ? AND is_occupied = 0 AND is_sealed = 0
    ORDER BY bay, row, tier LIMIT 1
  `).get(zone).slot_code;
}

test('正常移箱：原堆位释放、目标堆位占用、箱位置更新', () => {
  resetState();
  containerService.containerArrival({ containerNo: 'MOV-OK-001', containerType: '20GP', operator: 'tester' });
  const source = containerService.getContainer('MOV-OK-001').current_slot;
  const target = findFreeSlot('A');
  assert.notStrictEqual(target, source);

  moveService.moveContainer('MOV-OK-001', target, 'tester', '测试移箱');

  assert.strictEqual(containerService.getContainer('MOV-OK-001').current_slot, target);
  assert.strictEqual(slotService.getSlotInfo(source).is_occupied, 0);
  const targetInfo = slotService.getSlotInfo(target);
  assert.strictEqual(targetInfo.is_occupied, 1);
  assert.strictEqual(targetInfo.container_no, 'MOV-OK-001');
});

test('回归：移箱事务中途失败时同时恢复原堆位、目标堆位和集装箱位置', () => {
  resetState();
  containerService.containerArrival({ containerNo: 'MOV-RB-001', containerType: '20GP', operator: 'tester' });
  const source = containerService.getContainer('MOV-RB-001').current_slot;
  const target = findFreeSlot('A');
  assert.notStrictEqual(target, source);

  const moveRecordCountBefore = db.prepare(
    `SELECT COUNT(*) AS c FROM move_records WHERE container_no = 'MOV-RB-001' AND move_type = '移箱'`
  ).get().c;

  // 模拟占用目标堆位时发生故障（事务已释放原堆位后抛错）
  const originalOccupy = slotService.occupySlot;
  slotService.occupySlot = () => { throw new Error('模拟堆位占用故障'); };
  try {
    assert.throws(
      () => moveService.moveContainer('MOV-RB-001', target, 'tester', '故障演练'),
      /模拟堆位占用故障/);
  } finally {
    slotService.occupySlot = originalOccupy;
  }

  // 集装箱当前位置必须保持原堆位
  const container = containerService.getContainer('MOV-RB-001');
  assert.strictEqual(container.current_slot, source, '集装箱位置必须回滚为原堆位');

  // 原堆位必须仍被该箱占用
  const sourceInfo = slotService.getSlotInfo(source);
  assert.strictEqual(sourceInfo.is_occupied, 1, '原堆位必须恢复占用');
  assert.strictEqual(sourceInfo.container_no, 'MOV-RB-001', '原堆位箱号必须恢复');

  // 目标堆位必须保持空闲
  const targetInfo = slotService.getSlotInfo(target);
  assert.strictEqual(targetInfo.is_occupied, 0, '目标堆位必须恢复空闲');
  assert.strictEqual(targetInfo.container_no, null, '目标堆位不应残留箱号');

  // 不应留下移箱记录
  const moveRecordCountAfter = db.prepare(
    `SELECT COUNT(*) AS c FROM move_records WHERE container_no = 'MOV-RB-001' AND move_type = '移箱'`
  ).get().c;
  assert.strictEqual(moveRecordCountAfter, moveRecordCountBefore, '失败移箱不应留下移箱记录');
});

test('回归：移箱记录写入失败时同样完整回滚', () => {
  resetState();
  containerService.containerArrival({ containerNo: 'MOV-RB-002', containerType: '20GP', operator: 'tester' });
  const source = containerService.getContainer('MOV-RB-002').current_slot;
  const target = findFreeSlot('A');

  // 通过停用 move_records 表模拟最后一步写入失败
  db.prepare('ALTER TABLE move_records RENAME TO move_records_bak').run();
  try {
    assert.throws(() => moveService.moveContainer('MOV-RB-002', target, 'tester', '故障演练'));
  } finally {
    db.prepare('ALTER TABLE move_records_bak RENAME TO move_records').run();
  }

  assert.strictEqual(containerService.getContainer('MOV-RB-002').current_slot, source);
  assert.strictEqual(slotService.getSlotInfo(source).is_occupied, 1);
  assert.strictEqual(slotService.getSlotInfo(source).container_no, 'MOV-RB-002');
  assert.strictEqual(slotService.getSlotInfo(target).is_occupied, 0);
  assert.strictEqual(slotService.getSlotInfo(target).container_no, null);
});
