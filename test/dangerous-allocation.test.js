const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { db, resetDatabase, cleanup, sealAllSlotsInZone, occupyAllSlotsInZone } = require('./helpers');
const containerService = require('../src/services/containerService');
const slotService = require('../src/services/slotService');

describe('危险品箱分配与进场原子性回归测试', () => {
  after(() => cleanup());

  it('危险品箱只能分配到危险品区(D/E区)', () => {
    resetDatabase();

    const result = containerService.containerArrival({
      containerNo: 'DG-001',
      containerType: '20GP',
      isDangerous: true,
    });

    assert.ok(['D', 'E'].includes(result.zone),
      `危险品箱应分配到 D/E 区，实际分配到 ${result.zone} 区`);

    const slotInfo = slotService.getSlotInfo(result.slot);
    assert.equal(slotInfo.is_occupied, 1);
    assert.equal(slotInfo.container_no, 'DG-001');

    const container = containerService.getContainer('DG-001');
    assert.equal(container.is_dangerous, 1);
    assert.equal(container.current_slot, result.slot);
  });

  it('40GP危险品箱不应分配到D区的20GP堆位（箱型不兼容）', () => {
    resetDatabase();

    const result = containerService.containerArrival({
      containerNo: 'DG-40GP-01',
      containerType: '40GP',
      isDangerous: true,
    });

    assert.equal(result.zone, 'E', `40GP危险品应分配到E区，实际 ${result.zone} 区`);
    assert.ok(result.slot.startsWith('E-'), `堆位应以E-开头，实际 ${result.slot}`);

    const slotInfo = slotService.getSlotInfo(result.slot);
    assert.ok(['40GP', '40HQ'].includes(slotInfo.container_type),
      `E区堆位箱型应为40GP或40HQ兼容，实际 ${slotInfo.container_type}`);
  });

  it('危险品区全部封区时返回明确错误，且不留下任何进场记录', () => {
    resetDatabase();

    sealAllSlotsInZone('D');
    sealAllSlotsInZone('E');

    let thrownError = null;
    try {
      containerService.containerArrival({
        containerNo: 'DG-FAIL-01',
        containerType: '20GP',
        isDangerous: true,
      });
    } catch (e) {
      thrownError = e;
    }

    assert.ok(thrownError, '应抛出错误');
    assert.ok(thrownError.message.includes('无可用堆位'),
      `错误信息应说明无可用堆位，实际: ${thrownError.message}`);
    assert.ok(thrownError.message.includes('封区') || thrownError.message.includes('封闭'),
      `错误信息应说明封区原因，实际: ${thrownError.message}`);

    const container = containerService.getContainer('DG-FAIL-01');
    assert.equal(container, undefined, '失败后不应存在集装箱记录');

    const moveRecords = db.prepare(
      "SELECT * FROM move_records WHERE container_no = ?"
    ).all('DG-FAIL-01');
    assert.equal(moveRecords.length, 0, '失败后不应有移箱/进场记录');

    const occupiedSlots = db.prepare(
      "SELECT * FROM slots WHERE container_no = ?"
    ).all('DG-FAIL-01');
    assert.equal(occupiedSlots.length, 0, '失败后不应有堆位被占用');
  });

  it('危险品区容量全部占满时返回明确错误，且不留下半条进场记录', () => {
    resetDatabase();

    occupyAllSlotsInZone('D', '20GP');
    occupyAllSlotsInZone('E', '40GP');

    let thrownError = null;
    try {
      containerService.containerArrival({
        containerNo: 'DG-FULL-01',
        containerType: '20GP',
        isDangerous: true,
      });
    } catch (e) {
      thrownError = e;
    }

    assert.ok(thrownError, '应抛出错误');
    assert.ok(thrownError.message.includes('无可用堆位'),
      `错误信息应说明无可用堆位，实际: ${thrownError.message}`);
    assert.ok(thrownError.message.includes('容量已满') || thrownError.message.includes('满'),
      `错误信息应说明容量已满，实际: ${thrownError.message}`);

    const container = containerService.getContainer('DG-FULL-01');
    assert.equal(container, undefined, '失败后不应存在集装箱记录');

    const moveRecords = db.prepare(
      "SELECT * FROM move_records WHERE container_no = ?"
    ).all('DG-FULL-01');
    assert.equal(moveRecords.length, 0, '失败后不应有移箱记录');
  });

  it('普通箱不能分配到危险品区', () => {
    resetDatabase();

    const result = containerService.containerArrival({
      containerNo: 'NORMAL-001',
      containerType: '20GP',
      isDangerous: false,
    });

    assert.ok(['A', 'B', 'C'].includes(result.zone),
      `普通箱应分配到 A/B/C 区，实际 ${result.zone} 区`);
  });

  it('进场事务中堆位占用和集装箱记录同时成功或同时失败', () => {
    resetDatabase();

    const result = containerService.containerArrival({
      containerNo: 'ATOMIC-01',
      containerType: '20GP',
      isDangerous: false,
    });

    const container = containerService.getContainer('ATOMIC-01');
    const slot = slotService.getSlotInfo(result.slot);
    const moveRecords = db.prepare(
      "SELECT * FROM move_records WHERE container_no = ? AND move_type = '进场'"
    ).all('ATOMIC-01');

    assert.ok(container, '集装箱记录应存在');
    assert.equal(slot.is_occupied, 1, '堆位应被占用');
    assert.equal(slot.container_no, 'ATOMIC-01', '堆位应关联正确箱号');
    assert.equal(moveRecords.length, 1, '应有一条进场记录');
  });
});
