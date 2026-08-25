process.env.YARD_DB_PATH = ':memory:';

const test = require('node:test');
const assert = require('node:assert');
const { db, initDatabase } = require('../src/db');

initDatabase();

const feeService = require('../src/services/feeService');

function resetContainers() {
  db.prepare('DELETE FROM containers').run();
  db.prepare('DELETE FROM fee_records').run();
}

function insertInYardContainer(containerNo, containerType, daysAgo) {
  db.prepare(`
    INSERT INTO containers
      (container_no, container_type, is_dangerous, status, current_slot,
       arrival_time, fee_status, inspection_status)
    VALUES (?, ?, 0, 'in_yard', 'A-01-01-1',
            datetime('now', 'localtime', ?), 'unpaid', 'pending')
  `).run(containerNo, containerType, `-${daysAgo} days`);
}

test('计费口径单元验证：免费天数 / 普通档 / 超期档', () => {
  const now = new Date('2026-08-25T00:00:00');

  // 免费期内：2 天 -> 0
  assert.strictEqual(
    feeService.computeStorageFeeBreakdown('20GP', '2026-08-23 00:00:00', now).storageFee, 0);
  // 免费期当天边界：3 天 -> 0
  assert.strictEqual(
    feeService.computeStorageFeeBreakdown('20GP', '2026-08-22 00:00:00', now).storageFee, 0);
  // 普通档：5 天 -> 2 * 50
  assert.strictEqual(
    feeService.computeStorageFeeBreakdown('20GP', '2026-08-20 00:00:00', now).storageFee, 100);
  // 普通档上限：7 天 -> 4 * 50
  assert.strictEqual(
    feeService.computeStorageFeeBreakdown('20GP', '2026-08-18 00:00:00', now).storageFee, 200);
  // 超期档：10 天 -> 4 * 50 + 3 * 100
  const b = feeService.computeStorageFeeBreakdown('20GP', '2026-08-15 00:00:00', now);
  assert.strictEqual(b.normalDays, 4);
  assert.strictEqual(b.overtimeDays, 3);
  assert.strictEqual(b.storageFee, 500);
  // 40HQ 超期档：12 天 -> 4 * 100 + 5 * 180
  assert.strictEqual(
    feeService.computeStorageFeeBreakdown('40HQ', '2026-08-13 00:00:00', now).storageFee, 1300);
});

test('回归：单箱费用计算与费用统计口径一致（含超期费率）', () => {
  resetContainers();
  // 各箱型分别落在：免费期内 / 普通档 / 超期档
  insertInYardContainer('FEE-T-0001', '20GP', 2);   // 免费期
  insertInYardContainer('FEE-T-0002', '40GP', 6);   // 普通档
  insertInYardContainer('FEE-T-0003', '40HQ', 15);  // 超期档

  const singles = ['FEE-T-0001', 'FEE-T-0002', 'FEE-T-0003']
    .map(no => feeService.calculateStorageFee(no));

  const stats = feeService.getStorageFeeStats('2020-01-01', '2099-12-31');
  const statsByType = new Map(stats.map(s => [s.container_type, s]));

  for (const single of singles) {
    const container = db.prepare('SELECT * FROM containers WHERE container_no = ?').get(single.containerNo);
    const agg = statsByType.get(container.container_type);
    assert.ok(agg, `统计结果中应包含箱型 ${container.container_type}`);
    // 每个箱型只有一条数据，统计值必须与单箱计算值完全相等
    assert.strictEqual(
      agg.estimated_storage_fee,
      single.storageFee,
      `${container.container_type} 统计堆存费 ${agg.estimated_storage_fee} 与单箱计算 ${single.storageFee} 口径不一致`);
  }
});

test('回归：多箱同型时统计值为各单箱之和', () => {
  resetContainers();
  insertInYardContainer('FEE-M-0001', '20GP', 5);  // 普通档
  insertInYardContainer('FEE-M-0002', '20GP', 20); // 超期档
  insertInYardContainer('FEE-M-0003', '20GP', 1);  // 免费期

  const expected = ['FEE-M-0001', 'FEE-M-0002', 'FEE-M-0003']
    .map(no => feeService.calculateStorageFee(no).storageFee)
    .reduce((a, b) => a + b, 0);

  const stats = feeService.getStorageFeeStats('2020-01-01', '2099-12-31');
  const agg = stats.find(s => s.container_type === '20GP');
  assert.ok(agg);
  assert.strictEqual(agg.container_count, 3);
  assert.strictEqual(agg.estimated_storage_fee, expected);
});
