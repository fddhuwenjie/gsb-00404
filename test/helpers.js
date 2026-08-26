const path = require('path');
const fs = require('fs');
const os = require('os');

const TEST_DB_PATH = path.join(os.tmpdir(), `yard-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);

process.env.DB_PATH = TEST_DB_PATH;

const { db, initDatabase } = require('../src/db');

initDatabase();

function resetDatabase() {
  db.exec(`
    DELETE FROM move_records;
    DELETE FROM fee_records;
    DELETE FROM inspection_records;
    DELETE FROM containers;
    DELETE FROM slots;
    DELETE FROM zone_configs;
    DELETE FROM export_files;
    DELETE FROM sqlite_sequence;
  `);
  initDatabase();
}

function cleanup() {
  db.close();
  try {
    fs.unlinkSync(TEST_DB_PATH);
    fs.unlinkSync(TEST_DB_PATH + '-wal');
    fs.unlinkSync(TEST_DB_PATH + '-shm');
  } catch (e) {}
}

function formatLocalTime(date) {
  const y = date.getFullYear();
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  return `${y}-${mo}-${d} ${h}:${mi}:${s}`;
}

function setArrivalTime(containerNo, daysAgo) {
  const arrival = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000 + 60 * 60 * 1000);
  const arrivalStr = formatLocalTime(arrival);
  db.prepare(`
    UPDATE containers SET arrival_time = ? WHERE container_no = ?
  `).run(arrivalStr, containerNo);
}

function sealAllSlotsInZone(zone) {
  db.prepare(`
    UPDATE slots SET is_sealed = 1 WHERE zone = ?
  `).run(zone);
}

function occupyAllSlotsInZone(zone, containerType) {
  const slots = db.prepare(`
    SELECT slot_code FROM slots WHERE zone = ? AND is_occupied = 0 AND is_sealed = 0
  `).all(zone);
  let idx = 1;
  for (const s of slots) {
    const fakeContainerNo = `FILL-${zone}-${String(idx).padStart(4, '0')}`;
    db.prepare(`
      INSERT OR IGNORE INTO containers
        (container_no, container_type, is_dangerous, status, current_slot, arrival_time, fee_status, inspection_status)
      VALUES (?, ?, ?, 'in_yard', ?, datetime('now', 'localtime'), 'unpaid', 'pending')
    `).run(fakeContainerNo, containerType || '20GP', zone === 'D' || zone === 'E' ? 1 : 0, s.slot_code);
    db.prepare(`
      UPDATE slots SET is_occupied = 1, container_no = ? WHERE slot_code = ?
    `).run(fakeContainerNo, s.slot_code);
    idx++;
  }
}

module.exports = {
  db,
  resetDatabase,
  cleanup,
  setArrivalTime,
  sealAllSlotsInZone,
  occupyAllSlotsInZone,
};
