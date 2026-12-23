// 向量存储：embeddings 表读写。向量以 Float32Array 原始字节存 BLOB。
const db = require('../db');

function toBlob(vec) {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

function fromBlob(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength / 4);
}

// 整章重建：先删后插（chunks: [{ idx, text, vector }]）
// 原子性由调用方持有：indexer 把「来源核验 + 本函数」放进同一个 db.transaction（db 不支持嵌套
// 事务，这里不自己 BEGIN——外层再包一层会直接抛错）。删与插之间失败不得留下半批或 A/B 混合。
function saveChunks(bookId, chapterId, chunks, options = {}) {
  const sourceType = options.sourceType || 'chapter_final';
  const sourceId = String(chapterId);
  db.run("DELETE FROM embeddings WHERE chapter_id = ? AND source_type != 'world_entry'", [chapterId]);
  for (const c of chunks) {
    db.run(
      `INSERT INTO embeddings
       (book_id, chapter_id, chunk_idx, text, vector, paragraph_start, paragraph_end,
        char_start, char_end, content_hash, source_revision_hash, indexed_at, source_type, source_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bookId, chapterId, c.idx, c.text, toBlob(c.vector),
        c.paragraphStart || 0, c.paragraphEnd || 0, c.charStart || 0, c.charEnd || 0,
        c.contentHash || '', c.sourceRevisionHash || '', new Date().toISOString(),
        sourceType, sourceId,
      ]
    );
  }
  byBookCache.delete(bookId);
}

function saveWorldEntryChunks(bookId, entryId, chunks) {
  const sourceId = String(entryId);
  db.run(
    "DELETE FROM embeddings WHERE book_id = ? AND source_type = 'world_entry' AND source_id = ?",
    [bookId, sourceId]
  );
  for (const c of chunks) {
    db.run(
      `INSERT INTO embeddings
       (book_id, chapter_id, chunk_idx, text, vector, paragraph_start, paragraph_end,
        char_start, char_end, content_hash, source_revision_hash, indexed_at, source_type, source_id)
       VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'world_entry', ?)`,
      [
        bookId, c.idx, c.text, toBlob(c.vector),
        c.paragraphStart || 0, c.paragraphEnd || 0, c.charStart || 0, c.charEnd || 0,
        c.contentHash || '', c.sourceRevisionHash || '', new Date().toISOString(),
        sourceId,
      ]
    );
  }
  byBookCache.delete(bookId);
}

function deleteChapter(chapterId) {
  // 先取归属再删：同步失效该书向量缓存（getByBook 缓存命中期间不能返回已删向量）
  const row = db.get("SELECT book_id FROM embeddings WHERE chapter_id = ? AND source_type != 'world_entry'", [chapterId]);
  db.run("DELETE FROM embeddings WHERE chapter_id = ? AND source_type != 'world_entry'", [chapterId]);
  if (row) byBookCache.delete(row.book_id);
}

function deleteWorldEntry(entryId) {
  const sourceId = String(entryId);
  const row = db.get("SELECT book_id FROM embeddings WHERE source_type = 'world_entry' AND source_id = ?", [sourceId]);
  db.run("DELETE FROM embeddings WHERE source_type = 'world_entry' AND source_id = ?", [sourceId]);
  if (row) byBookCache.delete(row.book_id);
}

// getByBook 读缓存（方向报告 2.1）：语义检索每次提问都全量读出该书向量 BLOB
// 并逐一解析（数千章 × 多块时 SQL 读出+Float32 解析线性上涨，而向量集合在
// 两次写之间是只读的）。TTL 60s 兜底章节改名等旁路写入的陈旧性；
// saveChunks/deleteChapter/saveWorldEntryChunks/deleteWorldEntry 主动失效。
const BY_BOOK_TTL_MS = 60_000;
const byBookCache = new Map(); // bookId -> { at, rows }

function computeInvNorm(vec) {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  const norm = Math.sqrt(sum);
  return norm > 0 ? 1 / norm : 0;
}

// 取某书全部向量（含定稿章、草稿章与世界观条目；百万字规模约 2000 行，内存暴力余弦 <10ms）
function getByBook(bookId) {
  const hit = byBookCache.get(bookId);
  if (hit && Date.now() - hit.at < BY_BOOK_TTL_MS) return hit.rows;
  const rows = db.all(`
    SELECT e.chapter_id, e.chunk_idx, e.text, e.vector, e.paragraph_start, e.paragraph_end,
           e.char_start, e.char_end, e.content_hash, e.source_revision_hash,
           e.source_type, e.source_id,
           CASE WHEN e.source_type = 'world_entry' THEN w.title ELSE c.title END AS chapter_title,
           c.locked AS chapter_locked
    FROM embeddings e
    LEFT JOIN chapters c ON c.id = e.chapter_id AND e.source_type != 'world_entry'
    LEFT JOIN world_entries w ON w.id = CAST(e.source_id AS INTEGER) AND e.source_type = 'world_entry'
    WHERE e.book_id = ?
      AND ((e.source_type = 'world_entry' AND w.id IS NOT NULL)
           OR (e.source_type != 'world_entry' AND c.id IS NOT NULL))`, [bookId])
    .map(r => {
      const vector = fromBlob(r.vector);
      return { ...r, vector, invNorm: computeInvNorm(vector) };
    });
  byBookCache.set(bookId, { at: Date.now(), rows });
  return rows;
}

function chapterChunkCount(chapterId) {
  const r = db.get("SELECT COUNT(*) AS n FROM embeddings WHERE chapter_id = ? AND source_type != 'world_entry'", [chapterId]);
  return r ? r.n : 0;
}

function worldEntryChunkCount(entryId) {
  const r = db.get("SELECT COUNT(*) AS n FROM embeddings WHERE source_type = 'world_entry' AND source_id = ?", [String(entryId)]);
  return r ? r.n : 0;
}

function bookChunkCount(bookId) {
  const r = db.get('SELECT COUNT(*) AS n FROM embeddings WHERE book_id = ?', [bookId]);
  return r ? r.n : 0;
}

function clearCache(bookId) {
  if (bookId !== undefined) byBookCache.delete(bookId);
  else byBookCache.clear();
}

module.exports = {
  saveChunks,
  saveWorldEntryChunks,
  deleteChapter,
  deleteWorldEntry,
  getByBook,
  chapterChunkCount,
  worldEntryChunkCount,
  bookChunkCount,
  clearCache,
};
