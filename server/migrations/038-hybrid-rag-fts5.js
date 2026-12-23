const version = 'hybrid_rag_fts5_v1';
const checksum = 'sha256:hybrid-rag-fts5-v1-20261223-01';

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

function extendEmbeddings(db) {
  addColumnIfMissing(db, 'embeddings', 'source_type', "TEXT NOT NULL DEFAULT 'chapter_final'");
  addColumnIfMissing(db, 'embeddings', 'source_id', "TEXT NOT NULL DEFAULT ''");
  if (hasTable(db, 'embeddings')) {
    db.run(
      "UPDATE embeddings SET source_id = CAST(chapter_id AS TEXT) WHERE source_id = '' AND chapter_id > 0"
    );
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_embeddings_book_source
        ON embeddings(book_id, source_type, source_id)
    `);
  }
}

function createEvidenceFtsTable(db) {
  if (hasTable(db, 'evidence_fts')) return;
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS evidence_fts USING fts5(
        book_id UNINDEXED,
        source_type UNINDEXED,
        source_id UNINDEXED,
        chapter_id UNINDEXED,
        anchor UNINDEXED,
        title,
        body,
        tokens,
        tokenize = 'unicode61'
      )
    `);
  } catch (err) {
    // Graceful degradation when the host SQLite build omits FTS5.
    console.warn('[migrations] FTS5 不可用，跳过 evidence_fts 建表，将自动降级为内存词法检索:', err.message);
  }
}

function up(db) {
  extendEmbeddings(db);
  createEvidenceFtsTable(db);
}

module.exports = { version, checksum, up };
