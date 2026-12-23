function fuse(groups, options = {}) {
  const limit = options.limit || 12;
  const k = options.k || 60;
  const maxPerChapter = options.maxPerChapter || 3;
  const merged = new Map();
  groups.forEach(entry => {
    const isWeighted = entry && !Array.isArray(entry) && Array.isArray(entry.hits);
    const group = isWeighted ? entry.hits : (Array.isArray(entry) ? entry : []);
    const weight = isWeighted && Number.isFinite(Number(entry.weight)) ? Number(entry.weight) : 1.0;
    group.forEach((hit, rank) => {
      if (!hit || !hit.anchor) return;
      const key = hit.anchor;
      const bonus = /精确匹配/.test(hit.matchReason || '') ? 0.03 : 0;
      const graphBoost = hit.graphScore ? Math.min(0.02, Number(hit.graphScore) * 0.05) : 0;
      const score = weight * (1 / (k + rank + 1)) + bonus + graphBoost;
      if (!merged.has(key)) {
        merged.set(key, { hit: { ...hit }, score, reasons: hit.matchReason ? [hit.matchReason] : [] });
      } else {
        const existing = merged.get(key);
        existing.score += score;
        if (hit.graphScore !== undefined && existing.hit.graphScore === undefined) {
          existing.hit.graphScore = hit.graphScore;
        }
        if (hit.matchReason && !existing.reasons.includes(hit.matchReason)) {
          existing.reasons.push(hit.matchReason);
        }
      }
    });
  });
  const sorted = [...merged.values()].sort((a, b) => b.score - a.score);
  const out = [];
  const sourceCounts = new Map();
  const chapterCounts = new Map();
  for (const item of sorted) {
    const sourceCount = sourceCounts.get(item.hit.sourceType) || 0;
    const chapterId = item.hit.location && item.hit.location.chapterId;
    const chapterCount = chapterId ? chapterCounts.get(chapterId) || 0 : 0;
    if (sourceCount >= Math.max(3, Math.ceil(limit / 2))) continue;
    if (chapterId && chapterCount >= maxPerChapter) continue;
    out.push({
      ...item.hit,
      matchReason: item.reasons.length ? item.reasons.join(' + ') : item.hit.matchReason,
      relevance: Math.max(item.hit.relevance || 0, Number(item.score.toFixed(4))),
    });
    sourceCounts.set(item.hit.sourceType, sourceCount + 1);
    if (chapterId) chapterCounts.set(chapterId, chapterCount + 1);
    if (out.length >= limit) break;
  }
  return out;
}

module.exports = { fuse };
