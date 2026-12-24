const version = 'simulation_bdi_beats_renders_v1';
const checksum = 'sha256:simulation-bdi-beats-renders-v1-20261224-01';

function hasTable(db, name) {
  return Boolean(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]));
}

function hasColumn(db, table, column) {
  return db.all(`PRAGMA table_info(${table})`).some(col => col.name === column);
}

function addColumnIfMissing(db, table, column, ddl) {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

function up(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS simulation_character_states (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sim_id TEXT NOT NULL REFERENCES simulation_sessions(id) ON DELETE CASCADE,
      character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      turn INTEGER NOT NULL,
      beliefs_json TEXT NOT NULL DEFAULT '[]',
      desires_json TEXT NOT NULL DEFAULT '[]',
      intentions_json TEXT NOT NULL DEFAULT '[]',
      emotional_state TEXT NOT NULL DEFAULT '',
      inner_monologue TEXT NOT NULL DEFAULT '',
      public_action TEXT NOT NULL DEFAULT '',
      disclosure_meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE(sim_id, character_id, turn)
    );

    CREATE INDEX IF NOT EXISTS idx_sim_char_states_lookup
      ON simulation_character_states(sim_id, character_id, turn);

    CREATE TABLE IF NOT EXISTS simulation_renders (
      id TEXT PRIMARY KEY,
      sim_id TEXT NOT NULL REFERENCES simulation_sessions(id) ON DELETE CASCADE,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      pov_character_id INTEGER NULL REFERENCES characters(id) ON DELETE SET NULL,
      turn_start INTEGER NOT NULL DEFAULT 1,
      turn_end INTEGER NOT NULL DEFAULT 1,
      style_packs_json TEXT NOT NULL DEFAULT '[]',
      rendered_prose TEXT NOT NULL DEFAULT '',
      scene_metadata_json TEXT NOT NULL DEFAULT '{}',
      model_name TEXT NULL,
      export_target_json TEXT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sim_renders_sim
      ON simulation_renders(sim_id, created_at DESC);
  `);

  if (hasTable(db, 'simulation_sessions')) {
    addColumnIfMissing(db, 'simulation_sessions', 'scene_id', 'INTEGER NULL');
    addColumnIfMissing(db, 'simulation_sessions', 'beat_sheet_json', "TEXT NOT NULL DEFAULT '[]'");
    addColumnIfMissing(db, 'simulation_sessions', 'beat_state_json', "TEXT NOT NULL DEFAULT '{}'");
    addColumnIfMissing(db, 'simulation_sessions', 'steering_queue_json', "TEXT NOT NULL DEFAULT '[]'");
  }
}

module.exports = { version, checksum, up };
