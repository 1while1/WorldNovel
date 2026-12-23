// 本地 SQLite FTS5 词法索引（含 CJK 2-gram + 词元分词与无 FTS5 环境的内存加权 BM25 降级）。
// 覆盖定稿章节、活跃草稿、人物、人物关系、故事事件（支持 branchId 隔离）、故事线索、世界观条目（world_entries）、世界实体（world_entities）与世界规则（world_rules）。
const db = require('../db');
const anchors = require('./anchors');
const { paragraphs, revision } = require('./draftLexical');
const { narrativeScope, allowsHit, chapterClause } = require('../domain/narrativeScope');
const { listChapterPositions } = require('../domain/chapterNavigation');
const { isEventVisibleToViewer, isRelationVisibleToViewer } = require('../domain/epistemic');

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const WORD_RE = /[a-z0-9_]+/g;

let cachedFtsCapability = null; // { dbPath, available }
const bookSyncCache = new Map(); // `${dbPath}:${bookId}:${branchKey}` -> { writeEpoch, signature }
const dirtyScopes = new Set(); // cacheKey set explicitly invalidated
const syncStats = {
  rebuilds: 0,
  fastPathHits: 0,
  signatureChecks: 0,
};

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

function getDbWriteEpoch() {
  try {
    const tc = db.get('SELECT total_changes() AS tc')?.tc ?? 0;
    const dv = db.get('PRAGMA data_version')?.data_version ?? 0;
    return `${tc}:${dv}`;
  } catch (_) {
    return '';
  }
}

function tokenizeText(raw) {
  const text = String(raw || '').trim().toLocaleLowerCase('zh-CN');
  if (!text) return [];
  const tokens = [];
  const seen = new Set();
  const push = tok => {
    if (!tok || seen.has(tok)) return;
    seen.add(tok);
    tokens.push(tok);
  };
  let m;
  WORD_RE.lastIndex = 0;
  while ((m = WORD_RE.exec(text))) {
    push(m[0]);
  }
  CJK_RUN_RE.lastIndex = 0;
  while ((m = CJK_RUN_RE.exec(text))) {
    const run = m[0];
    if (run.length === 1) {
      push(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        push(run.slice(i, i + 2));
      }
      if (run.length <= 4) push(run);
    }
  }
  return tokens;
}

function tokenizeForStorage(raw) {
  const text = String(raw || '').trim().toLocaleLowerCase('zh-CN');
  if (!text) return '';
  const out = [];
  let m;
  WORD_RE.lastIndex = 0;
  while ((m = WORD_RE.exec(text))) out.push(m[0]);
  CJK_RUN_RE.lastIndex = 0;
  while ((m = CJK_RUN_RE.exec(text))) {
    const run = m[0];
    if (run.length === 1) {
      out.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) out.push(run.slice(i, i + 2));
      if (run.length <= 4) out.push(run);
    }
  }
  return out.join(' ');
}

function buildFtsMatchQuery(queryText) {
  const tokens = tokenizeText(queryText).slice(0, 24);
  if (!tokens.length) return '';
  return tokens.map(tok => `"${tok.replace(/"/g, '')}"`).join(' OR ');
}

function isFts5Available(options = {}) {
  if (options.forceFallback) return false;
  const dbPath = db.getFilePath ? db.getFilePath() : 'default';
  if (cachedFtsCapability && cachedFtsCapability.dbPath === dbPath) {
    return cachedFtsCapability.available;
  }
  let available = false;
  try {
    const row = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'evidence_fts'");
    if (row) {
      db.all('SELECT count(*) AS n FROM evidence_fts LIMIT 1');
      available = true;
    } else {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS evidence_fts USING fts5(
          book_id UNINDEXED,
          source_type UNINDEXED,
          source_id UNINDEXED,
          chapter_id UNINDEXED,
          anchor UNINDEXED,
          title,
          body,
          tokens,
          tokenize = 'unicode61'
        )
      `);
      available = true;
    }
  } catch (_) {
    available = false;
  }
  cachedFtsCapability = { dbPath, available };
  return available;
}

function resetFtsCache() {
  cachedFtsCapability = null;
  bookSyncCache.clear();
  dirtyScopes.clear();
  syncStats.rebuilds = 0;
  syncStats.fastPathHits = 0;
  syncStats.signatureChecks = 0;
}

function invalidateBookFts(bookId) {
  const bid = String(bookId);
  for (const key of bookSyncCache.keys()) {
    const parts = key.split(':');
    if (parts[parts.length - 2] === bid) {
      dirtyScopes.add(key);
    }
  }
}

function getFtsSyncStats() {
  return { ...syncStats };
}

function computeBookSignature(bookId, branchId = null) {
  const parts = [];
  const pushRow = row => {
    if (!row) {
      parts.push('0');
      return;
    }
    parts.push(Object.values(row).map(v => (v == null ? '' : String(v))).join(','));
  };
  pushRow(db.get(
    'SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u, SUM(revision) AS rv, SUM(length(CAST(content AS BLOB)) + length(CAST(title AS BLOB))) AS bl FROM chapters WHERE book_id = ?',
    [bookId]
  ));
  pushRow(db.get(
    'SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u, SUM(length(CAST(name AS BLOB)) + length(CAST(intro AS BLOB)) + length(CAST(background AS BLOB)) + length(CAST(note AS BLOB))) AS bl FROM characters WHERE book_id = ?',
    [bookId]
  ));
  pushRow(db.get(
    'SELECT COUNT(*) AS n, MAX(ca.id) AS mx FROM character_aliases ca JOIN characters c ON c.id = ca.character_id WHERE c.book_id = ?',
    [bookId]
  ));
  pushRow(db.get(
    'SELECT COUNT(*) AS n, MAX(last_event_id) AS mx, MAX(updated_at) AS u FROM character_relations WHERE book_id = ?',
    [bookId]
  ));
  if (branchId != null) {
    pushRow(db.get(
      'SELECT COUNT(*) AS n, MAX(id) AS mx, SUM(length(CAST(title AS BLOB)) + length(CAST(summary AS BLOB))) AS bl FROM story_events WHERE book_id = ? AND (branch_id IS NULL OR branch_id = ?)',
      [bookId, branchId]
    ));
  } else {
    pushRow(db.get(
      'SELECT COUNT(*) AS n, MAX(id) AS mx, SUM(length(CAST(title AS BLOB)) + length(CAST(summary AS BLOB))) AS bl FROM story_events WHERE book_id = ? AND branch_id IS NULL',
      [bookId]
    ));
  }
  pushRow(db.get(
    'SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u FROM story_threads WHERE book_id = ?',
    [bookId]
  ));
  pushRow(db.get(
    'SELECT COUNT(*) AS n, MAX(id) AS mx, SUM(length(CAST(title AS BLOB)) + length(CAST(content AS BLOB))) AS bl FROM world_entries WHERE book_id = ?',
    [bookId]
  ));
  if (hasTable('world_entities')) {
    pushRow(db.get(
      'SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u, SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END) AS act FROM world_entities WHERE book_id = ?',
      [bookId]
    ));
  }
  if (hasTable('entity_state_values')) {
    pushRow(db.get(
      'SELECT COUNT(*) AS n, MAX(last_event_id) AS mx, MAX(updated_at) AS u FROM entity_state_values WHERE book_id = ?',
      [bookId]
    ));
  }
  if (hasTable('world_rules')) {
    pushRow(db.get(
      'SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u, SUM(enabled) AS en FROM world_rules WHERE book_id = ?',
      [bookId]
    ));
  }
  if (branchId != null && hasTable('branch_event_tombstones')) {
    pushRow(db.get(
      'SELECT COUNT(*) AS n, MAX(id) AS mx FROM branch_event_tombstones WHERE book_id = ? AND branch_id = ?',
      [bookId, branchId]
    ));
  }
  return parts.join('|');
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

function collectScopedEvents(bookId, branchId = null) {
  if (branchId == null) {
    return db.all(
      `SELECT e.* FROM story_events e
       WHERE e.book_id = ? AND e.branch_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM story_events s
           WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL
         )`,
      [bookId]
    );
  }
  const overlay = resolveBranchOverlay(bookId, branchId);
  if (overlay && overlay.missing) return [];
  const hasScenes = hasTable('scenes');
  const rawEvents = hasScenes
    ? db.all(
      `SELECT e.*, sc.scene_order, sc.story_time_order AS scene_story_time_order
       FROM story_events e
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       WHERE e.book_id = ?
         AND (e.branch_id IS NULL OR e.branch_id = ?)
         AND NOT EXISTS (
           SELECT 1 FROM story_events s
           WHERE s.supersedes_event_id = e.id
             AND (s.branch_id IS NULL OR s.branch_id = ?)
         )`,
      [bookId, branchId, branchId]
    )
    : db.all(
      `SELECT e.* FROM story_events e
       WHERE e.book_id = ?
         AND (e.branch_id IS NULL OR e.branch_id = ?)
         AND NOT EXISTS (
           SELECT 1 FROM story_events s
           WHERE s.supersedes_event_id = e.id
             AND (s.branch_id IS NULL OR s.branch_id = ?)
         )`,
      [bookId, branchId, branchId]
    );
  const replacedByBranch = new Set();
  for (const ev of rawEvents) {
    if (Number(ev.branch_id) === branchId && ev.replaces_canonical_event_id != null) {
      replacedByBranch.add(Number(ev.replaces_canonical_event_id));
    }
  }
  return rawEvents.filter(ev => {
    if (ev.branch_id == null) {
      if (replacedByBranch.has(Number(ev.id))) return false;
      if (overlay && !canonicalEventIncludedInBranch(ev, overlay)) return false;
    }
    return true;
  });
}

function collectBookDocuments(bookId, options = {}) {
  const branchId = resolveBranchId(options);
  const docs = [];

  // 1. Chapters (locked -> chapter_final, unlocked -> chapter_draft) indexed per paragraph
  const chapters = db.all(
    "SELECT id, title, content, locked FROM chapters WHERE book_id = ? AND content != '' ORDER BY id",
    [bookId]
  );
  for (const ch of chapters) {
    const hash = revision(ch.content);
    const paras = paragraphs(ch.content);
    const sourceType = ch.locked ? 'chapter_final' : 'chapter_draft';
    for (const para of paras) {
      docs.push({
        book_id: bookId,
        source_type: sourceType,
        source_id: String(ch.id),
        chapter_id: ch.id,
        anchor: anchors.chapterAnchor(ch.id, para.index, hash),
        title: `${ch.locked ? '定稿' : '草稿'} · ${ch.title} · 第 ${para.index + 1} 段`,
        body: para.text,
        meta: {
          paragraphIndex: para.index,
          charStart: para.charStart,
          charEnd: para.charEnd,
          revisionHash: hash,
          locked: Boolean(ch.locked),
        },
      });
    }
  }

  // 2. Characters + aliases
  const characters = db.all(
    `SELECT c.*, GROUP_CONCAT(ca.alias, ' / ') AS aliases
     FROM characters c
     LEFT JOIN character_aliases ca ON ca.character_id = c.id
     WHERE c.book_id = ?
     GROUP BY c.id`,
    [bookId]
  );
  for (const ch of characters) {
    const body = [ch.name, ch.aliases, ch.role, ch.intro, ch.appearance, ch.personality, ch.background, ch.note]
      .filter(Boolean).join(' ');
    docs.push({
      book_id: bookId,
      source_type: 'character',
      source_id: String(ch.id),
      chapter_id: 0,
      anchor: anchors.character(ch.id, 'name'),
      title: `人物 · ${ch.name}`,
      body,
      meta: { quote: ch.intro || ch.role || ch.name, context: ch.aliases || '' },
    });
  }

  // 3. Active character relations (non-ended; bi-temporal filtering in search)
  const relations = db.all(
    `SELECT r.*, a.name AS a_name, b.name AS b_name, t.forward_label, e.chapter_id AS source_chapter_id
     FROM character_relations r
     JOIN characters a ON a.id = r.endpoint_a
     JOIN characters b ON b.id = r.endpoint_b
     JOIN relation_type_definitions t ON t.id = r.relation_type_id
     LEFT JOIN story_events e ON e.id = r.last_event_id
     WHERE r.book_id = ? AND r.lifecycle != 'ended'`,
    [bookId]
  );
  for (const rel of relations) {
    docs.push({
      book_id: bookId,
      source_type: 'relation',
      source_id: rel.public_id,
      chapter_id: rel.source_chapter_id || 0,
      anchor: anchors.relation(rel.public_id),
      title: `${rel.a_name} ↔ ${rel.b_name} · ${rel.forward_label}`,
      body: `${rel.a_name} ${rel.b_name} ${rel.forward_label} ${rel.note || ''}`,
      meta: {
        secrecy: rel.secrecy,
        quote: rel.note || `${rel.forward_label}，强度 ${rel.strength}`,
        context: `${rel.polarity} / ${rel.lifecycle} / ${rel.secrecy}`,
        chapterId: rel.source_chapter_id || null,
      },
    });
  }

  // 4. Non-superseded story_events scoped to branchId (default: main canon branch_id IS NULL)
  const events = collectScopedEvents(bookId, branchId);
  for (const ev of events) {
    docs.push({
      book_id: bookId,
      source_type: 'event',
      source_id: String(ev.id),
      chapter_id: ev.chapter_id || 0,
      anchor: anchors.event(ev.id),
      title: `故事事件 · ${ev.title}`,
      body: `${ev.title} ${ev.summary || ''} ${ev.source_quote || ''}`,
      meta: {
        quote: ev.source_quote || ev.summary || ev.title,
        context: ev.summary || '',
        paragraphIndex: ev.paragraph_index,
        revisionHash: ev.source_revision_hash || '',
        storyTimeOrder: ev.story_time_order,
        stale: Boolean(ev.source_stale),
        branchId: ev.branch_id != null ? Number(ev.branch_id) : null,
      },
    });
  }

  // 5. Story threads
  const threads = db.all('SELECT * FROM story_threads WHERE book_id = ?', [bookId]);
  for (const th of threads) {
    docs.push({
      book_id: bookId,
      source_type: 'thread',
      source_id: String(th.id),
      chapter_id: th.opened_chapter_id || 0,
      anchor: anchors.thread(th.id),
      title: `故事线索 · ${th.title}`,
      body: `${th.title} ${th.summary || ''}`,
      meta: {
        quote: th.summary || th.title,
        context: `${th.type} / ${th.status}`,
        chapterId: th.opened_chapter_id || null,
      },
    });
  }

  // 6. Legacy world entries
  const worlds = db.all('SELECT * FROM world_entries WHERE book_id = ?', [bookId]);
  for (const w of worlds) {
    docs.push({
      book_id: bookId,
      source_type: 'world',
      source_id: String(w.id),
      chapter_id: 0,
      anchor: anchors.world(w.id),
      title: `世界观 · ${w.title}`,
      body: `${w.title} ${w.content || ''}`,
      meta: { quote: w.content || w.title, context: w.title },
    });
  }

  // 7. Ontology world_entities (+ current entity_state_values when available)
  if (hasTable('world_entities')) {
    const entities = db.all(
      'SELECT * FROM world_entities WHERE book_id = ? AND archived_at IS NULL ORDER BY id',
      [bookId]
    );
    const statesByEntity = new Map();
    if (entities.length && hasTable('entity_state_values')) {
      for (const st of db.all(
        'SELECT entity_id, field_key, value_json FROM entity_state_values WHERE book_id = ?',
        [bookId]
      )) {
        let val = st.value_json;
        try { val = JSON.parse(st.value_json); } catch (_) { /* keep raw */ }
        const rendered = Array.isArray(val) ? val.join(' ') : String(val == null ? '' : val);
        if (!rendered) continue;
        const eid = Number(st.entity_id);
        if (!statesByEntity.has(eid)) statesByEntity.set(eid, []);
        statesByEntity.get(eid).push(`${st.field_key}:${rendered}`);
      }
    }
    for (const we of entities) {
      const stateParts = statesByEntity.get(Number(we.id)) || [];
      const body = [we.name, we.entity_type, we.summary, ...stateParts].filter(Boolean).join(' ');
      docs.push({
        book_id: bookId,
        source_type: 'world_entity',
        source_id: String(we.id),
        chapter_id: 0,
        anchor: `world_entity:${we.id}`,
        title: `世界实体 · ${we.name}`,
        body,
        meta: {
          quote: we.summary || we.name,
          context: stateParts.length ? `${we.entity_type} / ${stateParts.join('；')}` : we.entity_type,
        },
      });
    }
  }

  // 8. Ontology world_rules (enabled rules)
  if (hasTable('world_rules')) {
    const rules = db.all(
      'SELECT * FROM world_rules WHERE book_id = ? AND enabled = 1 ORDER BY id',
      [bookId]
    );
    for (const wr of rules) {
      const body = [wr.name, wr.rule_key, wr.rule_type, wr.description].filter(Boolean).join(' ');
      docs.push({
        book_id: bookId,
        source_type: 'world_rule',
        source_id: String(wr.id),
        chapter_id: 0,
        anchor: `world_rule:${wr.id}`,
        title: `世界规则 · ${wr.name}`,
        body,
        meta: {
          quote: wr.description || wr.name,
          context: `${wr.rule_type} / ${wr.enforcement} / ${wr.severity}`,
        },
      });
    }
  }

  return docs;
}

function syncBookFts(bookId, options = {}) {
  if (!isFts5Available(options)) return { synced: false, fallback: true };
  const branchId = resolveBranchId(options);
  const ftsScopeKey = branchId != null ? `${bookId}:branch:${branchId}` : bookId;
  const dbPath = db.getFilePath ? db.getFilePath() : 'default';
  const cacheKey = `${dbPath}:${bookId}:${branchId != null ? `b${branchId}` : 'main'}`;
  const cached = bookSyncCache.get(cacheKey);
  const currentEpoch = getDbWriteEpoch();

  // O(1) fast path: no SQLite writes occurred since last sync and scope was not invalidated
  if (!options.force && !dirtyScopes.has(cacheKey) && cached && currentEpoch && cached.writeEpoch === currentEpoch) {
    syncStats.fastPathHits += 1;
    return { synced: true, cached: true, rebuilt: false };
  }

  syncStats.signatureChecks += 1;
  const signature = computeBookSignature(bookId, branchId);
  if (!options.force && !dirtyScopes.has(cacheKey) && cached && cached.signature === signature) {
    cached.writeEpoch = currentEpoch;
    return { synced: true, cached: true, rebuilt: false };
  }

  const docs = collectBookDocuments(bookId, { branchId });
  db.transaction(() => {
    db.run('DELETE FROM evidence_fts WHERE book_id = ?', [ftsScopeKey]);
    for (const doc of docs) {
      const tokenStr = tokenizeForStorage(`${doc.title} ${doc.body}`);
      db.run(
        `INSERT INTO evidence_fts (book_id, source_type, source_id, chapter_id, anchor, title, body, tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [ftsScopeKey, doc.source_type, doc.source_id, doc.chapter_id, doc.anchor, doc.title, doc.body, tokenStr]
      );
    }
  });
  const postSyncEpoch = getDbWriteEpoch();
  bookSyncCache.set(cacheKey, { writeEpoch: postSyncEpoch, signature });
  dirtyScopes.delete(cacheKey);
  syncStats.rebuilds += 1;
  return { synced: true, cached: false, rebuilt: true, count: docs.length };
}

function hydrateFtsRow(bookId, row, score, docLookup) {
  const sourceType = row.source_type;
  const chapterId = Number(row.chapter_id) || 0;
  const cached = docLookup && docLookup.get(row.anchor);
  const trustClass = sourceType === 'chapter_draft'
    ? 'draft'
    : (sourceType === 'chapter_final' ? 'final_text' : 'canon');
  const canonicalStatus = sourceType === 'chapter_draft' ? 'noncanonical' : 'canonical';
  let location = null;
  if (sourceType === 'chapter_final' || sourceType === 'chapter_draft') {
    const parsed = anchors.parseAnchor(row.anchor);
    location = {
      chapterId,
      paragraphIndex: parsed ? parsed.paragraphIndex : (cached?.meta?.paragraphIndex || 0),
      charStart: cached?.meta?.charStart || 0,
      charEnd: cached?.meta?.charEnd || 0,
      revisionHash: cached?.meta?.revisionHash || (parsed ? parsed.hashPrefix : ''),
    };
  } else if (chapterId > 0) {
    location = { chapterId };
    if (cached?.meta?.paragraphIndex != null) location.paragraphIndex = cached.meta.paragraphIndex;
    if (cached?.meta?.revisionHash) location.revisionHash = cached.meta.revisionHash;
    if (cached?.meta?.storyTimeOrder != null) location.storyTimeOrder = cached.meta.storyTimeOrder;
  }
  const hit = {
    anchor: row.anchor,
    sourceType,
    sourceId: String(row.source_id),
    title: row.title,
    quote: (cached && cached.meta && cached.meta.quote) || row.body || row.title,
    context: (cached && cached.meta && cached.meta.context) || row.body || '',
    trustClass,
    canonicalStatus,
    relevance: Number(Math.min(0.99, Math.max(0.1, score)).toFixed(4)),
    matchReason: cached ? '词法索引加权匹配' : 'FTS5 词法匹配',
    location,
    stale: Boolean(cached?.meta?.stale),
  };
  if (cached?.meta?.secrecy) hit.secrecy = cached.meta.secrecy;
  return hit;
}

function isHitPermittedInScope(bookId, hit, scope, excludeChapterId, branchId = null) {
  if (excludeChapterId && hit.location && Number(hit.location.chapterId) === Number(excludeChapterId)) {
    return false;
  }
  if (!scope) return true;
  if (scope.epistemicMode === 'pov' && scope.epistemic) {
    if (hit.sourceType === 'event') {
      if (!isEventVisibleToViewer(hit.sourceId, scope.epistemic)) return false;
    } else if (hit.sourceType === 'relation') {
      const relRow = db.get('SELECT public_id, secrecy FROM character_relations WHERE book_id = ? AND public_id = ?', [bookId, hit.sourceId]);
      if (!relRow || !isRelationVisibleToViewer(relRow, scope.epistemic)) return false;
    }
    if (Array.isArray(scope.epistemic.secretKeywords) && scope.epistemic.secretKeywords.length) {
      const hay = `${hit.title} ${hit.quote} ${hit.context}`;
      if (scope.epistemic.secretKeywords.some(kw => kw && hay.includes(kw))) return false;
    }
  }
  // Bi-temporal check for events: ensure event is not superseded within scope
  if (hit.sourceType === 'event') {
    const superseded = branchId != null
      ? db.get(
        `SELECT 1 AS s FROM story_events s
         WHERE s.book_id = ? AND s.supersedes_event_id = ? AND (s.branch_id IS NULL OR s.branch_id = ?) ${chapterClause(scope, 's.chapter_id')}
         LIMIT 1`,
        [bookId, Number(hit.sourceId), branchId]
      )
      : db.get(
        `SELECT 1 AS s FROM story_events s
         WHERE s.book_id = ? AND s.supersedes_event_id = ? AND s.branch_id IS NULL ${chapterClause(scope, 's.chapter_id')}
         LIMIT 1`,
        [bookId, Number(hit.sourceId)]
      );
    if (superseded) return false;
  }
  return allowsHit(scope, hit);
}

// Graceful in-process BM25-like fallback when FTS5 is unavailable
function fallbackLexicalSearch(bookId, queryText, options = {}) {
  const scope = options.narrativeScope || narrativeScope(bookId, options.chapterId);
  const branchId = resolveBranchId(options);
  const limit = options.limit || 20;
  const queryTokens = tokenizeText(queryText);
  if (!queryTokens.length) return [];
  const lowerQuery = String(queryText || '').trim().toLocaleLowerCase('zh-CN');
  const docs = collectBookDocuments(bookId, { branchId });
  if (!docs.length) return [];

  const df = new Map();
  const docTokenLists = docs.map(doc => {
    const toks = tokenizeText(`${doc.title} ${doc.body}`);
    const unique = new Set(toks);
    for (const t of unique) df.set(t, (df.get(t) || 0) + 1);
    return { doc, toks, unique };
  });

  const N = docs.length;
  const avgdl = docTokenLists.reduce((acc, item) => acc + item.toks.length, 0) / Math.max(1, N);
  const k1 = 1.5;
  const b = 0.75;
  const scored = [];
  const docLookup = new Map(docs.map(d => [d.anchor, d]));

  for (const item of docTokenLists) {
    let bm25 = 0;
    const dl = item.toks.length || 1;
    const tfMap = new Map();
    for (const t of item.toks) tfMap.set(t, (tfMap.get(t) || 0) + 1);
    for (const qt of queryTokens) {
      const tf = tfMap.get(qt) || 0;
      if (!tf) continue;
      const n = df.get(qt) || 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      bm25 += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / avgdl))));
    }
    if (bm25 <= 0) continue;
    const hay = `${item.doc.title} ${item.doc.body}`.toLocaleLowerCase('zh-CN');
    if (lowerQuery && hay.includes(lowerQuery)) bm25 *= 1.35;
    const normScore = 1 - Math.exp(-bm25 / 3);
    const hit = hydrateFtsRow(bookId, item.doc, normScore, docLookup);
    if (!isHitPermittedInScope(bookId, hit, scope, options.excludeChapterId, branchId)) continue;
    scored.push({ hit, bm25 });
  }

  scored.sort((a, b) => b.bm25 - a.bm25);
  return scored.slice(0, limit).map(s => s.hit);
}

function searchFts(bookId, queryText, options = {}) {
  const query = String(queryText || '').trim();
  if (!query) return [];
  const scope = options.narrativeScope || narrativeScope(bookId, options.chapterId);
  const branchId = resolveBranchId(options);
  const ftsScopeKey = branchId != null ? `${bookId}:branch:${branchId}` : bookId;
  const limit = options.limit || 20;

  if (!isFts5Available(options)) {
    return fallbackLexicalSearch(bookId, query, { ...options, narrativeScope: scope, branchId, limit });
  }

  syncBookFts(bookId, { ...options, branchId });
  const matchExpr = buildFtsMatchQuery(query);
  if (!matchExpr) return [];

  let rows = [];
  try {
    rows = db.all(
      `SELECT book_id, source_type, source_id, chapter_id, anchor, title, body,
              bm25(evidence_fts, 2.0, 1.0, 1.5) AS rank
       FROM evidence_fts
       WHERE book_id = ? AND evidence_fts MATCH ?
       ORDER BY rank ASC
       LIMIT ?`,
      [ftsScopeKey, matchExpr, Math.max(limit * 4, 60)]
    );
  } catch (_) {
    return fallbackLexicalSearch(bookId, query, { ...options, narrativeScope: scope, branchId, limit });
  }

  if (!rows.length) return [];
  const lowerQuery = query.toLocaleLowerCase('zh-CN');
  const results = [];
  for (const row of rows) {
    // bm25() returns negative values in SQLite FTS5 (more negative = better match)
    const rawRank = Number(row.rank || 0);
    const magnitude = rawRank < 0 ? -rawRank : 1 / (1 + rawRank);
    let score = 1 - Math.exp(-magnitude / 3);
    if (`${row.title} ${row.body}`.toLocaleLowerCase('zh-CN').includes(lowerQuery)) {
      score = Math.min(0.99, score + 0.12);
    }
    const hit = hydrateFtsRow(bookId, row, score, null);
    if (!isHitPermittedInScope(bookId, hit, scope, options.excludeChapterId, branchId)) continue;
    results.push(hit);
    if (results.length >= limit) break;
  }
  return results;
}

module.exports = {
  tokenizeText,
  tokenizeForStorage,
  buildFtsMatchQuery,
  isFts5Available,
  syncBookFts,
  searchFts,
  fallbackLexicalSearch,
  resetFtsCache,
  invalidateBookFts,
  getFtsSyncStats,
};
