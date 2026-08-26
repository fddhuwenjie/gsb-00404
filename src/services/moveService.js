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
  if (!sourceSlot) {
    throw new Error(`箱号 ${containerNo} 当前无有效堆位，无法移箱`);
  }

  if (sourceSlot === targetSlot) {
    throw new Error('目标堆位与当前堆位相同，无需移箱');
  }

  const sourceSlotInfo = slotService.getSlotInfo(sourceSlot);
  if (!sourceSlotInfo) {
    throw new Error(`原堆位 ${sourceSlot} 不存在，数据异常`);
  }
  if (!sourceSlotInfo.is_occupied) {
    throw new Error(`原堆位 ${sourceSlot} 未被占用，数据异常`);
  }
  if (sourceSlotInfo.container_no !== containerNo) {
    throw new Error(
      `原堆位 ${sourceSlot} 当前由箱 ${sourceSlotInfo.container_no} 占用，` +
      `与移箱对象 ${containerNo} 不一致，数据异常`
    );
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
    slotService.releaseSlot(sourceSlot, { containerNo, strict: true });
    slotService.occupySlot(targetSlot, containerNo);

    const updateResult = db.prepare(`
      UPDATE containers 
      SET current_slot = ?, updated_at = datetime('now', 'localtime')
      WHERE container_no = ? AND current_slot = ?
    `).run(targetSlot, containerNo, sourceSlot);

    if (updateResult.changes === 0) {
      throw new Error(
        `更新箱 ${containerNo} 堆位失败（当前堆位已不是 ${sourceSlot}）`
      );
    }

    db.prepare(`
      INSERT INTO move_records (container_no, from_slot, to_slot, move_type, operator, reason)
      VALUES (?, ?, ?, '移箱', ?, ?)
    `).run(containerNo, sourceSlot, targetSlot, operator || 'system', reason || '正常移箱');
  });

  transaction();

  return {
    containerNo,
    fromSlot: sourceSlot,
    toSlot: targetSlot,
    moveTime: new Date().toLocaleString('zh-CN'),
  };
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
