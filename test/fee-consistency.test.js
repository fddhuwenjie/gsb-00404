const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { db, resetDatabase, cleanup, setArrivalTime } = require('./helpers');
const feeService = require('../src/services/feeService');
const containerService = require('../src/services/containerService');

describe('费用口径一致性回归测试', () => {
  after(() => cleanup());

  it('单箱费用计算与统计接口对免费天数、普通费率、超期费率口径一致', () => {
    resetDatabase();

    const testCases = [
      { containerNo: 'TEST-FEE-01', containerType: '20GP', daysAgo: 2, expectedStorageFee: 0, expectedNormalDays: 0, expectedOvertimeDays: 0 },
      { containerNo: 'TEST-FEE-02', containerType: '20GP', daysAgo: 3, expectedStorageFee: 0, expectedNormalDays: 0, expectedOvertimeDays: 0 },
      { containerNo: 'TEST-FEE-03', containerType: '20GP', daysAgo: 5, expectedStorageFee: 100, expectedNormalDays: 2, expectedOvertimeDays: 0 },
      { containerNo: 'TEST-FEE-04', containerType: '20GP', daysAgo: 7, expectedStorageFee: 200, expectedNormalDays: 4, expectedOvertimeDays: 0 },
      { containerNo: 'TEST-FEE-05', containerType: '20GP', daysAgo: 8, expectedStorageFee: 300, expectedNormalDays: 4, expectedOvertimeDays: 1 },
      { containerNo: 'TEST-FEE-06', containerType: '20GP', daysAgo: 10, expectedStorageFee: 500, expectedNormalDays: 4, expectedOvertimeDays: 3 },
      { containerNo: 'TEST-FEE-07', containerType: '40GP', daysAgo: 10, expectedStorageFee: 770, expectedNormalDays: 4, expectedOvertimeDays: 3 },
      { containerNo: 'TEST-FEE-08', containerType: '40HQ', daysAgo: 10, expectedStorageFee: 940, expectedNormalDays: 4, expectedOvertimeDays: 3 },
    ];

    for (const tc of testCases) {
      containerService.containerArrival({
        containerNo: tc.containerNo,
        containerType: tc.containerType,
        isDangerous: false,
      });
      setArrivalTime(tc.containerNo, tc.daysAgo);
    }

    for (const tc of testCases) {
      const result = feeService.calculateStorageFee(tc.containerNo);
      assert.equal(result.totalDays, tc.daysAgo,
        `${tc.containerNo}: 总天数应为 ${tc.daysAgo}，实际 ${result.totalDays}`);
      assert.equal(result.freeDays, 3,
        `${tc.containerNo}: 免费天数应为 3`);
      assert.equal(result.normalDays, tc.expectedNormalDays,
        `${tc.containerNo}: 普通费率天数应为 ${tc.expectedNormalDays}`);
      assert.equal(result.overtimeDays, tc.expectedOvertimeDays,
        `${tc.containerNo}: 超期费率天数应为 ${tc.expectedOvertimeDays}`);
      assert.equal(result.storageFee, tc.expectedStorageFee,
        `${tc.containerNo}: 堆存费应为 ${tc.expectedStorageFee}，实际 ${result.storageFee}`);
    }

    const stats = feeService.getStorageFeeStats(
      '2020-01-01',
      new Date().toISOString().split('T')[0]
    );

    const statByType = {};
    for (const s of stats) {
      statByType[s.container_type] = s;
    }

    let totalStorageFromSingles = 0;
    let totalNormalDays = 0;
    let totalOvertimeDays = 0;
    const typeMap = {};

    for (const tc of testCases) {
      const result = feeService.calculateStorageFee(tc.containerNo);
      totalStorageFromSingles += result.storageFee;
      totalNormalDays += result.normalDays;
      totalOvertimeDays += result.overtimeDays;
      if (!typeMap[tc.containerType]) {
        typeMap[tc.containerType] = { storage: 0, normal: 0, overtime: 0, count: 0 };
      }
      typeMap[tc.containerType].storage += result.storageFee;
      typeMap[tc.containerType].normal += result.normalDays;
      typeMap[tc.containerType].overtime += result.overtimeDays;
      typeMap[tc.containerType].count += 1;
    }

    for (const [type, expected] of Object.entries(typeMap)) {
      const stat = statByType[type];
      assert.ok(stat, `统计结果中应包含箱型 ${type}`);
      assert.equal(stat.container_count, expected.count,
        `${type}: 统计箱数应为 ${expected.count}，实际 ${stat.container_count}`);
      assert.equal(stat.estimated_storage_fee, expected.storage,
        `${type}: 统计堆存费应为 ${expected.storage}，实际 ${stat.estimated_storage_fee}。` +
        `单箱累计: ${expected.storage}，统计值: ${stat.estimated_storage_fee}`);
      assert.equal(stat.normal_days_total, expected.normal,
        `${type}: 普通费率天数合计应为 ${expected.normal}，实际 ${stat.normal_days_total}`);
      assert.equal(stat.overtime_days_total, expected.overtime,
        `${type}: 超期费率天数合计应为 ${expected.overtime}，实际 ${stat.overtime_days_total}`);
    }
  });

  it('computeStorageFee 纯函数对各箱型各天数阶梯计算正确', () => {
    const cases = [
      { type: '20GP', days: 0, normal: 0, overtime: 0, fee: 0 },
      { type: '20GP', days: 3, normal: 0, overtime: 0, fee: 0 },
      { type: '20GP', days: 4, normal: 1, overtime: 0, fee: 50 },
      { type: '20GP', days: 7, normal: 4, overtime: 0, fee: 200 },
      { type: '20GP', days: 8, normal: 4, overtime: 1, fee: 300 },
      { type: '20GP', days: 30, normal: 4, overtime: 23, fee: 4 * 50 + 23 * 100 },
      { type: '40GP', days: 10, normal: 4, overtime: 3, fee: 4 * 80 + 3 * 150 },
      { type: '40HQ', days: 10, normal: 4, overtime: 3, fee: 4 * 100 + 3 * 180 },
    ];

    for (const c of cases) {
      const r = feeService.computeStorageFee(c.type, c.days);
      assert.equal(r.normalDays, c.normal, `${c.type} ${c.days}天: 普通天数`);
      assert.equal(r.overtimeDays, c.overtime, `${c.type} ${c.days}天: 超期天数`);
      assert.equal(r.storageFee, c.fee, `${c.type} ${c.days}天: 堆存费`);
    }
  });

  it('超期箱列表天数计算与单箱计算一致（使用ceil而非julianday浮点）', () => {
    resetDatabase();

    containerService.containerArrival({
      containerNo: 'OVERDUE-01',
      containerType: '20GP',
      isDangerous: false,
    });
    setArrivalTime('OVERDUE-01', 3);

    const single = feeService.calculateStorageFee('OVERDUE-01');
    assert.equal(single.totalDays, 3);

    const overdue = feeService.getOverdueContainers(1, 50);
    assert.equal(overdue.total, 0, '恰好3天不应标记为超期');

    setArrivalTime('OVERDUE-01', 4);
    const overdue2 = feeService.getOverdueContainers(1, 50);
    assert.equal(overdue2.total, 1, '4天应标记为超期');
    assert.equal(overdue2.list[0].days_in_yard, 4);
  });
});
