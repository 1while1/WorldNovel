const version = 'persistent_graph_cache_v1';
const checksum = 'sha256:persistent-graph-cache-v1-20261224-01';

function up(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS graph_nodes (
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      node_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      chapter_id INTEGER NULL,
      story_time_order REAL NULL,
      branch_id INTEGER NULL,
      superseded INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL DEFAULT '',
      quote TEXT NOT NULL DEFAULT '',
      context TEXT NOT NULL DEFAULT '',
      secrecy TEXT NOT NULL DEFAULT 'public',
      location_json TEXT NULL,
      stale INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (book_id, node_key)
    );

    CREATE INDEX IF NOT EXISTS idx_graph_nodes_book_type
      ON graph_nodes(book_id, source_type);

    CREATE INDEX IF NOT EXISTS idx_graph_nodes_book_chapter
      ON graph_nodes(book_id, chapter_id);

    CREATE TABLE IF NOT EXISTS graph_edges (
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      src_key TEXT NOT NULL,
      dst_key TEXT NOT NULL,
      edge_kind TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0,
      chapter_id INTEGER NULL,
      branch_id INTEGER NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_graph_edges_book_src
      ON graph_edges(book_id, src_key);

    CREATE INDEX IF NOT EXISTS idx_graph_edges_book_dst
      ON graph_edges(book_id, dst_key);

    CREATE TABLE IF NOT EXISTS graph_meta (
      book_id INTEGER PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
      graph_revision INTEGER NOT NULL DEFAULT 0,
      hydrated INTEGER NOT NULL DEFAULT 0,
      last_rebuilt_at TEXT NULL
    );
  `);
}

module.exports = { version, checksum, up };
