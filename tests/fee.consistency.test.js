// 问题一回归测试：费用统计（getStorageFeeStats）与单箱费用计算（calculateStorageFee）
// 对免费天数、普通费率(封顶天数)与超期费率的口径必须完全一致。
const test = require('node:test');
const assert = require('node:assert');
const { useTempDb, cleanupTempDb, daysAgo } = require('./helpers');

const dbFile = useTempDb();
const { db, initDatabase } = require('../src/db');
initDatabase();
const feeService = require('../src/services/feeService');

test.after(() => cleanupTempDb(dbFile));

function insertContainer(no, type, days) {
  db.prepare(`
    INSERT INTO containers (container_no, container_type, is_dangerous, status,
      arrival_time, fee_status, inspection_status)
    VALUES (?, ?, 0, 'in_yard', ?, 'unpaid', 'pending')
  `).run(no, type, daysAgo(days));
}

test('单箱费用按 免费天数+普通费率封顶+超期费率 的分级口径计算', () => {
  // 20GP: normal=50, overtime=100, 免费3天, 普通费率封顶4天
  // 在场11天 -> 计费8天 = 4*50(普通) + 4*100(超期) = 600
  insertContainer('FEE20', '20GP', 11);
  const r = feeService.calculateStorageFee('FEE20');
  assert.strictEqual(r.totalDays, 11);
  assert.strictEqual(r.freeDays, 3);
  assert.strictEqual(r.storageFee, 600);
});

test('免费期内(<=免费天数)不产生堆存费', () => {
  insertContainer('FEE-FREE', '40GP', 2);
  const r = feeService.calculateStorageFee('FEE-FREE');
  assert.strictEqual(r.storageFee, 0);
});

test('仅普通费率区间(未超封顶天数)的费用计算', () => {
  // 40GP: normal=80. 在场5天 -> 计费2天(<=封顶4) = 2*80 = 160
  insertContainer('FEE40N', '40GP', 5);
  const r = feeService.calculateStorageFee('FEE40N');
  assert.strictEqual(r.storageFee, 160);
});

test('费用统计口径与单箱计算逐箱一致（含普通+超期分级、多箱型）', () => {
  // 清空后按已知天数插入多种箱型，逐箱比对
  db.prepare('DELETE FROM containers').run();
  const fixtures = [
    ['S20A', '20GP', 11], // 600
    ['S20B', '20GP', 5],  // 计费2天 = 100
    ['S40G', '40GP', 9],  // 计费6天 = 4*80 + 2*150 = 620
    ['S40H', '40HQ', 12], // 计费9天 = 4*100 + 5*180 = 1300
    ['SFREE', '40HQ', 1], // 0
  ];
  for (const [no, type, days] of fixtures) insertContainer(no, type, days);

  // 单箱期望值（复用服务内部导出的纯函数，保证口径来源单一）
  const expectedByType = {};
  for (const [no, type, days] of fixtures) {
    const single = feeService.calculateStorageFee(no);
    expectedByType[type] = (expectedByType[type] || 0) + single.storageFee;
  }

  const stats = feeService.getStorageFeeStats('2000-01-01', '2100-01-01');
  for (const type of Object.keys(expectedByType)) {
    const row = stats.find((s) => s.container_type === type);
    assert.ok(row, `统计缺少箱型 ${type}`);
    assert.strictEqual(
      row.estimated_storage_fee,
      expectedByType[type],
      `箱型 ${type} 统计费用(${row.estimated_storage_fee}) 与单箱累加(${expectedByType[type]}) 不一致`
    );
  }
});

test('共享纯函数 calcStorageFeeByDays 严格遵守分级口径', () => {
  assert.strictEqual(feeService.calcStorageFeeByDays('20GP', 3), 0);   // 免费期边界
  assert.strictEqual(feeService.calcStorageFeeByDays('20GP', 7), 200); // 4天普通=200
  assert.strictEqual(feeService.calcStorageFeeByDays('20GP', 8), 300); // 4普通+1超期
  assert.strictEqual(feeService.calcStorageFeeByDays('20GP', 11), 600);
});
