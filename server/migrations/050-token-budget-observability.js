const version = 'token_budget_observability_v1';
const checksum = 'sha256:token-budget-observability-v1-20261224-01';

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
  addColumnIfMissing(db, 'model_info', 'max_output_tokens', 'INTEGER');
  addColumnIfMissing(db, 'llm_calls', 'truncated', 'INTEGER DEFAULT 0');
  addColumnIfMissing(db, 'llm_calls', 'error_code', "TEXT DEFAULT ''");
}

module.exports = { version, checksum, up };
