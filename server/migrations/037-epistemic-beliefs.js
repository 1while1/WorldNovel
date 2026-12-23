const version = 'epistemic_beliefs_v1';
const checksum = 'sha256:epistemic-beliefs-v1-20261223-01';

function createEpistemicTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS event_witnesses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
      character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      witness_role TEXT NOT NULL DEFAULT 'direct' CHECK(witness_role IN ('direct','overheard','reported','inferred')),
      chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(book_id, event_id, character_id)
    );
    CREATE INDEX IF NOT EXISTS idx_event_witnesses_book_char
      ON event_witnesses(book_id, character_id, event_id);
    CREATE INDEX IF NOT EXISTS idx_event_witnesses_event
      ON event_witnesses(event_id);
    CREATE INDEX IF NOT EXISTS idx_event_witnesses_chapter
      ON event_witnesses(book_id, chapter_id);

    CREATE TABLE IF NOT EXISTS character_beliefs (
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
      confidence REAL DEFAULT 1.0,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(book_id, character_id, fact_key)
    );
    CREATE INDEX IF NOT EXISTS idx_character_beliefs_book_char_status
      ON character_beliefs(book_id, character_id, status);
    CREATE INDEX IF NOT EXISTS idx_character_beliefs_source_event
      ON character_beliefs(source_event_id);
    CREATE INDEX IF NOT EXISTS idx_character_beliefs_subject
      ON character_beliefs(book_id, subject_kind, subject_ref);
  `);
}

function up(db) {
  createEpistemicTables(db);
}

module.exports = { version, checksum, up };
