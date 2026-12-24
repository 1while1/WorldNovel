// SQLite 数据层：基于 Node.js 内置 node:sqlite（DatabaseSync + WAL，免编译），提供同步查询、事务与版本化迁移。
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const DEFAULT_DATA_DIR = path.join(__dirname, '..', 'data');
const DEFAULT_DB_FILE = path.join(DEFAULT_DATA_DIR, 'novel.db');

let db = null;
let dbFile = DEFAULT_DB_FILE;
let saveTimer = null;
let retryTimer = null;
let transactionDepth = 0;
let dirty = false;
let saveRetry = 0;
let connectionGeneration = 0;

// 定时落盘失败时的退避重试上限与间隔（超限后不再自动重试，改由下一次写操作触发）
const SAVE_RETRY_MAX = 5;
const SAVE_RETRY_DELAY_MS = 5000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS books (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  intro TEXT DEFAULT '',
  system_prompt TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS chapters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  content TEXT DEFAULT '',
  summary TEXT DEFAULT '',
  sort_order INTEGER DEFAULT 0,
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS world_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  content TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS characters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT DEFAULT '',
  appearance TEXT DEFAULT '',
  personality TEXT DEFAULT '',
  background TEXT DEFAULT '',
  note TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS volumes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  intro TEXT DEFAULT '',
  outline TEXT DEFAULT '',
  summary TEXT DEFAULT '',
  sort_order INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS story_state (
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  content TEXT DEFAULT '',
  updated_at TEXT DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (book_id, kind)
);
CREATE TABLE IF NOT EXISTS polish_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  scope TEXT DEFAULT 'chapter',
  original TEXT DEFAULT '',
  polished TEXT DEFAULT '',
  requirement TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_polish_history ON polish_history(chapter_id);
CREATE TABLE IF NOT EXISTS embeddings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER NOT NULL,
  chunk_idx INTEGER DEFAULT 0,
  text TEXT DEFAULT '',
  vector BLOB,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_embeddings_chapter ON embeddings(chapter_id);
CREATE INDEX IF NOT EXISTS idx_embeddings_book ON embeddings(book_id);
CREATE TABLE IF NOT EXISTS chapter_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  title TEXT DEFAULT '',
  content TEXT DEFAULT '',
  reason TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_chapter_versions ON chapter_versions(chapter_id);
`;

const COLUMN_MIGRATIONS = [
  ['books', 'mode', "TEXT DEFAULT 'collab'"],
  ['books', 'master_outline', "TEXT DEFAULT ''"],
  ['chapters', 'volume_id', 'INTEGER'],
  ['chapters', 'beat', "TEXT DEFAULT ''"],
  ['chapters', 'drift_status', "TEXT DEFAULT ''"],
  ['chapters', 'drift_note', "TEXT DEFAULT ''"],
  ['messages', 'reasoning', "TEXT DEFAULT ''"],
  ['chapters', 'locked', 'INTEGER DEFAULT 0'],
  ['chapters', 'locked_at', 'TEXT'],
  ['messages', 'compressed', 'INTEGER DEFAULT 0'],
];

function assertOpen() {
  if (!db) throw new Error('数据库尚未初始化');
}

function normalizeParam(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1n : 0n;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  return value;
}

function invokeStatement(sql, params, method) {
  assertOpen();
  const stmt = db.prepare(sql);
  if (params === undefined) {
    return stmt[method]();
  }
  if (Array.isArray(params)) {
    if (params.length === 0) return stmt[method]();
    return stmt[method](...params.map(normalizeParam));
  }
  if (typeof params === 'object' && params !== null && !ArrayBuffer.isView(params)) {
    const normalized = {};
    for (const [key, val] of Object.entries(params)) {
      normalized[key] = normalizeParam(val);
    }
    return stmt[method](normalized);
  }
  return stmt[method](normalizeParam(params));
}

function toPlainRow(row) {
  return row ? Object.assign({}, row) : null;
}

function all(sql, params = []) {
  return invokeStatement(sql, params, 'all').map(toPlainRow);
}

function get(sql, params = []) {
  return toPlainRow(invokeStatement(sql, params, 'get'));
}

function markDirty() {
  dirty = true;
  if (transactionDepth === 0) scheduleSave();
}

function run(sql, params = []) {
  const res = invokeStatement(sql, params, 'run');
  const lastInsertRowid = Number(res.lastInsertRowid || 0);
  const changes = Number(res.changes || 0);
  markDirty();
  return { lastInsertRowid, changes };
}

function exec(sql) {
  assertOpen();
  db.exec(sql);
  markDirty();
}

function save() {
  if (!db) return false;
  dirty = false;
  lastSaveAt = new Date().toISOString();
  lastSaveError = null;
  // WAL 模式下每次提交已直接增量写入磁盘，清理遗留 debounce/重试计时器即可。
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  clearRetryTimer();
  return true;
}

// 重试耗尽后的低频自愈间隔：磁盘满/文件被占用类故障恢复后，
// 无需等“下一次写操作”即可重新落盘（A3：避免耗尽后静默停摆、一切照常 200）
const SAVE_EXHAUSTED_RETRY_MS = 30 * 1000;
let lastSaveError = null;
let lastSaveAt = null;

function clearRetryTimer() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

// 单一重试调度：saveNow 与定时落盘共用一个受追踪的重试计时器（S1-01/C01——
// 此前 saveNow 失败分支只置 dirty 返回 false，没有任何后续落盘安排）。
// 耗尽上限后退化为低频自愈，不叠加多个并行定时器。
function scheduleSaveRetry() {
  if (retryTimer || saveTimer) return;
  const delay = saveRetry < SAVE_RETRY_MAX ? SAVE_RETRY_DELAY_MS : SAVE_EXHAUSTED_RETRY_MS;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (db && dirty && !saveTimer && transactionDepth === 0) scheduleSave();
  }, delay);
}

function scheduleSave() {
  if (transactionDepth > 0 || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (!dirty) return;
    try {
      module.exports.save();
      saveRetry = 0;
    } catch (err) {
      // 定时器回调里抛错会成为 uncaughtException 直接崩掉整个服务。
      // 兜住并保留 dirty，退避后重试，让磁盘满/文件被占用这类瞬时故障可自愈。
      dirty = true;
      saveRetry += 1;
      lastSaveError = err && err.message ? err.message : String(err);
      console.error(`[db] 定时落盘失败(第 ${saveRetry}/${SAVE_RETRY_MAX} 次):`, lastSaveError);
      scheduleSaveRetry();
    }
  }, 1000);
}

// 关键写路径同步落盘（A2）：绕过 1s debounce 立即写盘，关闭“API 已返回 200 但 1 秒内
// 断电/强杀即丢该笔修改”的窗口。落盘失败不抛错（内存写入已成功），保留 dirty 并安排
// 有上限的退避重试（S1-01/C01），与 /api/health 一起暴露，返回值表示是否已真正持久化。
function saveNow() {
  if (!db) return false;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    module.exports.save();
    saveRetry = 0;
    return true;
  } catch (err) {
    dirty = true;
    saveRetry += 1;
    lastSaveError = err && err.message ? err.message : String(err);
    console.error(`[db] 同步落盘失败(第 ${saveRetry}/${SAVE_RETRY_MAX} 次，已安排自动重试):`, lastSaveError);
    scheduleSaveRetry();
    return false;
  }
}

let savepointSeq = 0;

function sanitizeSavepointName(name) {
  savepointSeq += 1;
  const raw = typeof name === 'string' ? name.trim().replace(/[^A-Za-z0-9_]/g, '_') : '';
  const base = raw && /^[A-Za-z_]/.test(raw) ? raw : `sp_${raw || 'nested'}`;
  return `${base}_${savepointSeq}`;
}

function savepoint(nameOrWork, maybeWork) {
  assertOpen();
  let rawName = 'sp';
  let work = nameOrWork;
  if (typeof nameOrWork === 'string') {
    rawName = nameOrWork;
    work = maybeWork;
  }
  if (typeof work !== 'function') throw new TypeError('savepoint 需要函数');
  if (work.constructor && work.constructor.name === 'AsyncFunction') {
    throw new Error('数据库 savepoint 回调必须是同步函数');
  }
  const spName = sanitizeSavepointName(rawName);
  const dirtyBefore = dirty;
  const isOutermost = transactionDepth === 0;
  if (isOutermost && saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  db.exec(`SAVEPOINT ${spName}`);
  transactionDepth += 1;
  try {
    const result = work();
    if (result && typeof result.then === 'function') {
      throw new Error('数据库 savepoint 回调必须是同步函数');
    }
    db.exec(`RELEASE SAVEPOINT ${spName}`);
    transactionDepth -= 1;
    if (transactionDepth === 0) markDirty();
    return result;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
      db.exec(`RELEASE SAVEPOINT ${spName}`);
    } catch (_) { /* 保留原始错误 */ }
    transactionDepth = Math.max(0, transactionDepth - 1);
    if (isOutermost) {
      dirty = dirtyBefore;
      if (dirty) scheduleSave();
    }
    throw err;
  }
}

function transaction(work, options = null) {
  assertOpen();
  if (typeof work !== 'function') throw new TypeError('transaction 需要函数');
  if (work.constructor && work.constructor.name === 'AsyncFunction') {
    throw new Error('数据库事务回调必须是同步函数');
  }
  if (transactionDepth !== 0) {
    if (options && (options.savepoint === true || options.allowNested === true)) {
      return savepoint(options.name || 'tx_nested', work);
    }
    throw new Error('不支持嵌套数据库事务');
  }
  const dirtyBefore = dirty;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  db.exec('BEGIN IMMEDIATE');
  transactionDepth = 1;
  try {
    const result = work();
    if (result && typeof result.then === 'function') {
      throw new Error('数据库事务回调必须是同步函数');
    }
    db.exec('COMMIT');
    transactionDepth = 0;
    markDirty();
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) { /* 保留原始错误 */ }
    transactionDepth = 0;
    dirty = dirtyBefore;
    if (dirty) scheduleSave();
    throw err;
  }
}

function migrateLegacyColumns() {
  // 返回是否真的改动了结构/数据，供 init 决定要不要落盘（幂等 no-op 不该触发全量重写）
  let changed = false;
  for (const [table, column, def] of COLUMN_MIGRATIONS) {
    const cols = all(`PRAGMA table_info(${table})`).map(c => c.name);
    if (!cols.includes(column)) { run(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`); changed = true; }
  }

  const books = all('SELECT id FROM books');
  for (const book of books) {
    let volume = get('SELECT id FROM volumes WHERE book_id = ? ORDER BY sort_order, id LIMIT 1', [book.id]);
    if (!volume) {
      run('INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 1)', [book.id, '第一卷']);
      volume = get('SELECT id FROM volumes WHERE book_id = ? ORDER BY sort_order, id LIMIT 1', [book.id]);
      changed = true;
    }
    const r = run('UPDATE chapters SET volume_id = ? WHERE book_id = ? AND volume_id IS NULL', [volume.id, book.id]);
    if (r.changes > 0) changed = true;
  }
  return changed;
}

let lockFd = null;
let lockPath = null;

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

// 单实例锁：sql.js 是全库内存态 + 整文件覆盖写，两个进程同开一个库时后落盘者会
// 整库抹掉先写方（脑裂且双方均无告警）。启动时对库文件加排他锁，第二实例拒绝启动。
// 锁文件内写持有者 PID；若持有者已死（上次崩溃残留）则接管，避免死锁文件永久挡路。
function acquireLock(file) {
  const target = file + '.lock';
  if (fs.existsSync(target)) {
    let holder = NaN;
    try { holder = parseInt(fs.readFileSync(target, 'utf8'), 10); } catch (_) { /* 读不出视为 stale */ }
    if (isProcessAlive(holder)) {
      const err = new Error(`数据库已被进程 ${holder} 占用（${target}）。sql.js 双开会整库互相覆盖，本实例拒绝启动；若确认对方已退出，删除该锁文件后重试。`);
      err.code = 'DB_LOCKED';
      throw err;
    }
    try { fs.unlinkSync(target); } catch (_) { /* 竞争下继续走 wx 创建 */ }
  }
  lockFd = fs.openSync(target, 'wx');
  fs.writeSync(lockFd, String(process.pid));
  lockPath = target;
}

function releaseLock() {
  if (lockFd !== null) { try { fs.closeSync(lockFd); } catch (_) { /* 忽略 */ } lockFd = null; }
  if (lockPath) { try { fs.unlinkSync(lockPath); } catch (_) { /* 忽略 */ } lockPath = null; }
}

async function init(options = {}) {
  if (db) close();
  dbFile = path.resolve(options.filePath || process.env.NOVEL_DB_FILE || DEFAULT_DB_FILE);
  const fileExisted = fs.existsSync(dbFile);
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  acquireLock(dbFile);
  try {
    db = new DatabaseSync(dbFile);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(SCHEMA);
    // SCHEMA 全是 CREATE ... IF NOT EXISTS：对已存在的库是幂等 no-op，不该仅因跑了它就触发 checkpoint。
    dirty = false;
    saveRetry = 0;
    lastSaveError = null;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    clearRetryTimer();
    const structChanged = migrateLegacyColumns();

    let migrated = false;
    if (options.migrateVersions !== false) {
      const migrations = require('./migrations');
      const r = migrations.applyPending(module.exports, { filePath: dbFile, fileExisted });
      migrated = Boolean(r && r.backupPath); // backupPath 非空 = 确实执行了 pending 迁移
    }
    // 只有「新库」或「确实发生了结构/数据迁移」才执行一次 checkpoint；否则库已就绪。
    if (!fileExisted || structChanged || migrated) save();
    connectionGeneration += 1;
    return module.exports;
  } catch (err) {
    close({ save: false });
    releaseLock();
    throw err;
  }
}

function close(options = {}) {
  if (!db) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  clearRetryTimer();
  if (options.save !== false) {
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      lastSaveAt = new Date().toISOString();
      lastSaveError = null;
    } catch (_) { /* 关闭路径不覆盖原错误 */ }
  }
  db.close();
  db = null;
  connectionGeneration += 1;
  transactionDepth = 0;
  dirty = false;
  releaseLock();
}

function getConnectionGeneration() {
  return connectionGeneration;
}

function getFilePath() {
  return dbFile;
}

// 对外脱敏：fs 报错原文可能携带本机绝对路径（如 ENOSPC ... '临时目录/novel.db.tmp'），
// 健康接口/HTTP 响应不得回传原始路径，只保留错误类别描述
function sanitizeSaveError(message) {
  return String(message || '')
    .replace(/[A-Za-z]:\\[^'"\s]*/g, '[路径已隐藏]')
    .replace(/\/[^'"\s]{2,}/g, '[路径已隐藏]');
}

// 持久化健康度：供 /api/health 暴露，前端可在“有未落盘改动/重试耗尽”时挂横幅警示
function getPersistenceStatus() {
  return {
    dirty,
    saveRetry,
    exhausted: saveRetry >= SAVE_RETRY_MAX,
    pending: saveTimer !== null,
    retryScheduled: retryTimer !== null,
    lastSaveAt,
    lastSaveError: sanitizeSaveError(lastSaveError),
  };
}

// 优雅关闭：将 WAL 页完整截断回主库并释放连接与单实例锁。
function flushOnExit() {
  if (db) {
    try { close(); } catch (_) { /* 退出不覆盖原错误 */ }
  }
  releaseLock();
}
process.on('exit', flushOnExit);
// SIGINT（Ctrl+C）与 SIGTERM（kill/容器停止/PM2）都要落盘；此前只有 SIGINT，SIGTERM 会丢最后一秒的改动。
function gracefulShutdown() {
  flushOnExit();
  process.exit(0);
}
process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

function inTransaction() {
  return transactionDepth > 0;
}

module.exports = { init, close, all, get, run, exec, transaction, savepoint, inTransaction, save, saveNow, getFilePath, getConnectionGeneration, getPersistenceStatus };
