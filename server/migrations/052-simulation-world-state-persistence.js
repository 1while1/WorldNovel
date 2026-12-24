const version = 'simulation_world_state_persistence_v1';
const checksum = 'sha256:simulation-world-state-persistence-v1-20261224-01';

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
  // Nullable columns so legacy pre-052 rows remain NULL (hydrated via deterministic fallbacks)
  // while new/resumed sessions persist explicit world-state configuration.
  addColumnIfMissing(db, 'simulation_sessions', 'start_world_day', 'INTEGER');
  addColumnIfMissing(db, 'simulation_sessions', 'days_per_turn', 'REAL');
  addColumnIfMissing(db, 'simulation_sessions', 'protagonist_id', 'INTEGER');
  addColumnIfMissing(db, 'simulation_sessions', 'protagonist_location_id', 'INTEGER');
  addColumnIfMissing(db, 'simulation_sessions', 'present_character_ids_json', 'TEXT');
}

module.exports = { version, checksum, up };
