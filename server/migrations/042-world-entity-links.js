const version = 'world_entity_links_v1';
const checksum = 'sha256:world-entity-links-v1-20261223-01';

function createWorldEntityLinksTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS world_entity_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      source_entity_id INTEGER NOT NULL REFERENCES world_entities(id) ON DELETE CASCADE,
      target_entity_id INTEGER NOT NULL REFERENCES world_entities(id) ON DELETE CASCADE,
      link_type TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      symmetric INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      valid_from_event_id INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL,
      valid_to_event_id INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL,
      branch_id INTEGER NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(source_entity_id != target_entity_id)
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_world_entity_links_book_source ON world_entity_links(book_id, source_entity_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_world_entity_links_book_target ON world_entity_links(book_id, target_entity_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_world_entity_links_book_type ON world_entity_links(book_id, link_type)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_world_entity_links_book_branch ON world_entity_links(book_id, branch_id)');
}

function up(db) {
  createWorldEntityLinksTable(db);
}

module.exports = { version, checksum, up };
