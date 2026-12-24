const version = 'world_clock_adjudication_causality_v1';
const checksum = 'sha256:world-clock-adjudication-causality-v1-20261224-01';
const disableForeignKeys = true;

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
  if (!hasTable(db, table)) return false;
  return db.all(`PRAGMA table_info(${table})`).some(col => col.name === column);
}

function addColumnIfMissing(db, table, column, ddl) {
  if (!hasTable(db, table) || hasColumn(db, table, column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

const DEFAULT_ITEM_RESOURCE_FIELDS = [
  ['item', 'quantity', '数量', 'resource', [], '', 40],
  ['item', 'stock', '库存', 'resource', [], '', 50],
];

function createWorldClockAndQueueTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS world_clocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      current_story_time REAL NOT NULL DEFAULT 0,
      calendar_unit TEXT NOT NULL DEFAULT 'day',
      story_time_label TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','paused')),
      watermark_seq INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_world_clocks_book_branch
      ON world_clocks(book_id, COALESCE(branch_id, 0));

    CREATE TABLE IF NOT EXISTS scheduled_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      parent_scheduled_event_id INTEGER NULL REFERENCES scheduled_events(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      event_type TEXT NOT NULL DEFAULT 'world_event',
      due_story_time REAL NOT NULL,
      priority INTEGER NOT NULL DEFAULT 100,
      sequence_no INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','triggered','rescheduled','cancelled','invalidated')),
      preconditions_json TEXT NOT NULL DEFAULT '[]',
      payload_json TEXT NOT NULL DEFAULT '{}',
      invalidation_reason TEXT NOT NULL DEFAULT '',
      rescheduled_to_time REAL NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_scheduled_events_due
      ON scheduled_events(book_id, branch_id, due_story_time, priority, sequence_no, id);
    CREATE INDEX IF NOT EXISTS idx_scheduled_events_parent
      ON scheduled_events(parent_scheduled_event_id);

    CREATE TABLE IF NOT EXISTS scheduled_event_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      scheduled_event_id INTEGER NOT NULL REFERENCES scheduled_events(id) ON DELETE CASCADE,
      due_story_time REAL NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('triggered','rescheduled','invalidated','cancelled')),
      resulting_event_id INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL,
      reason TEXT NOT NULL DEFAULT '',
      executed_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_scheduled_event_runs_unique
      ON scheduled_event_runs(book_id, COALESCE(branch_id, 0), scheduled_event_id, due_story_time);
    CREATE INDEX IF NOT EXISTS idx_scheduled_event_runs_book_branch
      ON scheduled_event_runs(book_id, branch_id, executed_at);
  `);
}

function createAdjudicationAndCausalityTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS action_execution_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      story_time_order REAL NULL,
      snapshot_json TEXT NOT NULL DEFAULT '{}',
      confirmed_actions_json TEXT NOT NULL DEFAULT '[]',
      result_summary_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_action_snapshots_book_branch
      ON action_execution_snapshots(book_id, branch_id, id DESC);

    CREATE TABLE IF NOT EXISTS causal_propagation_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      trigger_event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','paused_budget','completed','stopped_cycle','cancelled')),
      budget_max_steps INTEGER NOT NULL DEFAULT 25,
      budget_max_depth INTEGER NOT NULL DEFAULT 4,
      steps_executed INTEGER NOT NULL DEFAULT 0,
      frontier_json TEXT NOT NULL DEFAULT '[]',
      visited_keys_json TEXT NOT NULL DEFAULT '[]',
      idempotency_keys_json TEXT NOT NULL DEFAULT '[]',
      result_summary_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_causal_propagation_runs_book
      ON causal_propagation_runs(book_id, branch_id, status, id DESC);

    CREATE TABLE IF NOT EXISTS branch_causal_invalidations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NOT NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      target_event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'invalidated' CHECK(status IN ('invalidated','supported_by_alternative_cause','resolved')),
      missing_cause_event_ids_json TEXT NOT NULL DEFAULT '[]',
      alternative_cause_event_ids_json TEXT NOT NULL DEFAULT '[]',
      reason TEXT NOT NULL DEFAULT '',
      resolved_at TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(book_id, branch_id, target_event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_branch_causal_invalidations_lookup
      ON branch_causal_invalidations(book_id, branch_id, status);
  `);
}

function extendSimulationTables(db) {
  if (hasTable(db, 'simulation_sessions')) {
    addColumnIfMissing(db, 'simulation_sessions', 'story_time_order', 'REAL NULL');
    addColumnIfMissing(db, 'simulation_sessions', 'story_time_label', "TEXT NOT NULL DEFAULT ''");
  }
  if (hasTable(db, 'simulation_turns')) {
    addColumnIfMissing(db, 'simulation_turns', 'story_time_order', 'REAL NULL');
    addColumnIfMissing(db, 'simulation_turns', 'story_time_label', "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(db, 'simulation_turns', 'action_intents_json', 'TEXT NULL');
    addColumnIfMissing(db, 'simulation_turns', 'adjudication_verdicts_json', 'TEXT NULL');
    addColumnIfMissing(db, 'simulation_turns', 'state_deltas_json', 'TEXT NULL');
    addColumnIfMissing(db, 'simulation_turns', 'observations_json', 'TEXT NULL');
  }
}

function rebuildEntityFieldDefinitions(db) {
  if (!hasTable(db, 'entity_field_definitions')) return;
  const sql = tableSql(db, 'entity_field_definitions');
  if (sql.includes("'number'") && sql.includes("'resource'")) return;
  db.exec(`
    DROP TABLE IF EXISTS entity_field_definitions_047_new;
    CREATE TABLE entity_field_definitions_047_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      entity_type TEXT NOT NULL CHECK(entity_type IN ('location','faction','item','rule','lore')),
      field_key TEXT NOT NULL,
      label TEXT NOT NULL,
      value_type TEXT NOT NULL CHECK(value_type IN ('text','enum','list','level','entity_ref','number','resource')),
      options_json TEXT NOT NULL DEFAULT '[]',
      ref_target_type TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(book_id, entity_type, field_key)
    );
    INSERT INTO entity_field_definitions_047_new (
      id, book_id, entity_type, field_key, label, value_type, options_json,
      ref_target_type, enabled, sort_order, created_at, updated_at
    )
    SELECT
      id, book_id, entity_type, field_key, label, value_type, options_json,
      ref_target_type, enabled, sort_order, created_at, updated_at
    FROM entity_field_definitions;
    DROP TABLE entity_field_definitions;
    ALTER TABLE entity_field_definitions_047_new RENAME TO entity_field_definitions;
  `);
}

function rebuildStateFieldDefinitions(db) {
  if (!hasTable(db, 'state_field_definitions')) return;
  const sql = tableSql(db, 'state_field_definitions');
  if (sql.includes("'number'") && sql.includes("'resource'")) return;
  db.exec(`
    DROP TABLE IF EXISTS state_field_definitions_047_new;
    CREATE TABLE state_field_definitions_047_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      field_key TEXT NOT NULL,
      label TEXT NOT NULL,
      value_type TEXT NOT NULL CHECK(value_type IN ('text','enum','list','level','entity_ref','number','resource')),
      options_json TEXT NOT NULL DEFAULT '[]',
      ref_target_type TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(book_id, field_key)
    );
    INSERT INTO state_field_definitions_047_new (
      id, book_id, field_key, label, value_type, options_json,
      ref_target_type, enabled, sort_order, created_at, updated_at
    )
    SELECT
      id, book_id, field_key, label, value_type, options_json,
      ref_target_type, enabled, sort_order, created_at, updated_at
    FROM state_field_definitions;
    DROP TABLE state_field_definitions;
    ALTER TABLE state_field_definitions_047_new RENAME TO state_field_definitions;
  `);
}

function rebuildWorldRules(db) {
  if (!hasTable(db, 'world_rules')) return;
  const sql = tableSql(db, 'world_rules');
  if (sql.includes("'consequence_rule'")) return;
  db.exec(`
    DROP TABLE IF EXISTS world_rules_047_new;
    CREATE TABLE world_rules_047_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      rule_key TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      rule_type TEXT NOT NULL CHECK(rule_type IN ('enum_membership','unique_item_owner','entity_ref_exists','life_status_guard','custom_guard','consequence_rule')),
      config_json TEXT NOT NULL DEFAULT '{}',
      enforcement TEXT NOT NULL DEFAULT 'block' CHECK(enforcement IN ('block','warn')),
      severity TEXT NOT NULL DEFAULT 'high' CHECK(severity IN ('high','medium','low')),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(book_id, rule_key)
    );
    INSERT INTO world_rules_047_new (
      id, book_id, rule_key, name, description, rule_type, config_json,
      enforcement, severity, enabled, created_at, updated_at
    )
    SELECT
      id, book_id, rule_key, name, description, rule_type, config_json,
      enforcement, severity, enabled, created_at, updated_at
    FROM world_rules;
    DROP TABLE world_rules;
    ALTER TABLE world_rules_047_new RENAME TO world_rules;
    CREATE INDEX IF NOT EXISTS idx_world_rules_book_enabled
      ON world_rules(book_id, enabled, rule_type);
  `);
}

function rebuildStoryEvents(db) {
  if (!hasTable(db, 'story_events')) return;
  const sql = tableSql(db, 'story_events');
  const hasCascade = sql.includes("'cascade'");
  const hasAgency = hasColumn(db, 'story_events', 'event_agency');
  if (hasCascade && hasAgency) return;

  if (!hasCascade) {
    db.exec(`
      DROP TRIGGER IF EXISTS trg_story_events_causal_delete;
      DROP TABLE IF EXISTS story_events_047_new;
      CREATE TABLE story_events_047_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
        paragraph_index INTEGER,
        narrative_sequence INTEGER NOT NULL DEFAULT 0,
        importance TEXT NOT NULL DEFAULT 'normal' CHECK(importance IN ('low','normal','high','critical')),
        origin TEXT NOT NULL DEFAULT 'manual' CHECK(origin IN ('manual','proposal','advisor','import','cascade')),
        supersedes_event_id INTEGER REFERENCES story_events(id) ON DELETE SET NULL,
        source_revision_hash TEXT NOT NULL DEFAULT '',
        source_quote TEXT NOT NULL DEFAULT '',
        source_stale INTEGER NOT NULL DEFAULT 0 CHECK(source_stale IN (0, 1)),
        created_by TEXT NOT NULL DEFAULT 'author',
        created_at TEXT NOT NULL,
        scene_id INTEGER REFERENCES scenes(id) ON DELETE SET NULL,
        story_time_order REAL,
        story_time_label TEXT NOT NULL DEFAULT '',
        branch_id INTEGER REFERENCES timeline_branches(id) ON DELETE CASCADE,
        replaces_canonical_event_id INTEGER REFERENCES story_events(id) ON DELETE SET NULL,
        causal_review_needed INTEGER NOT NULL DEFAULT 0 CHECK(causal_review_needed IN (0, 1)),
        causal_review_reason TEXT NOT NULL DEFAULT '',
        event_agency TEXT NULL CHECK(event_agency IS NULL OR event_agency IN ('intentional_action','natural_event','accidental_event','system_consequence')),
        preconditions_json TEXT NULL,
        actor_intentions_json TEXT NULL
      );
      INSERT INTO story_events_047_new (
        id, book_id, title, summary, chapter_id, paragraph_index, narrative_sequence,
        importance, origin, supersedes_event_id, source_revision_hash, source_quote,
        source_stale, created_by, created_at, scene_id, story_time_order, story_time_label,
        branch_id, replaces_canonical_event_id, causal_review_needed, causal_review_reason,
        event_agency, preconditions_json, actor_intentions_json
      )
      SELECT
        id, book_id, title, summary, chapter_id, paragraph_index, narrative_sequence,
        importance, origin, supersedes_event_id, source_revision_hash, source_quote,
        source_stale, created_by, created_at, scene_id, story_time_order, story_time_label,
        branch_id, replaces_canonical_event_id, causal_review_needed, causal_review_reason,
        NULL, NULL, NULL
      FROM story_events;
      DROP TABLE story_events;
      ALTER TABLE story_events_047_new RENAME TO story_events;
      CREATE INDEX IF NOT EXISTS idx_story_events_timeline
        ON story_events(book_id, chapter_id, narrative_sequence, id);
      CREATE INDEX IF NOT EXISTS idx_story_events_supersedes
        ON story_events(supersedes_event_id);
      CREATE INDEX IF NOT EXISTS idx_story_events_story_time
        ON story_events(book_id, branch_id, story_time_order, narrative_sequence, id);
      CREATE INDEX IF NOT EXISTS idx_story_events_scene
        ON story_events(scene_id);
      CREATE INDEX IF NOT EXISTS idx_story_events_branch
        ON story_events(book_id, branch_id, id);
      CREATE INDEX IF NOT EXISTS idx_story_events_causal_review
        ON story_events(book_id, causal_review_needed);
      CREATE TRIGGER IF NOT EXISTS trg_story_events_causal_delete
      BEFORE DELETE ON story_events
      BEGIN
        UPDATE story_events
        SET causal_review_needed = 1,
            causal_review_reason = CASE
              WHEN causal_review_reason = '' THEN '因果前置事件 #' || OLD.id || ' 已被删除'
              ELSE causal_review_reason
            END
        WHERE id IN (
          SELECT target_event_id FROM event_causal_edges WHERE source_event_id = OLD.id
        );
      END;
    `);
  } else {
    addColumnIfMissing(
      db,
      'story_events',
      'event_agency',
      "TEXT NULL CHECK(event_agency IS NULL OR event_agency IN ('intentional_action','natural_event','accidental_event','system_consequence'))"
    );
    addColumnIfMissing(db, 'story_events', 'preconditions_json', 'TEXT NULL');
    addColumnIfMissing(db, 'story_events', 'actor_intentions_json', 'TEXT NULL');
  }
}

function extendEventProposals(db) {
  if (!hasTable(db, 'event_proposals')) return;
  addColumnIfMissing(
    db,
    'event_proposals',
    'event_agency',
    "TEXT NULL CHECK(event_agency IS NULL OR event_agency IN ('intentional_action','natural_event','accidental_event','system_consequence'))"
  );
  addColumnIfMissing(db, 'event_proposals', 'preconditions_json', 'TEXT NULL');
  addColumnIfMissing(db, 'event_proposals', 'actor_intentions_json', 'TEXT NULL');
}

function rebuildEventCausalEdges(db) {
  if (!hasTable(db, 'event_causal_edges')) return;
  const hasTriggerRule = hasColumn(db, 'event_causal_edges', 'trigger_rule_id');
  const hasScopedIdx = Boolean(
    db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_event_causal_edges_scoped_unique'")
  );
  if (hasTriggerRule && hasScopedIdx) return;

  db.exec(`
    DROP TRIGGER IF EXISTS trg_story_events_causal_delete;
    DROP TABLE IF EXISTS event_causal_edges_047_new;
    CREATE TABLE event_causal_edges_047_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      source_event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
      target_event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
      edge_type TEXT NOT NULL CHECK(edge_type IN ('caused_by','enables','prevents','resolves')),
      branch_id INTEGER REFERENCES timeline_branches(id) ON DELETE CASCADE,
      note TEXT NOT NULL DEFAULT '',
      trigger_rule_id INTEGER NULL REFERENCES world_rules(id) ON DELETE SET NULL,
      consequence_kind TEXT NULL CHECK(consequence_kind IS NULL OR consequence_kind IN ('deterministic','optional_reaction')),
      actor_character_id INTEGER NULL REFERENCES characters(id) ON DELETE SET NULL,
      choice_ref TEXT NOT NULL DEFAULT '',
      support_group TEXT NOT NULL DEFAULT 'default',
      precondition_key TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      CHECK(source_event_id != target_event_id)
    );
    INSERT INTO event_causal_edges_047_new (
      id, book_id, source_event_id, target_event_id, edge_type, branch_id, note, created_at
    )
    SELECT
      id, book_id, source_event_id, target_event_id, edge_type, branch_id, note, created_at
    FROM event_causal_edges;
    DROP TABLE event_causal_edges;
    ALTER TABLE event_causal_edges_047_new RENAME TO event_causal_edges;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_event_causal_edges_scoped_unique
      ON event_causal_edges(book_id, COALESCE(branch_id, 0), source_event_id, target_event_id, edge_type);
    CREATE INDEX IF NOT EXISTS idx_causal_edges_source
      ON event_causal_edges(book_id, source_event_id);
    CREATE INDEX IF NOT EXISTS idx_causal_edges_target
      ON event_causal_edges(book_id, target_event_id);
    CREATE TRIGGER IF NOT EXISTS trg_story_events_causal_delete
    BEFORE DELETE ON story_events
    BEGIN
      UPDATE story_events
      SET causal_review_needed = 1,
          causal_review_reason = CASE
            WHEN causal_review_reason = '' THEN '因果前置事件 #' || OLD.id || ' 已被删除'
            ELSE causal_review_reason
          END
      WHERE id IN (
        SELECT target_event_id FROM event_causal_edges WHERE source_event_id = OLD.id
      );
    END;
  `);
}

function seedBookResources(db, bookId) {
  if (!hasTable(db, 'entity_field_definitions')) return;
  const sql = tableSql(db, 'entity_field_definitions');
  if (!sql.includes("'resource'")) return;
  const ts = now();
  for (const [entityType, fieldKey, label, valueType, options, refTargetType, sortOrder] of DEFAULT_ITEM_RESOURCE_FIELDS) {
    db.run(
      `INSERT OR IGNORE INTO entity_field_definitions
       (book_id, entity_type, field_key, label, value_type, options_json, ref_target_type, enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      [bookId, entityType, fieldKey, label, valueType, JSON.stringify(options), refTargetType, sortOrder, ts, ts]
    );
  }
}

function seedAllBooksResources(db) {
  if (!hasTable(db, 'books') || !hasTable(db, 'entity_field_definitions')) return;
  for (const book of db.all('SELECT id FROM books')) {
    seedBookResources(db, book.id);
  }
}

function up(db) {
  createWorldClockAndQueueTables(db);
  createAdjudicationAndCausalityTables(db);
  extendSimulationTables(db);
  rebuildEntityFieldDefinitions(db);
  rebuildStateFieldDefinitions(db);
  rebuildWorldRules(db);
  rebuildStoryEvents(db);
  extendEventProposals(db);
  rebuildEventCausalEdges(db);
  seedAllBooksResources(db);
}

module.exports = {
  version,
  checksum,
  disableForeignKeys,
  up,
  seedBookResources,
  DEFAULT_ITEM_RESOURCE_FIELDS,
};
