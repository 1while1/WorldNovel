const version = 'simulation_sessions_v1';
const checksum = 'sha256:simulation-sessions-v1-20261223-01';

function createSimulationTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS simulation_sessions (
      id TEXT PRIMARY KEY,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      book_title TEXT NOT NULL DEFAULT '',
      premise TEXT NOT NULL DEFAULT '',
      characters_json TEXT NOT NULL DEFAULT '[]',
      turns INTEGER NOT NULL DEFAULT 3,
      current_turn INTEGER NOT NULL DEFAULT 0,
      chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
      branch_id TEXT,
      model_overrides_json TEXT NOT NULL DEFAULT '{}',
      budgets_json TEXT NOT NULL DEFAULT '{}',
      include_critic INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'running'
        CHECK(status IN ('running','paused','finished','cancelled','failed')),
      reason TEXT,
      error TEXT,
      critic_notes TEXT,
      scratchpad_json TEXT NOT NULL DEFAULT '{}',
      events_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS simulation_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sim_id TEXT NOT NULL REFERENCES simulation_sessions(id) ON DELETE CASCADE,
      turn INTEGER NOT NULL,
      observation TEXT NOT NULL DEFAULT '',
      actions_json TEXT NOT NULL DEFAULT '[]',
      resolution TEXT NOT NULL DEFAULT '',
      gm_model_name TEXT,
      gm_tool_events_json TEXT NOT NULL DEFAULT '[]',
      outcome_json TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(sim_id, turn)
    );

    CREATE INDEX IF NOT EXISTS idx_simulation_sessions_book_created
      ON simulation_sessions(book_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_simulation_turns_sim_turn
      ON simulation_turns(sim_id, turn);
  `);
}

function up(db) {
  createSimulationTables(db);
}

module.exports = { version, checksum, up };
