const version = 'temporal_belief_versioning_v1';
const checksum = 'sha256:temporal-belief-versioning-v1-20261223-01';

function hasColumn(db, table, column) {
  return db.all(`PRAGMA table_info(${table})`).some(col => col.name === column);
}

function addColumnIfMissing(db, table, column, ddl) {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

function upgradeCharacterBeliefs(db) {
  const tableRow = db.get(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'character_beliefs'"
  );
  if (!tableRow) return;

  const hasEffectiveChapter = hasColumn(db, 'character_beliefs', 'effective_chapter_id');
  const hasStoryTimeOrder = hasColumn(db, 'character_beliefs', 'story_time_order');
  const hasVersion = hasColumn(db, 'character_beliefs', 'version');
  const hasLegacyUnique = /UNIQUE\s*\(\s*book_id\s*,\s*character_id\s*,\s*fact_key\s*\)/i.test(tableRow.sql || '');

  if (!hasEffectiveChapter || !hasStoryTimeOrder || !hasVersion || hasLegacyUnique) {
    db.exec(`
      ALTER TABLE character_beliefs RENAME TO character_beliefs_legacy_040;

      CREATE TABLE character_beliefs (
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
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO character_beliefs (
        id, book_id, character_id, subject_kind, subject_ref, fact_key, status,
        belief_claim, secret_keywords_json, source_event_id, updated_chapter_id,
        effective_chapter_id, story_time_order, version, confidence, note,
        created_at, updated_at
      )
      SELECT
        id, book_id, character_id, subject_kind, subject_ref, fact_key, status,
        belief_claim, secret_keywords_json, source_event_id, updated_chapter_id,
        ${hasEffectiveChapter ? 'COALESCE(effective_chapter_id, updated_chapter_id)' : 'updated_chapter_id'},
        ${hasStoryTimeOrder ? 'story_time_order' : 'NULL'},
        ${hasVersion ? 'COALESCE(version, 1)' : '1'},
        confidence, note, created_at, updated_at
      FROM character_beliefs_legacy_040;

      DROP TABLE character_beliefs_legacy_040;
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
  `);
}

function extendEventProposalsForWitnesses(db) {
  const tableRow = db.get(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event_proposals'"
  );
  if (!tableRow) return;
  addColumnIfMissing(db, 'event_proposals', 'witnesses_json', "TEXT NOT NULL DEFAULT '[]'");
}

function up(db) {
  upgradeCharacterBeliefs(db);
  extendEventProposalsForWitnesses(db);
}

module.exports = { version, checksum, up };
