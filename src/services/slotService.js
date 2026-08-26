const { db } = require('../db');

const DANGEROUS_ZONES = ['D', 'E'];
const NORMAL_ZONES = ['A', 'B', 'C'];
const ALL_ZONES = [...NORMAL_ZONES, ...DANGEROUS_ZONES];

const VALID_CONTAINER_TYPES = ['20GP', '40GP', '40HQ'];

const COMPATIBLE_MAP = {
  '20GP': ['20GP'],
  '40GP': ['40GP', '40HQ'],
  '40HQ': ['40HQ', '40GP'],
};

function getZoneAllocationRules(containerType, isDangerous) {
  return db.prepare(`
    SELECT zone, priority, slot_container_type, remark
    FROM zone_configs
    WHERE container_type = ? AND is_dangerous = ?
    ORDER BY priority ASC
  `).all(containerType, isDangerous ? 1 : 0);
}

function getCompatibleSlotTypes(containerType) {
  return COMPATIBLE_MAP[containerType] || [containerType];
}

function isSlotCompatible(slotContainerType, containerType) {
  const compatible = getCompatibleSlotTypes(containerType);
  return compatible.includes(slotContainerType);
}

function isDangerousZone(zone) {
  return DANGEROUS_ZONES.includes(zone);
}

function isZoneAllowedForContainer(zone, isDangerous) {
  return isDangerous ? DANGEROUS_ZONES.includes(zone) : NORMAL_ZONES.includes(zone);
}

function zoneTypeText(isDangerous) {
  return isDangerous ? '危险品箱只能分配到危险品区(D/E区)' : '普通箱只能分配到普通区(A/B/C区)';
}

function planSlotAllocation(containerType, isDangerous, estimatedDepartureTime) {
  const rules = getZoneAllocationRules(containerType, isDangerous);

  if (!rules || rules.length === 0) {
    throw new Error(`未配置 ${containerType}${isDangerous ? '(危险品)' : ''} 的堆区分配规则`);
  }

  const compatibleTypes = getCompatibleSlotTypes(containerType);
  const typePlaceholders = compatibleTypes.map(() => '?').join(',');

  const statStmt = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN is_occupied = 0 AND is_sealed = 0 THEN 1 ELSE 0 END) AS available,
      SUM(CASE WHEN is_sealed = 1 THEN 1 ELSE 0 END) AS sealed,
      SUM(CASE WHEN is_occupied = 1 THEN 1 ELSE 0 END) AS occupied
    FROM slots
    WHERE zone = ? AND container_type IN (${typePlaceholders})
  `);

  const zoneSlotTypeStmt = db.prepare(
    'SELECT DISTINCT container_type FROM slots WHERE zone = ?'
  );

  const freeSlotStmt = db.prepare(`
    SELECT slot_code, zone, bay, row, tier, container_type
    FROM slots
    WHERE zone = ?
      AND container_type IN (${typePlaceholders})
      AND is_occupied = 0
      AND is_sealed = 0
    ORDER BY
      CASE
        WHEN ? IS NOT NULL THEN ABS(strftime('%s', ?) - strftime('%s', 'now'))
        ELSE 0
      END DESC,
      bay ASC,
      row ASC,
      tier ASC
  `);

  const candidates = [];
  const zoneReasons = [];
  const seenZones = new Set();

  for (const rule of rules) {
    if (seenZones.has(rule.zone)) continue;
    seenZones.add(rule.zone);

    if (!ALL_ZONES.includes(rule.zone)) {
      zoneReasons.push(`${rule.zone}区: 堆区不存在，已跳过该非法规则`);
      continue;
    }

    if (!isZoneAllowedForContainer(rule.zone, isDangerous)) {
      zoneReasons.push(`${rule.zone}区: 规则非法（${zoneTypeText(isDangerous)}），已跳过`);
      continue;
    }

    const stat = statStmt.get(rule.zone, ...compatibleTypes);

    if (!stat || stat.total === 0) {
      const zoneTypes = zoneSlotTypeStmt.all(rule.zone).map((r) => r.container_type);
      zoneReasons.push(
        `${rule.zone}区: 无兼容堆位（该区堆位为${zoneTypes.join('/') || '未知'}，${containerType}箱不可使用）`
      );
      continue;
    }

    const slot = freeSlotStmt.get(
      rule.zone,
      ...compatibleTypes,
      estimatedDepartureTime,
      estimatedDepartureTime
    );

    if (slot) {
      candidates.push(slot);
      continue;
    }

    if (stat.sealed > 0 && stat.occupied === 0) {
      zoneReasons.push(`${rule.zone}区: 堆区已封闭（${stat.sealed}个兼容堆位全部封区/封位）`);
    } else if (stat.occupied > 0 && stat.sealed === 0) {
      zoneReasons.push(`${rule.zone}区: 堆位已满（兼容堆位${stat.occupied}/${stat.total}已占用）`);
    } else {
      zoneReasons.push(
        `${rule.zone}区: 无空闲堆位（兼容堆位共${stat.total}个，已占用${stat.occupied}、已封闭${stat.sealed}）`
      );
    }
  }

  return { candidates, zoneReasons };
}

function buildAllocationError(containerType, isDangerous, zoneReasons) {
  const detail = zoneReasons.length > 0
    ? zoneReasons.join('；')
    : '未找到任何可用堆位';
  return new Error(
    `${containerType}${isDangerous ? '(危险品)' : ''} 进场分配失败：${detail}。${zoneTypeText(isDangerous)}`
  );
}

function allocateSlot(containerType, isDangerous, estimatedDepartureTime) {
  const { candidates, zoneReasons } = planSlotAllocation(containerType, isDangerous, estimatedDepartureTime);

  if (candidates.length === 0) {
    throw buildAllocationError(containerType, isDangerous, zoneReasons);
  }

  return candidates[0];
}

function claimSlotForArrival(containerType, isDangerous, estimatedDepartureTime, containerNo) {
  const { candidates, zoneReasons } = planSlotAllocation(containerType, isDangerous, estimatedDepartureTime);

  const occupyStmt = db.prepare(`
    UPDATE slots
    SET is_occupied = 1, container_no = ?, updated_at = datetime('now', 'localtime')
    WHERE slot_code = ? AND is_occupied = 0 AND is_sealed = 0
  `);

  for (const slot of candidates) {
    const result = occupyStmt.run(containerNo, slot.slot_code);
    if (result.changes === 1) {
      return slot;
    }
  }

  throw buildAllocationError(containerType, isDangerous, zoneReasons);
}

function container_type_full_name(type) {
  const names = { '20GP': '20尺普通箱', '40GP': '40尺普通箱', '40HQ': '40尺高箱' };
  return names[type] || type;
}

function occupySlot(slotCode, containerNo) {
  const result = db.prepare(`
    UPDATE slots
    SET is_occupied = 1, container_no = ?, updated_at = datetime('now', 'localtime')
    WHERE slot_code = ? AND is_occupied = 0 AND is_sealed = 0
  `).run(containerNo, slotCode);

  if (result.changes === 0) {
    throw new Error(`堆位 ${slotCode} 不可用（已占用或已封闭）`);
  }

  return true;
}

function releaseSlot(slotCode) {
  if (!slotCode) return false;
  const result = db.prepare(`
    UPDATE slots
    SET is_occupied = 0, container_no = NULL, updated_at = datetime('now', 'localtime')
    WHERE slot_code = ?
  `).run(slotCode);

  return result.changes > 0;
}

function getSlotInfo(slotCode) {
  return db.prepare('SELECT * FROM slots WHERE slot_code = ?').get(slotCode);
}

function getZoneType(zone) {
  const info = db.prepare(`
    SELECT DISTINCT container_type as slot_type, zone
    FROM slots WHERE zone = ? LIMIT 1
  `).get(zone);
  if (!info) return null;
  return DANGEROUS_ZONES.includes(zone) ? 'dangerous' : 'normal';
}

function validateMoveTarget(container, targetSlotInfo) {
  const targetZone = targetSlotInfo.zone;
  const isDangerous = container.is_dangerous === 1 || container.is_dangerous === true;

  if (isDangerous && NORMAL_ZONES.includes(targetZone)) {
    return { valid: false, reason: `危险品集装箱不能放入普通区 ${targetZone} 区` };
  }

  if (!isDangerous && DANGEROUS_ZONES.includes(targetZone)) {
    return { valid: false, reason: `普通集装箱不能放入危险品区 ${targetZone} 区` };
  }

  if (!isSlotCompatible(targetSlotInfo.container_type, container.container_type)) {
    return {
      valid: false,
      reason: `目标堆位 ${targetSlotInfo.slot_code} 为 ${targetSlotInfo.container_type} 箱型，` +
              `与集装箱箱型 ${container.container_type} 不兼容`
    };
  }

  return { valid: true };
}

function getYardOccupancy(zone) {
  let query = `
    SELECT
      zone,
      container_type,
      COUNT(*) as total_slots,
      SUM(CASE WHEN is_occupied = 1 THEN 1 ELSE 0 END) as occupied_slots,
      SUM(CASE WHEN is_sealed = 1 THEN 1 ELSE 0 END) as sealed_slots,
      ROUND(SUM(CASE WHEN is_occupied = 1 THEN 1 ELSE 0 END) * 100.0 / COUNT(*), 2) as occupancy_rate
    FROM slots
  `;

  const params = [];
  if (zone) {
    query += ' WHERE zone = ?';
    params.push(zone);
  }

  query += ' GROUP BY zone, container_type ORDER BY zone ASC';

  return db.prepare(query).all(...params);
}

function getSlotList(params = {}) {
  const { zone, isOccupied, isSealed, containerType, page = 1, pageSize = 20 } = params;

  let whereClause = [];
  let queryParams = [];

  if (zone) {
    whereClause.push('zone = ?');
    queryParams.push(zone);
  }
  if (isOccupied !== undefined) {
    whereClause.push('is_occupied = ?');
    queryParams.push(isOccupied ? 1 : 0);
  }
  if (isSealed !== undefined) {
    whereClause.push('is_sealed = ?');
    queryParams.push(isSealed ? 1 : 0);
  }
  if (containerType) {
    whereClause.push('container_type = ?');
    queryParams.push(containerType);
  }

  let whereSql = '';
  if (whereClause.length > 0) {
    whereSql = ' WHERE ' + whereClause.join(' AND ');
  }

  const countQuery = `SELECT COUNT(*) as total FROM slots${whereSql}`;
  const total = db.prepare(countQuery).get(...queryParams).total;

  const offset = (page - 1) * pageSize;
  const listQuery = `
    SELECT * FROM slots${whereSql}
    ORDER BY zone ASC, bay ASC, row ASC, tier ASC
    LIMIT ? OFFSET ?
  `;
  queryParams.push(pageSize, offset);

  const list = db.prepare(listQuery).all(...queryParams);

  return { list, total, page, pageSize };
}

function sealZone(zone, reason) {
  const result = db.prepare(`
    UPDATE slots
    SET is_sealed = 1, updated_at = datetime('now', 'localtime')
    WHERE zone = ? AND is_occupied = 0
  `).run(zone);

  return { sealedCount: result.changes, zone, reason: reason || '未说明' };
}

function unsealZone(zone) {
  const result = db.prepare(`
    UPDATE slots
    SET is_sealed = 0, updated_at = datetime('now', 'localtime')
    WHERE zone = ?
  `).run(zone);

  return { unsealedCount: result.changes, zone };
}

function sealSlot(slotCode, reason) {
  const slot = getSlotInfo(slotCode);
  if (!slot) {
    throw new Error(`堆位 ${slotCode} 不存在`);
  }
  if (slot.is_occupied) {
    throw new Error(`堆位 ${slotCode} 已被占用，无法封位`);
  }

  db.prepare(`
    UPDATE slots
    SET is_sealed = 1, updated_at = datetime('now', 'localtime')
    WHERE slot_code = ?
  `).run(slotCode);

  return getSlotInfo(slotCode);
}

function unsealSlot(slotCode) {
  const result = db.prepare(`
    UPDATE slots
    SET is_sealed = 0, updated_at = datetime('now', 'localtime')
    WHERE slot_code = ?
  `).run(slotCode);

  if (result.changes === 0) {
    throw new Error(`堆位 ${slotCode} 不存在`);
  }

  return getSlotInfo(slotCode);
}

function getAvailableSlotCount(containerType, isDangerous) {
  const rules = getZoneAllocationRules(containerType, isDangerous);
  if (!rules || rules.length === 0) return 0;

  const compatibleTypes = getCompatibleSlotTypes(containerType);
  const placeholders = compatibleTypes.map(() => '?').join(',');

  const countStmt = db.prepare(`
    SELECT COUNT(*) as count
    FROM slots
    WHERE zone = ?
      AND container_type IN (${placeholders})
      AND is_occupied = 0
      AND is_sealed = 0
  `);

  let total = 0;
  const countedZones = new Set();
  for (const rule of rules) {
    if (countedZones.has(rule.zone)) continue;
    countedZones.add(rule.zone);

    if (!isZoneAllowedForContainer(rule.zone, isDangerous)) continue;

    const r = countStmt.get(rule.zone, ...compatibleTypes);
    total += r.count;
  }
  return total;
}

function getZoneConfigList(containerType, isDangerous) {
  let where = [];
  let params = [];
  if (containerType) {
    where.push('container_type = ?');
    params.push(containerType);
  }
  if (isDangerous !== undefined) {
    where.push('is_dangerous = ?');
    params.push(isDangerous ? 1 : 0);
  }
  let whereSql = where.length > 0 ? 'WHERE ' + where.join(' AND ') : '';
  return db.prepare(`
    SELECT * FROM zone_configs ${whereSql}
    ORDER BY container_type, is_dangerous, priority
  `).all(...params);
}

function addZoneConfig(config) {
  const { container_type, is_dangerous, zone, priority, slot_container_type, remark } = config;
  const dangerous = is_dangerous ? 1 : 0;

  if (!VALID_CONTAINER_TYPES.includes(container_type)) {
    throw new Error(`不支持的箱型: ${container_type}，支持的箱型: ${VALID_CONTAINER_TYPES.join('、')}`);
  }

  if (!ALL_ZONES.includes(zone)) {
    throw new Error(`堆区 ${zone} 不存在，有效堆区: A/B/C(普通区)、D/E(危险品区)`);
  }

  if (!isZoneAllowedForContainer(zone, dangerous)) {
    throw new Error(
      dangerous
        ? `危险品箱只能分配到危险品区(D/E)，不能配置到普通区 ${zone}`
        : `普通箱只能分配到普通区(A/B/C)，不能配置到危险品区 ${zone}`
    );
  }

  if (!getCompatibleSlotTypes(container_type).includes(slot_container_type)) {
    throw new Error(
      `堆位物理箱型 ${slot_container_type} 与集装箱箱型 ${container_type} 不兼容，` +
      `${container_type} 可使用的堆位箱型: ${getCompatibleSlotTypes(container_type).join('、')}`
    );
  }

  const slotCount = db.prepare(
    'SELECT COUNT(*) as count FROM slots WHERE zone = ? AND container_type = ?'
  ).get(zone, slot_container_type).count;

  if (slotCount === 0) {
    throw new Error(`${zone}区不存在 ${slot_container_type} 类型的堆位，无法配置该规则`);
  }

  const info = db.prepare(`
    INSERT INTO zone_configs (container_type, is_dangerous, zone, priority, slot_container_type, remark)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(container_type, dangerous, zone, priority, slot_container_type, remark || '');
  return info.lastInsertRowid;
}

function deleteZoneConfig(id) {
  return db.prepare('DELETE FROM zone_configs WHERE id = ?').run(id).changes > 0;
}

module.exports = {
  allocateSlot,
  claimSlotForArrival,
  occupySlot,
  releaseSlot,
  getSlotInfo,
  getYardOccupancy,
  getSlotList,
  sealZone,
  unsealZone,
  sealSlot,
  unsealSlot,
  getAvailableSlotCount,
  validateMoveTarget,
  getZoneAllocationRules,
  getZoneConfigList,
  addZoneConfig,
  deleteZoneConfig,
  isZoneAllowedForContainer,
  isDangerousZone,
  isSlotCompatible,
  getCompatibleSlotTypes,
  DANGEROUS_ZONES,
  NORMAL_ZONES,
};
