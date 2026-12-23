// 本地 SQLite FTS5 词法索引（含 CJK 2-gram + 词元分词与无 FTS5 环境的内存加权 BM25 降级）。
// 覆盖定稿章节、活跃草稿、人物、人物关系、故事事件、故事线索与世界观条目（world_entries）。
const crypto = require('crypto');
const db = require('../db');
const anchors = require('./anchors');
const { paragraphs, revision } = require('./draftLexical');
const { narrativeScope, allowsHit, chapterClause } = require('../domain/narrativeScope');
const { isEventVisibleToViewer, isRelationVisibleToViewer } = require('../domain/epistemic');

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const WORD_RE = /[a-z0-9_]+/g;

let cachedFtsCapability = null; // { dbPath, available }
const bookSyncFingerprints = new Map(); // `${dbPath}:${bookId}` -> fingerprint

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
  bookSyncFingerprints.clear();
}

function computeBookFingerprint(bookId) {
  const stats = [
    db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, SUM(length(content) + length(title)) AS sm, MAX(updated_at) AS u, SUM(revision) AS rv FROM chapters WHERE book_id = ?', [bookId]),
    db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, SUM(length(name) + length(intro) + length(background) + length(note)) AS sm, MAX(updated_at) AS u FROM characters WHERE book_id = ?', [bookId]),
    db.get('SELECT COUNT(*) AS n, MAX(ca.id) AS mx FROM character_aliases ca JOIN characters c ON c.id = ca.character_id WHERE c.book_id = ?', [bookId]),
    db.get('SELECT COUNT(*) AS n, MAX(last_event_id) AS mx, MAX(updated_at) AS u FROM character_relations WHERE book_id = ?', [bookId]),
    db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, SUM(length(title) + length(summary)) AS sm FROM story_events WHERE book_id = ?', [bookId]),
    db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, MAX(updated_at) AS u FROM story_threads WHERE book_id = ?', [bookId]),
    db.get('SELECT COUNT(*) AS n, MAX(id) AS mx, SUM(length(title) + length(content)) AS sm FROM world_entries WHERE book_id = ?', [bookId]),
  ];
  return crypto.createHash('sha1').update(JSON.stringify(stats)).digest('hex');
}

function collectBookDocuments(bookId) {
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

  // 4. Canonical non-superseded story_events (branch_id IS NULL)
  const events = db.all(
    `SELECT e.* FROM story_events e
     WHERE e.book_id = ? AND e.branch_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM story_events s
         WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL
       )`,
    [bookId]
  );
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

  // 6. World entries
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

  return docs;
}

function syncBookFts(bookId, options = {}) {
  if (!isFts5Available(options)) return { synced: false, fallback: true };
  const dbPath = db.getFilePath ? db.getFilePath() : 'default';
  const cacheKey = `${dbPath}:${bookId}`;
  const fp = computeBookFingerprint(bookId);
  if (!options.force && bookSyncFingerprints.get(cacheKey) === fp) {
    return { synced: true, cached: true };
  }
  const docs = collectBookDocuments(bookId);
  db.transaction(() => {
    db.run('DELETE FROM evidence_fts WHERE book_id = ?', [bookId]);
    for (const doc of docs) {
      const tokenStr = tokenizeForStorage(`${doc.title} ${doc.body}`);
      db.run(
        `INSERT INTO evidence_fts (book_id, source_type, source_id, chapter_id, anchor, title, body, tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [doc.book_id, doc.source_type, doc.source_id, doc.chapter_id, doc.anchor, doc.title, doc.body, tokenStr]
      );
    }
  });
  bookSyncFingerprints.set(cacheKey, fp);
  return { synced: true, count: docs.length };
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

function isHitPermittedInScope(bookId, hit, scope, excludeChapterId) {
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
    const superseded = db.get(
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
  const limit = options.limit || 20;
  const queryTokens = tokenizeText(queryText);
  if (!queryTokens.length) return [];
  const lowerQuery = String(queryText || '').trim().toLocaleLowerCase('zh-CN');
  const docs = collectBookDocuments(bookId);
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
    if (!isHitPermittedInScope(bookId, hit, scope, options.excludeChapterId)) continue;
    scored.push({ hit, bm25 });
  }

  scored.sort((a, b) => b.bm25 - a.bm25);
  return scored.slice(0, limit).map(s => s.hit);
}

function searchFts(bookId, queryText, options = {}) {
  const query = String(queryText || '').trim();
  if (!query) return [];
  const scope = options.narrativeScope || narrativeScope(bookId, options.chapterId);
  const limit = options.limit || 20;

  if (!isFts5Available(options)) {
    return fallbackLexicalSearch(bookId, query, { ...options, narrativeScope: scope, limit });
  }

  syncBookFts(bookId, options);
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
      [bookId, matchExpr, Math.max(limit * 4, 60)]
    );
  } catch (_) {
    return fallbackLexicalSearch(bookId, query, { ...options, narrativeScope: scope, limit });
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
    if (!isHitPermittedInScope(bookId, hit, scope, options.excludeChapterId)) continue;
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
};
