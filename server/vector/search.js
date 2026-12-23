// 检索器：embed(query) → 同书暴力余弦 top-k（百万字规模 <10ms）
const { embedQuery } = require('./embed');
const store = require('./store');

function computeInvNorm(vec, len) {
  let sum = 0;
  for (let i = 0; i < len; i++) sum += vec[i] * vec[i];
  const norm = Math.sqrt(sum);
  return norm > 0 ? 1 / norm : 0;
}

// options: { topK, threshold, excludeChapterId }
async function search(bookId, queryText, options = {}, dependencies = {}) {
  const topK = options.topK || 3;
  const threshold = options.threshold !== undefined ? options.threshold : 0.45;
  const scope = options.narrativeScope || require('../domain/narrativeScope').narrativeScope(bookId, options.chapterId);
  const allRows = store.getByBook(bookId);
  if (!allRows.length) return [];

  const allowedSet = scope && (scope.allowedIdSet || Array.isArray(scope.allowedIds))
    ? (scope.allowedIdSet || new Set(scope.allowedIds))
    : null;
  if (allowedSet && !allRows.some(r => allowedSet.has(r.chapter_id))) return [];

  const q = await (dependencies.embedQuery || embedQuery)(queryText);
  const qLen = q.length;
  const qInvNorm = computeInvNorm(q, qLen);
  const excludeChapterId = options.excludeChapterId;

  // 同章最多保留 1 块，保证出处多样性：单遍扫描记录每章最高分块
  const bestByChapter = new Map();
  for (let idx = 0; idx < allRows.length; idx++) {
    const r = allRows[idx];
    const chapterId = r.chapter_id;
    if (allowedSet && !allowedSet.has(chapterId)) continue;
    if (excludeChapterId && chapterId === excludeChapterId) continue;

    const vec = r.vector;
    let score = 0;
    if (qInvNorm > 0) {
      const rInvNorm = r.invNorm !== undefined ? r.invNorm : computeInvNorm(vec, qLen);
      if (rInvNorm > 0) {
        let dot = 0;
        for (let i = 0; i < qLen; i++) dot += q[i] * vec[i];
        score = dot * qInvNorm * rInvNorm;
      }
    }

    if (score >= threshold) {
      const prev = bestByChapter.get(chapterId);
      if (!prev || score > prev.score) {
        bestByChapter.set(chapterId, { row: r, score });
      }
    }
  }

  if (!bestByChapter.size) return [];
  const winners = Array.from(bestByChapter.values());
  winners.sort((a, b) => b.score - a.score);
  return winners.slice(0, topK).map(({ row, score }) => {
    const { vector: _vector, invNorm: _invNorm, ...rest } = row;
    return { ...rest, score };
  });
}

module.exports = { search };
