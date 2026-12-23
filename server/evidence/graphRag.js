// 进程内实体-段落知识图谱 + 有界个性化 PageRank（受 HippoRAG 2、Microsoft GraphRAG 与 Zep/Graphiti 启发）。
// 目标：无需外部图数据库，单书 SQLite 上完成跨人物/关系/事件/线索/世界观/正文段落的多跳联想召回，
// 严格遵守 narrativeScope、双时态有效性（排除被取代的事件与关系）与 POV 视角隔离。
const db = require('../db');
const anchors = require('./anchors');
const { paragraphs, revision } = require('./draftLexical');
const { narrativeScope, allowsHit, chapterClause } = require('../domain/narrativeScope');
const { isEventVisibleToViewer, isRelationVisibleToViewer } = require('../domain/epistemic');

const DEFAULT_MAX_NODES = 600;
const DEFAULT_ALPHA = 0.85;
const DEFAULT_MAX_ITERATIONS = 15;
const DEFAULT_EPSILON = 1e-4;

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

function buildEntityPassageGraph(bookId, options = {}) {
  const scope = options.narrativeScope || narrativeScope(bookId, options.chapterId);
  const maxNodes = options.maxNodes || DEFAULT_MAX_NODES;
  const isPov = scope?.epistemicMode === 'pov' && Boolean(scope.epistemic);
  const hiddenKeywords = isPov && Array.isArray(scope.epistemic.secretKeywords)
    ? scope.epistemic.secretKeywords.filter(Boolean)
    : [];
  const graph = {
    nodes: new Map(), // anchor -> canonical hit template
    adj: new Map(),   // anchor -> Map(neighborAnchor -> weight)
    charTerms: [],    // [{ anchor, terms: [name, aliases...] }]
    worldTerms: [],   // [{ anchor, term }]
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

  // 2. World entries
  const worlds = db.all('SELECT * FROM world_entries WHERE book_id = ? ORDER BY id', [bookId]);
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
      const term = String(w.title || '').trim();
      if (term.length >= 2) graph.worldTerms.push({ anchor: key, term });
    }
  }

  // 3. Non-superseded canonical story_events within scope
  const events = db.all(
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
    }
  }

  // 4. Temporally valid character relations (bi-temporal: exclude ended/superseded)
  const relAnchorById = new Map();
  if (scope?.historical) {
    // Replay latest non-superseded relation change per public_id within historical scope
    const changeRows = db.all(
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
      }
    }
    try {
      for (const w of db.all('SELECT event_id, character_id FROM event_witnesses WHERE book_id = ?', [bookId])) {
        const evKey = eventAnchorById.get(Number(w.event_id));
        const cKey = charAnchorById.get(Number(w.character_id));
        if (evKey && cKey) addEdge(graph, evKey, cKey, 0.9);
      }
    } catch (_) { /* event_witnesses table optional in legacy fixtures */ }
    try {
      for (const edge of db.all('SELECT source_event_id, target_event_id FROM event_causal_edges WHERE book_id = ? AND branch_id IS NULL', [bookId])) {
        const sKey = eventAnchorById.get(Number(edge.source_event_id));
        const tKey = eventAnchorById.get(Number(edge.target_event_id));
        if (sKey && tKey) addEdge(graph, sKey, tKey, 1.3);
      }
    } catch (_) { /* event_causal_edges optional */ }
  }

  // 6. Chapter & draft passages within scope (bounded by remaining node budget)
  const chapters = db.all(
    `SELECT c.id, c.title, c.content, c.locked
     FROM chapters c
     LEFT JOIN volumes v ON v.id = c.volume_id
     WHERE c.book_id = ? AND c.content != '' ${chapterClause(scope, 'c.id')}
     ORDER BY COALESCE(v.sort_order, 2147483647), c.sort_order, c.id`,
    [bookId]
  );
  const passageByChapterPara = new Map();
  for (const ch of chapters) {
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
      }
    }
  }

  // Link events to their source chapter passages
  for (const ev of events) {
    const evKey = eventAnchorById.get(Number(ev.id));
    if (!evKey || !ev.chapter_id) continue;
    const pIdx = ev.paragraph_index != null ? ev.paragraph_index : 0;
    const pKey = passageByChapterPara.get(`${ev.chapter_id}:${pIdx}`);
    if (pKey) addEdge(graph, evKey, pKey, 1.2);
  }

  // Mention-based edges: link characters & world entries to any node mentioning their name/title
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
    maxNodes: options.maxNodes || DEFAULT_MAX_NODES,
  });
  if (!graph.nodes.size) return [];

  const seedWeights = new Map();
  seedHits.forEach((hit, idx) => {
    if (!hit) return;
    let key = hit.anchor;
    if (!graph.nodes.has(key)) {
      if (hit.sourceType === 'character') key = anchors.character(hit.sourceId, 'name');
      else if (hit.sourceType === 'world') key = anchors.world(hit.sourceId);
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
  DEFAULT_MAX_NODES,
  DEFAULT_ALPHA,
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_EPSILON,
};
