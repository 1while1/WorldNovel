// 持久化 SQLite 增量图谱索引器（Loop 6 Wave 1）：
// 维护 graph_nodes / graph_edges / graph_meta 三张本地持久化表，
// 配合领域写路径做事务内增量同步，并在首次查询存量库或直插测试夹具时执行单事务懒水合。
const db = require('../db');
const anchors = require('./anchors');
const { paragraphs, revision } = require('./draftLexical');

let cachedGen = -1;
let tablePresenceCache = new Map();

function hasTable(name) {
  const gen = db.getConnectionGeneration ? db.getConnectionGeneration() : 0;
  if (gen !== cachedGen) {
    cachedGen = gen;
    tablePresenceCache = new Map();
  }
  if (tablePresenceCache.has(name)) return tablePresenceCache.get(name);
  let exists = false;
  try {
    exists = Boolean(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]));
  } catch (_) {
    exists = false;
  }
  tablePresenceCache.set(name, exists);
  return exists;
}

function hasGraphTables() {
  const gen = db.getConnectionGeneration ? db.getConnectionGeneration() : 0;
  if (gen !== cachedGen) {
    cachedGen = gen;
    tablePresenceCache = new Map();
  }
  if (tablePresenceCache.has('__graph_tables__')) {
    return tablePresenceCache.get('__graph_tables__');
  }
  let exists = false;
  try {
    const row = db.get(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('graph_nodes', 'graph_edges', 'graph_meta')"
    );
    exists = Number(row?.n || 0) === 3;
  } catch (_) {
    exists = false;
  }
  tablePresenceCache.set('__graph_tables__', exists);
  return exists;
}

function runAtomic(work) {
  if (db.inTransaction && db.inTransaction()) return work();
  return db.transaction(work);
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

function getGraphMeta(bookId) {
  if (!hasGraphTables()) return null;
  const bid = Number(bookId);
  if (!Number.isInteger(bid) || bid <= 0) return null;
  return db.get(
    'SELECT book_id, graph_revision, hydrated, last_rebuilt_at FROM graph_meta WHERE book_id = ?',
    [bid]
  );
}

function bumpGraphRevision(bookId) {
  if (!hasGraphTables()) return 0;
  const bid = Number(bookId);
  if (!Number.isInteger(bid) || bid <= 0) return 0;
  db.run(
    `INSERT INTO graph_meta (book_id, graph_revision, hydrated, last_rebuilt_at)
     VALUES (?, 1, 0, NULL)
     ON CONFLICT(book_id) DO UPDATE SET graph_revision = graph_revision + 1`,
    [bid]
  );
  const row = db.get('SELECT graph_revision FROM graph_meta WHERE book_id = ?', [bid]);
  return row ? Number(row.graph_revision) : 0;
}

function invalidateBookGraph(bookId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  if (!Number.isInteger(bid) || bid <= 0) return;
  db.run(
    `INSERT INTO graph_meta (book_id, graph_revision, hydrated, last_rebuilt_at)
     VALUES (?, 1, 0, NULL)
     ON CONFLICT(book_id) DO UPDATE SET
       graph_revision = graph_revision + 1,
       hydrated = 0`,
    [bid]
  );
}

function isBookHydrated(bookId) {
  const meta = getGraphMeta(bookId);
  return Boolean(meta && Number(meta.hydrated) === 1);
}

// 2-char prefix index for O(text.length) exact substring matching across 1,000-5,000+ entity terms
function buildTermIndex(entries) {
  const prefixMap = new Map();
  for (const entry of entries) {
    if (!entry.term || entry.term.length < 2) continue;
    const prefix = entry.term.slice(0, 2);
    let bucket = prefixMap.get(prefix);
    if (!bucket) {
      bucket = [];
      prefixMap.set(prefix, bucket);
    }
    bucket.push(entry);
  }
  return prefixMap;
}

function findMentionMatches(text, selfKey, prefixMap) {
  if (!text || text.length < 2 || !prefixMap.size) return [];
  const matched = new Map();
  const limit = text.length - 2;
  for (let i = 0; i <= limit; i += 1) {
    const bucket = prefixMap.get(text.slice(i, i + 2));
    if (!bucket) continue;
    for (let j = 0; j < bucket.length; j += 1) {
      const entry = bucket[j];
      if (entry.anchor === selfKey) continue;
      if (matched.has(entry.anchor)) continue;
      if (text.startsWith(entry.term, i)) {
        matched.set(entry.anchor, entry);
      }
    }
  }
  return [...matched.values()];
}

function upsertNode(bookId, node, now) {
  db.run(
    `INSERT INTO graph_nodes (
       book_id, node_key, source_type, source_id, chapter_id, story_time_order,
       branch_id, superseded, title, quote, context, secrecy, location_json, stale, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(book_id, node_key) DO UPDATE SET
       source_type = excluded.source_type,
       source_id = excluded.source_id,
       chapter_id = excluded.chapter_id,
       story_time_order = excluded.story_time_order,
       branch_id = excluded.branch_id,
       superseded = excluded.superseded,
       title = excluded.title,
       quote = excluded.quote,
       context = excluded.context,
       secrecy = excluded.secrecy,
       location_json = excluded.location_json,
       stale = excluded.stale,
       updated_at = excluded.updated_at`,
    [
      bookId,
      node.node_key,
      node.source_type,
      String(node.source_id),
      node.chapter_id ?? null,
      node.story_time_order ?? null,
      node.branch_id ?? null,
      node.superseded ? 1 : 0,
      node.title || '',
      node.quote || '',
      node.context || '',
      node.secrecy || 'public',
      node.location_json ?? null,
      node.stale ? 1 : 0,
      now,
    ]
  );
}

function insertEdge(bookId, srcKey, dstKey, edgeKind, weight, chapterId, branchId, now) {
  if (!srcKey || !dstKey || srcKey === dstKey) return;
  db.run(
    `INSERT INTO graph_edges (book_id, src_key, dst_key, edge_kind, weight, chapter_id, branch_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [bookId, srcKey, dstKey, edgeKind, weight, chapterId ?? null, branchId ?? null, now]
  );
}

function deleteNodeAndEdges(bookId, nodeKey) {
  db.run('DELETE FROM graph_edges WHERE book_id = ? AND (src_key = ? OR dst_key = ?)', [bookId, nodeKey, nodeKey]);
  db.run('DELETE FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bookId, nodeKey]);
}

function loadEntityRefFieldTargets(bookId) {
  const targets = new Map([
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
      if (def.field_key) targets.set(def.field_key, def.ref_target_type || '');
    }
  }
  return targets;
}

function loadBookTermEntries(bookId) {
  const entries = [];
  const characters = db.all(
    `SELECT c.id, c.name, GROUP_CONCAT(ca.alias, '\u0001') AS aliases_joined
     FROM characters c
     LEFT JOIN character_aliases ca ON ca.character_id = c.id
     WHERE c.book_id = ?
     GROUP BY c.id`,
    [bookId]
  );
  for (const ch of characters) {
    const key = anchors.character(ch.id, 'name');
    const aliases = ch.aliases_joined ? ch.aliases_joined.split('\u0001').filter(Boolean) : [];
    const seen = new Set();
    for (const raw of [ch.name, ...aliases]) {
      const term = String(raw || '').trim();
      if (term.length >= 2 && !seen.has(term)) {
        seen.add(term);
        entries.push({ anchor: key, term, weight: 0.85, edgeKind: 'mention_char' });
      }
    }
  }

  const mirroredLegacyIds = new Set();
  if (hasTable('world_entities')) {
    for (const we of db.all(
      'SELECT id, name, legacy_world_entry_id FROM world_entities WHERE book_id = ? AND archived_at IS NULL',
      [bookId]
    )) {
      if (we.legacy_world_entry_id != null) mirroredLegacyIds.add(Number(we.legacy_world_entry_id));
      const term = String(we.name || '').trim();
      if (term.length >= 2) {
        entries.push({ anchor: anchors.worldEntity(we.id), term, weight: 0.9, edgeKind: 'mention_world' });
      }
    }
  }
  for (const w of db.all('SELECT id, title FROM world_entries WHERE book_id = ?', [bookId])) {
    if (mirroredLegacyIds.has(Number(w.id))) continue;
    const term = String(w.title || '').trim();
    if (term.length >= 2) {
      entries.push({ anchor: anchors.world(w.id), term, weight: 0.9, edgeKind: 'mention_world' });
    }
  }
  if (hasTable('world_rules')) {
    for (const wr of db.all('SELECT id, name FROM world_rules WHERE book_id = ? AND enabled = 1', [bookId])) {
      const term = String(wr.name || '').trim();
      if (term.length >= 2) {
        entries.push({ anchor: anchors.worldRule(wr.id), term, weight: 0.9, edgeKind: 'mention_world' });
      }
    }
  }
  return entries;
}

function makeCharacterNode(ch, aliases) {
  return {
    node_key: anchors.character(ch.id, 'name'),
    source_type: 'character',
    source_id: String(ch.id),
    chapter_id: null,
    story_time_order: null,
    branch_id: null,
    superseded: 0,
    title: `人物 · ${ch.name}`,
    quote: ch.intro || ch.role || ch.name,
    context: aliases.join(' / '),
    secrecy: 'public',
    location_json: null,
    stale: 0,
  };
}

function makeWorldEntryNode(w) {
  return {
    node_key: anchors.world(w.id),
    source_type: 'world',
    source_id: String(w.id),
    chapter_id: null,
    story_time_order: null,
    branch_id: null,
    superseded: 0,
    title: `世界观 · ${w.title}`,
    quote: w.content || w.title,
    context: w.title || '',
    secrecy: 'public',
    location_json: null,
    stale: 0,
  };
}

function makeWorldEntityNode(we) {
  return {
    node_key: anchors.worldEntity(we.id),
    source_type: 'world_entity',
    source_id: String(we.id),
    chapter_id: null,
    story_time_order: null,
    branch_id: null,
    superseded: 0,
    title: `世界实体 · ${we.name}`,
    quote: we.summary || we.name,
    context: we.entity_type || '',
    secrecy: 'public',
    location_json: null,
    stale: 0,
  };
}

function makeWorldRuleNode(wr) {
  return {
    node_key: anchors.worldRule(wr.id),
    source_type: 'world_rule',
    source_id: String(wr.id),
    chapter_id: null,
    story_time_order: null,
    branch_id: null,
    superseded: 0,
    title: `世界规则 · ${wr.name}`,
    quote: wr.description || wr.name,
    context: `${wr.rule_type} / ${wr.enforcement} / ${wr.severity}`,
    secrecy: 'public',
    location_json: null,
    stale: 0,
  };
}

function makeEventNode(ev, superseded = 0) {
  const effectiveStoryTime = ev.story_time_order != null
    ? Number(ev.story_time_order)
    : (ev.scene_story_time_order != null ? Number(ev.scene_story_time_order) : null);
  const location = ev.chapter_id
    ? {
      chapterId: ev.chapter_id,
      paragraphIndex: ev.paragraph_index,
      revisionHash: ev.source_revision_hash || '',
      ...(effectiveStoryTime != null ? { storyTimeOrder: effectiveStoryTime } : {}),
    }
    : null;
  return {
    node_key: anchors.event(ev.id),
    source_type: 'event',
    source_id: String(ev.id),
    chapter_id: ev.chapter_id ?? null,
    story_time_order: effectiveStoryTime,
    branch_id: ev.branch_id ?? null,
    superseded: superseded ? 1 : 0,
    title: `故事事件 · ${ev.title}`,
    quote: ev.source_quote || ev.summary || ev.title,
    context: ev.summary || '',
    secrecy: 'public',
    location_json: location ? JSON.stringify(location) : null,
    stale: ev.source_stale ? 1 : 0,
  };
}

function makeRelationNode(r) {
  return {
    node_key: anchors.relation(r.public_id),
    source_type: 'relation',
    source_id: r.public_id,
    chapter_id: null,
    story_time_order: null,
    branch_id: null,
    superseded: 0,
    title: `${r.a_name} ↔ ${r.b_name} · ${r.forward_label}`,
    quote: r.note || `${r.forward_label}，强度 ${r.strength}`,
    context: `${r.polarity} / ${r.lifecycle} / ${r.secrecy}`,
    secrecy: r.secrecy || 'public',
    location_json: null,
    stale: 0,
  };
}

function makeThreadNode(th) {
  return {
    node_key: anchors.thread(th.id),
    source_type: 'thread',
    source_id: String(th.id),
    chapter_id: th.opened_chapter_id ?? null,
    story_time_order: null,
    branch_id: null,
    superseded: 0,
    title: `故事线索 · ${th.title}`,
    quote: th.summary || th.title,
    context: `${th.type} / ${th.status}`,
    secrecy: 'public',
    location_json: th.opened_chapter_id ? JSON.stringify({ chapterId: th.opened_chapter_id }) : null,
    stale: 0,
  };
}

function makePassageNode(ch, para, hash) {
  const sourceType = ch.locked ? 'chapter_final' : 'chapter_draft';
  return {
    node_key: anchors.chapterAnchor(ch.id, para.index, hash),
    source_type: sourceType,
    source_id: String(ch.id),
    chapter_id: ch.id,
    story_time_order: null,
    branch_id: null,
    superseded: 0,
    title: `${ch.locked ? '定稿' : '草稿'} · ${ch.title} · 第 ${para.index + 1} 段`,
    quote: para.text,
    context: para.text,
    secrecy: 'public',
    location_json: JSON.stringify({
      chapterId: ch.id,
      paragraphIndex: para.index,
      charStart: para.charStart,
      charEnd: para.charEnd,
      revisionHash: hash,
    }),
    stale: 0,
  };
}

// ---------- Full single-transaction book hydration ----------

function hydrateBookGraph(bookId) {
  if (!hasGraphTables()) return { hydrated: false, nodes: 0, edges: 0, graphRevision: 0 };
  const bid = Number(bookId);
  if (!Number.isInteger(bid) || bid <= 0) return { hydrated: false, nodes: 0, edges: 0, graphRevision: 0 };

  return runAtomic(() => {
    const now = new Date().toISOString();
    db.run('DELETE FROM graph_edges WHERE book_id = ?', [bid]);
    db.run('DELETE FROM graph_nodes WHERE book_id = ?', [bid]);

    const nodeTextEntries = []; // [{ node_key, text, chapter_id, branch_id }]
    const termEntries = [];     // [{ anchor, term, weight, edgeKind }]
    const charKeyById = new Map();
    const worldEntityKeyById = new Map();
    const eventKeyById = new Map();
    const relKeyByPublicId = new Map();
    const threadKeyById = new Map();
    const eventMeta = []; // [{ id, key, chapterId, paragraphIndex, branchId }]

    let nodeCount = 0;
    let edgeCount = 0;
    const recordNode = (node) => {
      upsertNode(bid, node, now);
      nodeCount += 1;
      nodeTextEntries.push({
        node_key: node.node_key,
        text: `${node.title} ${node.quote} ${node.context}`,
        chapter_id: node.chapter_id,
        branch_id: node.branch_id,
      });
    };
    const recordEdge = (srcKey, dstKey, edgeKind, weight, chapterId = null, branchId = null) => {
      if (!srcKey || !dstKey || srcKey === dstKey) return;
      insertEdge(bid, srcKey, dstKey, edgeKind, weight, chapterId, branchId, now);
      edgeCount += 1;
    };

    // 1. Characters + aliases
    const characters = db.all(
      `SELECT c.*, GROUP_CONCAT(ca.alias, '\u0001') AS aliases_joined
       FROM characters c
       LEFT JOIN character_aliases ca ON ca.character_id = c.id
       WHERE c.book_id = ?
       GROUP BY c.id
       ORDER BY c.id`,
      [bid]
    );
    for (const ch of characters) {
      const aliases = ch.aliases_joined ? ch.aliases_joined.split('\u0001').filter(Boolean) : [];
      const node = makeCharacterNode(ch, aliases);
      recordNode(node);
      charKeyById.set(Number(ch.id), node.node_key);
      const seen = new Set();
      for (const raw of [ch.name, ...aliases]) {
        const term = String(raw || '').trim();
        if (term.length >= 2 && !seen.has(term)) {
          seen.add(term);
          termEntries.push({ anchor: node.node_key, term, weight: 0.85, edgeKind: 'mention_char' });
        }
      }
    }

    // 2. Active world_entities (track legacy_world_entry_id to avoid double-counting world_entries)
    const mirroredLegacyIds = new Set();
    if (hasTable('world_entities')) {
      const entities = db.all(
        'SELECT * FROM world_entities WHERE book_id = ? AND archived_at IS NULL ORDER BY id',
        [bid]
      );
      for (const we of entities) {
        if (we.legacy_world_entry_id != null) {
          mirroredLegacyIds.add(Number(we.legacy_world_entry_id));
        }
        const node = makeWorldEntityNode(we);
        recordNode(node);
        worldEntityKeyById.set(Number(we.id), node.node_key);
        const term = String(we.name || '').trim();
        if (term.length >= 2) {
          termEntries.push({ anchor: node.node_key, term, weight: 0.9, edgeKind: 'mention_world' });
        }
      }
      for (const we of entities) {
        if (we.parent_entity_id != null) {
          const childKey = worldEntityKeyById.get(Number(we.id));
          const parentKey = worldEntityKeyById.get(Number(we.parent_entity_id));
          if (childKey && parentKey) recordEdge(childKey, parentKey, 'entity_parent', 1.0);
        }
      }
      if (worldEntityKeyById.size > 0 && hasTable('entity_state_values')) {
        const refTargets = loadEntityRefFieldTargets(bid);
        for (const st of db.all(
          'SELECT entity_id, field_key, value_json FROM entity_state_values WHERE book_id = ?',
          [bid]
        )) {
          const entityKey = worldEntityKeyById.get(Number(st.entity_id));
          if (!entityKey || !refTargets.has(st.field_key)) continue;
          const targetType = refTargets.get(st.field_key);
          let val = null;
          try { val = JSON.parse(st.value_json); } catch (_) { val = st.value_json; }
          for (const refId of parseRefTargetIds(val)) {
            let targetKey = null;
            if (targetType === 'character') targetKey = charKeyById.get(refId);
            else if (targetType) targetKey = worldEntityKeyById.get(refId);
            else targetKey = worldEntityKeyById.get(refId) || charKeyById.get(refId);
            if (targetKey) recordEdge(entityKey, targetKey, 'entity_ref', 1.0);
          }
        }
      }
      if (worldEntityKeyById.size > 0 && hasTable('world_entity_links')) {
        for (const link of db.all(
          'SELECT source_entity_id, target_entity_id, symmetric, branch_id FROM world_entity_links WHERE book_id = ? ORDER BY id',
          [bid]
        )) {
          const sourceKey = worldEntityKeyById.get(Number(link.source_entity_id));
          const targetKey = worldEntityKeyById.get(Number(link.target_entity_id));
          if (!sourceKey || !targetKey) continue;
          const edgeKind = Number(link.symmetric) === 1 ? 'entity_link_symmetric' : 'entity_link_directed';
          recordEdge(sourceKey, targetKey, edgeKind, 1.0, null, link.branch_id ?? null);
        }
      }
    }

    // 3. Unmigrated world_entries (skip entries mirrored by active world_entities)
    for (const w of db.all('SELECT * FROM world_entries WHERE book_id = ? ORDER BY id', [bid])) {
      if (mirroredLegacyIds.has(Number(w.id))) continue;
      const node = makeWorldEntryNode(w);
      recordNode(node);
      const term = String(w.title || '').trim();
      if (term.length >= 2) {
        termEntries.push({ anchor: node.node_key, term, weight: 0.9, edgeKind: 'mention_world' });
      }
    }

    // 4. Enabled world_rules
    if (hasTable('world_rules')) {
      for (const wr of db.all(
        'SELECT * FROM world_rules WHERE book_id = ? AND enabled = 1 ORDER BY id',
        [bid]
      )) {
        const node = makeWorldRuleNode(wr);
        recordNode(node);
        const term = String(wr.name || '').trim();
        if (term.length >= 2) {
          termEntries.push({ anchor: node.node_key, term, weight: 0.9, edgeKind: 'mention_world' });
        }
      }
    }

    // 5. ALL story_events (no LIMIT 200; both canonical and branch events)
    const hasScenes = hasTable('scenes');
    const rawEvents = hasScenes
      ? db.all(
        `SELECT e.*, sc.story_time_order AS scene_story_time_order
         FROM story_events e
         LEFT JOIN scenes sc ON sc.id = e.scene_id
         WHERE e.book_id = ?
         ORDER BY e.id`,
        [bid]
      )
      : db.all('SELECT e.* FROM story_events e WHERE e.book_id = ? ORDER BY e.id', [bid]);

    const supersededCanonIds = new Set();
    const supersededByBranch = new Map(); // branchId -> Set(eventId)
    for (const ev of rawEvents) {
      if (ev.supersedes_event_id != null) {
        const targetId = Number(ev.supersedes_event_id);
        if (ev.branch_id == null) {
          supersededCanonIds.add(targetId);
        } else {
          const br = Number(ev.branch_id);
          let set = supersededByBranch.get(br);
          if (!set) {
            set = new Set();
            supersededByBranch.set(br, set);
          }
          set.add(targetId);
        }
      }
    }

    for (const ev of rawEvents) {
      const eid = Number(ev.id);
      const isSuperseded = ev.branch_id == null
        ? supersededCanonIds.has(eid)
        : (supersededCanonIds.has(eid) || Boolean(supersededByBranch.get(Number(ev.branch_id))?.has(eid)));
      const node = makeEventNode(ev, isSuperseded ? 1 : 0);
      recordNode(node);
      eventKeyById.set(eid, node.node_key);
      if (ev.chapter_id) {
        eventMeta.push({
          id: eid,
          key: node.node_key,
          chapterId: Number(ev.chapter_id),
          paragraphIndex: ev.paragraph_index != null ? Number(ev.paragraph_index) : 0,
          branchId: ev.branch_id ?? null,
        });
      }
    }

    // 6. Active character_relations (lifecycle != 'ended')
    const relRows = db.all(
      `SELECT r.*, a.name AS a_name, b.name AS b_name, t.forward_label
       FROM character_relations r
       JOIN characters a ON a.id = r.endpoint_a
       JOIN characters b ON b.id = r.endpoint_b
       JOIN relation_type_definitions t ON t.id = r.relation_type_id
       WHERE r.book_id = ? AND r.lifecycle != 'ended'`,
      [bid]
    );
    for (const r of relRows) {
      const node = makeRelationNode(r);
      recordNode(node);
      relKeyByPublicId.set(r.public_id, node.node_key);
      const aKey = charKeyById.get(Number(r.endpoint_a));
      const bKey = charKeyById.get(Number(r.endpoint_b));
      if (aKey) recordEdge(node.node_key, aKey, 'relation_endpoint', 1.2);
      if (bKey) recordEdge(node.node_key, bKey, 'relation_endpoint', 1.2);
      const evKey = eventKeyById.get(Number(r.last_event_id)) || eventKeyById.get(Number(r.source_event_id));
      if (evKey) recordEdge(node.node_key, evKey, 'relation_event', 1.0);
    }

    // 7. Non-abandoned story_threads + thread<->character edges
    for (const th of db.all("SELECT * FROM story_threads WHERE book_id = ? AND status != 'abandoned'", [bid])) {
      const node = makeThreadNode(th);
      recordNode(node);
      threadKeyById.set(Number(th.id), node.node_key);
      if (th.resolved_event_id && eventKeyById.has(Number(th.resolved_event_id))) {
        recordEdge(node.node_key, eventKeyById.get(Number(th.resolved_event_id)), 'thread_event', 1.0, th.opened_chapter_id ?? null);
      }
    }
    for (const row of db.all(
      `SELECT stc.thread_id, stc.character_id
       FROM story_thread_characters stc
       JOIN story_threads st ON st.id = stc.thread_id
       WHERE st.book_id = ?`,
      [bid]
    )) {
      const tKey = threadKeyById.get(Number(row.thread_id));
      const cKey = charKeyById.get(Number(row.character_id));
      if (tKey && cKey) recordEdge(tKey, cKey, 'thread_character', 1.0);
    }

    // 8. Event <-> character / relation / world_entity edges via story_event_changes, witnesses, causal edges
    if (eventKeyById.size > 0) {
      const eventBranchById = new Map(rawEvents.map(e => [Number(e.id), e.branch_id ?? null]));
      const eventChapterById = new Map(rawEvents.map(e => [Number(e.id), e.chapter_id ?? null]));

      for (const chg of db.all(
        'SELECT event_id, change_kind, subject_ref FROM story_event_changes WHERE book_id = ?',
        [bid]
      )) {
        const eid = Number(chg.event_id);
        const evKey = eventKeyById.get(eid);
        if (!evKey) continue;
        const chId = eventChapterById.get(eid) ?? null;
        const brId = eventBranchById.get(eid) ?? null;
        if (chg.change_kind === 'character_state') {
          const cKey = charKeyById.get(Number(chg.subject_ref));
          if (cKey) recordEdge(evKey, cKey, 'event_change', 1.1, chId, brId);
        } else if (chg.change_kind === 'relation') {
          const rKey = relKeyByPublicId.get(chg.subject_ref);
          if (rKey) recordEdge(evKey, rKey, 'event_change', 1.1, chId, brId);
        } else if (chg.change_kind === 'world_entity_state') {
          const weKey = worldEntityKeyById.get(Number(chg.subject_ref));
          if (weKey) recordEdge(evKey, weKey, 'event_change', 1.1, chId, brId);
        }
      }

      if (hasTable('event_witnesses')) {
        for (const w of db.all(
          'SELECT event_id, character_id, branch_id FROM event_witnesses WHERE book_id = ?',
          [bid]
        )) {
          const eid = Number(w.event_id);
          const evKey = eventKeyById.get(eid);
          const cKey = charKeyById.get(Number(w.character_id));
          if (evKey && cKey) {
            recordEdge(evKey, cKey, 'event_witness', 0.9, eventChapterById.get(eid) ?? null, w.branch_id ?? eventBranchById.get(eid) ?? null);
          }
        }
      }

      if (hasTable('event_causal_edges')) {
        for (const edge of db.all(
          'SELECT source_event_id, target_event_id, branch_id FROM event_causal_edges WHERE book_id = ?',
          [bid]
        )) {
          const sKey = eventKeyById.get(Number(edge.source_event_id));
          const tKey = eventKeyById.get(Number(edge.target_event_id));
          if (sKey && tKey) {
            recordEdge(sKey, tKey, 'event_causal', 1.3, null, edge.branch_id ?? null);
          }
        }
      }
    }

    // 9. ALL chapter passages (no 600-node truncation cap)
    const passageKeyByChapterPara = new Map();
    const chapters = db.all(
      "SELECT id, title, content, locked FROM chapters WHERE book_id = ? AND content != '' ORDER BY id",
      [bid]
    );
    for (const ch of chapters) {
      const hash = revision(ch.content);
      const paras = paragraphs(ch.content);
      for (const para of paras) {
        const node = makePassageNode(ch, para, hash);
        recordNode(node);
        passageKeyByChapterPara.set(`${ch.id}:${para.index}`, node.node_key);
      }
    }

    // Link events to their source chapter passages
    for (const ev of eventMeta) {
      const pKey = passageKeyByChapterPara.get(`${ev.chapterId}:${ev.paragraphIndex}`);
      if (pKey) recordEdge(ev.key, pKey, 'event_passage', 1.2, ev.chapterId, ev.branchId);
    }

    // 10. Entity & passage mention edges via 2-char prefix index
    const termIndex = buildTermIndex(termEntries);
    for (const item of nodeTextEntries) {
      const matches = findMentionMatches(item.text, item.node_key, termIndex);
      for (const m of matches) {
        recordEdge(item.node_key, m.anchor, m.edgeKind, m.weight, item.chapter_id, item.branch_id);
      }
    }

    // Leave hydrated = 0 if book has 0 graphable nodes so subsequent raw SQL test fixtures still hydrate cleanly
    const hydratedFlag = nodeCount > 0 ? 1 : 0;
    db.run(
      `INSERT INTO graph_meta (book_id, graph_revision, hydrated, last_rebuilt_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(book_id) DO UPDATE SET
         graph_revision = CASE WHEN graph_meta.hydrated = 0 AND excluded.hydrated = 1 THEN graph_meta.graph_revision + 1 ELSE graph_meta.graph_revision END,
         hydrated = excluded.hydrated,
         last_rebuilt_at = excluded.last_rebuilt_at`,
      [bid, hydratedFlag, now]
    );
    const meta = db.get('SELECT graph_revision, hydrated FROM graph_meta WHERE book_id = ?', [bid]);
    return {
      hydrated: Boolean(meta && Number(meta.hydrated) === 1),
      nodes: nodeCount,
      edges: edgeCount,
      graphRevision: meta ? Number(meta.graph_revision) : 0,
    };
  });
}

function ensureBookGraphHydrated(bookId) {
  if (!hasGraphTables()) return { hydrated: false, graphRevision: 0, rebuilt: false };
  const bid = Number(bookId);
  const meta = getGraphMeta(bid);
  if (meta && Number(meta.hydrated) === 1) {
    // Fast indexed check: catch chapters inserted via raw SQL (e.g., imports or test fixtures)
    const missingChapters = db.all(
      `SELECT c.id
       FROM chapters c
       WHERE c.book_id = ? AND c.content != ''
         AND NOT EXISTS (
           SELECT 1 FROM graph_nodes gn
           WHERE gn.book_id = c.book_id AND gn.chapter_id = c.id
             AND gn.source_type IN ('chapter_final', 'chapter_draft')
         )`,
      [bid]
    );
    if (missingChapters.length > 0) {
      runAtomic(() => {
        for (const ch of missingChapters) {
          syncChapterPassages(bid, ch.id);
        }
      });
      const updatedMeta = getGraphMeta(bid);
      return {
        hydrated: true,
        graphRevision: updatedMeta ? Number(updatedMeta.graph_revision) : Number(meta.graph_revision),
        rebuilt: false,
      };
    }
    return { hydrated: true, graphRevision: Number(meta.graph_revision), rebuilt: false };
  }
  const res = hydrateBookGraph(bid);
  return { hydrated: res.hydrated, graphRevision: res.graphRevision, rebuilt: true };
}

// ---------- Incremental transactional sync helpers ----------

function syncOutgoingMentions(bookId, node, termIndex, now) {
  const text = `${node.title} ${node.quote} ${node.context}`;
  const matches = findMentionMatches(text, node.node_key, termIndex);
  for (const m of matches) {
    insertEdge(bookId, node.node_key, m.anchor, m.edgeKind, m.weight, node.chapter_id, node.branch_id, now);
  }
}

function syncIncomingMentionsForTerms(bookId, targetKey, terms, edgeKind, weight, now) {
  const validTerms = [...new Set(terms.map(t => String(t || '').trim()).filter(t => t.length >= 2))];
  if (!validTerms.length) return;
  const seenSrc = new Set();
  for (const term of validTerms) {
    const rows = db.all(
      `SELECT node_key, chapter_id, branch_id
       FROM graph_nodes
       WHERE book_id = ? AND node_key != ?
         AND (instr(title, ?) > 0 OR instr(quote, ?) > 0 OR instr(context, ?) > 0)`,
      [bookId, targetKey, term, term, term]
    );
    for (const r of rows) {
      if (seenSrc.has(r.node_key)) continue;
      seenSrc.add(r.node_key);
      insertEdge(bookId, r.node_key, targetKey, edgeKind, weight, r.chapter_id ?? null, r.branch_id ?? null, now);
    }
  }
}

function syncCharacter(bookId, characterId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  const cid = Number(characterId);
  if (!Number.isInteger(bid) || !Number.isInteger(cid)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    const now = new Date().toISOString();
    const key = anchors.character(cid, 'name');
    const ch = db.get(
      `SELECT c.*, GROUP_CONCAT(ca.alias, '\u0001') AS aliases_joined
       FROM characters c
       LEFT JOIN character_aliases ca ON ca.character_id = c.id
       WHERE c.book_id = ? AND c.id = ?
       GROUP BY c.id`,
      [bid, cid]
    );
    if (!ch) {
      deleteNodeAndEdges(bid, key);
      bumpGraphRevision(bid);
      return;
    }
    const aliases = ch.aliases_joined ? ch.aliases_joined.split('\u0001').filter(Boolean) : [];
    const node = makeCharacterNode(ch, aliases);
    upsertNode(bid, node, now);

    // Refresh mention edges incident to this character (preserve structural edges from events/relations/threads/entities)
    db.run(
      "DELETE FROM graph_edges WHERE book_id = ? AND ((src_key = ? AND edge_kind IN ('mention_char', 'mention_world')) OR (dst_key = ? AND edge_kind = 'mention_char'))",
      [bid, key, key]
    );
    const termIndex = buildTermIndex(loadBookTermEntries(bid));
    syncOutgoingMentions(bid, node, termIndex, now);
    syncIncomingMentionsForTerms(bid, key, [ch.name, ...aliases], 'mention_char', 0.85, now);
    bumpGraphRevision(bid);
  });
}

function syncWorldEntry(bookId, entryId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  const wid = Number(entryId);
  if (!Number.isInteger(bid) || !Number.isInteger(wid)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    const now = new Date().toISOString();
    const key = anchors.world(wid);
    // Avoid double-counting if mirrored by an active world_entity
    const mirrored = hasTable('world_entities')
      ? db.get('SELECT id FROM world_entities WHERE book_id = ? AND legacy_world_entry_id = ? AND archived_at IS NULL', [bid, wid])
      : null;
    if (mirrored) {
      deleteNodeAndEdges(bid, key);
      syncWorldEntity(bid, mirrored.id);
      return;
    }
    const w = db.get('SELECT * FROM world_entries WHERE book_id = ? AND id = ?', [bid, wid]);
    if (!w) {
      deleteNodeAndEdges(bid, key);
      bumpGraphRevision(bid);
      return;
    }
    const node = makeWorldEntryNode(w);
    upsertNode(bid, node, now);
    db.run(
      "DELETE FROM graph_edges WHERE book_id = ? AND ((src_key = ? AND edge_kind IN ('mention_char', 'mention_world')) OR (dst_key = ? AND edge_kind = 'mention_world'))",
      [bid, key, key]
    );
    const termIndex = buildTermIndex(loadBookTermEntries(bid));
    syncOutgoingMentions(bid, node, termIndex, now);
    syncIncomingMentionsForTerms(bid, key, [w.title], 'mention_world', 0.9, now);
    bumpGraphRevision(bid);
  });
}

function deleteWorldEntry(bookId, entryId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  const wid = Number(entryId);
  if (!Number.isInteger(bid) || !Number.isInteger(wid)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    deleteNodeAndEdges(bid, anchors.world(wid));
    bumpGraphRevision(bid);
  });
}

function syncWorldEntityStateEdgesInternal(bookId, entityId, now) {
  const key = anchors.worldEntity(entityId);
  db.run("DELETE FROM graph_edges WHERE book_id = ? AND src_key = ? AND edge_kind = 'entity_ref'", [bookId, key]);
  if (!hasTable('entity_state_values')) return;
  const refTargets = loadEntityRefFieldTargets(bookId);
  const rows = db.all(
    'SELECT field_key, value_json FROM entity_state_values WHERE book_id = ? AND entity_id = ?',
    [bookId, entityId]
  );
  for (const st of rows) {
    if (!refTargets.has(st.field_key)) continue;
    const targetType = refTargets.get(st.field_key);
    let val = null;
    try { val = JSON.parse(st.value_json); } catch (_) { val = st.value_json; }
    for (const refId of parseRefTargetIds(val)) {
      let targetKey = null;
      if (targetType === 'character') {
        const cKey = anchors.character(refId, 'name');
        if (db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bookId, cKey])) targetKey = cKey;
      } else if (targetType) {
        const eKey = anchors.worldEntity(refId);
        if (db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bookId, eKey])) targetKey = eKey;
      } else {
        const eKey = anchors.worldEntity(refId);
        const cKey = anchors.character(refId, 'name');
        if (db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bookId, eKey])) targetKey = eKey;
        else if (db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bookId, cKey])) targetKey = cKey;
      }
      if (targetKey) insertEdge(bookId, key, targetKey, 'entity_ref', 1.0, null, null, now);
    }
  }
}

function syncWorldEntity(bookId, entityId) {
  if (!hasGraphTables() || !hasTable('world_entities')) return;
  const bid = Number(bookId);
  const eid = Number(entityId);
  if (!Number.isInteger(bid) || !Number.isInteger(eid)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    const now = new Date().toISOString();
    const key = anchors.worldEntity(eid);
    const we = db.get('SELECT * FROM world_entities WHERE book_id = ? AND id = ?', [bid, eid]);
    if (!we || we.archived_at) {
      deleteNodeAndEdges(bid, key);
      bumpGraphRevision(bid);
      return;
    }
    // Avoid double-counting legacy world_entry
    if (we.legacy_world_entry_id != null) {
      deleteNodeAndEdges(bid, anchors.world(we.legacy_world_entry_id));
    }
    const node = makeWorldEntityNode(we);
    upsertNode(bid, node, now);

    // Refresh parent_entity_id edge
    db.run("DELETE FROM graph_edges WHERE book_id = ? AND src_key = ? AND edge_kind = 'entity_parent'", [bid, key]);
    if (we.parent_entity_id != null) {
      const parentKey = anchors.worldEntity(we.parent_entity_id);
      if (db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bid, parentKey])) {
        insertEdge(bid, key, parentKey, 'entity_parent', 1.0, null, null, now);
      }
    }

    // Refresh entity_state_values ref edges
    syncWorldEntityStateEdgesInternal(bid, eid, now);

    // Refresh mention edges
    db.run(
      "DELETE FROM graph_edges WHERE book_id = ? AND ((src_key = ? AND edge_kind IN ('mention_char', 'mention_world')) OR (dst_key = ? AND edge_kind = 'mention_world'))",
      [bid, key, key]
    );
    const termIndex = buildTermIndex(loadBookTermEntries(bid));
    syncOutgoingMentions(bid, node, termIndex, now);
    syncIncomingMentionsForTerms(bid, key, [we.name], 'mention_world', 0.9, now);
    bumpGraphRevision(bid);
  });
}

function syncWorldEntityStates(bookId, entityId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  const eid = Number(entityId);
  if (!Number.isInteger(bid) || !Number.isInteger(eid)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    const now = new Date().toISOString();
    syncWorldEntityStateEdgesInternal(bid, eid, now);
    bumpGraphRevision(bid);
  });
}

function syncWorldEntityLink(bookId, sourceEntityId, targetEntityId) {
  if (!hasGraphTables() || !hasTable('world_entity_links')) return;
  const bid = Number(bookId);
  const srcId = Number(sourceEntityId);
  const dstId = Number(targetEntityId);
  if (!Number.isInteger(bid) || !Number.isInteger(srcId) || !Number.isInteger(dstId)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    const now = new Date().toISOString();
    const srcKey = anchors.worldEntity(srcId);
    const dstKey = anchors.worldEntity(dstId);
    db.run(
      `DELETE FROM graph_edges
       WHERE book_id = ?
         AND edge_kind IN ('entity_link_symmetric', 'entity_link_directed')
         AND ((src_key = ? AND dst_key = ?) OR (src_key = ? AND dst_key = ?))`,
      [bid, srcKey, dstKey, dstKey, srcKey]
    );
    const rows = db.all(
      `SELECT source_entity_id, target_entity_id, symmetric, branch_id
       FROM world_entity_links
       WHERE book_id = ?
         AND ((source_entity_id = ? AND target_entity_id = ?) OR (source_entity_id = ? AND target_entity_id = ?))`,
      [bid, srcId, dstId, dstId, srcId]
    );
    for (const link of rows) {
      const sKey = anchors.worldEntity(link.source_entity_id);
      const tKey = anchors.worldEntity(link.target_entity_id);
      const hasBoth = db.get(
        'SELECT COUNT(*) AS n FROM graph_nodes WHERE book_id = ? AND node_key IN (?, ?)',
        [bid, sKey, tKey]
      );
      if (hasBoth && Number(hasBoth.n) === 2) {
        const edgeKind = Number(link.symmetric) === 1 ? 'entity_link_symmetric' : 'entity_link_directed';
        insertEdge(bid, sKey, tKey, edgeKind, 1.0, null, link.branch_id ?? null, now);
      }
    }
    bumpGraphRevision(bid);
  });
}

function syncWorldRule(bookId, ruleId) {
  if (!hasGraphTables() || !hasTable('world_rules')) return;
  const bid = Number(bookId);
  const rid = Number(ruleId);
  if (!Number.isInteger(bid) || !Number.isInteger(rid)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    const now = new Date().toISOString();
    const key = anchors.worldRule(rid);
    const wr = db.get('SELECT * FROM world_rules WHERE book_id = ? AND id = ?', [bid, rid]);
    if (!wr || !wr.enabled) {
      deleteNodeAndEdges(bid, key);
      bumpGraphRevision(bid);
      return;
    }
    const node = makeWorldRuleNode(wr);
    upsertNode(bid, node, now);
    db.run(
      "DELETE FROM graph_edges WHERE book_id = ? AND ((src_key = ? AND edge_kind IN ('mention_char', 'mention_world')) OR (dst_key = ? AND edge_kind = 'mention_world'))",
      [bid, key, key]
    );
    const termIndex = buildTermIndex(loadBookTermEntries(bid));
    syncOutgoingMentions(bid, node, termIndex, now);
    syncIncomingMentionsForTerms(bid, key, [wr.name], 'mention_world', 0.9, now);
    bumpGraphRevision(bid);
  });
}

function deleteWorldRule(bookId, ruleId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  const rid = Number(ruleId);
  if (!Number.isInteger(bid) || !Number.isInteger(rid)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    deleteNodeAndEdges(bid, anchors.worldRule(rid));
    bumpGraphRevision(bid);
  });
}

function syncStoryEvent(bookId, eventId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  const eid = Number(eventId);
  if (!Number.isInteger(bid) || !Number.isInteger(eid)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    const now = new Date().toISOString();
    const key = anchors.event(eid);
    const ev = hasTable('scenes')
      ? db.get(
        `SELECT e.*, sc.story_time_order AS scene_story_time_order
         FROM story_events e
         LEFT JOIN scenes sc ON sc.id = e.scene_id
         WHERE e.book_id = ? AND e.id = ?`,
        [bid, eid]
      )
      : db.get('SELECT * FROM story_events WHERE book_id = ? AND id = ?', [bid, eid]);

    if (!ev) {
      deleteNodeAndEdges(bid, key);
      bumpGraphRevision(bid);
      return;
    }

    const isSuperseded = Boolean(db.get(
      ev.branch_id == null
        ? 'SELECT 1 FROM story_events WHERE book_id = ? AND supersedes_event_id = ? AND branch_id IS NULL LIMIT 1'
        : 'SELECT 1 FROM story_events WHERE book_id = ? AND supersedes_event_id = ? AND (branch_id IS NULL OR branch_id = ?) LIMIT 1',
      ev.branch_id == null ? [bid, eid] : [bid, eid, ev.branch_id]
    ));

    const node = makeEventNode(ev, isSuperseded ? 1 : 0);
    upsertNode(bid, node, now);

    // If this event supersedes an earlier event, mark the superseded event in graph_nodes
    if (ev.supersedes_event_id != null) {
      db.run(
        'UPDATE graph_nodes SET superseded = 1, updated_at = ? WHERE book_id = ? AND node_key = ?',
        [now, bid, anchors.event(ev.supersedes_event_id)]
      );
    }

    // Refresh edges owned by this event
    db.run(
      "DELETE FROM graph_edges WHERE book_id = ? AND src_key = ? AND edge_kind IN ('event_change', 'event_witness', 'event_passage', 'mention_char', 'mention_world')",
      [bid, key]
    );

    const chId = ev.chapter_id ?? null;
    const brId = ev.branch_id ?? null;

    // story_event_changes edges
    for (const chg of db.all(
      'SELECT change_kind, subject_ref FROM story_event_changes WHERE book_id = ? AND event_id = ?',
      [bid, eid]
    )) {
      let targetKey = null;
      if (chg.change_kind === 'character_state') targetKey = anchors.character(chg.subject_ref, 'name');
      else if (chg.change_kind === 'relation') targetKey = anchors.relation(chg.subject_ref);
      else if (chg.change_kind === 'world_entity_state') targetKey = anchors.worldEntity(chg.subject_ref);
      if (targetKey && db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bid, targetKey])) {
        insertEdge(bid, key, targetKey, 'event_change', 1.1, chId, brId, now);
      }
    }

    // event_witnesses edges
    if (hasTable('event_witnesses')) {
      for (const w of db.all(
        'SELECT character_id, branch_id FROM event_witnesses WHERE book_id = ? AND event_id = ?',
        [bid, eid]
      )) {
        const cKey = anchors.character(w.character_id, 'name');
        if (db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bid, cKey])) {
          insertEdge(bid, key, cKey, 'event_witness', 0.9, chId, w.branch_id ?? brId, now);
        }
      }
    }

    // event_causal_edges
    if (hasTable('event_causal_edges')) {
      db.run(
        "DELETE FROM graph_edges WHERE book_id = ? AND edge_kind = 'event_causal' AND (src_key = ? OR dst_key = ?)",
        [bid, key, key]
      );
      for (const edge of db.all(
        'SELECT source_event_id, target_event_id, branch_id FROM event_causal_edges WHERE book_id = ? AND (source_event_id = ? OR target_event_id = ?)',
        [bid, eid, eid]
      )) {
        const sKey = anchors.event(edge.source_event_id);
        const tKey = anchors.event(edge.target_event_id);
        const otherKey = sKey === key ? tKey : sKey;
        if (db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bid, otherKey])) {
          insertEdge(bid, sKey, tKey, 'event_causal', 1.3, null, edge.branch_id ?? null, now);
        }
      }
    }

    // event_passage edge
    if (chId != null) {
      const pIdx = ev.paragraph_index != null ? Number(ev.paragraph_index) : 0;
      const prefix = `ch:${chId}:p${pIdx}:`;
      const pNode = db.get(
        "SELECT node_key FROM graph_nodes WHERE book_id = ? AND chapter_id = ? AND source_type IN ('chapter_final', 'chapter_draft') AND node_key LIKE ? LIMIT 1",
        [bid, chId, `${prefix}%`]
      );
      if (pNode) {
        insertEdge(bid, key, pNode.node_key, 'event_passage', 1.2, chId, brId, now);
      }
    }

    // Mention edges from event text
    const termIndex = buildTermIndex(loadBookTermEntries(bid));
    syncOutgoingMentions(bid, node, termIndex, now);
    bumpGraphRevision(bid);
  });
}

function syncCausalEdge(bookId, sourceEventId, targetEventId, branchId = null) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  const srcId = Number(sourceEventId);
  const dstId = Number(targetEventId);
  if (!Number.isInteger(bid) || !Number.isInteger(srcId) || !Number.isInteger(dstId)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    const now = new Date().toISOString();
    const sKey = anchors.event(srcId);
    const tKey = anchors.event(dstId);
    db.run(
      "DELETE FROM graph_edges WHERE book_id = ? AND src_key = ? AND dst_key = ? AND edge_kind = 'event_causal'",
      [bid, sKey, tKey]
    );
    const exists = db.get(
      'SELECT COUNT(*) AS n FROM graph_nodes WHERE book_id = ? AND node_key IN (?, ?)',
      [bid, sKey, tKey]
    );
    if (exists && Number(exists.n) === 2) {
      insertEdge(bid, sKey, tKey, 'event_causal', 1.3, null, branchId ?? null, now);
    }
    bumpGraphRevision(bid);
  });
}

function deleteCausalEdge(bookId, sourceEventId, targetEventId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  const srcId = Number(sourceEventId);
  const dstId = Number(targetEventId);
  if (!Number.isInteger(bid) || !Number.isInteger(srcId) || !Number.isInteger(dstId)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    db.run(
      "DELETE FROM graph_edges WHERE book_id = ? AND src_key = ? AND dst_key = ? AND edge_kind = 'event_causal'",
      [bid, anchors.event(srcId), anchors.event(dstId)]
    );
    bumpGraphRevision(bid);
  });
}

function syncEventWitness(bookId, eventId, characterId, branchId = null) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  const eid = Number(eventId);
  const cid = Number(characterId);
  if (!Number.isInteger(bid) || !Number.isInteger(eid) || !Number.isInteger(cid)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    const now = new Date().toISOString();
    const evKey = anchors.event(eid);
    const cKey = anchors.character(cid, 'name');
    db.run(
      "DELETE FROM graph_edges WHERE book_id = ? AND src_key = ? AND dst_key = ? AND edge_kind = 'event_witness'",
      [bid, evKey, cKey]
    );
    const evNode = db.get('SELECT chapter_id, branch_id FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bid, evKey]);
    const cNode = db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bid, cKey]);
    if (evNode && cNode) {
      insertEdge(bid, evKey, cKey, 'event_witness', 0.9, evNode.chapter_id ?? null, branchId ?? evNode.branch_id ?? null, now);
    }
    bumpGraphRevision(bid);
  });
}

function deleteEventWitness(bookId, eventId, characterId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  const eid = Number(eventId);
  const cid = Number(characterId);
  if (!Number.isInteger(bid) || !Number.isInteger(eid) || !Number.isInteger(cid)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    db.run(
      "DELETE FROM graph_edges WHERE book_id = ? AND src_key = ? AND dst_key = ? AND edge_kind = 'event_witness'",
      [bid, anchors.event(eid), anchors.character(cid, 'name')]
    );
    bumpGraphRevision(bid);
  });
}

function syncRelation(bookId, publicId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  if (!Number.isInteger(bid) || !publicId) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    const now = new Date().toISOString();
    const key = anchors.relation(publicId);
    const r = db.get(
      `SELECT r.*, a.name AS a_name, b.name AS b_name, t.forward_label
       FROM character_relations r
       JOIN characters a ON a.id = r.endpoint_a
       JOIN characters b ON b.id = r.endpoint_b
       JOIN relation_type_definitions t ON t.id = r.relation_type_id
       WHERE r.book_id = ? AND r.public_id = ?`,
      [bid, publicId]
    );
    if (!r || r.lifecycle === 'ended') {
      deleteNodeAndEdges(bid, key);
      bumpGraphRevision(bid);
      return;
    }
    const node = makeRelationNode(r);
    upsertNode(bid, node, now);
    db.run(
      "DELETE FROM graph_edges WHERE book_id = ? AND src_key = ? AND edge_kind IN ('relation_endpoint', 'relation_event', 'mention_char', 'mention_world')",
      [bid, key]
    );
    const aKey = anchors.character(r.endpoint_a, 'name');
    const bKey = anchors.character(r.endpoint_b, 'name');
    if (db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bid, aKey])) {
      insertEdge(bid, key, aKey, 'relation_endpoint', 1.2, null, null, now);
    }
    if (db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bid, bKey])) {
      insertEdge(bid, key, bKey, 'relation_endpoint', 1.2, null, null, now);
    }
    const evId = r.last_event_id || r.source_event_id;
    if (evId) {
      const evKey = anchors.event(evId);
      if (db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bid, evKey])) {
        insertEdge(bid, key, evKey, 'relation_event', 1.0, null, null, now);
      }
    }
    const termIndex = buildTermIndex(loadBookTermEntries(bid));
    syncOutgoingMentions(bid, node, termIndex, now);
    bumpGraphRevision(bid);
  });
}

function syncThread(bookId, threadId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  const tid = Number(threadId);
  if (!Number.isInteger(bid) || !Number.isInteger(tid)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    const now = new Date().toISOString();
    const key = anchors.thread(tid);
    const th = db.get('SELECT * FROM story_threads WHERE book_id = ? AND id = ?', [bid, tid]);
    if (!th || th.status === 'abandoned') {
      deleteNodeAndEdges(bid, key);
      bumpGraphRevision(bid);
      return;
    }
    const node = makeThreadNode(th);
    upsertNode(bid, node, now);
    db.run(
      "DELETE FROM graph_edges WHERE book_id = ? AND src_key = ? AND edge_kind IN ('thread_character', 'thread_event', 'mention_char', 'mention_world')",
      [bid, key]
    );
    if (th.resolved_event_id) {
      const evKey = anchors.event(th.resolved_event_id);
      if (db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bid, evKey])) {
        insertEdge(bid, key, evKey, 'thread_event', 1.0, th.opened_chapter_id ?? null, null, now);
      }
    }
    for (const row of db.all('SELECT character_id FROM story_thread_characters WHERE thread_id = ?', [tid])) {
      const cKey = anchors.character(row.character_id, 'name');
      if (db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bid, cKey])) {
        insertEdge(bid, key, cKey, 'thread_character', 1.0, th.opened_chapter_id ?? null, null, now);
      }
    }
    const termIndex = buildTermIndex(loadBookTermEntries(bid));
    syncOutgoingMentions(bid, node, termIndex, now);
    bumpGraphRevision(bid);
  });
}

function syncChapterPassages(bookId, chapterId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  const cid = Number(chapterId);
  if (!Number.isInteger(bid) || !Number.isInteger(cid)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    const now = new Date().toISOString();

    // Remove existing passage nodes and their edges for this chapter
    const oldNodes = db.all(
      "SELECT node_key FROM graph_nodes WHERE book_id = ? AND chapter_id = ? AND source_type IN ('chapter_final', 'chapter_draft')",
      [bid, cid]
    );
    if (oldNodes.length > 0) {
      const keys = oldNodes.map(r => r.node_key);
      const placeholders = keys.map(() => '?').join(',');
      db.run(`DELETE FROM graph_edges WHERE book_id = ? AND (src_key IN (${placeholders}) OR dst_key IN (${placeholders}))`, [bid, ...keys, ...keys]);
      db.run(`DELETE FROM graph_nodes WHERE book_id = ? AND node_key IN (${placeholders})`, [bid, ...keys]);
    }

    // Update event stale flags for this chapter
    db.run(
      `UPDATE graph_nodes
       SET stale = COALESCE((SELECT source_stale FROM story_events e WHERE e.id = CAST(graph_nodes.source_id AS INTEGER) AND e.book_id = graph_nodes.book_id), stale),
           updated_at = ?
       WHERE book_id = ? AND chapter_id = ? AND source_type = 'event'`,
      [now, bid, cid]
    );

    const ch = db.get('SELECT id, title, content, locked FROM chapters WHERE book_id = ? AND id = ?', [bid, cid]);
    if (ch && ch.content) {
      const hash = revision(ch.content);
      const paras = paragraphs(ch.content);
      const termIndex = buildTermIndex(loadBookTermEntries(bid));
      const passageKeyByPara = new Map();
      for (const para of paras) {
        const node = makePassageNode(ch, para, hash);
        upsertNode(bid, node, now);
        passageKeyByPara.set(para.index, node.node_key);
        syncOutgoingMentions(bid, node, termIndex, now);
      }
      // Re-link events in this chapter to their paragraph passages
      for (const ev of db.all(
        'SELECT id, paragraph_index, branch_id FROM story_events WHERE book_id = ? AND chapter_id = ?',
        [bid, cid]
      )) {
        const pKey = passageKeyByPara.get(ev.paragraph_index != null ? Number(ev.paragraph_index) : 0);
        if (pKey) {
          const evKey = anchors.event(ev.id);
          if (db.get('SELECT 1 FROM graph_nodes WHERE book_id = ? AND node_key = ?', [bid, evKey])) {
            insertEdge(bid, evKey, pKey, 'event_passage', 1.2, cid, ev.branch_id ?? null, now);
          }
        }
      }
    }

    bumpGraphRevision(bid);
  });
}

function deleteChapterPassages(bookId, chapterId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  const cid = Number(chapterId);
  if (!Number.isInteger(bid) || !Number.isInteger(cid)) return;
  runAtomic(() => {
    if (!isBookHydrated(bid)) {
      bumpGraphRevision(bid);
      return;
    }
    const oldNodes = db.all(
      "SELECT node_key FROM graph_nodes WHERE book_id = ? AND chapter_id = ? AND source_type IN ('chapter_final', 'chapter_draft')",
      [bid, cid]
    );
    if (oldNodes.length > 0) {
      const keys = oldNodes.map(r => r.node_key);
      const placeholders = keys.map(() => '?').join(',');
      db.run(`DELETE FROM graph_edges WHERE book_id = ? AND (src_key IN (${placeholders}) OR dst_key IN (${placeholders}))`, [bid, ...keys, ...keys]);
      db.run(`DELETE FROM graph_nodes WHERE book_id = ? AND node_key IN (${placeholders})`, [bid, ...keys]);
    }
    bumpGraphRevision(bid);
  });
}

function syncBranchTombstone(bookId) {
  if (!hasGraphTables()) return;
  const bid = Number(bookId);
  if (!Number.isInteger(bid) || bid <= 0) return;
  runAtomic(() => {
    bumpGraphRevision(bid);
  });
}

module.exports = {
  hasGraphTables,
  getGraphMeta,
  bumpGraphRevision,
  invalidateBookGraph,
  hydrateBookGraph,
  ensureBookGraphHydrated,
  syncCharacter,
  syncWorldEntry,
  deleteWorldEntry,
  syncWorldEntity,
  syncWorldEntityStates,
  syncWorldEntityLink,
  syncWorldRule,
  deleteWorldRule,
  syncStoryEvent,
  syncCausalEdge,
  deleteCausalEdge,
  syncEventWitness,
  deleteEventWitness,
  syncRelation,
  syncThread,
  syncChapterPassages,
  deleteChapterPassages,
  syncBranchTombstone,
};
