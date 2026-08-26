const { db } = require('../db');
const slotService = require('./slotService');
const containerService = require('./containerService');

function moveContainer(containerNo, targetSlot, operator, reason) {
  const container = containerService.getContainer(containerNo);
  if (!container) {
    throw new Error(`箱号 ${containerNo} 不存在`);
  }

  if (container.status === 'departed') {
    throw new Error(`箱号 ${containerNo} 已出场，无法移箱`);
  }

  if (container.status === 'locked') {
    throw new Error(`箱号 ${containerNo} 已被锁定，无法移箱`);
  }

  const sourceSlot = container.current_slot;
  if (sourceSlot === targetSlot) {
    throw new Error('目标堆位与当前堆位相同，无需移箱');
  }

  const targetSlotInfo = slotService.getSlotInfo(targetSlot);
  if (!targetSlotInfo) {
    throw new Error(`目标堆位 ${targetSlot} 不存在`);
  }

  if (targetSlotInfo.is_occupied) {
    throw new Error(`目标堆位 ${targetSlot} 已被占用`);
  }

  if (targetSlotInfo.is_sealed) {
    throw new Error(`目标堆位 ${targetSlot} 已被封闭，无法使用`);
  }

  const validation = slotService.validateMoveTarget(container, targetSlotInfo);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  const transaction = db.transaction(() => {
    slotService.occupySlot(targetSlot, containerNo);

    if (sourceSlot) {
      slotService.releaseSlot(sourceSlot);
    }

    db.prepare(`
      UPDATE containers
      SET current_slot = ?, updated_at = datetime('now', 'localtime')
      WHERE container_no = ?
    `).run(targetSlot, containerNo);

    db.prepare(`
      INSERT INTO move_records (container_no, from_slot, to_slot, move_type, operator, reason)
      VALUES (?, ?, ?, '移箱', ?, ?)
    `).run(containerNo, sourceSlot, targetSlot, operator || 'system', reason || '正常移箱');
  });

  try {
    transaction();
  } catch (err) {
    compensateFailedMove(sourceSlot, targetSlot, containerNo);
    throw err;
  }

  return {
    containerNo,
    fromSlot: sourceSlot,
    toSlot: targetSlot,
    moveTime: new Date().toLocaleString('zh-CN'),
  };
}

function compensateFailedMove(sourceSlot, targetSlot, containerNo) {
  try {
    const compensation = db.transaction(() => {
      if (sourceSlot) {
        const sourceInfo = slotService.getSlotInfo(sourceSlot);
        if (sourceInfo && !sourceInfo.is_sealed &&
            (sourceInfo.container_no === null || sourceInfo.container_no === containerNo)) {
          db.prepare(`
            UPDATE slots
            SET is_occupied = 1, container_no = ?, updated_at = datetime('now', 'localtime')
            WHERE slot_code = ? AND (container_no IS NULL OR container_no = ?)
          `).run(containerNo, sourceSlot, containerNo);
        }
      }

      const targetInfo = slotService.getSlotInfo(targetSlot);
      if (targetInfo && targetInfo.container_no === containerNo) {
        db.prepare(`
          UPDATE slots
          SET is_occupied = 0, container_no = NULL, updated_at = datetime('now', 'localtime')
          WHERE slot_code = ? AND container_no = ?
        `).run(targetSlot, containerNo);
      }

      const container = containerService.getContainer(containerNo);
      if (container && container.current_slot === targetSlot) {
        db.prepare(`
          UPDATE containers
          SET current_slot = ?, updated_at = datetime('now', 'localtime')
          WHERE container_no = ? AND current_slot = ?
        `).run(sourceSlot, containerNo, targetSlot);
      }
    });

    compensation();
  } catch (compErr) {
    console.error(`移箱补偿失败(箱号${containerNo}):`, compErr.message);
  }
}

function getMoveHistory(containerNo, page = 1, pageSize = 20) {
  let whereClause = '';
  let queryParams = [];

  if (containerNo) {
    whereClause = 'WHERE container_no = ?';
    queryParams.push(containerNo);
  }

  const countQuery = `SELECT COUNT(*) as total FROM move_records ${whereClause}`;
  const total = db.prepare(countQuery).get(...queryParams).total;

  const offset = (page - 1) * pageSize;
  const listQuery = `
    SELECT * FROM move_records ${whereClause}
    ORDER BY created_at DESC
    LIMIT ? OFFSET ?
  `;
  queryParams.push(pageSize, offset);

  const list = db.prepare(listQuery).all(...queryParams);

  return { list, total, page, pageSize };
}

function getMoveStats(startDate, endDate) {
  let whereClause = '';
  let params = [];

  if (startDate && endDate) {
    whereClause = 'WHERE created_at BETWEEN ? AND ?';
    params.push(startDate, endDate);
  }

  const query = `
    SELECT 
      move_type,
      COUNT(*) as count
    FROM move_records
    ${whereClause}
    GROUP BY move_type
    ORDER BY count DESC
  `;

  return db.prepare(query).all(...params);
}

module.exports = {
  moveContainer,
  getMoveHistory,
  getMoveStats,
};
