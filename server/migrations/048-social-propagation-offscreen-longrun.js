const version = 'social_propagation_offscreen_longrun_v1';
const checksum = 'sha256:social-propagation-offscreen-longrun-v1-20261224-01';
const disableForeignKeys = true;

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

function createEpistemicTransmissionsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS epistemic_transmissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      speaker_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      listener_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      fact_id TEXT NULL,
      fact_key TEXT NOT NULL,
      source_transmission_id INTEGER NULL REFERENCES epistemic_transmissions(id) ON DELETE SET NULL,
      source_type TEXT NOT NULL DEFAULT 'hearsay'
        CHECK(source_type IN ('direct_witness','hearsay','inference','document')),
      world_day INTEGER NULL,
      world_minute INTEGER NULL,
      chapter_id INTEGER NULL REFERENCES chapters(id) ON DELETE SET NULL,
      story_time_order REAL NULL,
      source_event_id INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL,
      speaker_belief_id INTEGER NULL REFERENCES character_beliefs(id) ON DELETE SET NULL,
      speaker_believed_content TEXT NOT NULL DEFAULT '',
      stated_content TEXT NOT NULL DEFAULT '',
      distortion_type TEXT NOT NULL DEFAULT 'truthful'
        CHECK(distortion_type IN ('truthful','lie','exaggeration','omission')),
      deception_motive TEXT NOT NULL DEFAULT '',
      trust_score_used REAL NOT NULL DEFAULT 0.5,
      relation_public_id TEXT NULL,
      adopted INTEGER NOT NULL DEFAULT 0 CHECK(adopted IN (0, 1)),
      adoption_outcome TEXT NOT NULL DEFAULT 'suspected'
        CHECK(adoption_outcome IN ('accepted','suspected','rejected','false_belief')),
      adoption_confidence REAL NOT NULL DEFAULT 0.5,
      adoption_reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_epistemic_transmissions_book_fact
      ON epistemic_transmissions(book_id, branch_id, fact_key, id);
    CREATE INDEX IF NOT EXISTS idx_epistemic_transmissions_listener
      ON epistemic_transmissions(book_id, listener_id, id);
    CREATE INDEX IF NOT EXISTS idx_epistemic_transmissions_speaker
      ON epistemic_transmissions(book_id, speaker_id, id);
    CREATE INDEX IF NOT EXISTS idx_epistemic_transmissions_source
      ON epistemic_transmissions(source_transmission_id);
  `);
}

function upgradeCharacterRelationsTrust(db) {
  if (!hasTable(db, 'character_relations')) return;
  addColumnIfMissing(db, 'character_relations', 'trust_a_to_b', 'REAL NOT NULL DEFAULT 0.5');
  addColumnIfMissing(db, 'character_relations', 'trust_b_to_a', 'REAL NOT NULL DEFAULT 0.5');
}

function upgradeCharacterBeliefs(db) {
  if (!hasTable(db, 'character_beliefs')) return;
  const sql = tableSql(db, 'character_beliefs');
  const needsRebuild = !sql.includes("'world_entity_state'");

  if (needsRebuild) {
    const hasBeliefVersion = hasColumn(db, 'character_beliefs', 'belief_version');
    const hasSupersededBy = hasColumn(db, 'character_beliefs', 'superseded_by');
    const hasContradictingEv = hasColumn(db, 'character_beliefs', 'contradicting_evidence_id');
    const hasContradictedBy = hasColumn(db, 'character_beliefs', 'contradicted_by_event_id');
    const hasIsCurrent = hasColumn(db, 'character_beliefs', 'is_current');
    const hasSalience = hasColumn(db, 'character_beliefs', 'salience');
    const hasLastRecalledDay = hasColumn(db, 'character_beliefs', 'last_recalled_day');
    const hasLastRecalledAt = hasColumn(db, 'character_beliefs', 'last_recalled_at');
    const hasDecayRate = hasColumn(db, 'character_beliefs', 'decay_rate');
    const hasTransmissionId = hasColumn(db, 'character_beliefs', 'transmission_id');
    const hasRelPublicId = hasColumn(db, 'character_beliefs', 'relation_public_id');
    const hasTrustAtAdopt = hasColumn(db, 'character_beliefs', 'trust_score_at_adoption');
    const hasAdoptOutcome = hasColumn(db, 'character_beliefs', 'adoption_outcome');
    const hasAdoptRationale = hasColumn(db, 'character_beliefs', 'adoption_rationale');

    db.exec(`
      DROP TABLE IF EXISTS character_beliefs_048_new;
      CREATE TABLE character_beliefs_048_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        subject_kind TEXT NOT NULL DEFAULT 'fact'
          CHECK(subject_kind IN ('event','relation','character_state','world_entity_state','fact')),
        subject_ref TEXT NOT NULL DEFAULT '',
        fact_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('known','suspected','false_belief','unknown')),
        belief_claim TEXT NOT NULL DEFAULT '',
        secret_keywords_json TEXT NOT NULL DEFAULT '[]',
        source_event_id INTEGER REFERENCES story_events(id) ON DELETE SET NULL,
        updated_chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
        effective_chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
        story_time_order REAL,
        version INTEGER NOT NULL DEFAULT 1,
        belief_version INTEGER NOT NULL DEFAULT 1,
        confidence REAL DEFAULT 1.0,
        note TEXT NOT NULL DEFAULT '',
        belief_order INTEGER NOT NULL DEFAULT 1 CHECK (belief_order IN (1, 2)),
        about_character_id INTEGER NULL REFERENCES characters(id) ON DELETE CASCADE,
        attributed_status TEXT NULL CHECK (attributed_status IS NULL OR attributed_status IN ('known', 'suspected', 'false_belief', 'unknown')),
        revision_reason TEXT NOT NULL DEFAULT '',
        source_character_id INTEGER NULL REFERENCES characters(id) ON DELETE SET NULL,
        supersedes_belief_id INTEGER NULL REFERENCES character_beliefs(id) ON DELETE SET NULL,
        superseded_by INTEGER NULL REFERENCES character_beliefs(id) ON DELETE SET NULL,
        contradicting_evidence_id INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL,
        contradicted_by_event_id INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL,
        is_current INTEGER NOT NULL DEFAULT 1 CHECK(is_current IN (0, 1)),
        salience REAL NOT NULL DEFAULT 1.0,
        last_recalled_day INTEGER NULL,
        last_recalled_at TEXT NULL,
        decay_rate REAL NOT NULL DEFAULT 0.05,
        transmission_id INTEGER NULL REFERENCES epistemic_transmissions(id) ON DELETE SET NULL,
        relation_public_id TEXT NULL,
        trust_score_at_adoption REAL NULL,
        adoption_outcome TEXT NULL,
        adoption_rationale TEXT NOT NULL DEFAULT '',
        last_event_id INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL,
        branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK ((belief_order = 1 AND about_character_id IS NULL) OR (belief_order = 2 AND about_character_id IS NOT NULL AND attributed_status IS NOT NULL))
      );

      INSERT INTO character_beliefs_048_new (
        id, book_id, character_id, subject_kind, subject_ref, fact_key, status,
        belief_claim, secret_keywords_json, source_event_id, updated_chapter_id,
        effective_chapter_id, story_time_order, version, belief_version, confidence, note,
        belief_order, about_character_id, attributed_status, revision_reason,
        source_character_id, supersedes_belief_id, superseded_by,
        contradicting_evidence_id, contradicted_by_event_id, is_current,
        salience, last_recalled_day, last_recalled_at, decay_rate,
        transmission_id, relation_public_id, trust_score_at_adoption,
        adoption_outcome, adoption_rationale,
        last_event_id, branch_id, created_at, updated_at
      )
      SELECT
        id, book_id, character_id, subject_kind, subject_ref, fact_key, status,
        belief_claim, secret_keywords_json, source_event_id, updated_chapter_id,
        effective_chapter_id, story_time_order, version,
        ${hasBeliefVersion ? 'COALESCE(belief_version, version, 1)' : 'COALESCE(version, 1)'},
        confidence, note,
        belief_order, about_character_id, attributed_status, revision_reason,
        source_character_id, supersedes_belief_id,
        ${hasSupersededBy ? 'superseded_by' : 'NULL'},
        ${hasContradictingEv ? 'contradicting_evidence_id' : 'NULL'},
        ${hasContradictedBy ? 'contradicted_by_event_id' : 'NULL'},
        ${hasIsCurrent ? 'COALESCE(is_current, 1)' : '1'},
        ${hasSalience ? 'COALESCE(salience, 1.0)' : '1.0'},
        ${hasLastRecalledDay ? 'last_recalled_day' : 'NULL'},
        ${hasLastRecalledAt ? 'last_recalled_at' : 'NULL'},
        ${hasDecayRate ? 'COALESCE(decay_rate, 0.05)' : '0.05'},
        ${hasTransmissionId ? 'transmission_id' : 'NULL'},
        ${hasRelPublicId ? 'relation_public_id' : 'NULL'},
        ${hasTrustAtAdopt ? 'trust_score_at_adoption' : 'NULL'},
        ${hasAdoptOutcome ? 'adoption_outcome' : 'NULL'},
        ${hasAdoptRationale ? "COALESCE(adoption_rationale, '')" : "''"},
        last_event_id, branch_id, created_at, updated_at
      FROM character_beliefs;

      DROP TABLE character_beliefs;
      ALTER TABLE character_beliefs_048_new RENAME TO character_beliefs;
    `);
  } else {
    addColumnIfMissing(db, 'character_beliefs', 'belief_version', 'INTEGER NOT NULL DEFAULT 1');
    addColumnIfMissing(db, 'character_beliefs', 'superseded_by', 'INTEGER NULL REFERENCES character_beliefs(id) ON DELETE SET NULL');
    addColumnIfMissing(db, 'character_beliefs', 'contradicting_evidence_id', 'INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL');
    addColumnIfMissing(db, 'character_beliefs', 'contradicted_by_event_id', 'INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL');
    addColumnIfMissing(db, 'character_beliefs', 'is_current', 'INTEGER NOT NULL DEFAULT 1');
    addColumnIfMissing(db, 'character_beliefs', 'salience', 'REAL NOT NULL DEFAULT 1.0');
    addColumnIfMissing(db, 'character_beliefs', 'last_recalled_day', 'INTEGER NULL');
    addColumnIfMissing(db, 'character_beliefs', 'last_recalled_at', 'TEXT NULL');
    addColumnIfMissing(db, 'character_beliefs', 'decay_rate', 'REAL NOT NULL DEFAULT 0.05');
    addColumnIfMissing(db, 'character_beliefs', 'transmission_id', 'INTEGER NULL REFERENCES epistemic_transmissions(id) ON DELETE SET NULL');
    addColumnIfMissing(db, 'character_beliefs', 'relation_public_id', 'TEXT NULL');
    addColumnIfMissing(db, 'character_beliefs', 'trust_score_at_adoption', 'REAL NULL');
    addColumnIfMissing(db, 'character_beliefs', 'adoption_outcome', 'TEXT NULL');
    addColumnIfMissing(db, 'character_beliefs', 'adoption_rationale', "TEXT NOT NULL DEFAULT ''");
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_character_beliefs_book_char_status
      ON character_beliefs(book_id, character_id, status);
    CREATE INDEX IF NOT EXISTS idx_character_beliefs_source_event
      ON character_beliefs(source_event_id);
    CREATE INDEX IF NOT EXISTS idx_character_beliefs_subject
      ON character_beliefs(book_id, subject_kind, subject_ref);
    CREATE INDEX IF NOT EXISTS idx_character_beliefs_temporal
      ON character_beliefs(book_id, character_id, fact_key, effective_chapter_id, story_time_order, id);
    CREATE INDEX IF NOT EXISTS idx_character_beliefs_tom_lookup
      ON character_beliefs(book_id, character_id, belief_order, about_character_id, fact_key, effective_chapter_id, version);
    CREATE INDEX IF NOT EXISTS idx_character_beliefs_branch
      ON character_beliefs(book_id, branch_id);
    CREATE INDEX IF NOT EXISTS idx_character_beliefs_current
      ON character_beliefs(book_id, character_id, fact_key, is_current);
    CREATE INDEX IF NOT EXISTS idx_character_beliefs_transmission
      ON character_beliefs(transmission_id);
  `);
}

function createOffscreenEvolutionTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS actor_evolution_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      actor_type TEXT NOT NULL CHECK(actor_type IN ('character','faction')),
      actor_id INTEGER NOT NULL,
      importance_tier TEXT NOT NULL DEFAULT 'secondary'
        CHECK(importance_tier IN ('primary','secondary','background')),
      offscreen_enabled INTEGER NOT NULL DEFAULT 1 CHECK(offscreen_enabled IN (0, 1)),
      goals_json TEXT NOT NULL DEFAULT '[]',
      plans_json TEXT NOT NULL DEFAULT '[]',
      resources_json TEXT NOT NULL DEFAULT '{}',
      last_tick_day INTEGER NOT NULL DEFAULT 0,
      last_tick_minute INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_actor_evolution_profiles_unique
      ON actor_evolution_profiles(book_id, COALESCE(branch_id, 0), actor_type, actor_id);
    CREATE INDEX IF NOT EXISTS idx_actor_evolution_profiles_book_tier
      ON actor_evolution_profiles(book_id, branch_id, importance_tier);

    CREATE TABLE IF NOT EXISTS offscreen_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      actor_type TEXT NOT NULL CHECK(actor_type IN ('character','faction')),
      actor_id INTEGER NOT NULL,
      action_type TEXT NOT NULL DEFAULT 'autonomous_action',
      summary TEXT NOT NULL DEFAULT '',
      occurred_day INTEGER NOT NULL,
      occurred_minute INTEGER NOT NULL DEFAULT 0,
      location_id INTEGER NULL REFERENCES world_entities(id) ON DELETE SET NULL,
      participants_json TEXT NOT NULL DEFAULT '[]',
      resource_deltas_json TEXT NOT NULL DEFAULT '{}',
      state_deltas_json TEXT NOT NULL DEFAULT '{}',
      origin TEXT NOT NULL DEFAULT 'offscreen',
      visibility TEXT NOT NULL DEFAULT 'clue_only'
        CHECK(visibility IN ('hidden','clue_only','public')),
      tier_used TEXT NOT NULL DEFAULT 'secondary'
        CHECK(tier_used IN ('primary','secondary','background')),
      llm_calls INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_offscreen_events_book_day
      ON offscreen_events(book_id, branch_id, occurred_day, occurred_minute, id);
    CREATE INDEX IF NOT EXISTS idx_offscreen_events_location
      ON offscreen_events(book_id, location_id, occurred_day);

    CREATE TABLE IF NOT EXISTS offscreen_clues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      offscreen_event_id INTEGER NOT NULL REFERENCES offscreen_events(id) ON DELETE CASCADE,
      location_id INTEGER NULL REFERENCES world_entities(id) ON DELETE SET NULL,
      entity_id INTEGER NULL REFERENCES world_entities(id) ON DELETE SET NULL,
      clue_text TEXT NOT NULL DEFAULT '',
      discovered_by_json TEXT NOT NULL DEFAULT '[]',
      discovered_at_day INTEGER NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_offscreen_clues_book_loc
      ON offscreen_clues(book_id, branch_id, location_id, id);
    CREATE INDEX IF NOT EXISTS idx_offscreen_clues_event
      ON offscreen_clues(offscreen_event_id);

    CREATE TABLE IF NOT EXISTS offscreen_watermarks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      scope_key TEXT NOT NULL DEFAULT 'global',
      last_processed_day INTEGER NOT NULL DEFAULT 0,
      last_processed_minute INTEGER NOT NULL DEFAULT 0,
      last_event_id INTEGER NULL REFERENCES offscreen_events(id) ON DELETE SET NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_offscreen_watermarks_unique
      ON offscreen_watermarks(book_id, COALESCE(branch_id, 0), scope_key);
  `);

  addColumnIfMissing(db, 'characters', 'importance_tier', "TEXT NOT NULL DEFAULT 'secondary'");
  addColumnIfMissing(db, 'world_entities', 'importance_tier', "TEXT NOT NULL DEFAULT 'secondary'");
}

function upgradeLongRunControlTables(db) {
  if (hasTable(db, 'simulation_sessions')) {
    addColumnIfMissing(db, 'simulation_sessions', 'horizon_days', 'INTEGER NULL');
    addColumnIfMissing(db, 'simulation_sessions', 'world_clock_day', 'INTEGER NOT NULL DEFAULT 1');
    addColumnIfMissing(db, 'simulation_sessions', 'world_clock_minute', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'simulation_sessions', 'pending_queue_json', "TEXT NOT NULL DEFAULT '[]'");
    addColumnIfMissing(db, 'simulation_sessions', 'actor_plans_json', "TEXT NOT NULL DEFAULT '[]'");
    addColumnIfMissing(db, 'simulation_sessions', 'completed_actions_json', "TEXT NOT NULL DEFAULT '[]'");
    addColumnIfMissing(db, 'simulation_sessions', 'max_llm_calls', 'INTEGER NULL');
    addColumnIfMissing(db, 'simulation_sessions', 'used_llm_calls', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'simulation_sessions', 'max_tokens', 'INTEGER NULL');
    addColumnIfMissing(db, 'simulation_sessions', 'used_tokens', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'simulation_sessions', 'max_cost_usd', 'REAL NULL');
    addColumnIfMissing(db, 'simulation_sessions', 'used_cost_usd', 'REAL NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'simulation_sessions', 'pause_reason', 'TEXT NULL');
    addColumnIfMissing(db, 'simulation_sessions', 'replay_mode', "TEXT NOT NULL DEFAULT 'live'");
    addColumnIfMissing(db, 'simulation_sessions', 'replay_source_session_id', 'TEXT NULL');
    addColumnIfMissing(db, 'simulation_sessions', 'checkpoint_seq', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'simulation_sessions', 'current_phase', "TEXT NOT NULL DEFAULT 'idle'");
    addColumnIfMissing(db, 'simulation_sessions', 'current_turn_index', 'INTEGER NOT NULL DEFAULT 0');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS simulation_checkpoints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES simulation_sessions(id) ON DELETE CASCADE,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      turn_index INTEGER NOT NULL DEFAULT 0,
      phase TEXT NOT NULL DEFAULT 'idle',
      world_day INTEGER NOT NULL DEFAULT 1,
      world_minute INTEGER NOT NULL DEFAULT 0,
      pending_queue_json TEXT NOT NULL DEFAULT '[]',
      actor_plans_json TEXT NOT NULL DEFAULT '[]',
      completed_actions_json TEXT NOT NULL DEFAULT '[]',
      budgets_json TEXT NOT NULL DEFAULT '{}',
      state_snapshot_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE(session_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_sim_checkpoints_session_seq
      ON simulation_checkpoints(session_id, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_sim_checkpoints_book
      ON simulation_checkpoints(book_id, id DESC);

    CREATE TABLE IF NOT EXISTS simulation_action_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      idempotency_key TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL REFERENCES simulation_sessions(id) ON DELETE CASCADE,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      turn_index INTEGER NOT NULL DEFAULT 0,
      phase TEXT NOT NULL DEFAULT '',
      action_type TEXT NOT NULL DEFAULT '',
      resource_deducted INTEGER NOT NULL DEFAULT 0 CHECK(resource_deducted IN (0, 1)),
      event_delivered INTEGER NOT NULL DEFAULT 0 CHECK(event_delivered IN (0, 1)),
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sim_action_ledger_session
      ON simulation_action_ledger(session_id, turn_index, id);

    CREATE TABLE IF NOT EXISTS simulation_llm_cassettes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES simulation_sessions(id) ON DELETE CASCADE,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      turn_index INTEGER NOT NULL DEFAULT 0,
      step_key TEXT NOT NULL,
      request_hash TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      prompt_json TEXT NOT NULL DEFAULT '{}',
      response_json TEXT NOT NULL DEFAULT '{}',
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sim_cassettes_lookup
      ON simulation_llm_cassettes(session_id, turn_index, step_key, id);
    CREATE INDEX IF NOT EXISTS idx_sim_cassettes_hash
      ON simulation_llm_cassettes(session_id, request_hash);
  `);

  if (hasTable(db, 'llm_calls')) {
    addColumnIfMissing(db, 'llm_calls', 'simulation_id', 'TEXT NULL');
    addColumnIfMissing(db, 'llm_calls', 'cost_usd', 'REAL NOT NULL DEFAULT 0');
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_llm_calls_simulation
        ON llm_calls(simulation_id, id);
    `);
  }

  if (hasTable(db, 'timeline_branches')) {
    addColumnIfMissing(db, 'timeline_branches', 'source_sim_id', 'TEXT NULL');
    addColumnIfMissing(db, 'timeline_branches', 'source_checkpoint_id', 'INTEGER NULL');
    addColumnIfMissing(db, 'timeline_branches', 'source_turn', 'INTEGER NULL');
  }
}

function ensureStoryEventsOffscreenOrigin(db) {
  if (!hasTable(db, 'story_events')) return;
  const sql = tableSql(db, 'story_events');
  if (sql.includes("'offscreen'")) return;
  db.exec(`
    DROP TRIGGER IF EXISTS trg_story_events_causal_delete;
    DROP TABLE IF EXISTS story_events_048_new;
    CREATE TABLE story_events_048_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
      paragraph_index INTEGER,
      narrative_sequence INTEGER NOT NULL DEFAULT 0,
      importance TEXT NOT NULL DEFAULT 'normal' CHECK(importance IN ('low','normal','high','critical')),
      origin TEXT NOT NULL DEFAULT 'manual' CHECK(origin IN ('manual','proposal','advisor','import','cascade','offscreen')),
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
    INSERT INTO story_events_048_new (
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
      event_agency, preconditions_json, actor_intentions_json
    FROM story_events;
    DROP TABLE story_events;
    ALTER TABLE story_events_048_new RENAME TO story_events;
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
}

function up(db) {
  createEpistemicTransmissionsTable(db);
  upgradeCharacterRelationsTrust(db);
  upgradeCharacterBeliefs(db);
  ensureStoryEventsOffscreenOrigin(db);
  createOffscreenEvolutionTables(db);
  upgradeLongRunControlTables(db);
}

module.exports = { version, checksum, disableForeignKeys, up };
