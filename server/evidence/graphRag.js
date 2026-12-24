// 进程内实体-段落知识图谱 + 有界个性化 PageRank（受 HippoRAG 2、Microsoft GraphRAG 与 Zep/Graphiti 启发）。
// 目标：无需外部图数据库，单书 SQLite 上完成跨人物/关系/事件/线索/世界观/正文段落的多跳联想召回，
// 严格遵守 narrativeScope、双时态有效性（排除被取代的事件与关系）与 POV 视角隔离。
const db = require('../db');
const anchors = require('./anchors');
const { paragraphs, revision } = require('./draftLexical');
const { narrativeScope, allowsHit, chapterClause } = require('../domain/narrativeScope');
const { listChapterPositions } = require('../domain/chapterNavigation');
const { isEventVisibleToViewer, isRelationVisibleToViewer } = require('../domain/epistemic');

const DEFAULT_MAX_NODES = 600;
const DEFAULT_ALPHA = 0.85;
const DEFAULT_MAX_ITERATIONS = 15;
const DEFAULT_EPSILON = 1e-4;
const MAX_GRAPH_CACHE_ENTRIES = 16;

const backboneCache = new Map(); // cacheKey -> { writeEpoch, fingerprint, backbone }
const graphCacheStats = { hits: 0, misses: 0 };

function getDbWriteEpoch() {
  try {
    const tc = db.get('SELECT total_changes() AS tc')?.tc ?? 0;
    const dv = db.get('PRAGMA data_version')?.data_version ?? 0;
    return `${tc}:${dv}`;
  } catch (_) {
    return '';
  }
}

function resetGraphCache() {
  backboneCache.clear();
  graphCacheStats.hits = 0;
  graphCacheStats.misses = 0;
}

function getGraphCacheStats() {
  return { ...graphCacheStats, entries: backboneCache.size };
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
    forkScene = db.get('SELECT id, chapter_id, scene_order, story_time_order FROM scenes WHERE id = ? AND book_id = ?', [branch.fork_scene_id, bookId]);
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
  const effectiveStoryTime = ev.story_time_order != null ? Number(ev.story_time_order) : (ev.scene_story_time_order != null ? Number(ev.scene_story_time_order) : null);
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

function parseRefTargetId(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const match = trimmed.match(/^(?:character|entity|location|faction|item|rule|lore):(\d+)$/);
    if (match) return Number(match[1]);
  }
  if (typeof value === 'object' && value.id != null) {
    const id = Number(value.id);
    if (Number.isInteger(id) && id > 0) return id;
  }
  return null;
}

function parseRefTargetIds(value) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const id = parseRefTargetId(item);
      if (id != null) out.push(id);
    }
    return out;
  }
  const single = parseRefTargetId(value);
  return single != null ? [single] : [];
}

function formatFpRow(row) {
  if (!row) return '0';
  return Object.values(row).map(v => (v == null ? '' : String(v))).join(',');
}

function computeBackboneFingerprint(bookId, branchId = null) {
  const parts = [
    formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u FROM characters WHERE book_id = ?', [bookId])),
    formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(ca.id) AS mx FROM character_aliases ca JOIN characters c ON c.id = ca.character_id WHERE c.book_id = ?', [bookId])),
    formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, SUM(length(CAST(title AS BLOB)) + length(CAST(content AS BLOB))) AS bl FROM world_entries WHERE book_id = ?', [bookId])),
    formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(last_event_id) AS mx, MAX(updated_at) AS u FROM character_relations WHERE book_id = ?', [bookId])),
    formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u FROM story_threads WHERE book_id = ?', [bookId])),
    formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx FROM story_event_changes WHERE book_id = ?', [bookId])),
    branchId != null
      ? formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx FROM story_events WHERE book_id = ? AND (branch_id IS NULL OR branch_id = ?)', [bookId, branchId]))
      : formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx FROM story_events WHERE book_id = ? AND branch_id IS NULL', [bookId])),
  ];
  if (hasTable('world_entities')) {
    parts.push(formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u, SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END) AS act FROM world_entities WHERE book_id = ?', [bookId])));
  }
  if (hasTable('world_entity_links')) {
    parts.push(
      branchId != null
        ? formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u, SUM(symmetric) AS sym FROM world_entity_links WHERE book_id = ? AND (branch_id IS NULL OR branch_id = ?)', [bookId, branchId]))
        : formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u, SUM(symmetric) AS sym FROM world_entity_links WHERE book_id = ? AND branch_id IS NULL', [bookId]))
    );
  }
  if (hasTable('entity_state_values')) {
    parts.push(formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(last_event_id) AS mx, MAX(updated_at) AS u, SUM(length(CAST(value_json AS BLOB))) AS bl FROM entity_state_values WHERE book_id = ?', [bookId])));
  }
  if (hasTable('world_rules')) {
    parts.push(formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u, SUM(enabled) AS en FROM world_rules WHERE book_id = ?', [bookId])));
  }
  if (hasTable('event_witnesses')) {
    parts.push(
      branchId != null
        ? formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u FROM event_witnesses WHERE book_id = ? AND (branch_id IS NULL OR branch_id = ?)', [bookId, branchId]))
        : formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u FROM event_witnesses WHERE book_id = ? AND branch_id IS NULL', [bookId]))
    );
  }
  if (hasTable('character_beliefs')) {
    parts.push(
      branchId != null
        ? formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u FROM character_beliefs WHERE book_id = ? AND (branch_id IS NULL OR branch_id = ?)', [bookId, branchId]))
        : formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u FROM character_beliefs WHERE book_id = ? AND branch_id IS NULL', [bookId]))
    );
  }
  if (hasTable('event_causal_edges')) {
    parts.push(formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx FROM event_causal_edges WHERE book_id = ?', [bookId])));
  }
  if (branchId != null && hasTable('branch_event_tombstones')) {
    parts.push(formatFpRow(db.get('SELECT COUNT(*) AS n, MAX(id) AS mx FROM branch_event_tombstones WHERE book_id = ? AND branch_id = ?', [bookId, branchId])));
  }
  return parts.join('|');
}

function addNode(graph, key, hit, maxNodes) {
  if (graph.nodes.has(key)) return true;
  if (graph.nodes.size >= maxNodes) return false;
  graph.nodes.set(key, hit);
  graph.adj.set(key, new Map());
  return true;
}

function addEdge(graph, a, b, weight = 1.0) {
  if (a === b) return;
  if (!graph.adj.has(a) || !graph.adj.has(b)) return;
  const ma = graph.adj.get(a);
  const mb = graph.adj.get(b);
  ma.set(b, (ma.get(b) || 0) + weight);
  mb.set(a, (mb.get(a) || 0) + weight);
}

function addDirectedEdge(graph, a, b, weight = 1.0) {
  if (a === b) return;
  if (!graph.adj.has(a) || !graph.adj.has(b)) return;
  const ma = graph.adj.get(a);
  ma.set(b, (ma.get(b) || 0) + weight);
}

function buildEntityBackbone(bookId, scope, branchId, maxNodes) {
  const branchOverlay = resolveBranchOverlay(bookId, branchId);
  const isPov = scope?.epistemicMode === 'pov' && Boolean(scope.epistemic);
  const hiddenKeywords = isPov && Array.isArray(scope.epistemic.secretKeywords)
    ? scope.epistemic.secretKeywords.filter(Boolean)
    : [];
  const graph = {
    nodes: new Map(), // anchor -> canonical hit template
    adj: new Map(),   // anchor -> Map(neighborAnchor -> weight)
    charTerms: [],    // [{ anchor, terms: [name, aliases...] }]
    worldTerms: [],   // [{ anchor, term }]
    eventMeta: [],    // [{ id, key, chapterId, paragraphIndex }]
    eventChapterByAnchor: new Map(),
  };

  // 1. Characters + aliases
  const characters = db.all(
    `SELECT c.*, GROUP_CONCAT(ca.alias, '\u0001') AS aliases_joined
     FROM characters c
     LEFT JOIN character_aliases ca ON ca.character_id = c.id
     WHERE c.book_id = ?
     GROUP BY c.id
     ORDER BY c.id`,
    [bookId]
  );
  const charAnchorById = new Map();
  for (const ch of characters) {
    const key = anchors.character(ch.id, 'name');
    const aliases = ch.aliases_joined ? ch.aliases_joined.split('\u0001').filter(Boolean) : [];
    const hit = {
      anchor: key,
      sourceType: 'character',
      sourceId: String(ch.id),
      title: `人物 · ${ch.name}`,
      quote: ch.intro || ch.role || ch.name,
      context: aliases.join(' / '),
      trustClass: 'canon',
      canonicalStatus: 'canonical',
      relevance: 0.5,
      matchReason: '知识图谱多跳关联',
      location: null,
      stale: false,
    };
    if (addNode(graph, key, hit, maxNodes)) {
      charAnchorById.set(Number(ch.id), key);
      const terms = [ch.name, ...aliases].map(t => String(t || '').trim()).filter(t => t.length >= 2);
      if (terms.length) graph.charTerms.push({ anchor: key, terms });
    }
  }

  // 2. World entries (legacy)
  const worlds = db.all('SELECT * FROM world_entries WHERE book_id = ? ORDER BY id', [bookId]);
  const worldAnchorById = new Map();
  for (const w of worlds) {
    if (hiddenKeywords.length && hiddenKeywords.some(kw => `${w.title} ${w.content}`.includes(kw))) continue;
    const key = anchors.world(w.id);
    const hit = {
      anchor: key,
      sourceType: 'world',
      sourceId: String(w.id),
      title: `世界观 · ${w.title}`,
      quote: w.content || w.title,
      context: w.title,
      trustClass: 'canon',
      canonicalStatus: 'canonical',
      relevance: 0.5,
      matchReason: '知识图谱多跳关联',
      location: null,
      stale: false,
    };
    if (addNode(graph, key, hit, maxNodes)) {
      worldAnchorById.set(Number(w.id), key);
      const term = String(w.title || '').trim();
      if (term.length >= 2) graph.worldTerms.push({ anchor: key, term });
    }
  }

  // 2b. Ontology world_entities
  const worldEntityAnchorById = new Map();
  if (hasTable('world_entities')) {
    const entities = db.all(
      'SELECT * FROM world_entities WHERE book_id = ? AND archived_at IS NULL ORDER BY id',
      [bookId]
    );
    for (const we of entities) {
      if (hiddenKeywords.length && hiddenKeywords.some(kw => `${we.name} ${we.summary}`.includes(kw))) continue;
      const key = `world_entity:${we.id}`;
      const hit = {
        anchor: key,
        sourceType: 'world_entity',
        sourceId: String(we.id),
        title: `世界实体 · ${we.name}`,
        quote: we.summary || we.name,
        context: we.entity_type,
        trustClass: 'canon',
        canonicalStatus: 'canonical',
        relevance: 0.5,
        matchReason: '知识图谱多跳关联',
        location: null,
        stale: false,
      };
      if (addNode(graph, key, hit, maxNodes)) {
        worldEntityAnchorById.set(Number(we.id), key);
        const term = String(we.name || '').trim();
        if (term.length >= 2) graph.worldTerms.push({ anchor: key, term });
        if (we.legacy_world_entry_id != null && worldAnchorById.has(Number(we.legacy_world_entry_id))) {
          addEdge(graph, key, worldAnchorById.get(Number(we.legacy_world_entry_id)), 1.0);
        }
      }
    }
    for (const we of entities) {
      if (we.parent_entity_id != null) {
        const childKey = worldEntityAnchorById.get(Number(we.id));
        const parentKey = worldEntityAnchorById.get(Number(we.parent_entity_id));
        if (childKey && parentKey) addEdge(graph, childKey, parentKey, 1.0);
      }
    }
    if (worldEntityAnchorById.size > 0 && hasTable('entity_state_values')) {
      const entityRefFieldTargets = new Map([
        ['holder', 'character'],
        ['owner', 'character'],
        ['leader', 'character'],
        ['location', 'location'],
        ['controller', 'faction'],
        ['headquarters', 'location'],
      ]);
      if (hasTable('entity_field_definitions')) {
        for (const def of db.all(
          "SELECT field_key, ref_target_type FROM entity_field_definitions WHERE book_id = ? AND value_type = 'entity_ref' AND enabled = 1",
          [bookId]
        )) {
          if (def.field_key) {
            entityRefFieldTargets.set(def.field_key, def.ref_target_type || '');
          }
        }
      }
      for (const st of db.all(
        'SELECT entity_id, field_key, value_json FROM entity_state_values WHERE book_id = ?',
        [bookId]
      )) {
        const entityKey = worldEntityAnchorById.get(Number(st.entity_id));
        if (!entityKey) continue;
        if (!entityRefFieldTargets.has(st.field_key)) continue;
        const targetType = entityRefFieldTargets.get(st.field_key);
        let val = null;
        try { val = JSON.parse(st.value_json); } catch (_) { val = st.value_json; }
        const refIds = parseRefTargetIds(val);
        for (const refId of refIds) {
          if (targetType === 'character') {
            const cKey = charAnchorById.get(refId);
            if (cKey) addEdge(graph, entityKey, cKey, 1.0);
          } else if (targetType) {
            const targetEntityKey = worldEntityAnchorById.get(refId);
            if (targetEntityKey) addEdge(graph, entityKey, targetEntityKey, 1.0);
          } else {
            const targetKey = worldEntityAnchorById.get(refId) || charAnchorById.get(refId);
            if (targetKey) addEdge(graph, entityKey, targetKey, 1.0);
          }
        }
      }
    }
    if (worldEntityAnchorById.size > 0 && hasTable('world_entity_links')) {
      const links = branchId != null
        ? db.all(
          `SELECT id, source_entity_id, target_entity_id, link_type, label, symmetric, note
           FROM world_entity_links
           WHERE book_id = ? AND (branch_id IS NULL OR branch_id = ?)
           ORDER BY id`,
          [bookId, branchId]
        )
        : db.all(
          `SELECT id, source_entity_id, target_entity_id, link_type, label, symmetric, note
           FROM world_entity_links
           WHERE book_id = ? AND branch_id IS NULL
           ORDER BY id`,
          [bookId]
        );
      for (const link of links) {
        if (hiddenKeywords.length && hiddenKeywords.some(kw => `${link.link_type} ${link.label} ${link.note}`.includes(kw))) {
          continue;
        }
        const sourceKey = worldEntityAnchorById.get(Number(link.source_entity_id));
        const targetKey = worldEntityAnchorById.get(Number(link.target_entity_id));
        if (!sourceKey || !targetKey) continue;
        if (Number(link.symmetric) === 1) {
          addEdge(graph, sourceKey, targetKey, 1.0);
        } else {
          addDirectedEdge(graph, sourceKey, targetKey, 1.0);
        }
      }
    }
  }

  // 2c. Ontology world_rules (enabled)
  if (hasTable('world_rules')) {
    const rules = db.all(
      'SELECT * FROM world_rules WHERE book_id = ? AND enabled = 1 ORDER BY id',
      [bookId]
    );
    for (const wr of rules) {
      if (hiddenKeywords.length && hiddenKeywords.some(kw => `${wr.name} ${wr.description}`.includes(kw))) continue;
      const key = anchors.worldRule(wr.id);
      const hit = {
        anchor: key,
        sourceType: 'world_rule',
        sourceId: String(wr.id),
        title: `世界规则 · ${wr.name}`,
        quote: wr.description || wr.name,
        context: `${wr.rule_type} / ${wr.enforcement} / ${wr.severity}`,
        trustClass: 'canon',
        canonicalStatus: 'canonical',
        relevance: 0.5,
        matchReason: '知识图谱多跳关联',
        location: null,
        stale: false,
      };
      if (addNode(graph, key, hit, maxNodes)) {
        const term = String(wr.name || '').trim();
        if (term.length >= 2) graph.worldTerms.push({ anchor: key, term });
      }
    }
  }

  // 3. Non-superseded story_events within scope & branchId
  let rawEvents = [];
  if (branchId != null) {
    if (!branchOverlay || !branchOverlay.missing) {
      const hasScenes = hasTable('scenes');
      rawEvents = hasScenes
        ? db.all(
          `SELECT e.*, sc.scene_order, sc.story_time_order AS scene_story_time_order
           FROM story_events e
           LEFT JOIN scenes sc ON sc.id = e.scene_id
           WHERE e.book_id = ? AND (e.branch_id IS NULL OR e.branch_id = ?) ${chapterClause(scope, 'e.chapter_id')}
             AND NOT EXISTS (
               SELECT 1 FROM story_events s
               WHERE s.supersedes_event_id = e.id AND (s.branch_id IS NULL OR s.branch_id = ?) ${chapterClause(scope, 's.chapter_id')}
             )
           ORDER BY e.id DESC
           LIMIT 200`,
          [bookId, branchId, branchId]
        )
        : db.all(
          `SELECT e.* FROM story_events e
           WHERE e.book_id = ? AND (e.branch_id IS NULL OR e.branch_id = ?) ${chapterClause(scope, 'e.chapter_id')}
             AND NOT EXISTS (
               SELECT 1 FROM story_events s
               WHERE s.supersedes_event_id = e.id AND (s.branch_id IS NULL OR s.branch_id = ?) ${chapterClause(scope, 's.chapter_id')}
             )
           ORDER BY e.id DESC
           LIMIT 200`,
          [bookId, branchId, branchId]
        );
    }
  } else {
    rawEvents = db.all(
      `SELECT e.* FROM story_events e
       WHERE e.book_id = ? AND e.branch_id IS NULL ${chapterClause(scope, 'e.chapter_id')}
         AND NOT EXISTS (
           SELECT 1 FROM story_events s
           WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL ${chapterClause(scope, 's.chapter_id')}
         )
       ORDER BY e.id DESC
       LIMIT 200`,
      [bookId]
    );
  }
  const replacedByBranch = new Set();
  if (branchId != null) {
    for (const ev of rawEvents) {
      if (Number(ev.branch_id) === branchId && ev.replaces_canonical_event_id != null) {
        replacedByBranch.add(Number(ev.replaces_canonical_event_id));
      }
    }
  }
  const events = rawEvents.filter(ev => {
    if (branchId != null && ev.branch_id == null) {
      if (replacedByBranch.has(Number(ev.id))) return false;
      if (branchOverlay && !canonicalEventIncludedInBranch(ev, branchOverlay)) return false;
    }
    return true;
  });
  const eventAnchorById = new Map();
  const validEventIds = new Set();
  for (const ev of events) {
    if (scope?.storyTimeOrder != null && ev.story_time_order != null && Number(ev.story_time_order) > Number(scope.storyTimeOrder)) {
      continue;
    }
    if (isPov && !isEventVisibleToViewer(ev.id, scope.epistemic)) continue;
    const key = anchors.event(ev.id);
    const hit = {
      anchor: key,
      sourceType: 'event',
      sourceId: String(ev.id),
      title: `故事事件 · ${ev.title}`,
      quote: ev.source_quote || ev.summary || ev.title,
      context: ev.summary || '',
      trustClass: 'canon',
      canonicalStatus: 'canonical',
      relevance: 0.5,
      matchReason: '知识图谱多跳关联',
      location: ev.chapter_id ? {
        chapterId: ev.chapter_id,
        paragraphIndex: ev.paragraph_index,
        revisionHash: ev.source_revision_hash || '',
        ...(ev.story_time_order != null ? { storyTimeOrder: ev.story_time_order } : {}),
      } : null,
      stale: Boolean(ev.source_stale),
    };
    if (addNode(graph, key, hit, maxNodes)) {
      eventAnchorById.set(Number(ev.id), key);
      validEventIds.add(Number(ev.id));
      if (ev.chapter_id) {
        graph.eventMeta.push({
          id: Number(ev.id),
          key,
          chapterId: Number(ev.chapter_id),
          paragraphIndex: ev.paragraph_index != null ? Number(ev.paragraph_index) : 0,
        });
        graph.eventChapterByAnchor.set(key, Number(ev.chapter_id));
      }
    }
  }

  // 4. Temporally valid character relations (bi-temporal: exclude ended/superseded)
  const relAnchorById = new Map();
  if (scope?.historical) {
    // Replay latest non-superseded relation change per public_id within historical scope
    const changeRows = branchId != null
      ? db.all(
        `SELECT ec.subject_ref, ec.new_value_json, e.id AS event_id, e.chapter_id, e.branch_id, e.story_time_order
         FROM story_event_changes ec
         JOIN story_events e ON e.id = ec.event_id
         WHERE ec.book_id = ? AND ec.change_kind = 'relation' AND (e.branch_id IS NULL OR e.branch_id = ?) ${chapterClause(scope, 'e.chapter_id')}
           AND NOT EXISTS (
             SELECT 1 FROM story_events s
             WHERE s.supersedes_event_id = e.id AND (s.branch_id IS NULL OR s.branch_id = ?) ${chapterClause(scope, 's.chapter_id')}
           )
         ORDER BY e.id ASC, ec.id ASC`,
        [bookId, branchId, branchId]
      ).filter(row => {
        if (row.branch_id == null) {
          if (replacedByBranch.has(Number(row.event_id))) return false;
          if (branchOverlay && !canonicalEventIncludedInBranch({ id: row.event_id, chapter_id: row.chapter_id, story_time_order: row.story_time_order }, branchOverlay)) return false;
        }
        return true;
      })
      : db.all(
        `SELECT ec.subject_ref, ec.new_value_json, e.id AS event_id, e.chapter_id
         FROM story_event_changes ec
         JOIN story_events e ON e.id = ec.event_id
         WHERE ec.book_id = ? AND ec.change_kind = 'relation' AND e.branch_id IS NULL ${chapterClause(scope, 'e.chapter_id')}
           AND NOT EXISTS (
             SELECT 1 FROM story_events s
             WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL ${chapterClause(scope, 's.chapter_id')}
           )
         ORDER BY e.id ASC, ec.id ASC`,
        [bookId]
      );
    const latestRelByPublicId = new Map();
    for (const row of changeRows) {
      let val = null;
      try { val = JSON.parse(row.new_value_json); } catch (_) { val = null; }
      if (!val || typeof val !== 'object') continue;
      latestRelByPublicId.set(row.subject_ref, { val, eventId: row.event_id, chapterId: row.chapter_id });
    }
    const charNameById = new Map(characters.map(c => [Number(c.id), c.name]));
    const relTypes = new Map(
      db.all('SELECT id, forward_label FROM relation_type_definitions WHERE book_id = ?', [bookId])
        .map(rt => [Number(rt.id), rt.forward_label])
    );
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
      if (addNode(graph, key, hit, maxNodes)) {
        relAnchorById.set(publicId, key);
        const aKey = charAnchorById.get(Number(v.endpoint_a));
        const bKey = charAnchorById.get(Number(v.endpoint_b));
        if (aKey) addEdge(graph, key, aKey, 1.2);
        if (bKey) addEdge(graph, key, bKey, 1.2);
        const evKey = eventAnchorById.get(Number(rec.eventId));
        if (evKey) addEdge(graph, key, evKey, 1.0);
      }
    }
  } else {
    const relRows = db.all(
      `SELECT r.*, a.name AS a_name, b.name AS b_name, t.forward_label
       FROM character_relations r
       JOIN characters a ON a.id = r.endpoint_a
       JOIN characters b ON b.id = r.endpoint_b
       JOIN relation_type_definitions t ON t.id = r.relation_type_id
       WHERE r.book_id = ? AND r.lifecycle != 'ended'`,
      [bookId]
    );
    for (const r of relRows) {
      if (isPov && !isRelationVisibleToViewer(r, scope.epistemic)) continue;
      const key = anchors.relation(r.public_id);
      const hit = {
        anchor: key,
        sourceType: 'relation',
        sourceId: r.public_id,
        secrecy: r.secrecy,
        title: `${r.a_name} ↔ ${r.b_name} · ${r.forward_label}`,
        quote: r.note || `${r.forward_label}，强度 ${r.strength}`,
        context: `${r.polarity} / ${r.lifecycle} / ${r.secrecy}`,
        trustClass: 'canon',
        canonicalStatus: 'canonical',
        relevance: 0.5,
        matchReason: '知识图谱多跳关联',
        location: null,
        stale: false,
      };
      if (addNode(graph, key, hit, maxNodes)) {
        relAnchorById.set(r.public_id, key);
        const aKey = charAnchorById.get(Number(r.endpoint_a));
        const bKey = charAnchorById.get(Number(r.endpoint_b));
        if (aKey) addEdge(graph, key, aKey, 1.2);
        if (bKey) addEdge(graph, key, bKey, 1.2);
        const evKey = eventAnchorById.get(Number(r.last_event_id)) || eventAnchorById.get(Number(r.source_event_id));
        if (evKey) addEdge(graph, key, evKey, 1.0);
      }
    }
  }

  // 5. Story threads within scope
  const threadRows = db.all('SELECT * FROM story_threads WHERE book_id = ?', [bookId]);
  const threadAnchorById = new Map();
  for (const th of threadRows) {
    if (scope?.allowedIdSet && th.opened_chapter_id && !scope.allowedIdSet.has(Number(th.opened_chapter_id))) {
      continue;
    }
    if (scope?.historical && !th.opened_chapter_id) continue;
    if (th.status === 'abandoned') continue;
    const key = anchors.thread(th.id);
    const hit = {
      anchor: key,
      sourceType: 'thread',
      sourceId: String(th.id),
      title: `故事线索 · ${th.title}`,
      quote: th.summary || th.title,
      context: `${th.type} / ${th.status}`,
      trustClass: 'canon',
      canonicalStatus: 'canonical',
      relevance: 0.5,
      matchReason: '知识图谱多跳关联',
      location: th.opened_chapter_id ? { chapterId: th.opened_chapter_id } : null,
      stale: false,
    };
    if (addNode(graph, key, hit, maxNodes)) {
      threadAnchorById.set(Number(th.id), key);
      if (th.resolved_event_id && eventAnchorById.has(Number(th.resolved_event_id))) {
        addEdge(graph, key, eventAnchorById.get(Number(th.resolved_event_id)), 1.0);
      }
    }
  }

  // Thread <-> character edges
  for (const row of db.all(
    `SELECT stc.thread_id, stc.character_id
     FROM story_thread_characters stc
     JOIN story_threads st ON st.id = stc.thread_id
     WHERE st.book_id = ?`,
    [bookId]
  )) {
    const tKey = threadAnchorById.get(Number(row.thread_id));
    const cKey = charAnchorById.get(Number(row.character_id));
    if (tKey && cKey) addEdge(graph, tKey, cKey, 1.0);
  }

  // Event <-> character / relation edges via story_event_changes & event_witnesses
  if (validEventIds.size > 0) {
    for (const chg of db.all('SELECT event_id, change_kind, subject_ref FROM story_event_changes WHERE book_id = ?', [bookId])) {
      const evKey = eventAnchorById.get(Number(chg.event_id));
      if (!evKey) continue;
      if (chg.change_kind === 'character_state') {
        const cKey = charAnchorById.get(Number(chg.subject_ref));
        if (cKey) addEdge(graph, evKey, cKey, 1.1);
      } else if (chg.change_kind === 'relation') {
        const rKey = relAnchorById.get(chg.subject_ref);
        if (rKey) addEdge(graph, evKey, rKey, 1.1);
      } else if (chg.change_kind === 'world_entity_state') {
        const weKey = worldEntityAnchorById.get(Number(chg.subject_ref));
        if (weKey) addEdge(graph, evKey, weKey, 1.1);
      }
    }
    try {
      const witnessRows = activeBranchId != null
        ? db.all(
          `SELECT ew.event_id, ew.character_id
           FROM event_witnesses ew
           JOIN story_events e ON e.id = ew.event_id
           WHERE ew.book_id = ?
             AND (ew.branch_id IS NULL OR ew.branch_id = ?)
             AND (e.branch_id IS NULL OR e.branch_id = ?)
             AND NOT EXISTS (
               SELECT 1 FROM story_events s
               WHERE s.supersedes_event_id = e.id AND (s.branch_id IS NULL OR s.branch_id = ?)
             )`,
          [bookId, activeBranchId, activeBranchId, activeBranchId]
        )
        : db.all(
          `SELECT ew.event_id, ew.character_id
           FROM event_witnesses ew
           JOIN story_events e ON e.id = ew.event_id
           WHERE ew.book_id = ?
             AND ew.branch_id IS NULL
             AND e.branch_id IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM story_events s
               WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL
             )`,
          [bookId]
        );
      for (const w of witnessRows) {
        const evKey = eventAnchorById.get(Number(w.event_id));
        const cKey = charAnchorById.get(Number(w.character_id));
        if (evKey && cKey) addEdge(graph, evKey, cKey, 0.9);
      }
    } catch (_) { /* event_witnesses table optional in legacy fixtures */ }
    try {
      const causalEdges = branchId != null
        ? db.all('SELECT source_event_id, target_event_id FROM event_causal_edges WHERE book_id = ? AND (branch_id IS NULL OR branch_id = ?)', [bookId, branchId])
        : db.all('SELECT source_event_id, target_event_id FROM event_causal_edges WHERE book_id = ? AND branch_id IS NULL', [bookId]);
      for (const edge of causalEdges) {
        const sKey = eventAnchorById.get(Number(edge.source_event_id));
        const tKey = eventAnchorById.get(Number(edge.target_event_id));
        if (sKey && tKey) addEdge(graph, sKey, tKey, 1.3);
      }
    } catch (_) { /* event_causal_edges optional */ }
  }

  // Entity-to-entity mention edges within the cached backbone
  for (const [nodeKey, hit] of graph.nodes.entries()) {
    const text = `${hit.title} ${hit.quote} ${hit.context}`;
    for (const ct of graph.charTerms) {
      if (ct.anchor === nodeKey) continue;
      if (ct.terms.some(term => text.includes(term))) {
        addEdge(graph, nodeKey, ct.anchor, 0.85);
      }
    }
    for (const wt of graph.worldTerms) {
      if (wt.anchor === nodeKey) continue;
      if (text.includes(wt.term)) {
        addEdge(graph, nodeKey, wt.anchor, 0.9);
      }
    }
  }

  return graph;
}

function getCachedEntityBackbone(bookId, scope, branchId, maxNodes) {
  const dbPath = db.getFilePath ? db.getFilePath() : 'default';
  const scopeKey = scope
    ? `${scope.chapterId ?? 'all'}:${scope.historical ? 1 : 0}:${scope.storyTimeOrder ?? ''}:${scope.epistemicMode || 'omniscient'}:${scope.viewerCharacterId ?? ''}`
    : 'none';
  const cacheKey = `${dbPath}:${bookId}:${branchId != null ? `b${branchId}` : 'main'}:${scopeKey}:${maxNodes}`;
  const currentEpoch = getDbWriteEpoch();
  const cached = backboneCache.get(cacheKey);

  if (cached && currentEpoch && cached.writeEpoch === currentEpoch) {
    backboneCache.delete(cacheKey);
    backboneCache.set(cacheKey, cached);
    graphCacheStats.hits += 1;
    return cached.backbone;
  }

  const fingerprint = computeBackboneFingerprint(bookId, branchId);
  if (cached && cached.fingerprint === fingerprint) {
    cached.writeEpoch = currentEpoch;
    backboneCache.delete(cacheKey);
    backboneCache.set(cacheKey, cached);
    graphCacheStats.hits += 1;
    return cached.backbone;
  }

  graphCacheStats.misses += 1;
  const backbone = buildEntityBackbone(bookId, scope, branchId, maxNodes);
  if (backboneCache.size >= MAX_GRAPH_CACHE_ENTRIES) {
    const oldestKey = backboneCache.keys().next().value;
    if (oldestKey !== undefined) backboneCache.delete(oldestKey);
  }
  backboneCache.set(cacheKey, { writeEpoch: currentEpoch, fingerprint, backbone });
  return backbone;
}

function cloneBackbone(backbone) {
  const nodes = new Map(backbone.nodes);
  const adj = new Map();
  for (const [k, m] of backbone.adj.entries()) {
    adj.set(k, new Map(m));
  }
  return {
    nodes,
    adj,
    charTerms: backbone.charTerms,
    worldTerms: backbone.worldTerms,
    eventMeta: backbone.eventMeta,
    eventChapterByAnchor: backbone.eventChapterByAnchor,
  };
}

function resolveSeedAnchor(graph, hit) {
  if (!hit) return null;
  let key = hit.anchor;
  if (key && graph.nodes.has(key)) return key;
  if (hit.sourceType === 'character') key = anchors.character(hit.sourceId, 'name');
  else if (hit.sourceType === 'world') key = anchors.world(hit.sourceId);
  else if (hit.sourceType === 'world_entity') key = anchors.worldEntity(hit.sourceId);
  else if (hit.sourceType === 'world_rule') key = anchors.worldRule(hit.sourceId);
  else if (hit.sourceType === 'event') key = anchors.event(hit.sourceId);
  else if (hit.sourceType === 'relation') key = anchors.relation(hit.sourceId);
  else if (hit.sourceType === 'thread') key = anchors.thread(hit.sourceId);
  return key && graph.nodes.has(key) ? key : null;
}

function collectPriorityChapterIds(backbone, seedHits, scope) {
  const ordered = [];
  const seen = new Set();
  const push = cid => {
    const n = Number(cid);
    if (!Number.isInteger(n) || n <= 0 || seen.has(n)) return;
    if (scope?.allowedIdSet && !scope.allowedIdSet.has(n)) return;
    seen.add(n);
    ordered.push(n);
  };

  // Tier 1: chapters directly referenced by seed hits
  const seedBackboneKeys = [];
  if (Array.isArray(seedHits)) {
    for (const hit of seedHits) {
      if (!hit) continue;
      if (hit.location && hit.location.chapterId) push(hit.location.chapterId);
      if (hit.sourceType === 'chapter_final' || hit.sourceType === 'chapter_draft') {
        push(hit.sourceId);
      }
      const key = resolveSeedAnchor(backbone, hit);
      if (key) seedBackboneKeys.push(key);
    }
  }

  // Tier 2: chapters linked to 1-2 hop neighbor events of seed entities + active scope cursor chapter
  if (scope?.chapterId) push(scope.chapterId);
  if (seedBackboneKeys.length) {
    const visited = new Set(seedBackboneKeys);
    let frontier = seedBackboneKeys;
    for (let depth = 0; depth < 2; depth += 1) {
      const nextFrontier = [];
      for (const u of frontier) {
        const chId = backbone.eventChapterByAnchor.get(u);
        if (chId) push(chId);
        const neighbors = backbone.adj.get(u);
        if (!neighbors) continue;
        for (const v of neighbors.keys()) {
          if (visited.has(v)) continue;
          visited.add(v);
          nextFrontier.push(v);
          const vChId = backbone.eventChapterByAnchor.get(v);
          if (vChId) push(vChId);
        }
      }
      frontier = nextFrontier;
      if (!frontier.length) break;
    }
  }

  return ordered;
}

function buildEntityPassageGraph(bookId, options = {}) {
  const scope = options.narrativeScope || narrativeScope(bookId, options.chapterId);
  const branchId = resolveBranchId(options);
  const maxNodes = options.maxNodes || DEFAULT_MAX_NODES;
  const isPov = scope?.epistemicMode === 'pov' && Boolean(scope.epistemic);
  const hiddenKeywords = isPov && Array.isArray(scope.epistemic.secretKeywords)
    ? scope.epistemic.secretKeywords.filter(Boolean)
    : [];

  const backbone = getCachedEntityBackbone(bookId, scope, branchId, maxNodes);
  const graph = cloneBackbone(backbone);

  // Query-windowed passage subgraph: Tier 1 (seed chapters) -> Tier 2 (2-hop neighbor & cursor chapters) -> Tier 3 (recent chapters DESC)
  const priorityChapterIds = collectPriorityChapterIds(backbone, options.seedHits, scope);
  const prioritySet = new Set(priorityChapterIds);
  const orderedChapters = [];

  if (priorityChapterIds.length > 0 && graph.nodes.size < maxNodes) {
    const placeholders = priorityChapterIds.map(() => '?').join(', ');
    const priorityRows = db.all(
      `SELECT id, title, content, locked
       FROM chapters
       WHERE book_id = ? AND content != '' AND id IN (${placeholders})`,
      [bookId, ...priorityChapterIds]
    );
    const byId = new Map(priorityRows.map(r => [Number(r.id), r]));
    for (const cid of priorityChapterIds) {
      const row = byId.get(cid);
      if (row) orderedChapters.push(row);
    }
  }

  if (graph.nodes.size < maxNodes) {
    const recentLimit = Math.max(40, Math.min(200, maxNodes - graph.nodes.size));
    const recentRows = db.all(
      `SELECT c.id, c.title, c.content, c.locked
       FROM chapters c
       LEFT JOIN volumes v ON v.id = c.volume_id
       WHERE c.book_id = ? AND c.content != '' ${chapterClause(scope, 'c.id')}
       ORDER BY COALESCE(v.sort_order, 2147483647) DESC, c.sort_order DESC, c.id DESC
       LIMIT ?`,
      [bookId, recentLimit]
    );
    for (const row of recentRows) {
      if (!prioritySet.has(Number(row.id))) {
        orderedChapters.push(row);
      }
    }
  }

  const passageByChapterPara = new Map();
  const addedPassages = [];
  for (const ch of orderedChapters) {
    if (graph.nodes.size >= maxNodes) break;
    const hash = revision(ch.content);
    const paras = paragraphs(ch.content);
    const sourceType = ch.locked ? 'chapter_final' : 'chapter_draft';
    for (const para of paras) {
      if (graph.nodes.size >= maxNodes) break;
      if (hiddenKeywords.length && hiddenKeywords.some(kw => para.text.includes(kw))) continue;
      const key = anchors.chapterAnchor(ch.id, para.index, hash);
      const hit = {
        anchor: key,
        sourceType,
        sourceId: String(ch.id),
        title: `${ch.locked ? '定稿' : '草稿'} · ${ch.title} · 第 ${para.index + 1} 段`,
        quote: para.text,
        context: para.text,
        trustClass: ch.locked ? 'final_text' : 'draft',
        canonicalStatus: ch.locked ? 'canonical' : 'noncanonical',
        relevance: 0.5,
        matchReason: '知识图谱多跳关联',
        location: {
          chapterId: ch.id,
          paragraphIndex: para.index,
          charStart: para.charStart,
          charEnd: para.charEnd,
          revisionHash: hash,
        },
        stale: false,
      };
      if (addNode(graph, key, hit, maxNodes)) {
        passageByChapterPara.set(`${ch.id}:${para.index}`, key);
        addedPassages.push([key, hit]);
      }
    }
  }

  // Link events to their source chapter passages
  for (const ev of graph.eventMeta) {
    const pKey = passageByChapterPara.get(`${ev.chapterId}:${ev.paragraphIndex}`);
    if (pKey) addEdge(graph, ev.key, pKey, 1.2);
  }

  // Mention-based edges for newly added passage nodes only
  for (const [nodeKey, hit] of addedPassages) {
    const text = `${hit.title} ${hit.quote} ${hit.context}`;
    for (const ct of graph.charTerms) {
      if (ct.terms.some(term => text.includes(term))) {
        addEdge(graph, nodeKey, ct.anchor, 0.85);
      }
    }
    for (const wt of graph.worldTerms) {
      if (text.includes(wt.term)) {
        addEdge(graph, nodeKey, wt.anchor, 0.9);
      }
    }
  }

  return graph;
}

function runPersonalizedPageRank(graph, seedWeights, options = {}) {
  const alpha = options.alpha !== undefined ? options.alpha : DEFAULT_ALPHA;
  const maxIterations = options.maxIterations || DEFAULT_MAX_ITERATIONS;
  const epsilon = options.epsilon || DEFAULT_EPSILON;
  const nodes = [...graph.nodes.keys()];
  if (!nodes.length) return new Map();

  // Normalize teleportation vector p
  const p = new Map();
  let seedSum = 0;
  for (const [k, w] of seedWeights.entries()) {
    if (graph.nodes.has(k) && w > 0) {
      p.set(k, w);
      seedSum += w;
    }
  }
  if (seedSum <= 0) return new Map();
  for (const [k, w] of p.entries()) p.set(k, w / seedSum);

  // Precompute out-degree weight sums
  const outSum = new Map();
  for (const u of nodes) {
    let sum = 0;
    for (const w of graph.adj.get(u).values()) sum += w;
    outSum.set(u, sum);
  }

  let ranks = new Map();
  for (const u of nodes) ranks.set(u, p.get(u) || 0);

  for (let iter = 0; iter < maxIterations; iter += 1) {
    const next = new Map();
    let danglingMass = 0;
    for (const u of nodes) {
      const r = ranks.get(u) || 0;
      if (r <= 0) continue;
      const deg = outSum.get(u) || 0;
      if (deg <= 0) {
        danglingMass += r;
        continue;
      }
      for (const [v, w] of graph.adj.get(u).entries()) {
        next.set(v, (next.get(v) || 0) + alpha * r * (w / deg));
      }
    }
    let diff = 0;
    for (const u of nodes) {
      const teleport = (1 - alpha + alpha * danglingMass) * (p.get(u) || 0);
      const val = (next.get(u) || 0) + teleport;
      diff += Math.abs(val - (ranks.get(u) || 0));
      next.set(u, val);
    }
    ranks = next;
    if (diff < epsilon) break;
  }

  return ranks;
}

function expandWithGraphPpr(bookId, seedHits, options = {}) {
  if (!Array.isArray(seedHits) || !seedHits.length) return [];
  const scope = options.narrativeScope || narrativeScope(bookId, options.chapterId);
  const limit = options.limit || 16;
  const excludeChapterId = options.excludeChapterId ? Number(options.excludeChapterId) : null;
  const graph = buildEntityPassageGraph(bookId, {
    narrativeScope: scope,
    chapterId: options.chapterId,
    branchId: resolveBranchId(options),
    maxNodes: options.maxNodes || DEFAULT_MAX_NODES,
    seedHits,
  });
  if (!graph.nodes.size) return [];

  const seedWeights = new Map();
  seedHits.forEach((hit, idx) => {
    if (!hit) return;
    let key = hit.anchor;
    if (!graph.nodes.has(key)) {
      if (hit.sourceType === 'character') key = anchors.character(hit.sourceId, 'name');
      else if (hit.sourceType === 'world') key = anchors.world(hit.sourceId);
      else if (hit.sourceType === 'world_entity') key = anchors.worldEntity(hit.sourceId);
      else if (hit.sourceType === 'world_rule') key = anchors.worldRule(hit.sourceId);
      else if (hit.sourceType === 'event') key = anchors.event(hit.sourceId);
      else if (hit.sourceType === 'relation') key = anchors.relation(hit.sourceId);
      else if (hit.sourceType === 'thread') key = anchors.thread(hit.sourceId);
    }
    if (!graph.nodes.has(key)) return;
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
