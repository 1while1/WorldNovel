const BATCH_CHUNK_SIZE = 500;

function queryInChunks(ids, runChunk, chunkSize = BATCH_CHUNK_SIZE) {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const size = Math.max(1, Math.min(BATCH_CHUNK_SIZE, chunkSize));
  const results = [];
  for (let i = 0; i < ids.length; i += size) {
    const chunk = ids.slice(i, i + size);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = runChunk(chunk, placeholders);
    if (rows && rows.length) {
      for (const row of rows) results.push(row);
    }
  }
  return results;
}

module.exports = {
  BATCH_CHUNK_SIZE,
  queryInChunks,
};
