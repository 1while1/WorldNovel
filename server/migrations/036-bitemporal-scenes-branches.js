const version = 'bitemporal_scenes_branches_v1';
const checksum = 'sha256:bitemporal-scenes-branches-v1-20261223-01';

function hasTable(db, name) {
  return Boolean(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]));
}

function hasColumn(db, table, column) {
  if (!hasTable(db, table)) return false;
  return db.all(`PRAGMA table_info(${table})`).some(col => col.name === column);
}

function addColumnIfMissing(db, table, column, definition) {
  if (!hasTable(db, table) || hasColumn(db, table, column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function createBitemporalTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS scenes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
      scene_order INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL DEFAULT '',
      pov_character_id INTEGER REFERENCES characters(id) ON DELETE SET NULL,
      location_entity_id INTEGER REFERENCES world_entities(id) ON DELETE SET NULL,
      location_label TEXT NOT NULL DEFAULT '',
      abstract_act TEXT NOT NULL DEFAULT '',
      story_time_order REAL,
      story_time_label TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_scenes_book_chapter
      ON scenes(book_id, chapter_id, scene_order, id);
    CREATE INDEX IF NOT EXISTS idx_scenes_book_story_time
      ON scenes(book_id, story_time_order, scene_order, id);

    CREATE TABLE IF NOT EXISTS timeline_branches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived','promoted')),
      fork_chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
      fork_scene_id INTEGER REFERENCES scenes(id) ON DELETE SET NULL,
      fork_story_time_order REAL,
      fork_event_id INTEGER REFERENCES story_events(id) ON DELETE SET NULL,
      created_by TEXT NOT NULL DEFAULT 'author',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(book_id, name)
    );
    CREATE INDEX IF NOT EXISTS idx_timeline_branches_book
      ON timeline_branches(book_id, status, id);

    CREATE TABLE IF NOT EXISTS branch_event_tombstones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      branch_id INTEGER NOT NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      canonical_event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      UNIQUE(branch_id, canonical_event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_branch_tombstones_branch
      ON branch_event_tombstones(branch_id);

    CREATE TABLE IF NOT EXISTS event_causal_edges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      source_event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
      target_event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
      edge_type TEXT NOT NULL CHECK(edge_type IN ('caused_by','enables','prevents','resolves')),
      branch_id INTEGER REFERENCES timeline_branches(id) ON DELETE CASCADE,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      CHECK(source_event_id != target_event_id),
      UNIQUE(book_id, source_event_id, target_event_id, edge_type)
    );
    CREATE INDEX IF NOT EXISTS idx_causal_edges_source
      ON event_causal_edges(book_id, source_event_id);
    CREATE INDEX IF NOT EXISTS idx_causal_edges_target
      ON event_causal_edges(book_id, target_event_id);
  `);
}

function extendStoryEvents(db) {
  addColumnIfMissing(db, 'story_events', 'scene_id', 'INTEGER REFERENCES scenes(id) ON DELETE SET NULL');
  addColumnIfMissing(db, 'story_events', 'story_time_order', 'REAL');
  addColumnIfMissing(db, 'story_events', 'story_time_label', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'story_events', 'branch_id', 'INTEGER REFERENCES timeline_branches(id) ON DELETE CASCADE');
  addColumnIfMissing(db, 'story_events', 'replaces_canonical_event_id', 'INTEGER REFERENCES story_events(id) ON DELETE SET NULL');
  addColumnIfMissing(db, 'story_events', 'causal_review_needed', 'INTEGER NOT NULL DEFAULT 0 CHECK(causal_review_needed IN (0, 1))');
  addColumnIfMissing(db, 'story_events', 'causal_review_reason', "TEXT NOT NULL DEFAULT ''");

  if (hasTable(db, 'story_events')) {
    db.exec(`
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
}

function extendEventProposals(db) {
  addColumnIfMissing(db, 'event_proposals', 'scene_id', 'INTEGER REFERENCES scenes(id) ON DELETE SET NULL');
  addColumnIfMissing(db, 'event_proposals', 'story_time_order', 'REAL');
  addColumnIfMissing(db, 'event_proposals', 'story_time_label', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'event_proposals', 'source_branch_id', 'INTEGER REFERENCES timeline_branches(id) ON DELETE SET NULL');
  addColumnIfMissing(db, 'event_proposals', 'source_branch_event_id', 'INTEGER REFERENCES story_events(id) ON DELETE SET NULL');
}

function up(db) {
  createBitemporalTables(db);
  extendStoryEvents(db);
  extendEventProposals(db);
}

module.exports = { version, checksum, up };
