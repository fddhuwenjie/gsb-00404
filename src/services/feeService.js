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
const INSPECTION_FEE = 200;
// 免费期后按普通费率计费的最大天数，超过则进入超期费率
const NORMAL_DAYS_CAP = 4;

// 统一的在场天数口径：向上取整（不足一天按一天计）。
// 费用统计与单箱费用计算都必须使用此函数，避免出现分数天数导致的口径差异。
function calcDaysInYard(arrivalTime, now = new Date()) {
  const diffTime = Math.abs(now - new Date(arrivalTime));
  return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
}

// 统一的堆存费计算口径：免费天数、普通费率(封顶 NORMAL_DAYS_CAP 天)、超期费率。
// calculateStorageFee 与 getStorageFeeStats 共用此函数，保证两处口径完全一致。
function calcStorageFeeByDays(containerType, diffDays) {
  const rate = STORAGE_FEE_RATES[containerType];
  if (!rate || diffDays <= FREE_DAYS) {
    return 0;
  }
  const billableDays = diffDays - FREE_DAYS;
  const normalDays = Math.min(billableDays, NORMAL_DAYS_CAP);
  const overtimeDays = Math.max(0, billableDays - NORMAL_DAYS_CAP);
  return normalDays * rate.normal + overtimeDays * rate.overtime;
}

function calculateStorageFee(containerNo) {
  const container = getContainer(containerNo);
  if (!container) {
    throw new Error(`箱号 ${containerNo} 不存在`);
  }

  if (container.status === 'departed') {
    return { totalFee: container.total_fee, paidAmount: container.paid_amount };
  }

  const diffDays = calcDaysInYard(container.arrival_time);
  const storageFee = calcStorageFeeByDays(container.container_type, diffDays);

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

  // 拉取在场集装箱明细，堆存费用在 JS 中按与 calculateStorageFee 完全一致的口径计算，
  // 避免此前 SQL 使用分数天数、缺少免费天数以外的普通费率封顶与超期费率而造成的口径分歧。
  const rows = db.prepare(`
    SELECT container_no, container_type, arrival_time, total_fee, paid_amount
    FROM containers
    WHERE status IN ('in_yard', 'locked')
      AND arrival_time BETWEEN ? AND ?
  `).all(start + ' 00:00:00', end + ' 23:59:59');

  const now = new Date();
  const grouped = new Map();

  for (const row of rows) {
    const diffDays = calcDaysInYard(row.arrival_time, now);
    const estimated = calcStorageFeeByDays(row.container_type, diffDays);

    if (!grouped.has(row.container_type)) {
      grouped.set(row.container_type, {
        container_type: row.container_type,
        container_count: 0,
        estimated_storage_fee: 0,
        total_fee: 0,
        total_paid: 0,
        total_unpaid: 0,
      });
    }
    const g = grouped.get(row.container_type);
    g.container_count += 1;
    g.estimated_storage_fee += estimated;
    g.total_fee += row.total_fee;
    g.total_paid += row.paid_amount;
    g.total_unpaid += row.total_fee - row.paid_amount;
  }

  return Array.from(grouped.values()).sort((a, b) => b.total_fee - a.total_fee);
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
  calcDaysInYard,
  calcStorageFeeByDays,
  FREE_DAYS,
  NORMAL_DAYS_CAP,
  STORAGE_FEE_RATES,
  INSPECTION_FEE,
};
