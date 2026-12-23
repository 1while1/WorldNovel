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

async function searchEvidence(bookId, query, options = {}, dependencies = {}) {
  const scope = options.narrativeScope || narrativeScope(bookId, options.chapterId, null, {
    viewerCharacterId: options.viewerCharacterId,
    epistemicMode: options.epistemicMode,
  });
  const structured = (dependencies.structured || searchStructured)(bookId, query, {
    limit: 20,
    narrativeScope: scope,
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

  const scopedStructured = structured.filter(hit => allowsHit(scope, hit));
  const scopedFts = fts.filter(hit => allowsHit(scope, hit));
  const scopedSemantic = semantic.filter(hit => allowsHit(scope, hit));
  const scopedDraft = draft.filter(hit => allowsHit(scope, hit));

  // 进程内实体-段落知识图谱 + 有界个性化 PageRank 多跳扩展
  let graphHits = [];
  try {
    const seeds = [...scopedStructured.slice(0, 6), ...scopedFts.slice(0, 6), ...scopedSemantic.slice(0, 6), ...scopedDraft.slice(0, 4)];
    const runGraph = dependencies.graph || expandWithGraphPpr;
    graphHits = runGraph(bookId, seeds, {
      limit: 16,
      excludeChapterId: options.excludeChapterId,
      chapterId: options.chapterId,
      narrativeScope: scope,
    }).filter(hit => allowsHit(scope, hit));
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
