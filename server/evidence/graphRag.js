// 持久化 SQLite 增量知识图谱 + 种子中心子图提取 + CSR TypedArray 个性化 PageRank（Loop 6 Wave 1）。
// 目标：无需外部图数据库，单书 SQLite 上完成跨人物/关系/事件/线索/世界观/正文段落的多跳联想召回，
// 严格遵守 narrativeScope、双时态有效性（排除被取代的事件与关系）、时间线分支隔离与 POV 视角隔离。
const db = require('../db');
const anchors = require('./anchors');
const graphIndex = require('./graphIndex');
const { narrativeScope, allowsHit, chapterClause } = require('../domain/narrativeScope');
const { listChapterPositions } = require('../domain/chapterNavigation');
const { isEventVisibleToViewer, isRelationVisibleToViewer } = require('../domain/epistemic');

const DEFAULT_MAX_NODES = 600;
const DEFAULT_SUBGRAPH_CAP = 512;
const DEFAULT_HOP1_DEGREE_CAP = 64;
const DEFAULT_HOP2_DEGREE_CAP = 48;
const DEFAULT_HOP3_DEGREE_CAP = 16;
const DEFAULT_ALPHA = 0.85;
const DEFAULT_MAX_ITERATIONS = 15;
const DEFAULT_EPSILON = 1e-4;
const MAX_GRAPH_CACHE_ENTRIES = 16;
const SQL_IN_CHUNK_SIZE = 200;

const scopeCache = new Map(); // cacheKey -> scopeContext
const graphCacheStats = { hits: 0, misses: 0 };

function resetGraphCache() {
  scopeCache.clear();
  graphCacheStats.hits = 0;
  graphCacheStats.misses = 0;
}

function getGraphCacheStats() {
  return { ...graphCacheStats, entries: scopeCache.size };
}

function hasTable(name) {
  try {
    return Boolean(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]));
  } catch (_) {
    return false;
  }
}

function resolveBranchId(options = {}) {
  const raw = options.branchId !== undefined
    ? options.branchId
    : (options.branch_id !== undefined ? options.branch_id : options.narrativeScope?.branchId);
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function resolveBranchOverlay(bookId, branchId) {
  if (branchId == null || !hasTable('timeline_branches')) return null;
  const branch = db.get('SELECT * FROM timeline_branches WHERE id = ? AND book_id = ?', [branchId, bookId]);
  if (!branch) return { missing: true, tombstones: new Set() };
  const tombstones = hasTable('branch_event_tombstones')
    ? new Set(
      db.all('SELECT canonical_event_id FROM branch_event_tombstones WHERE branch_id = ?', [branchId])
        .map(r => Number(r.canonical_event_id))
    )
    : new Set();
  const positions = listChapterPositions(bookId);
  const rankById = new Map(positions.map(p => [Number(p.id), p.global_ordinal]));
  let forkScene = null;
  if (branch.fork_scene_id != null && hasTable('scenes')) {
    forkScene = db.get(
      'SELECT id, chapter_id, scene_order, story_time_order FROM scenes WHERE id = ? AND book_id = ?',
      [branch.fork_scene_id, bookId]
    );
  }
  const forkStoryTime = branch.fork_story_time_order !== null && branch.fork_story_time_order !== undefined
    ? Number(branch.fork_story_time_order)
    : (forkScene && forkScene.story_time_order !== null && forkScene.story_time_order !== undefined
      ? Number(forkScene.story_time_order)
      : null);
  const forkChapterId = branch.fork_chapter_id != null
    ? Number(branch.fork_chapter_id)
    : (forkScene ? Number(forkScene.chapter_id) : null);
  const forkChapterRank = forkChapterId != null ? (rankById.get(forkChapterId) ?? null) : null;
  const forkSceneOrder = forkScene ? Number(forkScene.scene_order) : null;
  const forkEventId = branch.fork_event_id != null ? Number(branch.fork_event_id) : null;
  return {
    missing: false,
    branch,
    tombstones,
    rankById,
    forkStoryTime,
    forkChapterRank,
    forkSceneOrder,
    forkEventId,
  };
}

function canonicalEventIncludedInBranch(ev, overlay) {
  if (!overlay || overlay.missing) return false;
  if (overlay.tombstones.has(Number(ev.id))) return false;
  const effectiveStoryTime = ev.story_time_order != null
    ? Number(ev.story_time_order)
    : (ev.scene_story_time_order != null ? Number(ev.scene_story_time_order) : null);
  if (overlay.forkStoryTime !== null) {
    if (effectiveStoryTime !== null) return effectiveStoryTime <= overlay.forkStoryTime;
    if (overlay.forkChapterRank !== null) {
      if (ev.chapter_id == null) return false;
      const evRank = overlay.rankById.get(Number(ev.chapter_id));
      if (evRank === undefined || evRank > overlay.forkChapterRank) return false;
      if (evRank === overlay.forkChapterRank && overlay.forkSceneOrder !== null && ev.scene_order != null) {
        return Number(ev.scene_order) <= overlay.forkSceneOrder;
      }
      return true;
    }
    return false;
  }
  if (overlay.forkChapterRank !== null) {
    if (ev.chapter_id == null) return false;
    const evRank = overlay.rankById.get(Number(ev.chapter_id));
    if (evRank === undefined || evRank > overlay.forkChapterRank) return false;
    if (evRank === overlay.forkChapterRank && overlay.forkSceneOrder !== null && ev.scene_order != null) {
      return Number(ev.scene_order) <= overlay.forkSceneOrder;
    }
    return true;
  }
  if (overlay.forkEventId !== null) {
    return Number(ev.id) <= overlay.forkEventId;
  }
  return true;
}

function containsHiddenKeyword(text, hiddenKeywordsLower) {
  if (!hiddenKeywordsLower.length || !text) return false;
  const hay = String(text).toLocaleLowerCase('zh-CN');
  for (let i = 0; i < hiddenKeywordsLower.length; i += 1) {
    if (hay.includes(hiddenKeywordsLower[i])) return true;
  }
  return false;
}

function normalizeHiddenKeywords(scope) {
  const isPov = scope?.epistemicMode === 'pov' && Boolean(scope.epistemic);
  if (!isPov || !Array.isArray(scope.epistemic.secretKeywords)) return [];
  const out = [];
  for (const kw of scope.epistemic.secretKeywords) {
    const s = String(kw || '').trim().toLocaleLowerCase('zh-CN');
    if (s.length > 0) out.push(s);
  }
  return out;
}

function addNode(graph, key, hit, maxNodes) {
  if (graph.nodes.has(key)) return true;
  if (maxNodes != null && graph.nodes.size >= maxNodes) return false;
  graph.nodes.set(key, hit);
  graph.adj.set(key, new Map());
  return true;
}

function addEdge(graph, a, b, weight = 1.0) {
  if (a === b) return;
  const ma = graph.adj.get(a);
  const mb = graph.adj.get(b);
  if (!ma || !mb) return;
  ma.set(b, (ma.get(b) || 0) + weight);
  mb.set(a, (mb.get(a) || 0) + weight);
}

function addDirectedEdge(graph, a, b, weight = 1.0) {
  if (a === b) return;
  const ma = graph.adj.get(a);
  if (!ma || !graph.adj.has(b)) return;
  ma.set(b, (ma.get(b) || 0) + weight);
}

function buildScopeContext(bookId, scope, branchId) {
  const isPov = scope?.epistemicMode === 'pov' && Boolean(scope.epistemic);
  const hiddenKeywordsLower = normalizeHiddenKeywords(scope);
  const branchOverlay = resolveBranchOverlay(bookId, branchId);

  const replacedByBranch = new Set();
  if (branchId != null) {
    for (const row of db.all(
      'SELECT replaces_canonical_event_id FROM story_events WHERE book_id = ? AND branch_id = ? AND replaces_canonical_event_id IS NOT NULL',
      [bookId, branchId]
    )) {
      replacedByBranch.add(Number(row.replaces_canonical_event_id));
    }
  }

  const supersededEventIds = new Set();
  const supersededRows = branchId != null
    ? db.all(
      `SELECT DISTINCT supersedes_event_id AS id
       FROM story_events s
       WHERE s.book_id = ? AND s.supersedes_event_id IS NOT NULL
         AND (s.branch_id IS NULL OR s.branch_id = ?) ${chapterClause(scope, 's.chapter_id')}`,
      [bookId, branchId]
    )
    : db.all(
      `SELECT DISTINCT supersedes_event_id AS id
       FROM story_events s
       WHERE s.book_id = ? AND s.supersedes_event_id IS NOT NULL
         AND s.branch_id IS NULL ${chapterClause(scope, 's.chapter_id')}`,
      [bookId]
    );
  for (const row of supersededRows) {
    supersededEventIds.add(Number(row.id));
  }

  // Canonical event scene metadata is only needed when filtering canonical events in branch mode
  let branchEventMeta = null;
  if (branchId != null && branchOverlay && !branchOverlay.missing) {
    branchEventMeta = new Map();
    const hasScenes = hasTable('scenes');
    const rows = hasScenes
      ? db.all(
        `SELECT e.id, e.chapter_id, e.story_time_order, sc.scene_order, sc.story_time_order AS scene_story_time_order
         FROM story_events e
         LEFT JOIN scenes sc ON sc.id = e.scene_id
         WHERE e.book_id = ? AND e.branch_id IS NULL`,
        [bookId]
      )
      : db.all(
        'SELECT id, chapter_id, story_time_order FROM story_events WHERE book_id = ? AND branch_id IS NULL',
        [bookId]
      );
    for (const r of rows) {
      branchEventMeta.set(Number(r.id), r);
    }
  }

  // Legacy world_entries -> migrated world_entities mapping (avoids double-counting while preserving world:<id> seeds)
  const legacyWorldToEntity = new Map();
  if (hasTable('world_entities')) {
    for (const row of db.all(
      'SELECT id, legacy_world_entry_id FROM world_entities WHERE book_id = ? AND archived_at IS NULL AND legacy_world_entry_id IS NOT NULL',
      [bookId]
    )) {
      legacyWorldToEntity.set(Number(row.legacy_world_entry_id), anchors.worldEntity(row.id));
    }
  }

  // POV secret world_entity_links that must never bridge PPR
  const hiddenLinkPairs = new Set();
  if (hiddenKeywordsLower.length > 0 && hasTable('world_entity_links')) {
    const links = branchId != null
      ? db.all(
        'SELECT source_entity_id, target_entity_id, link_type, label, note, symmetric FROM world_entity_links WHERE book_id = ? AND (branch_id IS NULL OR branch_id = ?)',
        [bookId, branchId]
      )
      : db.all(
        'SELECT source_entity_id, target_entity_id, link_type, label, note, symmetric FROM world_entity_links WHERE book_id = ? AND branch_id IS NULL',
        [bookId]
      );
    for (const link of links) {
      if (containsHiddenKeyword(`${link.link_type || ''} ${link.label || ''} ${link.note || ''}`, hiddenKeywordsLower)) {
        const sKey = anchors.worldEntity(link.source_entity_id);
        const tKey = anchors.worldEntity(link.target_entity_id);
        hiddenLinkPairs.add(`${sKey}\u0000${tKey}`);
        if (Number(link.symmetric) === 1) {
          hiddenLinkPairs.add(`${tKey}\u0000${sKey}`);
        }
      }
    }
  }

  // Historical relation replay (only when scope.historical is true)
  let historicalRelations = null;
  let historicalAdjByEndpoint = null;
  if (scope?.historical) {
    historicalRelations = new Map();
    historicalAdjByEndpoint = new Map();
    const changeRows = branchId != null
      ? db.all(
        `SELECT ec.subject_ref, ec.new_value_json, e.id AS event_id, e.chapter_id, e.branch_id, e.story_time_order
         FROM story_event_changes ec
         JOIN story_events e ON e.id = ec.event_id
         WHERE ec.book_id = ? AND ec.change_kind = 'relation'
           AND (e.branch_id IS NULL OR e.branch_id = ?) ${chapterClause(scope, 'e.chapter_id')}
         ORDER BY e.id ASC, ec.id ASC`,
        [bookId, branchId]
      ).filter(row => {
        if (supersededEventIds.has(Number(row.event_id))) return false;
        if (row.branch_id == null) {
          if (replacedByBranch.has(Number(row.event_id))) return false;
          const evMeta = branchEventMeta?.get(Number(row.event_id)) || {
            id: row.event_id,
            chapter_id: row.chapter_id,
            story_time_order: row.story_time_order,
          };
          if (branchOverlay && !canonicalEventIncludedInBranch(evMeta, branchOverlay)) return false;
        }
        return true;
      })
      : db.all(
        `SELECT ec.subject_ref, ec.new_value_json, e.id AS event_id, e.chapter_id
         FROM story_event_changes ec
         JOIN story_events e ON e.id = ec.event_id
         WHERE ec.book_id = ? AND ec.change_kind = 'relation'
           AND e.branch_id IS NULL ${chapterClause(scope, 'e.chapter_id')}
         ORDER BY e.id ASC, ec.id ASC`,
        [bookId]
      ).filter(row => !supersededEventIds.has(Number(row.event_id)));

    const latestRelByPublicId = new Map();
    for (const row of changeRows) {
      let val = null;
      try { val = JSON.parse(row.new_value_json); } catch (_) { val = null; }
      if (!val || typeof val !== 'object') continue;
      latestRelByPublicId.set(row.subject_ref, { val, eventId: Number(row.event_id), chapterId: row.chapter_id });
    }

    if (latestRelByPublicId.size > 0) {
      const charNameById = new Map(
        db.all('SELECT id, name FROM characters WHERE book_id = ?', [bookId]).map(c => [Number(c.id), c.name])
      );
      const relTypes = new Map(
        db.all('SELECT id, forward_label FROM relation_type_definitions WHERE book_id = ?', [bookId])
          .map(rt => [Number(rt.id), rt.forward_label])
      );
      const addHistAdj = (ep, relKey, weight) => {
        let list = historicalAdjByEndpoint.get(ep);
        if (!list) {
          list = [];
          historicalAdjByEndpoint.set(ep, list);
        }
        list.push({ target: relKey, weight });
      };
      for (const [publicId, rec] of latestRelByPublicId.entries()) {
        const v = rec.val;
        if (v.lifecycle === 'ended') continue;
        if (isPov && !isRelationVisibleToViewer({ public_id: publicId, secrecy: v.secrecy || 'public' }, scope.epistemic)) {
          continue;
        }
        const aName = charNameById.get(Number(v.endpoint_a)) || String(v.endpoint_a);
        const bName = charNameById.get(Number(v.endpoint_b)) || String(v.endpoint_b);
        const label = relTypes.get(Number(v.relation_type_id)) || '关系';
        const key = anchors.relation(publicId);
        const hit = {
          anchor: key,
          sourceType: 'relation',
          sourceId: publicId,
          secrecy: v.secrecy || 'public',
          title: `${aName} ↔ ${bName} · ${label}`,
          quote: v.note || `${label}，强度 ${v.strength || 3}`,
          context: `${v.polarity || 'neutral'} / ${v.lifecycle || 'active'} / ${v.secrecy || 'public'}`,
          trustClass: 'canon',
          canonicalStatus: 'canonical',
          relevance: 0.5,
          matchReason: '知识图谱多跳关联',
          location: rec.chapterId ? { chapterId: rec.chapterId } : null,
          stale: false,
        };
        if (hiddenKeywordsLower.length > 0 && containsHiddenKeyword(`${hit.title} ${hit.quote} ${hit.context}`, hiddenKeywordsLower)) {
          continue;
        }
        const aKey = v.endpoint_a != null ? anchors.character(v.endpoint_a, 'name') : null;
        const bKey = v.endpoint_b != null ? anchors.character(v.endpoint_b, 'name') : null;
        const evKey = rec.eventId ? anchors.event(rec.eventId) : null;
        const neighbors = [];
        if (aKey) {
          neighbors.push({ target: aKey, weight: 1.2 });
          addHistAdj(aKey, key, 1.2);
        }
        if (bKey) {
          neighbors.push({ target: bKey, weight: 1.2 });
          addHistAdj(bKey, key, 1.2);
        }
        if (evKey) {
          neighbors.push({ target: evKey, weight: 1.0 });
          addHistAdj(evKey, key, 1.0);
        }
        historicalRelations.set(key, { hit, neighbors });
      }
    }
  }

  return {
    isPov,
    hiddenKeywordsLower,
    branchOverlay,
    replacedByBranch,
    supersededEventIds,
    branchEventMeta,
    legacyWorldToEntity,
    hiddenLinkPairs,
    historicalRelations,
    historicalAdjByEndpoint,
  };
}

function getCachedScopeContext(bookId, graphRevision, scope, branchId) {
  const dbPath = db.getFilePath ? db.getFilePath() : 'default';
  const scopeKey = scope
    ? `${scope.chapterId ?? 'all'}:${scope.historical ? 1 : 0}:${scope.storyTimeOrder ?? ''}:${scope.epistemicMode || 'omniscient'}:${scope.viewerCharacterId ?? ''}`
    : 'none';
  const cacheKey = `${dbPath}:${bookId}:r${graphRevision}:${branchId != null ? `b${branchId}` : 'main'}:${scopeKey}`;
  const cached = scopeCache.get(cacheKey);
  if (cached) {
    scopeCache.delete(cacheKey);
    scopeCache.set(cacheKey, cached);
    graphCacheStats.hits += 1;
    return cached;
  }

  graphCacheStats.misses += 1;
  const ctx = buildScopeContext(bookId, scope, branchId);
  if (scopeCache.size >= MAX_GRAPH_CACHE_ENTRIES) {
    const oldestKey = scopeCache.keys().next().value;
    if (oldestKey !== undefined) scopeCache.delete(oldestKey);
  }
  scopeCache.set(cacheKey, ctx);
  return ctx;
}

function rowToHit(row) {
  let location = null;
  if (row.location_json) {
    try { location = JSON.parse(row.location_json); } catch (_) { location = null; }
  }
  const isFinal = row.source_type === 'chapter_final';
  const isDraft = row.source_type === 'chapter_draft';
  const hit = {
    anchor: row.node_key,
    sourceType: row.source_type,
    sourceId: String(row.source_id),
    title: row.title || '',
    quote: row.quote || '',
    context: row.context || '',
    trustClass: isFinal ? 'final_text' : (isDraft ? 'draft' : 'canon'),
    canonicalStatus: isDraft ? 'noncanonical' : 'canonical',
    relevance: 0.5,
    matchReason: '知识图谱多跳关联',
    location,
    stale: Boolean(row.stale),
  };
  if (row.source_type === 'relation') {
    hit.secrecy = row.secrecy || 'public';
  }
  if (row.branch_id != null) {
    hit.branchId = Number(row.branch_id);
  }
  return hit;
}

function isNodeRowAllowed(row, scope, branchId, scopeCtx) {
  if (!row) return false;
  if (branchId == null) {
    if (row.branch_id != null) return false;
  } else {
    if (scopeCtx.branchOverlay?.missing) return false;
    if (row.branch_id != null && Number(row.branch_id) !== branchId) return false;
  }

  const st = row.source_type;
  if (st === 'relation') {
    if (scope?.historical) return false; // historical relations come from scopeCtx.historicalRelations
    if (scopeCtx.isPov && !isRelationVisibleToViewer({ public_id: row.source_id, secrecy: row.secrecy || 'public' }, scope.epistemic)) {
      return false;
    }
    if (scopeCtx.hiddenKeywordsLower.length > 0 && containsHiddenKeyword(`${row.title} ${row.quote} ${row.context}`, scopeCtx.hiddenKeywordsLower)) {
      return false;
    }
    return true;
  }

  if (st === 'event') {
    const evId = Number(row.source_id);
    if (scopeCtx.supersededEventIds.has(evId)) return false;
    if (scope?.allowedIdSet) {
      if (row.chapter_id == null || !scope.allowedIdSet.has(Number(row.chapter_id))) return false;
    }
    if (branchId != null && row.branch_id == null) {
      if (scopeCtx.replacedByBranch.has(evId)) return false;
      const evMeta = scopeCtx.branchEventMeta?.get(evId) || {
        id: evId,
        chapter_id: row.chapter_id,
        story_time_order: row.story_time_order,
      };
      if (scopeCtx.branchOverlay && !canonicalEventIncludedInBranch(evMeta, scopeCtx.branchOverlay)) return false;
    }
    if (scope?.storyTimeOrder != null && row.story_time_order != null && Number(row.story_time_order) > Number(scope.storyTimeOrder)) {
      return false;
    }
    if (scopeCtx.isPov && !isEventVisibleToViewer(evId, scope.epistemic)) return false;
    if (scopeCtx.hiddenKeywordsLower.length > 0 && containsHiddenKeyword(`${row.title} ${row.quote} ${row.context}`, scopeCtx.hiddenKeywordsLower)) {
      return false;
    }
    return true;
  }

  if (st === 'thread') {
    if (scope?.allowedIdSet && row.chapter_id != null && !scope.allowedIdSet.has(Number(row.chapter_id))) {
      return false;
    }
    if (scope?.historical && row.chapter_id == null) return false;
    if (scopeCtx.hiddenKeywordsLower.length > 0 && containsHiddenKeyword(`${row.title} ${row.quote} ${row.context}`, scopeCtx.hiddenKeywordsLower)) {
      return false;
    }
    return true;
  }

  if (st === 'chapter_final' || st === 'chapter_draft') {
    if (scope?.allowedIdSet) {
      if (row.chapter_id == null || !scope.allowedIdSet.has(Number(row.chapter_id))) return false;
    }
    if (scopeCtx.hiddenKeywordsLower.length > 0 && containsHiddenKeyword(`${row.title} ${row.quote}`, scopeCtx.hiddenKeywordsLower)) {
      return false;
    }
    return true;
  }

  if (st === 'world' || st === 'world_entity' || st === 'world_rule') {
    if (scopeCtx.hiddenKeywordsLower.length > 0 && containsHiddenKeyword(`${row.title} ${row.quote} ${row.context}`, scopeCtx.hiddenKeywordsLower)) {
      return false;
    }
    return true;
  }

  return true;
}

function fetchNodesByKeys(bookId, keys) {
  const result = new Map();
  if (!keys.length) return result;
  for (let i = 0; i < keys.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = keys.slice(i, i + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db.all(
      `SELECT node_key, source_type, source_id, chapter_id, story_time_order, branch_id,
              superseded, title, quote, context, secrecy, location_json, stale
       FROM graph_nodes
       WHERE book_id = ? AND node_key IN (${placeholders})`,
      [bookId, ...chunk]
    );
    for (const row of rows) {
      result.set(row.node_key, row);
    }
  }
  return result;
}

function fetchIncidentEdges(bookId, frontierKeys, branchId) {
  const edges = [];
  if (!frontierKeys.length) return edges;
  const branchSql = branchId != null ? 'AND (branch_id IS NULL OR branch_id = ?)' : 'AND branch_id IS NULL';
  for (let i = 0; i < frontierKeys.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = frontierKeys.slice(i, i + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const baseParams = branchId != null ? [bookId, ...chunk, branchId] : [bookId, ...chunk];
    const outRows = db.all(
      `SELECT src_key, dst_key, edge_kind, weight, chapter_id, branch_id
       FROM graph_edges
       WHERE book_id = ? AND src_key IN (${placeholders}) ${branchSql}`,
      baseParams
    );
    for (let j = 0; j < outRows.length; j += 1) {
      edges.push({ ...outRows[j], dir: 'out' });
    }
    const inRows = db.all(
      `SELECT src_key, dst_key, edge_kind, weight, chapter_id, branch_id
       FROM graph_edges
       WHERE book_id = ? AND dst_key IN (${placeholders}) AND edge_kind != 'entity_link_directed' ${branchSql}`,
      baseParams
    );
    for (let j = 0; j < inRows.length; j += 1) {
      edges.push({ ...inRows[j], dir: 'in' });
    }
  }
  return edges;
}

function isEdgeAllowed(edge, scope, scopeCtx) {
  if (scope?.historical && (edge.src_key.startsWith('relation:') || edge.dst_key.startsWith('relation:'))) {
    return false;
  }
  if (
    scopeCtx.hiddenLinkPairs.size > 0
    && (edge.edge_kind === 'entity_link_symmetric' || edge.edge_kind === 'entity_link_directed')
  ) {
    if (scopeCtx.hiddenLinkPairs.has(`${edge.src_key}\u0000${edge.dst_key}`)) return false;
  }
  return true;
}

function candidateSeedKeysForHit(hit, scopeCtx) {
  if (!hit) return [];
  const candidates = [];
  if (hit.anchor) candidates.push(hit.anchor);
  if (hit.sourceType === 'character') candidates.push(anchors.character(hit.sourceId, 'name'));
  else if (hit.sourceType === 'world') {
    candidates.push(anchors.world(hit.sourceId));
    const migrated = scopeCtx.legacyWorldToEntity.get(Number(hit.sourceId));
    if (migrated) candidates.push(migrated);
  } else if (hit.sourceType === 'world_entity') candidates.push(anchors.worldEntity(hit.sourceId));
  else if (hit.sourceType === 'world_rule') candidates.push(anchors.worldRule(hit.sourceId));
  else if (hit.sourceType === 'event') candidates.push(anchors.event(hit.sourceId));
  else if (hit.sourceType === 'relation') candidates.push(anchors.relation(hit.sourceId));
  else if (hit.sourceType === 'thread') candidates.push(anchors.thread(hit.sourceId));

  // Also check if hit.anchor itself is a legacy world:<id> anchor
  if (typeof hit.anchor === 'string' && hit.anchor.startsWith('world:')) {
    const legacyId = Number(hit.anchor.slice(6));
    const migrated = scopeCtx.legacyWorldToEntity.get(legacyId);
    if (migrated) candidates.push(migrated);
  }
  return [...new Set(candidates.filter(Boolean))];
}

function resolveSeedAnchor(graph, hit, scopeCtx) {
  if (!hit) return null;
  let key = hit.anchor;
  if (key && graph.nodes.has(key)) return key;
  if (hit.sourceType === 'character') key = anchors.character(hit.sourceId, 'name');
  else if (hit.sourceType === 'world') {
    const legacyKey = anchors.world(hit.sourceId);
    if (graph.nodes.has(legacyKey)) return legacyKey;
    const migrated = scopeCtx?.legacyWorldToEntity?.get(Number(hit.sourceId));
    if (migrated && graph.nodes.has(migrated)) return migrated;
    key = legacyKey;
  } else if (hit.sourceType === 'world_entity') key = anchors.worldEntity(hit.sourceId);
  else if (hit.sourceType === 'world_rule') key = anchors.worldRule(hit.sourceId);
  else if (hit.sourceType === 'event') key = anchors.event(hit.sourceId);
  else if (hit.sourceType === 'relation') key = anchors.relation(hit.sourceId);
  else if (hit.sourceType === 'thread') key = anchors.thread(hit.sourceId);
  if (key && graph.nodes.has(key)) return key;
  if (typeof hit.anchor === 'string' && hit.anchor.startsWith('world:')) {
    const migrated = scopeCtx?.legacyWorldToEntity?.get(Number(hit.anchor.slice(6)));
    if (migrated && graph.nodes.has(migrated)) return migrated;
  }
  return null;
}

function buildSeededSubgraph(bookId, seedHits, scope, branchId, scopeCtx, maxNodes) {
  const graph = { nodes: new Map(), adj: new Map() };
  const subgraphCap = maxNodes != null ? maxNodes : DEFAULT_SUBGRAPH_CAP;

  // 1. Resolve and validate seed nodes
  const candidateKeys = [];
  const seenCand = new Set();
  for (const hit of seedHits) {
    for (const k of candidateSeedKeysForHit(hit, scopeCtx)) {
      if (!seenCand.has(k)) {
        seenCand.add(k);
        candidateKeys.push(k);
      }
    }
  }
  if (!candidateKeys.length) return graph;

  const seedRows = fetchNodesByKeys(bookId, candidateKeys);
  const seedFrontier = [];
  for (const key of candidateKeys) {
    if (scope?.historical && scopeCtx.historicalRelations?.has(key)) {
      const rec = scopeCtx.historicalRelations.get(key);
      if (addNode(graph, key, rec.hit, subgraphCap)) {
        seedFrontier.push(key);
      }
      continue;
    }
    const row = seedRows.get(key);
    if (row && isNodeRowAllowed(row, scope, branchId, scopeCtx)) {
      if (addNode(graph, key, rowToHit(row), subgraphCap)) {
        seedFrontier.push(key);
      }
    }
  }
  if (!seedFrontier.length) return graph;

  // Helper to expand one hop with per-node degree cap and strict pre-admission filtering
  const expandHop = (frontier, degreeCap, onlyNonPassageTargets = false) => {
    if (!frontier.length) return [];
    const incident = fetchIncidentEdges(bookId, frontier, branchId);
    const bySource = new Map();
    for (const u of frontier) bySource.set(u, []);

    const pushCandidateEdge = (u, v, weight, directed) => {
      if (u === v) return;
      const list = bySource.get(u);
      if (list) list.push({ u, v, weight, directed });
    };

    for (let i = 0; i < incident.length; i += 1) {
      const edge = incident[i];
      if (!isEdgeAllowed(edge, scope, scopeCtx)) continue;
      const directed = edge.edge_kind === 'entity_link_directed';
      if (edge.dir === 'out') {
        pushCandidateEdge(edge.src_key, edge.dst_key, Number(edge.weight || 1.0), directed);
      } else {
        pushCandidateEdge(edge.dst_key, edge.src_key, Number(edge.weight || 1.0), false);
      }
    }

    // Inject virtual historical relation edges when scope.historical is active
    if (scope?.historical && scopeCtx.historicalRelations) {
      for (const u of frontier) {
        const histRel = scopeCtx.historicalRelations.get(u);
        if (histRel) {
          for (const nb of histRel.neighbors) {
            pushCandidateEdge(u, nb.target, nb.weight, false);
          }
        }
        const adjRels = scopeCtx.historicalAdjByEndpoint?.get(u);
        if (adjRels) {
          for (const nb of adjRels) {
            pushCandidateEdge(u, nb.target, nb.weight, false);
          }
        }
      }
    }

    // Deduplicate & cap neighbors per frontier node (sorted by weight DESC)
    const selectedEdges = [];
    const missingNodeKeys = new Set();
    for (const u of frontier) {
      const list = bySource.get(u);
      if (!list || !list.length) continue;
      // Aggregate parallel edges between u and v
      const agg = new Map();
      for (let i = 0; i < list.length; i += 1) {
        const e = list[i];
        const prev = agg.get(e.v);
        if (prev) {
          prev.weight += e.weight;
          prev.directed = prev.directed && e.directed;
        } else {
          agg.set(e.v, { u: e.u, v: e.v, weight: e.weight, directed: e.directed });
        }
      }
      const ranked = [...agg.values()].sort((a, b) => b.weight - a.weight);
      let newCount = 0;
      for (let i = 0; i < ranked.length; i += 1) {
        const e = ranked[i];
        const alreadyInGraph = graph.nodes.has(e.v);
        if (!alreadyInGraph) {
          if (onlyNonPassageTargets && e.v.startsWith('chapter:')) continue;
          if (newCount >= degreeCap) continue;
          newCount += 1;
          missingNodeKeys.add(e.v);
        }
        selectedEdges.push(e);
      }
    }

    // Batch-fetch and filter all candidate new nodes BEFORE admitting to graph or expanding further
    const fetchedRows = fetchNodesByKeys(bookId, [...missingNodeKeys]);
    const nextFrontier = [];
    const addedSet = new Set();
    for (const key of missingNodeKeys) {
      if (graph.nodes.has(key)) continue;
      if (scope?.historical && scopeCtx.historicalRelations?.has(key)) {
        const rec = scopeCtx.historicalRelations.get(key);
        if (addNode(graph, key, rec.hit, subgraphCap)) {
          nextFrontier.push(key);
          addedSet.add(key);
        }
        continue;
      }
      const row = fetchedRows.get(key);
      if (!row || !isNodeRowAllowed(row, scope, branchId, scopeCtx)) continue;
      if (addNode(graph, key, rowToHit(row), subgraphCap)) {
        nextFrontier.push(key);
        addedSet.add(key);
      }
    }

    // Add edges only between admitted nodes (respecting directedness)
    const addedEdgePairs = new Set();
    for (let i = 0; i < selectedEdges.length; i += 1) {
      const e = selectedEdges[i];
      if (!graph.nodes.has(e.u) || !graph.nodes.has(e.v)) continue;
      if (e.directed) {
        const sig = `D:${e.u}\u0000${e.v}`;
        if (addedEdgePairs.has(sig)) continue;
        addedEdgePairs.add(sig);
        addDirectedEdge(graph, e.u, e.v, e.weight);
      } else {
        const sig = e.u < e.v ? `U:${e.u}\u0000${e.v}` : `U:${e.v}\u0000${e.u}`;
        if (addedEdgePairs.has(sig)) continue;
        addedEdgePairs.add(sig);
        addEdge(graph, e.u, e.v, e.weight);
      }
    }

    return nextFrontier;
  };

  // Hop 1: direct neighbors of seeds
  const hop1 = expandHop(seedFrontier, DEFAULT_HOP1_DEGREE_CAP, false);
  // Hop 2: 2-hop neighbors
  const hop2 = expandHop(hop1, DEFAULT_HOP2_DEGREE_CAP, false);
  // Hop 3 lightweight closure: from Hop-2 passages/events to directly linked non-passage entities/rules
  const hop2Bridges = hop2.filter(k => {
    const n = graph.nodes.get(k);
    return n && (n.sourceType === 'chapter_final' || n.sourceType === 'chapter_draft' || n.sourceType === 'event');
  });
  if (hop2Bridges.length > 0 && graph.nodes.size < subgraphCap) {
    expandHop(hop2Bridges, DEFAULT_HOP3_DEGREE_CAP, true);
  }

  return graph;
}

function buildUnseededGraph(bookId, scope, branchId, scopeCtx, explicitMaxNodes) {
  const graph = { nodes: new Map(), adj: new Map() };
  const branchSql = branchId != null ? 'AND (branch_id IS NULL OR branch_id = ?)' : 'AND branch_id IS NULL';
  const params = branchId != null ? [bookId, branchId] : [bookId];

  const nodeRows = db.all(
    `SELECT node_key, source_type, source_id, chapter_id, story_time_order, branch_id,
            superseded, title, quote, context, secrecy, location_json, stale
     FROM graph_nodes
     WHERE book_id = ? ${branchSql}`,
    params
  );

  for (let i = 0; i < nodeRows.length; i += 1) {
    const row = nodeRows[i];
    if (!isNodeRowAllowed(row, scope, branchId, scopeCtx)) continue;
    addNode(graph, row.node_key, rowToHit(row), explicitMaxNodes);
  }

  if (scope?.historical && scopeCtx.historicalRelations) {
    for (const [key, rec] of scopeCtx.historicalRelations.entries()) {
      addNode(graph, key, rec.hit, explicitMaxNodes);
    }
  }

  const edgeRows = db.all(
    `SELECT src_key, dst_key, edge_kind, weight, chapter_id, branch_id
     FROM graph_edges
     WHERE book_id = ? ${branchSql}`,
    params
  );
  for (let i = 0; i < edgeRows.length; i += 1) {
    const edge = edgeRows[i];
    if (!isEdgeAllowed(edge, scope, scopeCtx)) continue;
    if (!graph.nodes.has(edge.src_key) || !graph.nodes.has(edge.dst_key)) continue;
    const w = Number(edge.weight || 1.0);
    if (edge.edge_kind === 'entity_link_directed') {
      addDirectedEdge(graph, edge.src_key, edge.dst_key, w);
    } else {
      addEdge(graph, edge.src_key, edge.dst_key, w);
    }
  }

  if (scope?.historical && scopeCtx.historicalRelations) {
    for (const [key, rec] of scopeCtx.historicalRelations.entries()) {
      if (!graph.nodes.has(key)) continue;
      for (const nb of rec.neighbors) {
        if (graph.nodes.has(nb.target)) {
          addEdge(graph, key, nb.target, nb.weight);
        }
      }
    }
  }

  return graph;
}

function buildEntityPassageGraph(bookId, options = {}) {
  const scope = options.narrativeScope || narrativeScope(bookId, options.chapterId);
  const branchId = resolveBranchId(options);
  const meta = graphIndex.ensureBookGraphHydrated(bookId);
  const graphRevision = meta ? Number(meta.graphRevision ?? meta.graph_revision ?? 0) : 0;
  const scopeCtx = getCachedScopeContext(bookId, graphRevision, scope, branchId);

  if (Array.isArray(options.seedHits) && options.seedHits.length > 0) {
    return buildSeededSubgraph(bookId, options.seedHits, scope, branchId, scopeCtx, options.maxNodes);
  }
  // Unseeded call: admit ALL valid nodes from persistent SQLite index unless caller explicitly sets maxNodes
  return buildUnseededGraph(bookId, scope, branchId, scopeCtx, options.maxNodes ?? null);
}

function runPersonalizedPageRank(graph, seedWeights, options = {}) {
  const alpha = options.alpha !== undefined ? options.alpha : DEFAULT_ALPHA;
  const maxIterations = options.maxIterations || DEFAULT_MAX_ITERATIONS;
  const epsilon = options.epsilon || DEFAULT_EPSILON;
  const n = graph.nodes.size;
  if (n === 0) return new Map();

  // Dense node indexing: 0 .. n-1
  const keys = new Array(n);
  const idxByKey = new Map();
  let idx = 0;
  for (const key of graph.nodes.keys()) {
    keys[idx] = key;
    idxByKey.set(key, idx);
    idx += 1;
  }

  // Normalized teleportation vector p
  const p = new Float64Array(n);
  let seedSum = 0;
  for (const [k, w] of seedWeights.entries()) {
    const u = idxByKey.get(k);
    if (u !== undefined && w > 0) {
      p[u] += w;
      seedSum += w;
    }
  }
  if (seedSum <= 0) return new Map();
  const invSeedSum = 1.0 / seedSum;
  for (let u = 0; u < n; u += 1) {
    p[u] *= invSeedSum;
  }

  // Build CSR representation: rowPtr, colIdx, edgeProb (alpha * w / outDeg)
  const rowPtr = new Int32Array(n + 1);
  const outSum = new Float64Array(n);
  let totalEdges = 0;
  for (let u = 0; u < n; u += 1) {
    const neighbors = graph.adj.get(keys[u]);
    if (neighbors && neighbors.size > 0) {
      let sum = 0;
      let count = 0;
      for (const [vKey, w] of neighbors.entries()) {
        if (w > 0 && idxByKey.has(vKey)) {
          sum += w;
          count += 1;
        }
      }
      outSum[u] = sum;
      totalEdges += count;
    }
    rowPtr[u + 1] = totalEdges;
  }

  const colIdx = new Int32Array(totalEdges);
  const edgeProb = new Float64Array(totalEdges);
  for (let u = 0; u < n; u += 1) {
    const deg = outSum[u];
    if (deg <= 0) continue;
    const neighbors = graph.adj.get(keys[u]);
    if (!neighbors) continue;
    const scale = alpha / deg;
    let offset = rowPtr[u];
    for (const [vKey, w] of neighbors.entries()) {
      if (w <= 0) continue;
      const v = idxByKey.get(vKey);
      if (v === undefined) continue;
      colIdx[offset] = v;
      edgeProb[offset] = w * scale;
      offset += 1;
    }
  }

  // Double-buffered typed-array power iteration
  let curr = new Float64Array(p);
  let next = new Float64Array(n);

  for (let iter = 0; iter < maxIterations; iter += 1) {
    next.fill(0);
    let danglingMass = 0;
    for (let u = 0; u < n; u += 1) {
      const r = curr[u];
      if (r <= 0) continue;
      const start = rowPtr[u];
      const end = rowPtr[u + 1];
      if (start === end || outSum[u] <= 0) {
        danglingMass += r;
        continue;
      }
      for (let e = start; e < end; e += 1) {
        next[colIdx[e]] += r * edgeProb[e];
      }
    }

    const teleportScale = 1 - alpha + alpha * danglingMass;
    let diff = 0;
    for (let u = 0; u < n; u += 1) {
      const val = next[u] + teleportScale * p[u];
      next[u] = val;
      diff += Math.abs(val - curr[u]);
    }

    const tmp = curr;
    curr = next;
    next = tmp;

    if (diff < epsilon) break;
  }

  const result = new Map();
  for (let u = 0; u < n; u += 1) {
    result.set(keys[u], curr[u]);
  }
  return result;
}

function expandWithGraphPpr(bookId, seedHits, options = {}) {
  if (!Array.isArray(seedHits) || !seedHits.length) return [];
  const scope = options.narrativeScope || narrativeScope(bookId, options.chapterId);
  const branchId = resolveBranchId(options);
  const limit = options.limit || 16;
  const excludeChapterId = options.excludeChapterId ? Number(options.excludeChapterId) : null;

  const meta = graphIndex.ensureBookGraphHydrated(bookId);
  const graphRevision = meta ? Number(meta.graphRevision ?? meta.graph_revision ?? 0) : 0;
  const scopeCtx = getCachedScopeContext(bookId, graphRevision, scope, branchId);
  const graph = buildSeededSubgraph(bookId, seedHits, scope, branchId, scopeCtx, options.maxNodes);
  if (!graph.nodes.size) return [];

  const seedWeights = new Map();
  seedHits.forEach((hit, idx) => {
    const key = resolveSeedAnchor(graph, hit, scopeCtx);
    if (!key) return;
    const weight = Math.max(0.1, Number(hit.relevance || 0.5)) / (1 + idx * 0.15);
    seedWeights.set(key, (seedWeights.get(key) || 0) + weight);
  });

  if (!seedWeights.size) return [];
  const scores = runPersonalizedPageRank(graph, seedWeights, options);
  const ranked = [];
  for (const [key, score] of scores.entries()) {
    if (score <= 0) continue;
    const template = graph.nodes.get(key);
    if (!template) continue;
    if (excludeChapterId && template.location && Number(template.location.chapterId) === excludeChapterId) {
      continue;
    }
    if (!allowsHit(scope, template)) continue;
    const isSeed = seedWeights.has(key);
    ranked.push({
      ...template,
      relevance: Number(Math.min(0.95, score * 2.5).toFixed(4)),
      graphScore: Number(score.toFixed(6)),
      matchReason: isSeed ? '知识图谱实体强化' : '知识图谱多跳关联',
    });
  }
  ranked.sort((a, b) => b.graphScore - a.graphScore);
  return ranked.slice(0, limit);
}

module.exports = {
  buildEntityPassageGraph,
  runPersonalizedPageRank,
  expandWithGraphPpr,
  resetGraphCache,
  getGraphCacheStats,
  DEFAULT_MAX_NODES,
  DEFAULT_ALPHA,
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_EPSILON,
};
