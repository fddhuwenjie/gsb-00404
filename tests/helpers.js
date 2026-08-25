// 回归测试公共辅助：为每个测试文件提供隔离的临时 SQLite 数据库，
// 保持现有 better-sqlite3 + 原生 SQL 结构，不引入任何 ORM。
const fs = require('fs');
const path = require('path');
const os = require('os');

// 在加载 db.js 之前必须先设置 YARD_DB_PATH，使服务连接到临时库而非 data/yard.db。
function useTempDb() {
  const dbFile = path.join(
    os.tmpdir(),
    `yard_test_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}.db`
  );
  process.env.YARD_DB_PATH = dbFile;
  return dbFile;
}

// 清理临时库及其 WAL/SHM 附属文件。
function cleanupTempDb(dbFile) {
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbFile + suffix); } catch (e) { /* ignore */ }
  }
}

// 返回若干天前的本地时间字符串，格式与 datetime('now','localtime') 一致。
// 由于在场天数按 Math.ceil 向上取整，这里刻意把时间落在“天桶”正中（少算 12 小时），
// 使 calcDaysInYard 稳定地返回 `days`，不受测试执行耗时的毫秒抖动影响。
function daysAgo(days) {
  const ms = Date.now() - (days * 24 - 12) * 60 * 60 * 1000;
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

module.exports = { useTempDb, cleanupTempDb, daysAgo };
