const semanticSearch = require('../vector/search');
const anchors = require('./anchors');
const { searchStructured } = require('./structured');
const { searchDrafts } = require('./draftLexical');
const { searchFts } = require('./ftsIndex');
const { expandWithGraphPpr } = require('./graphRag');
const { fuse } = require('./fusion');
const db = require('../db');
const { narrativeScope, allowsHit } = require('../domain/narrativeScope');

function semanticHit(row) {
  if (row.source_type === 'world_entry') {
    const worldId = row.source_id || row.world_entry_id;
    return {
      anchor: anchors.world(worldId),
      sourceType: 'world',
      sourceId: String(worldId),
      title: `世界观 · ${row.chapter_title || ''}`,
      quote: row.text,
      context: row.text,
      trustClass: 'canon',
      canonicalStatus: 'canonical',
      relevance: Number(row.score || 0),
      matchReason: '世界观语义匹配',
      location: null,
      stale: false,
    };
  }
  const isDraft = row.source_type === 'chapter_draft' || row.chapter_locked === 0;
  return {
    anchor: anchors.chapterAnchor(row.chapter_id, row.paragraph_start || 0, row.source_revision_hash || ''),
    sourceType: isDraft ? 'chapter_draft' : 'chapter_final',
    sourceId: String(row.chapter_id),
    title: `${isDraft ? '草稿' : '定稿'} · ${row.chapter_title}`,
    quote: row.text,
    context: row.text,
    trustClass: isDraft ? 'draft' : 'final_text',
    canonicalStatus: isDraft ? 'noncanonical' : 'canonical',
    relevance: Number(row.score || 0),
    matchReason: isDraft ? '草稿正文语义匹配' : '定稿正文语义匹配',
    location: {
      chapterId: row.chapter_id,
      paragraphIndex: row.paragraph_start || 0,
      charStart: row.char_start || 0,
      charEnd: row.char_end || 0,
      revisionHash: row.source_revision_hash || '',
    },
    stale: false,
  };
}

function enrichEventHitsTemporalMeta(bookId, hits) {
  if (!Array.isArray(hits) || hits.length === 0) return hits;
  const missingIds = [];
  for (const hit of hits) {
    if ((hit.sourceType === 'event' || hit.sourceType === 'story_event')
      && (hit.location?.storyTimeOrder === undefined || hit.location?.storyTimeOrder === null || hit.branchId === undefined)) {
      const eid = Number(hit.sourceId);
      if (Number.isInteger(eid) && eid > 0) missingIds.push(eid);
    }
  }
  if (!missingIds.length) return hits;
  const uniqueIds = [...new Set(missingIds)];
  const placeholders = uniqueIds.map(() => '?').join(',');
  let rows = [];
  try {
    rows = db.all(
      `SELECT e.id, e.branch_id, COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
       FROM story_events e
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       WHERE e.book_id = ? AND e.id IN (${placeholders})`,
      [bookId, ...uniqueIds]
    );
  } catch (_) {
    return hits;
  }
  const byId = new Map(rows.map(r => [Number(r.id), r]));
  return hits.map(hit => {
    if (hit.sourceType !== 'event' && hit.sourceType !== 'story_event') return hit;
    const row = byId.get(Number(hit.sourceId));
    if (!row) return hit;
    const nextLocation = hit.location ? { ...hit.location } : null;
    if (nextLocation && nextLocation.storyTimeOrder == null && row.effective_story_time_order != null) {
      nextLocation.storyTimeOrder = Number(row.effective_story_time_order);
    }
    const nextBranchId = hit.branchId !== undefined ? hit.branchId : (row.branch_id != null ? Number(row.branch_id) : null);
    if (nextLocation === hit.location && nextBranchId === hit.branchId) return hit;
    return {
      ...hit,
      ...(nextBranchId != null ? { branchId: nextBranchId } : {}),
      location: nextLocation || (row.effective_story_time_order != null ? { storyTimeOrder: Number(row.effective_story_time_order) } : null),
    };
  });
}

async function searchEvidence(bookId, query, options = {}, dependencies = {}) {
  const scope = options.narrativeScope || narrativeScope(bookId, options.chapterId, null, {
    viewerCharacterId: options.viewerCharacterId !== undefined ? options.viewerCharacterId : options.viewer_character_id,
    povCharacterId: options.povCharacterId !== undefined ? options.povCharacterId : options.pov_character_id,
    epistemicMode: options.epistemicMode !== undefined ? options.epistemicMode : options.epistemic_mode,
    branchId: options.branchId !== undefined ? options.branchId : options.branch_id,
    sceneId: options.sceneId !== undefined ? options.sceneId : options.scene_id,
    storyTimeOrder: options.storyTimeOrder !== undefined ? options.storyTimeOrder : options.story_time_order,
  });
  const branchId = scope?.branchId ?? (options.branchId !== undefined ? options.branchId : options.branch_id);
  const storyTimeOrder = scope?.storyTimeOrder ?? (options.storyTimeOrder !== undefined ? options.storyTimeOrder : options.story_time_order);
  const structured = (dependencies.structured || searchStructured)(bookId, query, {
    limit: 20,
    narrativeScope: scope,
    branchId,
    storyTimeOrder,
  });
  const draft = (dependencies.draft || searchDrafts)(bookId, query, {
    limit: 20,
    excludeChapterId: options.excludeChapterId,
    chapterId: options.chapterId,
    narrativeScope: scope,
  });
  let fts = [];
  try {
    const runFts = dependencies.fts || searchFts;
    fts = runFts(bookId, query, {
      limit: 20,
      excludeChapterId: options.excludeChapterId,
      chapterId: options.chapterId,
      narrativeScope: scope,
      branchId,
      storyTimeOrder,
    });
  } catch (_) {
    fts = [];
  }
  const degraded = [];
  let semantic = [];
  try {
    const search = dependencies.semantic || semanticSearch.search;
    semantic = (await search(bookId, query, {
      topK: 12,
      excludeChapterId: options.excludeChapterId,
      narrativeScope: scope,
    })).map(semanticHit);
  } catch (err) {
    degraded.push('semantic');
  }
  // 索引缺口显性化（方向报告 3.2）：定稿章未被全部索引时标记 semantic 降级并给出覆盖数。
  const lockedCount = db.get(
    "SELECT COUNT(*) AS n FROM chapters WHERE book_id = ? AND locked = 1 AND content != ''",
    [bookId]
  ).n;
  const indexedCount = db.get(
    "SELECT COUNT(DISTINCT chapter_id) AS n FROM embeddings WHERE book_id = ? AND source_type = 'chapter_final' AND chapter_id > 0",
    [bookId]
  ).n;
  const semanticCoverage = { indexed: indexedCount, locked: lockedCount };
  if (lockedCount > indexedCount && !degraded.includes('semantic')) {
    degraded.push('semantic');
  }

  const enrichedFts = (scope?.storyTimeOrder != null || scope?.branchId != null)
    ? enrichEventHitsTemporalMeta(bookId, fts)
    : fts;
  const scopedStructured = structured.filter(hit => allowsHit(scope, hit));
  const scopedFts = enrichedFts.filter(hit => allowsHit(scope, hit));
  const scopedSemantic = semantic.filter(hit => allowsHit(scope, hit));
  const scopedDraft = draft.filter(hit => allowsHit(scope, hit));

  // 进程内实体-段落知识图谱 + 有界个性化 PageRank 多跳扩展
  let graphHits = [];
  try {
    const seeds = [...scopedStructured.slice(0, 6), ...scopedFts.slice(0, 6), ...scopedSemantic.slice(0, 6), ...scopedDraft.slice(0, 4)];
    const runGraph = dependencies.graph || expandWithGraphPpr;
    const rawGraphHits = runGraph(bookId, seeds, {
      limit: 16,
      excludeChapterId: options.excludeChapterId,
      chapterId: options.chapterId,
      narrativeScope: scope,
      branchId,
      storyTimeOrder,
    });
    const enrichedGraph = (scope?.storyTimeOrder != null || scope?.branchId != null)
      ? enrichEventHitsTemporalMeta(bookId, rawGraphHits)
      : rawGraphHits;
    graphHits = enrichedGraph.filter(hit => allowsHit(scope, hit));
  } catch (_) {
    graphHits = [];
  }

  const sourceTypes = Array.isArray(options.sourceTypes) ? new Set(options.sourceTypes) : null;
  const channels = [
    { hits: scopedStructured, weight: 1.0 },
    { hits: scopedFts, weight: 1.05 },
    { hits: scopedSemantic, weight: 1.0 },
    { hits: scopedDraft, weight: 0.9 },
    { hits: graphHits, weight: 0.85 },
  ];
  const hits = fuse(channels, { limit: options.topK || 12 })
    .filter(hit => !sourceTypes || sourceTypes.has(hit.sourceType));
  return { hits, degraded, semantic_coverage: semanticCoverage, budgets: { structured: 5, final: 5, draft: 2 } };
}

module.exports = { searchEvidence, semanticHit };
