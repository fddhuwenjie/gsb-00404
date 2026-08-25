const { db } = require('../db');

function getContainer(containerNo) {
  return db.prepare('SELECT * FROM containers WHERE container_no = ?').get(containerNo);
}

const STORAGE_FEE_RATES = {
  '20GP': { normal: 50, overtime: 100 },
  '40GP': { normal: 80, overtime: 150 },
  '40HQ': { normal: 100, overtime: 180 },
};

const FREE_DAYS = 3;
const NORMAL_RATE_DAYS = 4;
const INSPECTION_FEE = 200;

// 统一的堆存费口径：免费天数、普通费率档、超期费率档、天数向上取整
// 单箱费用计算与费用统计必须共用此函数，禁止各自实现
function computeStorageFeeBreakdown(containerType, arrivalTime, now = new Date()) {
  const arrival = new Date(arrivalTime);
  const diffDays = Math.ceil(Math.abs(now - arrival) / (1000 * 60 * 60 * 24));
  const rate = STORAGE_FEE_RATES[containerType];

  let normalDays = 0;
  let overtimeDays = 0;
  let storageFee = 0;

  if (rate && diffDays > FREE_DAYS) {
    normalDays = Math.min(diffDays - FREE_DAYS, NORMAL_RATE_DAYS);
    overtimeDays = Math.max(0, diffDays - FREE_DAYS - NORMAL_RATE_DAYS);
    storageFee = normalDays * rate.normal + overtimeDays * rate.overtime;
  }

  return { totalDays: diffDays, freeDays: FREE_DAYS, normalDays, overtimeDays, storageFee };
}

function calculateStorageFee(containerNo) {
  const container = getContainer(containerNo);
  if (!container) {
    throw new Error(`箱号 ${containerNo} 不存在`);
  }

  if (container.status === 'departed') {
    return { totalFee: container.total_fee, paidAmount: container.paid_amount };
  }

  const breakdown = computeStorageFeeBreakdown(container.container_type, container.arrival_time);
  const { totalDays: diffDays, storageFee } = breakdown;

  const totalFee = storageFee + INSPECTION_FEE;

  db.prepare(`
    UPDATE containers 
    SET total_fee = ?, updated_at = datetime('now', 'localtime')
    WHERE container_no = ?
  `).run(totalFee, containerNo);

  updateFeeStatus(containerNo);

  return {
    containerNo,
    totalDays: diffDays,
    freeDays: FREE_DAYS,
    storageFee,
    inspectionFee: INSPECTION_FEE,
    totalFee,
    paidAmount: container.paid_amount,
    unpaidAmount: totalFee - container.paid_amount,
  };
}

function updateFeeStatus(containerNo) {
  const container = getContainer(containerNo);
  let feeStatus = 'unpaid';

  if (container.paid_amount >= container.total_fee && container.total_fee > 0) {
    feeStatus = 'paid';
  } else if (container.paid_amount > 0) {
    feeStatus = 'partially_paid';
  }

  db.prepare(`
    UPDATE containers SET fee_status = ? WHERE container_no = ?
  `).run(feeStatus, containerNo);

  return feeStatus;
}

function payFee(containerNo, amount, paymentMethod, operator) {
  const container = getContainer(containerNo);
  if (!container) {
    throw new Error(`箱号 ${containerNo} 不存在`);
  }

  if (container.status === 'departed') {
    throw new Error(`箱号 ${containerNo} 已出场，无法缴费`);
  }

  if (amount <= 0) {
    throw new Error('缴费金额必须大于0');
  }

  calculateStorageFee(containerNo);
  const updatedContainer = getContainer(containerNo);

  const unpaidAmount = updatedContainer.total_fee - updatedContainer.paid_amount;
  if (amount > unpaidAmount + 0.01) {
    throw new Error(`缴费金额 ${amount} 超过未缴金额 ${unpaidAmount.toFixed(2)} 元`);
  }

  const transaction = db.transaction(() => {
    const newPaidAmount = updatedContainer.paid_amount + amount;

    db.prepare(`
      UPDATE containers 
      SET paid_amount = ?, updated_at = datetime('now', 'localtime')
      WHERE container_no = ?
    `).run(newPaidAmount, containerNo);

    db.prepare(`
      INSERT INTO fee_records 
        (container_no, fee_type, amount, payment_time, payment_method)
      VALUES (?, 'storage_fee', ?, datetime('now', 'localtime'), ?)
    `).run(containerNo, amount, paymentMethod || 'cash');

    updateFeeStatus(containerNo);
  });

  transaction();

  const finalContainer = getContainer(containerNo);

  return {
    containerNo,
    paidAmount: amount,
    totalPaid: finalContainer.paid_amount,
    totalFee: finalContainer.total_fee,
    feeStatus: finalContainer.fee_status,
    remainingUnpaid: (finalContainer.total_fee - finalContainer.paid_amount).toFixed(2),
  };
}

function getFeeRecords(containerNo, page = 1, pageSize = 20) {
  let whereClause = '';
  let queryParams = [];

  if (containerNo) {
    whereClause = 'WHERE container_no = ?';
    queryParams.push(containerNo);
  }

  const countQuery = `SELECT COUNT(*) as total FROM fee_records ${whereClause}`;
  const total = db.prepare(countQuery).get(...queryParams).total;

  const offset = (page - 1) * pageSize;
  const listQuery = `
    SELECT * FROM fee_records ${whereClause}
    ORDER BY created_at DESC
    LIMIT ? OFFSET ?
  `;
  queryParams.push(pageSize, offset);

  const list = db.prepare(listQuery).all(...queryParams);

  return { list, total, page, pageSize };
}

function getStorageFeeStats(startDate, endDate) {
  const start = startDate || new Date(new Date().setDate(1)).toISOString().split('T')[0];
  const end = endDate || new Date().toISOString().split('T')[0];

  // 与单箱费用计算保持同一口径：逐箱调用 computeStorageFeeBreakdown 汇总，
  // 免费天数、普通费率档、超期费率档完全一致
  const containers = db.prepare(`
    SELECT container_no, container_type, arrival_time, total_fee, paid_amount
    FROM containers
    WHERE status IN ('in_yard', 'locked')
      AND arrival_time BETWEEN ? AND ?
  `).all(start + ' 00:00:00', end + ' 23:59:59');

  const statsByType = new Map();
  for (const c of containers) {
    const { storageFee } = computeStorageFeeBreakdown(c.container_type, c.arrival_time);
    let agg = statsByType.get(c.container_type);
    if (!agg) {
      agg = {
        container_type: c.container_type,
        container_count: 0,
        estimated_storage_fee: 0,
        total_fee: 0,
        total_paid: 0,
        total_unpaid: 0,
      };
      statsByType.set(c.container_type, agg);
    }
    agg.container_count += 1;
    agg.estimated_storage_fee += storageFee;
    agg.total_fee += c.total_fee;
    agg.total_paid += c.paid_amount;
    agg.total_unpaid += c.total_fee - c.paid_amount;
  }

  return [...statsByType.values()].sort((a, b) => b.total_fee - a.total_fee);
}

function getOverdueContainers(page = 1, pageSize = 20) {
  const countQuery = `
    SELECT COUNT(*) as total 
    FROM containers 
    WHERE status IN ('in_yard', 'locked')
      AND julianday('now') - julianday(arrival_time) > ?
  `;
  const total = db.prepare(countQuery).get(FREE_DAYS).total;

  const offset = (page - 1) * pageSize;
  const listQuery = `
    SELECT 
      c.*,
      CAST(julianday('now') - julianday(c.arrival_time) AS INTEGER) as days_in_yard,
      (c.total_fee - c.paid_amount) as unpaid_amount
    FROM containers c
    WHERE status IN ('in_yard', 'locked')
      AND julianday('now') - julianday(c.arrival_time) > ?
    ORDER BY days_in_yard DESC
    LIMIT ? OFFSET ?
  `;

  const list = db.prepare(listQuery).all(FREE_DAYS, pageSize, offset);

  return { list, total, page, pageSize };
}

module.exports = {
  calculateStorageFee,
  payFee,
  getFeeRecords,
  getStorageFeeStats,
  getOverdueContainers,
  computeStorageFeeBreakdown,
  FREE_DAYS,
  NORMAL_RATE_DAYS,
  STORAGE_FEE_RATES,
  INSPECTION_FEE,
};
