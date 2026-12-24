const version = 'epistemic_ledger_and_tom_v1';
const checksum = 'sha256:epistemic-ledger-and-tom-v1-20261223-01';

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

function parseKeywords(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map(item => String(item || '').trim()).filter(Boolean))];
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return [...new Set(parsed.map(item => String(item || '').trim()).filter(Boolean))];
      }
    } catch (_) {
      return [...new Set(raw.split(/[,，、;\n]+/).map(item => item.trim()).filter(Boolean))];
    }
  }
  return [];
}

function rebuildStoryEventChanges(db) {
  if (!hasTable(db, 'story_event_changes')) return;
  const sql = tableSql(db, 'story_event_changes');
  if (sql.includes("'belief_update'")) return;

  db.exec(`
    DROP TABLE IF EXISTS story_event_changes_043_new;
    CREATE TABLE story_event_changes_043_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      change_kind TEXT NOT NULL CHECK(change_kind IN ('character_state','relation','world_entity_state','thread_transition','plot_event','belief_update')),
      subject_ref TEXT NOT NULL,
      field_key TEXT NOT NULL,
      old_value_json TEXT NOT NULL DEFAULT 'null',
      new_value_json TEXT NOT NULL DEFAULT 'null',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO story_event_changes_043_new (
      id, event_id, book_id, change_kind, subject_ref, field_key,
      old_value_json, new_value_json, metadata_json, sort_order
    )
    SELECT
      id, event_id, book_id, change_kind, subject_ref, field_key,
      old_value_json, new_value_json, metadata_json, sort_order
    FROM story_event_changes;
    DROP TABLE story_event_changes;
    ALTER TABLE story_event_changes_043_new RENAME TO story_event_changes;
    CREATE INDEX IF NOT EXISTS idx_event_changes_subject
      ON story_event_changes(book_id, change_kind, subject_ref, field_key, event_id);
    CREATE INDEX IF NOT EXISTS idx_story_event_changes_event
      ON story_event_changes(event_id, sort_order, id);
  `);
}

function rebuildEventProposalChanges(db) {
  if (!hasTable(db, 'event_proposal_changes')) return;
  const sql = tableSql(db, 'event_proposal_changes');
  if (sql.includes("'belief_update'")) return;

  db.exec(`
    DROP TABLE IF EXISTS event_proposal_changes_043_new;
    CREATE TABLE event_proposal_changes_043_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      proposal_id INTEGER NOT NULL REFERENCES event_proposals(id) ON DELETE CASCADE,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      change_kind TEXT NOT NULL CHECK(change_kind IN ('character_state','relation','world_entity_state','thread_transition','plot_event','belief_update')),
      subject_ref TEXT NOT NULL,
      field_key TEXT NOT NULL,
      old_value_json TEXT NOT NULL DEFAULT 'null',
      new_value_json TEXT NOT NULL DEFAULT 'null',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO event_proposal_changes_043_new (
      id, proposal_id, book_id, change_kind, subject_ref, field_key,
      old_value_json, new_value_json, metadata_json, sort_order
    )
    SELECT
      id, proposal_id, book_id, change_kind, subject_ref, field_key,
      old_value_json, new_value_json, metadata_json, sort_order
    FROM event_proposal_changes;
    DROP TABLE event_proposal_changes;
    ALTER TABLE event_proposal_changes_043_new RENAME TO event_proposal_changes;
    CREATE INDEX IF NOT EXISTS idx_event_proposal_changes_proposal
      ON event_proposal_changes(proposal_id, sort_order, id);
  `);
}

function rebuildProjectionWatermarks(db) {
  if (!hasTable(db, 'projection_watermarks')) return;
  const sql = tableSql(db, 'projection_watermarks');
  if (sql.includes("'character_beliefs'") && sql.includes("'event_witnesses'")) return;

  db.exec(`
    DROP TABLE IF EXISTS projection_watermarks_043_new;
    CREATE TABLE projection_watermarks_043_new (
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      projection_name TEXT NOT NULL CHECK(projection_name IN ('character_state','relations','world_entities','story_threads','character_beliefs','event_witnesses')),
      last_event_id INTEGER NOT NULL DEFAULT 0,
      rebuilt_at TEXT,
      checksum TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (book_id, projection_name)
    );
    INSERT INTO projection_watermarks_043_new (
      book_id, projection_name, last_event_id, rebuilt_at, checksum
    )
    SELECT
      book_id, projection_name, last_event_id, rebuilt_at, checksum
    FROM projection_watermarks;
    DROP TABLE projection_watermarks;
    ALTER TABLE projection_watermarks_043_new RENAME TO projection_watermarks;
  `);
}

function upgradeCharacterBeliefs(db) {
  if (!hasTable(db, 'character_beliefs')) return;

  const hasBeliefOrder = hasColumn(db, 'character_beliefs', 'belief_order');
  const hasAboutChar = hasColumn(db, 'character_beliefs', 'about_character_id');
  const hasAttrStatus = hasColumn(db, 'character_beliefs', 'attributed_status');
  const hasRevReason = hasColumn(db, 'character_beliefs', 'revision_reason');
  const hasSourceChar = hasColumn(db, 'character_beliefs', 'source_character_id');
  const hasSupersedes = hasColumn(db, 'character_beliefs', 'supersedes_belief_id');
  const hasLastEvent = hasColumn(db, 'character_beliefs', 'last_event_id');
  const hasBranchId = hasColumn(db, 'character_beliefs', 'branch_id');
  const sql = tableSql(db, 'character_beliefs');
  const hasConsistencyCheck = /belief_order\s*=\s*2\s+AND\s+about_character_id\s+IS\s+NOT\s+NULL/i.test(sql);

  if (
    !hasBeliefOrder || !hasAboutChar || !hasAttrStatus || !hasRevReason ||
    !hasSourceChar || !hasSupersedes || !hasLastEvent || !hasBranchId || !hasConsistencyCheck
  ) {
    const hasEffectiveChapter = hasColumn(db, 'character_beliefs', 'effective_chapter_id');
    const hasStoryTimeOrder = hasColumn(db, 'character_beliefs', 'story_time_order');
    const hasVersion = hasColumn(db, 'character_beliefs', 'version');

    db.exec(`
      DROP TABLE IF EXISTS character_beliefs_043_new;
      CREATE TABLE character_beliefs_043_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        subject_kind TEXT NOT NULL DEFAULT 'fact' CHECK(subject_kind IN ('event','relation','character_state','fact')),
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
        confidence REAL DEFAULT 1.0,
        note TEXT NOT NULL DEFAULT '',
        belief_order INTEGER NOT NULL DEFAULT 1 CHECK (belief_order IN (1, 2)),
        about_character_id INTEGER NULL REFERENCES characters(id) ON DELETE CASCADE,
        attributed_status TEXT NULL CHECK (attributed_status IS NULL OR attributed_status IN ('known', 'suspected', 'false_belief', 'unknown')),
        revision_reason TEXT NOT NULL DEFAULT '',
        source_character_id INTEGER NULL REFERENCES characters(id) ON DELETE SET NULL,
        supersedes_belief_id INTEGER NULL REFERENCES character_beliefs(id) ON DELETE SET NULL,
        last_event_id INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL,
        branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK ((belief_order = 1 AND about_character_id IS NULL) OR (belief_order = 2 AND about_character_id IS NOT NULL AND attributed_status IS NOT NULL))
      );

      INSERT INTO character_beliefs_043_new (
        id, book_id, character_id, subject_kind, subject_ref, fact_key, status,
        belief_claim, secret_keywords_json, source_event_id, updated_chapter_id,
        effective_chapter_id, story_time_order, version, confidence, note,
        belief_order, about_character_id, attributed_status, revision_reason,
        source_character_id, supersedes_belief_id, last_event_id, branch_id,
        created_at, updated_at
      )
      SELECT
        id, book_id, character_id, subject_kind, subject_ref, fact_key, status,
        belief_claim, secret_keywords_json, source_event_id, updated_chapter_id,
        ${hasEffectiveChapter ? 'COALESCE(effective_chapter_id, updated_chapter_id)' : 'updated_chapter_id'},
        ${hasStoryTimeOrder ? 'story_time_order' : 'NULL'},
        ${hasVersion ? 'COALESCE(version, 1)' : '1'},
        confidence, note,
        ${hasBeliefOrder ? 'COALESCE(belief_order, 1)' : '1'},
        ${hasAboutChar ? 'about_character_id' : 'NULL'},
        ${hasAttrStatus ? 'attributed_status' : 'NULL'},
        ${hasRevReason ? "COALESCE(revision_reason, '')" : "''"},
        ${hasSourceChar ? 'source_character_id' : 'NULL'},
        ${hasSupersedes ? 'supersedes_belief_id' : 'NULL'},
        ${hasLastEvent ? 'last_event_id' : 'NULL'},
        ${hasBranchId ? 'branch_id' : 'NULL'},
        created_at, updated_at
      FROM character_beliefs;

      DROP TABLE character_beliefs;
      ALTER TABLE character_beliefs_043_new RENAME TO character_beliefs;
    `);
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
  `);
}

function upgradeEventWitnesses(db) {
  if (!hasTable(db, 'event_witnesses')) return;
  addColumnIfMissing(
    db,
    'event_witnesses',
    'visibility',
    "TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'covert', 'private'))"
  );
  addColumnIfMissing(
    db,
    'event_witnesses',
    'branch_id',
    'INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE'
  );
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_event_witnesses_branch
      ON event_witnesses(book_id, branch_id);
  `);
  // Backfill branch_id on existing witnesses whose event belongs to a timeline branch
  if (hasTable(db, 'story_events')) {
    db.exec(`
      UPDATE event_witnesses
      SET branch_id = (
        SELECT e.branch_id FROM story_events e WHERE e.id = event_witnesses.event_id
      )
      WHERE branch_id IS NULL
        AND EXISTS (
          SELECT 1 FROM story_events e
          WHERE e.id = event_witnesses.event_id AND e.branch_id IS NOT NULL
        );
    `);
  }
}

function backfillLegacyBeliefs(db) {
  if (!hasTable(db, 'character_beliefs') || !hasTable(db, 'story_events') || !hasTable(db, 'story_event_changes')) {
    return;
  }
  const legacyRows = db.all(`
    SELECT cb.*
    FROM character_beliefs cb
    LEFT JOIN chapters c ON c.id = COALESCE(cb.effective_chapter_id, cb.updated_chapter_id)
    LEFT JOIN volumes v ON v.id = c.volume_id
    WHERE cb.last_event_id IS NULL
    ORDER BY
      cb.book_id,
      CASE WHEN cb.story_time_order IS NULL THEN 1 ELSE 0 END,
      cb.story_time_order,
      CASE WHEN COALESCE(cb.effective_chapter_id, cb.updated_chapter_id) IS NULL THEN 1 ELSE 0 END,
      COALESCE(v.sort_order, 2147483647),
      COALESCE(c.sort_order, 2147483647),
      cb.version,
      cb.id
  `);
  if (!legacyRows.length) return;

  for (const row of legacyRows) {
    const effectiveChapterId = row.effective_chapter_id != null
      ? Number(row.effective_chapter_id)
      : (row.updated_chapter_id != null ? Number(row.updated_chapter_id) : null);
    const createdAt = row.created_at || new Date().toISOString();
    const title = `导入角色认知：${row.fact_key}`;
    const summary = row.belief_claim || row.note || row.fact_key;

    const insertedEvent = db.run(
      `INSERT INTO story_events
       (book_id, title, summary, chapter_id, story_time_order, branch_id,
        narrative_sequence, importance, origin, source_stale, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'normal', 'import', 0, 'migration', ?)`,
      [
        row.book_id,
        title,
        summary,
        effectiveChapterId,
        row.story_time_order != null ? Number(row.story_time_order) : null,
        row.branch_id != null ? Number(row.branch_id) : null,
        createdAt,
      ]
    );
    const eventId = insertedEvent.lastInsertRowid;

    const changePayload = {
      op: 'upsert',
      character_id: Number(row.character_id),
      subject_kind: row.subject_kind || 'fact',
      subject_ref: row.subject_ref || '',
      fact_key: row.fact_key,
      status: row.status,
      belief_order: Number(row.belief_order || 1),
      about_character_id: row.about_character_id != null ? Number(row.about_character_id) : null,
      attributed_status: row.attributed_status || null,
      belief_claim: row.belief_claim || '',
      secret_keywords: parseKeywords(row.secret_keywords_json),
      source_event_id: row.source_event_id != null ? Number(row.source_event_id) : null,
      effective_chapter_id: effectiveChapterId,
      story_time_order: row.story_time_order != null ? Number(row.story_time_order) : null,
      confidence: row.confidence != null ? Number(row.confidence) : 1.0,
      note: row.note || '',
      revision_reason: row.revision_reason || '',
      source_character_id: row.source_character_id != null ? Number(row.source_character_id) : null,
    };

    db.run(
      `INSERT INTO story_event_changes
       (event_id, book_id, change_kind, subject_ref, field_key,
        old_value_json, new_value_json, metadata_json, sort_order)
       VALUES (?, ?, 'belief_update', ?, ?, 'null', ?, ?, 0)`,
      [
        eventId,
        row.book_id,
        String(row.character_id),
        row.fact_key,
        JSON.stringify(changePayload),
        JSON.stringify({ backfilled_from_belief_id: Number(row.id) }),
      ]
    );

    db.run(
      'UPDATE character_beliefs SET last_event_id = ? WHERE id = ?',
      [eventId, row.id]
    );
  }
}

function up(db) {
  rebuildStoryEventChanges(db);
  rebuildEventProposalChanges(db);
  rebuildProjectionWatermarks(db);
  upgradeCharacterBeliefs(db);
  upgradeEventWitnesses(db);
  backfillLegacyBeliefs(db);
}

module.exports = { version, checksum, up };
