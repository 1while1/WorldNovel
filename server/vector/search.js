// 检索器：embed(query) → 同书暴力余弦 top-k（百万字规模 <10ms）
const { embedQuery } = require('./embed');
const store = require('./store');

function computeInvNorm(vec, len) {
  let sum = 0;
  for (let i = 0; i < len; i++) sum += vec[i] * vec[i];
  const norm = Math.sqrt(sum);
  return norm > 0 ? 1 / norm : 0;
}

// options: { topK, threshold, excludeChapterId, maxPerChapter, narrativeScope, chapterId }
async function search(bookId, queryText, options = {}, dependencies = {}) {
  const topK = options.topK || 3;
  const threshold = options.threshold !== undefined ? options.threshold : 0.45;
  const maxPerChapter = options.maxPerChapter !== undefined ? Math.max(1, Number(options.maxPerChapter)) : 3;
  const scope = options.narrativeScope || require('../domain/narrativeScope').narrativeScope(bookId, options.chapterId);
  const allRows = store.getByBook(bookId);
  if (!allRows.length) return [];

  const allowedSet = scope && (scope.allowedIdSet || Array.isArray(scope.allowedIds))
    ? (scope.allowedIdSet || new Set(scope.allowedIds))
    : null;
  const hasCandidate = allRows.some(r => r.source_type === 'world_entry' || !allowedSet || allowedSet.has(r.chapter_id));
  if (!hasCandidate) return [];

  const q = await (dependencies.embedQuery || embedQuery)(queryText);
  const qLen = q.length;
  const qInvNorm = computeInvNorm(q, qLen);
  const excludeChapterId = options.excludeChapterId ? Number(options.excludeChapterId) : null;
  const isPov = scope?.epistemicMode === 'pov' && Boolean(scope.epistemic);
  const hiddenKeywords = isPov && Array.isArray(scope.epistemic.secretKeywords)
    ? scope.epistemic.secretKeywords.filter(Boolean)
    : [];

  // 解除单章仅 1 块上限：收集全部过阈值的分块并按余弦降序排序，再按 maxPerChapter 软限保留出处多样性
  const candidates = [];
  for (let idx = 0; idx < allRows.length; idx++) {
    const r = allRows[idx];
    const isWorld = r.source_type === 'world_entry';
    const chapterId = r.chapter_id;
    if (!isWorld) {
      if (allowedSet && !allowedSet.has(chapterId)) continue;
      if (excludeChapterId && chapterId === excludeChapterId) continue;
    }
    if (isPov && hiddenKeywords.length && r.text) {
      if (hiddenKeywords.some(kw => r.text.includes(kw))) continue;
    }

    const vec = r.vector;
    let score = 0;
    if (qInvNorm > 0 && vec && vec.length >= qLen) {
      const rInvNorm = r.invNorm !== undefined ? r.invNorm : computeInvNorm(vec, qLen);
      if (rInvNorm > 0) {
        let dot = 0;
        for (let i = 0; i < qLen; i++) dot += q[i] * vec[i];
        score = dot * qInvNorm * rInvNorm;
      }
    }

    if (score >= threshold) {
      candidates.push({ row: r, score });
    }
  }

  if (!candidates.length) return [];
  candidates.sort((a, b) => b.score - a.score);

  const selected = [];
  const countsBySource = new Map();
  for (const item of candidates) {
    const isWorld = item.row.source_type === 'world_entry';
    const groupKey = isWorld ? `world:${item.row.source_id}` : `ch:${item.row.chapter_id}`;
    const count = countsBySource.get(groupKey) || 0;
    if (count >= maxPerChapter) continue;
    countsBySource.set(groupKey, count + 1);
    const { vector: _vector, invNorm: _invNorm, ...rest } = item.row;
    selected.push({ ...rest, score: item.score });
    if (selected.length >= topK) break;
  }
  return selected;
}

module.exports = { search };
