const version = 'character_setup_mental_state_proactive_v1';
const checksum = 'sha256:character-setup-mental-state-proactive-v1-20261224-01';

function now() {
  return new Date().toISOString();
}

function hasTable(db, name) {
  return Boolean(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]));
}

function tableSql(db, name) {
  const row = db.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", [name]);
  return row && row.sql ? String(row.sql) : '';
}

function hasColumn(db, table, column) {
  return db.all(`PRAGMA table_info(${table})`).some(col => col.name === column);
}

function addColumnIfMissing(db, table, column, ddl) {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

function seedBookSetup(db, bookId) {
  if (!hasTable(db, 'relation_type_definitions')) return;
  const ts = now();
  db.run(
    `INSERT OR IGNORE INTO relation_type_definitions
     (book_id, type_key, forward_label, reverse_label, default_direction, default_polarity,
      sort_order, is_system, created_at, updated_at)
     VALUES (?, 'loyalty', '效忠', '被效忠', 'a_to_b', 'positive', 110, 1, ?, ?)`,
    [bookId, ts, ts]
  );
}

function seedLoyaltyRelationType(db) {
  if (!hasTable(db, 'books') || !hasTable(db, 'relation_type_definitions')) return;
  for (const book of db.all('SELECT id FROM books')) {
    seedBookSetup(db, book.id);
  }
}

function createWorldbuildingAndMentalStateTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS character_worldbuilding_profiles (
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      traits_json TEXT NOT NULL DEFAULT '[]',
      values_json TEXT NOT NULL DEFAULT '[]',
      loyalty_target_id INTEGER NULL REFERENCES characters(id) ON DELETE SET NULL,
      goals_json TEXT NOT NULL DEFAULT '[]',
      resources_json TEXT NOT NULL DEFAULT '[]',
      capabilities_json TEXT NOT NULL DEFAULT '[]',
      constraints_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (book_id, character_id)
    );
    CREATE INDEX IF NOT EXISTS idx_char_wb_profiles_loyalty
      ON character_worldbuilding_profiles(book_id, loyalty_target_id);

    CREATE TABLE IF NOT EXISTS character_mental_states (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('goal','plan','emotion')),
      title TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      priority INTEGER NOT NULL DEFAULT 50,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','expired','abandoned','superseded')),
      progress REAL NOT NULL DEFAULT 0,
      target_ref TEXT NOT NULL DEFAULT '',
      abandon_condition TEXT NOT NULL DEFAULT '',
      emotional_state TEXT NOT NULL DEFAULT '',
      source_session_id TEXT NULL REFERENCES simulation_sessions(id) ON DELETE SET NULL,
      source_turn INTEGER NULL,
      source_event_id INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL,
      effective_chapter_id INTEGER NULL REFERENCES chapters(id) ON DELETE SET NULL,
      story_time_order REAL NULL,
      source_branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE SET NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_char_mental_states_unique
      ON character_mental_states(book_id, COALESCE(branch_id, 0), character_id, kind, item_id);
    CREATE INDEX IF NOT EXISTS idx_char_mental_states_lookup
      ON character_mental_states(book_id, character_id, branch_id, status);
    CREATE INDEX IF NOT EXISTS idx_char_mental_states_temporal
      ON character_mental_states(book_id, branch_id, story_time_order, effective_chapter_id);

    CREATE TABLE IF NOT EXISTS character_commitments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      commitment_id TEXT NOT NULL,
      counterparty_id INTEGER NULL REFERENCES characters(id) ON DELETE SET NULL,
      summary TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','fulfilled','broken','expired','abandoned')),
      progress REAL NOT NULL DEFAULT 0,
      due_condition TEXT NOT NULL DEFAULT '',
      source_session_id TEXT NULL REFERENCES simulation_sessions(id) ON DELETE SET NULL,
      source_turn INTEGER NULL,
      source_event_id INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL,
      effective_chapter_id INTEGER NULL REFERENCES chapters(id) ON DELETE SET NULL,
      story_time_order REAL NULL,
      source_branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE SET NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_char_commitments_unique
      ON character_commitments(book_id, COALESCE(branch_id, 0), character_id, commitment_id);
    CREATE INDEX IF NOT EXISTS idx_char_commitments_lookup
      ON character_commitments(book_id, character_id, branch_id, status);
    CREATE INDEX IF NOT EXISTS idx_char_commitments_temporal
      ON character_commitments(book_id, branch_id, story_time_order, effective_chapter_id);

    CREATE TABLE IF NOT EXISTS character_plan_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      plan_id TEXT NOT NULL,
      decision TEXT NOT NULL CHECK(decision IN ('continue','adjust','abandon','complete')),
      rationale TEXT NOT NULL DEFAULT '',
      evidence_refs_json TEXT NOT NULL DEFAULT '[]',
      resource_snapshot_json TEXT NOT NULL DEFAULT '{}',
      source_session_id TEXT NULL REFERENCES simulation_sessions(id) ON DELETE SET NULL,
      source_turn INTEGER NULL,
      source_event_id INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL,
      story_time_order REAL NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_char_plan_revisions_lookup
      ON character_plan_revisions(book_id, character_id, plan_id, id);
    CREATE INDEX IF NOT EXISTS idx_char_plan_revisions_temporal
      ON character_plan_revisions(book_id, branch_id, story_time_order);

    CREATE TABLE IF NOT EXISTS simulation_counterfactual_diffs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      base_snapshot_json TEXT NOT NULL DEFAULT '{}',
      perturbation_json TEXT NOT NULL DEFAULT '{}',
      baseline_decision_json TEXT NOT NULL DEFAULT '{}',
      variant_decision_json TEXT NOT NULL DEFAULT '{}',
      diff_json TEXT NOT NULL DEFAULT '{}',
      explanation TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sim_counterfactual_diffs_book
      ON simulation_counterfactual_diffs(book_id, created_at DESC);
  `);
}

function rebuildStoryEventChanges(db) {
  if (!hasTable(db, 'story_event_changes')) return;
  const sql = tableSql(db, 'story_event_changes');
  if (sql.includes("'mental_state_update'")) return;

  db.exec(`
    DROP TABLE IF EXISTS story_event_changes_046_new;
    CREATE TABLE story_event_changes_046_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      change_kind TEXT NOT NULL CHECK(change_kind IN ('character_state','relation','world_entity_state','thread_transition','plot_event','belief_update','mental_state_update')),
      subject_ref TEXT NOT NULL,
      field_key TEXT NOT NULL,
      old_value_json TEXT NOT NULL DEFAULT 'null',
      new_value_json TEXT NOT NULL DEFAULT 'null',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO story_event_changes_046_new (
      id, event_id, book_id, change_kind, subject_ref, field_key,
      old_value_json, new_value_json, metadata_json, sort_order
    )
    SELECT
      id, event_id, book_id, change_kind, subject_ref, field_key,
      old_value_json, new_value_json, metadata_json, sort_order
    FROM story_event_changes;
    DROP TABLE story_event_changes;
    ALTER TABLE story_event_changes_046_new RENAME TO story_event_changes;
    CREATE INDEX IF NOT EXISTS idx_event_changes_subject
      ON story_event_changes(book_id, change_kind, subject_ref, field_key, event_id);
    CREATE INDEX IF NOT EXISTS idx_story_event_changes_event
      ON story_event_changes(event_id, sort_order, id);
  `);
}

function rebuildEventProposalChanges(db) {
  if (!hasTable(db, 'event_proposal_changes')) return;
  const sql = tableSql(db, 'event_proposal_changes');
  if (sql.includes("'mental_state_update'")) return;

  db.exec(`
    DROP TABLE IF EXISTS event_proposal_changes_046_new;
    CREATE TABLE event_proposal_changes_046_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      proposal_id INTEGER NOT NULL REFERENCES event_proposals(id) ON DELETE CASCADE,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      change_kind TEXT NOT NULL CHECK(change_kind IN ('character_state','relation','world_entity_state','thread_transition','plot_event','belief_update','mental_state_update')),
      subject_ref TEXT NOT NULL,
      field_key TEXT NOT NULL,
      old_value_json TEXT NOT NULL DEFAULT 'null',
      new_value_json TEXT NOT NULL DEFAULT 'null',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO event_proposal_changes_046_new (
      id, proposal_id, book_id, change_kind, subject_ref, field_key,
      old_value_json, new_value_json, metadata_json, sort_order
    )
    SELECT
      id, proposal_id, book_id, change_kind, subject_ref, field_key,
      old_value_json, new_value_json, metadata_json, sort_order
    FROM event_proposal_changes;
    DROP TABLE event_proposal_changes;
    ALTER TABLE event_proposal_changes_046_new RENAME TO event_proposal_changes;
    CREATE INDEX IF NOT EXISTS idx_event_proposal_changes_proposal
      ON event_proposal_changes(proposal_id, sort_order, id);
  `);
}

function rebuildProjectionWatermarks(db) {
  if (!hasTable(db, 'projection_watermarks')) return;
  const sql = tableSql(db, 'projection_watermarks');
  if (sql.includes("'character_mental_states'")) return;

  db.exec(`
    DROP TABLE IF EXISTS projection_watermarks_046_new;
    CREATE TABLE projection_watermarks_046_new (
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      projection_name TEXT NOT NULL CHECK(projection_name IN ('character_state','relations','world_entities','story_threads','character_beliefs','event_witnesses','character_mental_states')),
      last_event_id INTEGER NOT NULL DEFAULT 0,
      rebuilt_at TEXT,
      checksum TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (book_id, projection_name)
    );
    INSERT INTO projection_watermarks_046_new (
      book_id, projection_name, last_event_id, rebuilt_at, checksum
    )
    SELECT
      book_id, projection_name, last_event_id, rebuilt_at, checksum
    FROM projection_watermarks;
    DROP TABLE projection_watermarks;
    ALTER TABLE projection_watermarks_046_new RENAME TO projection_watermarks;
  `);
}

function upgradeSimulationTables(db) {
  if (hasTable(db, 'simulation_sessions')) {
    addColumnIfMissing(db, 'simulation_sessions', 'story_time_order', 'REAL NULL');
    addColumnIfMissing(
      db,
      'simulation_sessions',
      'adoption_status',
      "TEXT NOT NULL DEFAULT 'draft' CHECK(adoption_status IN ('draft','proposed','adopted','rejected'))"
    );
    addColumnIfMissing(db, 'simulation_sessions', 'proactive_mode', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'simulation_sessions', 'max_blocked_retries', 'INTEGER NOT NULL DEFAULT 2');
  }
  if (hasTable(db, 'simulation_character_states')) {
    addColumnIfMissing(db, 'simulation_character_states', 'decision_input_json', "TEXT NOT NULL DEFAULT '{}'");
    addColumnIfMissing(db, 'simulation_character_states', 'plan_state_json', "TEXT NOT NULL DEFAULT '{}'");
    addColumnIfMissing(db, 'simulation_character_states', 'pending_feedback_json', "TEXT NOT NULL DEFAULT '[]'");
    addColumnIfMissing(db, 'simulation_character_states', 'provenance_json', "TEXT NOT NULL DEFAULT '{}'");
  }
}

function up(db) {
  seedLoyaltyRelationType(db);
  createWorldbuildingAndMentalStateTables(db);
  rebuildStoryEventChanges(db);
  rebuildEventProposalChanges(db);
  rebuildProjectionWatermarks(db);
  upgradeSimulationTables(db);
}

module.exports = { version, checksum, up, seedBookSetup };
