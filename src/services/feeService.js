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

function computeDaysInYard(arrivalTime, referenceTime) {
  const ref = referenceTime ? new Date(referenceTime) : new Date();
  const arrival = new Date(arrivalTime);
  const diffTime = Math.abs(ref - arrival);
  return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
}

function computeStorageFee(containerType, daysInYard) {
  const rate = STORAGE_FEE_RATES[containerType];
  if (!rate) {
    throw new Error(`未配置箱型 ${containerType} 的费率`);
  }

  let storageFee = 0;
  let normalDays = 0;
  let overtimeDays = 0;

  if (daysInYard > FREE_DAYS) {
    normalDays = Math.min(daysInYard - FREE_DAYS, NORMAL_RATE_DAYS);
    overtimeDays = Math.max(0, daysInYard - FREE_DAYS - NORMAL_RATE_DAYS);
    storageFee = normalDays * rate.normal + overtimeDays * rate.overtime;
  }

  return {
    daysInYard,
    freeDays: FREE_DAYS,
    normalDays,
    overtimeDays,
    normalRate: rate.normal,
    overtimeRate: rate.overtime,
    storageFee,
    inspectionFee: INSPECTION_FEE,
    totalFee: storageFee + INSPECTION_FEE,
  };
}

function calculateStorageFee(containerNo) {
  const container = getContainer(containerNo);
  if (!container) {
    throw new Error(`箱号 ${containerNo} 不存在`);
  }

  if (container.status === 'departed') {
    return { totalFee: container.total_fee, paidAmount: container.paid_amount };
  }

  const diffDays = computeDaysInYard(container.arrival_time);
  const fee = computeStorageFee(container.container_type, diffDays);

  db.prepare(`
    UPDATE containers 
    SET total_fee = ?, updated_at = datetime('now', 'localtime')
    WHERE container_no = ?
  `).run(fee.totalFee, containerNo);

  updateFeeStatus(containerNo);

  return {
    containerNo,
    totalDays: diffDays,
    freeDays: FREE_DAYS,
    normalDays: fee.normalDays,
    overtimeDays: fee.overtimeDays,
    storageFee: fee.storageFee,
    inspectionFee: INSPECTION_FEE,
    totalFee: fee.totalFee,
    paidAmount: container.paid_amount,
    unpaidAmount: fee.totalFee - container.paid_amount,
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

  const containers = db.prepare(`
    SELECT container_no, container_type, arrival_time, total_fee, paid_amount
    FROM containers
    WHERE status IN ('in_yard', 'locked')
      AND arrival_time BETWEEN ? AND ?
    ORDER BY container_type, container_no
  `).all(start + ' 00:00:00', end + ' 23:59:59');

  const statsMap = {};

  for (const c of containers) {
    const days = computeDaysInYard(c.arrival_time);
    const fee = computeStorageFee(c.container_type, days);

    if (!statsMap[c.container_type]) {
      statsMap[c.container_type] = {
        container_type: c.container_type,
        container_count: 0,
        total_days: 0,
        free_days_total: 0,
        normal_days_total: 0,
        overtime_days_total: 0,
        estimated_storage_fee: 0,
        total_inspection_fee: 0,
        total_fee: 0,
        total_paid: 0,
        total_unpaid: 0,
      };
    }

    const s = statsMap[c.container_type];
    s.container_count += 1;
    s.total_days += days;
    s.free_days_total += FREE_DAYS;
    s.normal_days_total += fee.normalDays;
    s.overtime_days_total += fee.overtimeDays;
    s.estimated_storage_fee += fee.storageFee;
    s.total_inspection_fee += fee.inspectionFee;
    s.total_fee += c.total_fee;
    s.total_paid += c.paid_amount;
    s.total_unpaid += c.total_fee - c.paid_amount;
  }

  return Object.values(statsMap).sort((a, b) => b.estimated_storage_fee - a.estimated_storage_fee);
}

function getOverdueContainers(page = 1, pageSize = 20) {
  const allContainers = db.prepare(`
    SELECT * FROM containers WHERE status IN ('in_yard', 'locked')
  `).all();

  const overdue = allContainers
    .map(c => {
      const days = computeDaysInYard(c.arrival_time);
      return { ...c, days_in_yard: days, unpaid_amount: c.total_fee - c.paid_amount };
    })
    .filter(c => c.days_in_yard > FREE_DAYS)
    .sort((a, b) => b.days_in_yard - a.days_in_yard);

  const total = overdue.length;
  const offset = (page - 1) * pageSize;
  const list = overdue.slice(offset, offset + pageSize);

  return { list, total, page, pageSize };
}

module.exports = {
  calculateStorageFee,
  payFee,
  getFeeRecords,
  getStorageFeeStats,
  getOverdueContainers,
  computeDaysInYard,
  computeStorageFee,
  FREE_DAYS,
  NORMAL_RATE_DAYS,
  STORAGE_FEE_RATES,
  INSPECTION_FEE,
};
