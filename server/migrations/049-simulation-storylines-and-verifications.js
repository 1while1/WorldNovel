const version = 'simulation_storylines_and_verifications_v1';
const checksum = 'sha256:simulation-storylines-and-verifications-v1-20261224-01';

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
  db.exec(`
    CREATE TABLE IF NOT EXISTS simulation_storylines (
      id TEXT PRIMARY KEY,
      sim_id TEXT NOT NULL REFERENCES simulation_sessions(id) ON DELETE CASCADE,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      turn_start INTEGER NOT NULL,
      turn_end INTEGER NOT NULL,
      candidates_json TEXT NOT NULL DEFAULT '[]',
      selected_candidate_id TEXT NULL,
      beats_json TEXT NOT NULL DEFAULT '[]',
      compressed_turns_json TEXT NOT NULL DEFAULT '[]',
      evidence_gaps_json TEXT NOT NULL DEFAULT '[]',
      model_name TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_simulation_storylines_sim_created
      ON simulation_storylines(sim_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_simulation_storylines_book_sim
      ON simulation_storylines(book_id, sim_id);

    CREATE TABLE IF NOT EXISTS simulation_render_verifications (
      id TEXT PRIMARY KEY,
      render_id TEXT NOT NULL REFERENCES simulation_renders(id) ON DELETE CASCADE,
      sim_id TEXT NOT NULL REFERENCES simulation_sessions(id) ON DELETE CASCADE,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      content_hash TEXT NOT NULL,
      claim_support_rate REAL NOT NULL,
      key_event_coverage_rate REAL NOT NULL,
      claims_json TEXT NOT NULL DEFAULT '[]',
      omissions_json TEXT NOT NULL DEFAULT '[]',
      disputes_json TEXT NOT NULL DEFAULT '[]',
      exemptions_json TEXT NOT NULL DEFAULT '[]',
      model_name TEXT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sim_render_verifications_render_created
      ON simulation_render_verifications(render_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_sim_render_verifications_sim_render
      ON simulation_render_verifications(sim_id, render_id);
  `);

  addColumnIfMissing(db, 'simulation_renders', 'storyline_id', 'TEXT NULL');
}

module.exports = { version, checksum, up };
