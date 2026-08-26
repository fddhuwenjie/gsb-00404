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

function getRate(containerType) {
  return STORAGE_FEE_RATES[containerType] || STORAGE_FEE_RATES['20GP'];
}

function computeDaysInYard(arrivalTime, now = new Date()) {
  const arrival = new Date(arrivalTime);
  const diffTime = Math.abs(now.getTime() - arrival.getTime());
  return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
}

function computeStorageFeeByDays(containerType, daysInYard) {
  const rate = getRate(containerType);
  let normalDays = 0;
  let overtimeDays = 0;
  let storageFee = 0;

  if (daysInYard > FREE_DAYS) {
    normalDays = Math.min(daysInYard - FREE_DAYS, NORMAL_RATE_DAYS);
    overtimeDays = Math.max(0, daysInYard - FREE_DAYS - NORMAL_RATE_DAYS);
    storageFee = normalDays * rate.normal + overtimeDays * rate.overtime;
  }

  return {
    totalDays: daysInYard,
    freeDays: FREE_DAYS,
    normalDays,
    overtimeDays,
    normalRate: rate.normal,
    overtimeRate: rate.overtime,
    storageFee,
  };
}

function computeStorageFeeForContainer(container, now = new Date()) {
  const days = computeDaysInYard(container.arrival_time, now);
  return computeStorageFeeByDays(container.container_type, days);
}

function calculateStorageFee(containerNo) {
  const container = getContainer(containerNo);
  if (!container) {
    throw new Error(`箱号 ${containerNo} 不存在`);
  }

  if (container.status === 'departed') {
    return { totalFee: container.total_fee, paidAmount: container.paid_amount };
  }

  const fee = computeStorageFeeForContainer(container);
  const totalFee = fee.storageFee + INSPECTION_FEE;

  db.prepare(`
    UPDATE containers
    SET total_fee = ?, updated_at = datetime('now', 'localtime')
    WHERE container_no = ?
  `).run(totalFee, containerNo);

  updateFeeStatus(containerNo);

  return {
    containerNo,
    totalDays: fee.totalDays,
    freeDays: fee.freeDays,
    normalDays: fee.normalDays,
    overtimeDays: fee.overtimeDays,
    normalRate: fee.normalRate,
    overtimeRate: fee.overtimeRate,
    storageFee: fee.storageFee,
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

  const rows = db.prepare(`
    SELECT container_no, container_type, arrival_time, total_fee, paid_amount
    FROM containers
    WHERE status IN ('in_yard', 'locked')
      AND arrival_time BETWEEN ? AND ?
  `).all(start + ' 00:00:00', end + ' 23:59:59');

  const now = new Date();
  const groups = new Map();

  for (const row of rows) {
    const fee = computeStorageFeeByDays(
      row.container_type,
      computeDaysInYard(row.arrival_time, now)
    );

    let group = groups.get(row.container_type);
    if (!group) {
      group = {
        container_type: row.container_type,
        container_count: 0,
        estimated_storage_fee: 0,
        normal_fee_days: 0,
        overtime_fee_days: 0,
        total_fee: 0,
        total_paid: 0,
        total_unpaid: 0,
      };
      groups.set(row.container_type, group);
    }

    group.container_count += 1;
    group.estimated_storage_fee += fee.storageFee;
    group.normal_fee_days += fee.normalDays;
    group.overtime_fee_days += fee.overtimeDays;
    group.total_fee += row.total_fee || 0;
    group.total_paid += row.paid_amount || 0;
    group.total_unpaid += (row.total_fee || 0) - (row.paid_amount || 0);
  }

  const round2 = (n) => Math.round(n * 100) / 100;

  return [...groups.values()]
    .map((group) => ({
      ...group,
      estimated_storage_fee: round2(group.estimated_storage_fee),
      total_fee: round2(group.total_fee),
      total_paid: round2(group.total_paid),
      total_unpaid: round2(group.total_unpaid),
    }))
    .sort((a, b) => b.estimated_storage_fee - a.estimated_storage_fee);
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
    SELECT *
    FROM containers
    WHERE status IN ('in_yard', 'locked')
      AND julianday('now') - julianday(arrival_time) > ?
    ORDER BY julianday('now') - julianday(arrival_time) DESC
    LIMIT ? OFFSET ?
  `;

  const list = db.prepare(listQuery).all(FREE_DAYS, pageSize, offset);

  const now = new Date();
  list.forEach((container) => {
    container.days_in_yard = computeDaysInYard(container.arrival_time, now);
    container.unpaid_amount = container.total_fee - container.paid_amount;
  });

  return { list, total, page, pageSize };
}

module.exports = {
  calculateStorageFee,
  payFee,
  getFeeRecords,
  getStorageFeeStats,
  getOverdueContainers,
  computeDaysInYard,
  computeStorageFeeByDays,
  computeStorageFeeForContainer,
  FREE_DAYS,
  NORMAL_RATE_DAYS,
  STORAGE_FEE_RATES,
  INSPECTION_FEE,
};
