const version = 'simulation_offscreen_enabled_v1';
const checksum = 'sha256:simulation-offscreen-enabled-v1-20261224-01';

function hasTable(db, name) {
  return Boolean(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]));
}

function hasColumn(db, table, column) {
  if (!hasTable(db, table)) return false;
  return db.all(`PRAGMA table_info(${table})`).some(col => col.name === column);
}

function addColumnIfMissing(db, table, column, ddl) {
  if (!hasTable(db, table) || hasColumn(db, table, column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

function up(db) {
  // Nullable INTEGER so legacy pre-051 rows remain NULL (hydrated as true)
  // while new rows persist explicit 0 (false) or 1 (true).
  addColumnIfMissing(db, 'simulation_sessions', 'offscreen_enabled', 'INTEGER');
}

module.exports = { version, checksum, up };
