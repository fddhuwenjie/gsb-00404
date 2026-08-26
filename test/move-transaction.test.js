const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { db, resetDatabase, cleanup } = require('./helpers');
const containerService = require('../src/services/containerService');
const slotService = require('../src/services/slotService');
const moveService = require('../src/services/moveService');

describe('移箱事务回滚一致性回归测试', () => {
  after(() => cleanup());

  function setupContainer(containerNo, containerType = '20GP', isDangerous = false) {
    const arrival = containerService.containerArrival({
      containerNo,
      containerType,
      isDangerous,
    });
    return arrival;
  }

  function findFreeSlot(zone, containerType) {
    const slots = db.prepare(`
      SELECT slot_code FROM slots
      WHERE zone = ? AND container_type = ? AND is_occupied = 0 AND is_sealed = 0
      ORDER BY bay, row, tier LIMIT 1
    `).all(zone, containerType);
    return slots[0]?.slot_code;
  }

  it('正常移箱后原堆位释放、目标堆位占用、集装箱位置同步更新', () => {
    resetDatabase();

    const arrival = setupContainer('MOVE-OK-01', '20GP');
    const sourceSlot = arrival.slot;

    const targetSlot = findFreeSlot('A', '20GP');
    assert.ok(targetSlot, '应能找到空闲堆位');

    moveService.moveContainer('MOVE-OK-01', targetSlot);

    const sourceAfter = slotService.getSlotInfo(sourceSlot);
    const targetAfter = slotService.getSlotInfo(targetSlot);
    const containerAfter = containerService.getContainer('MOVE-OK-01');

    assert.equal(sourceAfter.is_occupied, 0, '原堆位应已释放');
    assert.equal(sourceAfter.container_no, null, '原堆位不应关联集装箱');
    assert.equal(targetAfter.is_occupied, 1, '目标堆位应被占用');
    assert.equal(targetAfter.container_no, 'MOVE-OK-01', '目标堆位应关联正确箱号');
    assert.equal(containerAfter.current_slot, targetSlot, '集装箱当前位置应为目标堆位');

    const moveRecords = db.prepare(`
      SELECT * FROM move_records WHERE container_no = ? AND move_type = '移箱'
    `).all('MOVE-OK-01');
    assert.equal(moveRecords.length, 1, '应有一条移箱记录');
  });

  it('目标堆位已被占用时移箱失败，原堆位、目标堆位、集装箱位置三者均不变', () => {
    resetDatabase();

    const arrival1 = setupContainer('MOVE-SRC-01', '20GP');
    const arrival2 = setupContainer('MOVE-OCC-01', '20GP');

    const sourceSlot = arrival1.slot;
    const occupiedTargetSlot = arrival2.slot;

    const sourceBefore = slotService.getSlotInfo(sourceSlot);
    const targetBefore = slotService.getSlotInfo(occupiedTargetSlot);
    const containerBefore = containerService.getContainer('MOVE-SRC-01');

    let thrownError = null;
    try {
      moveService.moveContainer('MOVE-SRC-01', occupiedTargetSlot);
    } catch (e) {
      thrownError = e;
    }

    assert.ok(thrownError, '应抛出错误');
    assert.ok(thrownError.message.includes('已被占用'),
      `错误信息应说明已被占用，实际: ${thrownError.message}`);

    const sourceAfter = slotService.getSlotInfo(sourceSlot);
    const targetAfter = slotService.getSlotInfo(occupiedTargetSlot);
    const containerAfter = containerService.getContainer('MOVE-SRC-01');

    assert.equal(sourceAfter.is_occupied, 1, '原堆位应仍被占用');
    assert.equal(sourceAfter.container_no, 'MOVE-SRC-01', '原堆位应仍关联原箱号');
    assert.equal(targetAfter.is_occupied, 1, '目标堆位应仍被占用');
    assert.equal(targetAfter.container_no, 'MOVE-OCC-01', '目标堆位应仍关联原占用箱号');
    assert.equal(containerAfter.current_slot, sourceSlot, '集装箱位置应不变');
    assert.deepEqual(containerBefore.current_slot, containerAfter.current_slot,
      '集装箱位置应与操作前一致');
  });

  it('目标堆位已封闭时移箱失败，三者状态均不改变', () => {
    resetDatabase();

    const arrival = setupContainer('MOVE-SEAL-01', '20GP');
    const sourceSlot = arrival.slot;

    const targetSlot = findFreeSlot('A', '20GP');
    slotService.sealSlot(targetSlot, '测试封区');

    const sourceBefore = slotService.getSlotInfo(sourceSlot);
    const containerBefore = containerService.getContainer('MOVE-SEAL-01');

    let thrownError = null;
    try {
      moveService.moveContainer('MOVE-SEAL-01', targetSlot);
    } catch (e) {
      thrownError = e;
    }

    assert.ok(thrownError, '应抛出错误');
    assert.ok(thrownError.message.includes('封闭'),
      `错误信息应说明堆位已封闭，实际: ${thrownError.message}`);

    const sourceAfter = slotService.getSlotInfo(sourceSlot);
    const targetAfter = slotService.getSlotInfo(targetSlot);
    const containerAfter = containerService.getContainer('MOVE-SEAL-01');

    assert.equal(sourceAfter.is_occupied, 1, '原堆位应仍被占用');
    assert.equal(sourceAfter.container_no, 'MOVE-SEAL-01');
    assert.equal(targetAfter.is_occupied, 0, '目标堆位应仍未被占用');
    assert.equal(targetAfter.is_sealed, 1, '目标堆位应仍处于封闭状态');
    assert.equal(containerAfter.current_slot, sourceSlot, '集装箱位置应不变');
  });

  it('危险品箱移到普通区时失败，三者状态均不改变', () => {
    resetDatabase();

    const arrival = setupContainer('MOVE-DG-01', '20GP', true);
    const sourceSlot = arrival.slot;
    assert.ok(sourceSlot.startsWith('D-'), '危险品箱初始应在D区');

    const normalTarget = findFreeSlot('A', '20GP');
    assert.ok(normalTarget, '应能找到A区空闲堆位');

    let thrownError = null;
    try {
      moveService.moveContainer('MOVE-DG-01', normalTarget);
    } catch (e) {
      thrownError = e;
    }

    assert.ok(thrownError, '应抛出错误');
    assert.ok(thrownError.message.includes('危险品') || thrownError.message.includes('普通区'),
      `错误信息应说明危险品不能放入普通区，实际: ${thrownError.message}`);

    const sourceAfter = slotService.getSlotInfo(sourceSlot);
    const targetAfter = slotService.getSlotInfo(normalTarget);
    const containerAfter = containerService.getContainer('MOVE-DG-01');

    assert.equal(sourceAfter.is_occupied, 1, '原堆位应仍被占用');
    assert.equal(sourceAfter.container_no, 'MOVE-DG-01');
    assert.equal(targetAfter.is_occupied, 0, '普通区目标堆位应仍空闲');
    assert.equal(containerAfter.current_slot, sourceSlot, '集装箱应仍在原危险品堆位');
  });

  it('移箱失败后不应产生移箱记录', () => {
    resetDatabase();

    const arrival1 = setupContainer('MOVE-REC-01', '20GP');
    const arrival2 = setupContainer('MOVE-REC-02', '20GP');

    try {
      moveService.moveContainer('MOVE-REC-01', arrival2.slot);
    } catch (e) {}

    const moveRecords = db.prepare(`
      SELECT * FROM move_records WHERE container_no = ? AND move_type = '移箱'
    `).all('MOVE-REC-01');
    assert.equal(moveRecords.length, 0, '失败后不应产生移箱记录');
  });

  it('集装箱无当前堆位时移箱应报错', () => {
    resetDatabase();

    setupContainer('MOVE-NULL-01', '20GP');
    db.prepare(`UPDATE containers SET current_slot = NULL WHERE container_no = ?`)
      .run('MOVE-NULL-01');

    let thrownError = null;
    try {
      moveService.moveContainer('MOVE-NULL-01', 'A-01-01-1');
    } catch (e) {
      thrownError = e;
    }

    assert.ok(thrownError, '应抛出错误');
    assert.ok(thrownError.message.includes('无有效堆位'),
      `错误信息应说明无有效堆位，实际: ${thrownError.message}`);
  });

  it('原堆位被其他箱占用（数据异常）时移箱应报错且不修改任何状态', () => {
    resetDatabase();

    const arrival1 = setupContainer('MOVE-DATA-01', '20GP');
    const sourceSlot = arrival1.slot;

    db.prepare(`
      UPDATE slots SET container_no = 'IMPOSTOR', is_occupied = 1 WHERE slot_code = ?
    `).run(sourceSlot);

    let thrownError = null;
    try {
      moveService.moveContainer('MOVE-DATA-01', findFreeSlot('A', '20GP'));
    } catch (e) {
      thrownError = e;
    }

    assert.ok(thrownError, '应抛出错误');
    assert.ok(thrownError.message.includes('不一致') || thrownError.message.includes('占用'),
      `错误信息应说明数据不一致，实际: ${thrownError.message}`);

    const sourceAfter = slotService.getSlotInfo(sourceSlot);
    assert.equal(sourceAfter.container_no, 'IMPOSTOR', '异常数据不应被修改');
  });
});
