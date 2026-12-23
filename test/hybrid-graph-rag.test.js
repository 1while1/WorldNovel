const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { installEmbedGate } = require('./helpers/vector-embed-gate');
const characters = require('../server/domain/characters');
const relations = require('../server/domain/relations');
const ledger = require('../server/domain/storyLedger');
const threads = require('../server/domain/threads');
const { narrativeScope } = require('../server/domain/narrativeScope');
const ftsIndex = require('../server/evidence/ftsIndex');
const { searchEvidence } = require('../server/evidence/search');
const anchors = require('../server/evidence/anchors');
const vectorStore = require('../server/vector/store');
const vectorSearch = require('../server/vector/search');
const bookTools = require('../server/bookTools');
const { descriptor } = require('../server/tools/registry');
const advisor = require('../server/advisor/characterAdvisor');
const { createApp } = require('../server/app');
const { revision } = require('../server/evidence/draftLexical');

async function startServer() {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function setupBook(t, title = '混合图谱检索测试') {
  const location = createTempLocation();
  t.after(() => {
    ftsIndex.resetFtsCache();
    vectorStore.clearCache();
    cleanup(location);
  });
  await db.init({ filePath: location.filePath });
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const volumeId = db.run(
    'INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 1)',
    [bookId, '第一卷']
  ).lastInsertRowid;
  return { bookId, volumeId };
}

test('FTS5 CJK lexical index searches chapters, drafts, entities, and world_entries with graceful fallback', async t => {
  const { bookId, volumeId } = await setupBook(t);
  db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '第一章', '青铜古灯在北港地窖里亮起微弱青焰。', 1, 0)",
    [bookId, volumeId]
  );
  db.run(
    "INSERT INTO world_entries (book_id, title, content) VALUES (?, '星辉法典', '凡持青铜古灯者可进入禁书回廊。')",
    [bookId]
  );

  assert.equal(ftsIndex.isFts5Available(), true, 'node:sqlite 应支持 FTS5');
  const ftsHits = ftsIndex.searchFts(bookId, '青铜古灯');
  assert.ok(ftsHits.some(h => h.sourceType === 'chapter_draft'), '草稿修改未定稿即可通过 FTS5 检出');
  assert.ok(ftsHits.some(h => h.sourceType === 'world'), 'world_entries 应可通过 FTS5 检出');

  // Graceful fallback when FTS5 is forced unavailable
  const fallbackHits = ftsIndex.searchFts(bookId, '青铜古灯', { forceFallback: true });
  assert.ok(fallbackHits.some(h => h.sourceType === 'chapter_draft'), '降级词法检索应检出草稿');
  assert.ok(fallbackHits.some(h => h.sourceType === 'world'), '降级词法检索应检出世界观');

  // 2-character CJK query must match via CJK bigram tokenization
  const shortHits = ftsIndex.searchFts(bookId, '星辉');
  assert.ok(shortHits.some(h => h.sourceType === 'world' && h.title.includes('星辉法典')));
});

test('vector indexer covers world_entries and active drafts with sourceGuard checks, and search lifts 1-chunk cap', async t => {
  const gate = installEmbedGate();
  t.after(() => gate.restore());
  const { bookId, volumeId } = await setupBook(t);

  const draftChId = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '草稿章', ?, 1, 0)",
    [bookId, volumeId, '第一段：林深在潮汐港修补旧罗盘。'.repeat(24) + '\n\n' + '第二段：潮汐港的钟楼敲响三次。'.repeat(24)]
  ).lastInsertRowid;
  const worldId = db.run(
    "INSERT INTO world_entries (book_id, title, content) VALUES (?, '潮汐罗盘', '能在浓雾中指向黑礁群岛的古代航仪。')",
    [bookId]
  ).lastInsertRowid;

  // Draft indexing
  const draftJob = gate.indexer.indexDraftChapter(draftChId);
  gate.releaseAll();
  const draftRes = await draftJob;
  assert.ok(draftRes.indexed >= 2, '多段草稿应切出至少 2 块向量');
  assert.equal(draftRes.sourceType, 'chapter_draft');

  // World entry indexing with sourceGuard race check
  const staleWorldJob = gate.indexer.indexWorldEntry(worldId);
  db.run("UPDATE world_entries SET content = '已修订：仅在满月夜指向黑礁群岛。' WHERE id = ?", [worldId]);
  gate.releaseAll();
  const staleRes = await staleWorldJob;
  assert.equal(staleRes.indexed, 0, '世界观条目在异步嵌入期间被修改，旧批必须整批丢弃');
  assert.equal(staleRes.stale, true);

  // Re-index world entry cleanly
  const freshWorldJob = gate.indexer.indexWorldEntry(worldId);
  gate.releaseAll();
  const freshRes = await freshWorldJob;
  assert.equal(freshRes.indexed, 1);
  assert.equal(freshRes.sourceType, 'world_entry');

  // Vector search lifts the 1-chunk-per-chapter cap and returns both chunks of draftChId + world_entry
  const vecHits = await vectorSearch.search(
    bookId,
    '潮汐港',
    { topK: 5, threshold: 0.1, maxPerChapter: 3 },
    { embedQuery: async () => new Float32Array([1, 0, 0, 0]) }
  );
  const draftChunks = vecHits.filter(h => h.chapter_id === draftChId);
  assert.ok(draftChunks.length >= 2, '同一章节应允许返回超过 1 个高分分块');
  assert.ok(vecHits.some(h => h.source_type === 'world_entry' && h.source_id === String(worldId)), 'world_entry 向量应可检出');
});

test('multi-hop entity-passage graph + PPR recalls connected world_entries and events without term co-occurrence', async t => {
  const { bookId, volumeId } = await setupBook(t);
  const ch1 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '第一章 誓约', '顾青衣曾在寒鸦岭救下沈墨，两人约定共同守护玄铁令。', 1, 1)",
    [bookId, volumeId]
  ).lastInsertRowid;

  const charA = characters.createCharacter(bookId, {
    name: '顾青衣',
    role: '主角',
    intro: '寒鸦岭的孤剑客。',
  }).character;
  const charB = characters.createCharacter(bookId, {
    name: '沈墨',
    role: '盟友',
    intro: '掌握玄铁令的密探。',
  }).character;

  const relType = relations.listRelationTypes(bookId)[0];
  relations.recordRelationChange(bookId, {
    event: {
      title: '寒鸦岭断盟',
      summary: '沈墨怀疑顾青衣交出了密档，导致两人决裂。',
      chapter_id: ch1,
    },
    relation: {
      character_a_id: charA.id,
      character_b_id: charB.id,
      relation_type_id: relType.id,
      strength: 4,
      polarity: 'negative',
      secrecy: 'public',
      note: '因密档失窃而互生猜忌',
    },
  });

  // World entry mentions '玄铁令' and '黑鸦盟' (does NOT mention '顾青衣' directly!)
  const worldId = db.run(
    "INSERT INTO world_entries (book_id, title, content) VALUES (?, '玄铁令', '黑鸦盟的最高信物，失落者将被全盟追杀。')",
    [bookId]
  ).lastInsertRowid;

  // Query mentions only '黑鸦盟' — should hop: world('玄铁令') -> passage('第一章 誓约') -> char('顾青衣'/'沈墨') -> relation/event!
  const result = await searchEvidence(bookId, '黑鸦盟', { topK: 12 }, {
    semantic: async () => [],
  });
  assert.ok(result.hits.some(h => h.anchor === anchors.world(worldId)), '应直接命中世界观条目');
  assert.ok(
    result.hits.some(h => h.sourceType === 'character' || h.sourceType === 'chapter_final' || h.sourceType === 'relation'),
    '应通过实体-段落图谱 PPR 多跳召回关联章节/人物/关系'
  );
  const graphHit = result.hits.find(h => h.graphScore !== undefined);
  assert.ok(graphHit && graphHit.graphScore > 0, '图谱多跳命中应携带正值 graphScore');
});

test('bi-temporal validity excludes superseded events, ended relations, and future chapters under historical narrativeScope', async t => {
  const { bookId, volumeId } = await setupBook(t);
  const ch1 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '第一章 起点', '阿岚在旧港拿到白银徽章。', 1, 1)",
    [bookId, volumeId]
  ).lastInsertRowid;
  const ch2 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '第二章 转折', '阿岚在雾桥失去线索。', 2, 0)",
    [bookId, volumeId]
  ).lastInsertRowid;
  const ch3 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '第三章 结局', '阿岚在星塔揭开终极真相。', 3, 0)",
    [bookId, volumeId]
  ).lastInsertRowid;

  const charA = characters.createCharacter(bookId, { name: '阿岚', role: '主角' }).character;
  const charB = characters.createCharacter(bookId, { name: '陆沉', role: '对手' }).character;

  // Event 1 in ch1, later superseded by Event 2 in ch1
  const oldEvent = ledger.commitEvent(bookId, {
    title: '旧版白银徽章归属',
    summary: '旧记录：白银徽章被阿岚遗失在旧港。',
    chapter_id: ch1,
    changes: [{ change_kind: 'character_state', subject_ref: charA.id, field_key: 'location', new_value: '旧港' }],
  }).event;
  const newEvent = ledger.correctEvent(bookId, oldEvent.id, {
    title: '修正白银徽章归属',
    summary: '修正记录：阿岚妥善保管着白银徽章。',
    chapter_id: ch1,
    changes: [{ change_kind: 'character_state', subject_ref: charA.id, field_key: 'location', new_value: '雾桥' }],
  }).event;

  // Future event in ch3
  const futureEvent = ledger.commitEvent(bookId, {
    title: '星塔终极揭秘',
    summary: '白银徽章在星塔开启密门。',
    chapter_id: ch3,
    changes: [{ change_kind: 'character_state', subject_ref: charA.id, field_key: 'location', new_value: '星塔' }],
  }).event;

  // Relation created in ch1, ended in ch3
  const relType = relations.listRelationTypes(bookId)[0];
  const relCreate = relations.recordRelationChange(bookId, {
    event: { title: '旧港立约', summary: '阿岚与陆沉在旧港立下暂契', chapter_id: ch1 },
    relation: {
      character_a_id: charA.id,
      character_b_id: charB.id,
      relation_type_id: relType.id,
      strength: 3,
      polarity: 'neutral',
      lifecycle: 'active',
      secrecy: 'public',
      note: '旧港暂契',
    },
  });
  const relPublicId = relCreate.event.changes[0].subject_ref;
  relations.recordRelationChange(bookId, {
    event: { title: '星塔毁约', summary: '星塔之战后暂契彻底终结', chapter_id: ch3 },
    relation: {
      public_id: relPublicId,
      character_a_id: charA.id,
      character_b_id: charB.id,
      relation_type_id: relType.id,
      strength: 1,
      polarity: 'negative',
      lifecycle: 'ended',
      secrecy: 'public',
      note: '已终结的暂契',
    },
  });

  // Historical query at ch2: must exclude oldEvent (superseded), futureEvent (ch3), and ch3 passage;
  // must include newEvent and historical active relation from ch1!
  const scopeCh2 = narrativeScope(bookId, ch2);
  const resCh2 = await searchEvidence(bookId, '白银徽章', { topK: 15, chapterId: ch2, narrativeScope: scopeCh2 }, {
    semantic: async () => [],
  });
  const anchorsCh2 = resCh2.hits.map(h => h.anchor);
  assert.equal(anchorsCh2.includes(anchors.event(oldEvent.id)), false, '被取代的旧事件不得出现在检索结果中');
  assert.equal(anchorsCh2.includes(anchors.event(futureEvent.id)), false, '未来章节事件不得泄露');
  assert.equal(resCh2.hits.some(h => h.location && h.location.chapterId === ch3), false, '未来章节正文不得泄露');
  assert.equal(anchorsCh2.includes(anchors.event(newEvent.id)), true, '有效的修正事件应出现在结果中');

  // Historical relation replay at ch2 sees the active ch1 relation, whereas current scope excludes ended relation
  const relResCh2 = await searchEvidence(bookId, '旧港暂契', { topK: 10, chapterId: ch2, narrativeScope: scopeCh2 }, {
    semantic: async () => [],
  });
  assert.ok(relResCh2.hits.some(h => h.anchor === anchors.relation(relPublicId)), '历史视角应能回放当时仍活跃的关系');

  const relResNow = await searchEvidence(bookId, '已终结的暂契', { topK: 10 }, {
    semantic: async () => [],
  });
  assert.equal(relResNow.hits.some(h => h.anchor === anchors.relation(relPublicId)), false, '当前视角应排除已终结(ended)的关系');
});

test('GET /api/books/:bookId/evidence/anchors/:anchor resolves all 7 canonical anchor types with staleness and 404', async t => {
  const { bookId, volumeId } = await setupBook(t);
  const srv = await startServer();
  t.after(() => srv.close());

  const chContent = '第一段：海雾漫过灯塔。\n\n第二段：铁锚坠入深海。';
  const chId = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '第一章 灯塔', ?, 1, 1)",
    [bookId, volumeId, chContent]
  ).lastInsertRowid;
  const charA = characters.createCharacter(bookId, {
    name: '苏晚',
    role: '领航员',
    intro: '擅长星象导航。',
    aliases: [{ alias: '晚姐', alias_type: 'nickname' }],
  }).character;
  const charB = characters.createCharacter(bookId, { name: '周衡', role: '大副' }).character;

  const relType = relations.listRelationTypes(bookId)[0];
  const relRes = relations.recordRelationChange(bookId, {
    event: { title: '灯塔立誓', summary: '两人约定共度风暴', chapter_id: chId, source_quote: '铁锚坠入深海' },
    relation: {
      character_a_id: charA.id,
      character_b_id: charB.id,
      relation_type_id: relType.id,
      strength: 5,
      polarity: 'positive',
      secrecy: 'public',
      note: '生死之交',
    },
  });
  const relId = relRes.event.changes[0].subject_ref;
  const eventId = relRes.event.id;
  const thread = threads.createThread(bookId, {
    type: 'foreshadow',
    title: '沉船罗盘',
    summary: '灯塔下埋着旧船罗盘。',
    opened_chapter_id: chId,
    character_ids: [charA.id],
  });
  const worldId = db.run(
    "INSERT INTO world_entries (book_id, title, content) VALUES (?, '北境灯塔', '指引穿越迷雾海的古老石塔。')",
    [bookId]
  ).lastInsertRowid;
  const msgId = db.run(
    "INSERT INTO messages (book_id, role, content) VALUES (?, 'assistant', '建议加强灯塔雾气的环境描写。')",
    [bookId]
  ).lastInsertRowid;

  const chHash = revision(chContent).slice(0, 8);
  const cases = [
    { anchor: anchors.chapterAnchor(chId, 1, chHash), type: 'chapter', quoteSub: '铁锚坠入深海', stale: false },
    { anchor: anchors.chapterAnchor(chId, 1, '00000000'), type: 'chapter', quoteSub: '铁锚坠入深海', stale: true },
    { anchor: anchors.character(charA.id, 'intro'), type: 'character', quoteSub: '擅长星象导航', stale: false },
    { anchor: anchors.relation(relId), type: 'relation', quoteSub: '生死之交', stale: false },
    { anchor: anchors.event(eventId), type: 'event', quoteSub: '铁锚坠入深海', stale: false },
    { anchor: anchors.thread(thread.id), type: 'thread', quoteSub: '灯塔下埋着旧船罗盘', stale: false },
    { anchor: anchors.world(worldId), type: 'world', quoteSub: '古老石塔', stale: false },
    { anchor: anchors.message(msgId), type: 'message', quoteSub: '环境描写', stale: false },
  ];

  for (const c of cases) {
    const res = await fetch(`${srv.baseUrl}/api/books/${bookId}/evidence/anchors/${encodeURIComponent(c.anchor)}`);
    assert.equal(res.status, 200, `anchor ${c.anchor} 应返回 HTTP 200`);
    const body = await res.json();
    assert.equal(body.anchor, c.anchor);
    assert.equal(body.type, c.type);
    assert.ok(body.title, `anchor ${c.anchor} 应有 title`);
    assert.ok(body.quote.includes(c.quoteSub), `anchor ${c.anchor} quote 应包含 ${c.quoteSub}`);
    assert.ok(body.metadata && typeof body.metadata === 'object', `anchor ${c.anchor} 应有 metadata`);
    assert.equal(body.stale, c.stale, `anchor ${c.anchor} stale 应为 ${c.stale}`);
  }

  // Missing records return HTTP 404
  for (const missing of ['ch:9999:p0:abcdef01', 'char:9999:intro', 'rel:rel_missing999', 'event:9999', 'thread:9999', 'world:9999', 'msg:9999']) {
    const res = await fetch(`${srv.baseUrl}/api/books/${bookId}/evidence/anchors/${encodeURIComponent(missing)}`);
    assert.equal(res.status, 404, `不存在的锚点 ${missing} 应返回 HTTP 404`);
  }

  // Invalid anchor syntax returns HTTP 400
  const invalidRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/evidence/anchors/${encodeURIComponent('bad:anchor')}`);
  assert.equal(invalidRes.status, 400);
});

test('search_evidence, search_story, grep_chapters, and characterAdvisor propagate chapterId and narrativeScope', async t => {
  const { bookId, volumeId } = await setupBook(t);
  const ch1 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '第一章', '林渊在古井旁拾到青玉佩。', 1, 0)",
    [bookId, volumeId]
  ).lastInsertRowid;
  const ch2 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '第二章', '林渊在未来终局捏碎青玉佩。', 2, 0)",
    [bookId, volumeId]
  ).lastInsertRowid;

  const char = characters.createCharacter(bookId, { name: '林渊', role: '主角', intro: '古井守望者。' }).character;

  // 1. grep_chapters respects chapterId / narrativeScope
  const grepScoped = await bookTools.executeRead(bookId, 'grep_chapters', { keyword: '青玉佩', chapterId: ch1 });
  assert.equal(Array.isArray(grepScoped), true);
  assert.deepEqual(grepScoped.map(r => r.chapterId), [ch1], 'grep_chapters 不得泄露未来章节 ch2');

  const grepViaOptions = await bookTools.executeRead(bookId, 'grep_chapters', { keyword: '青玉佩' }, { chapterId: ch1 });
  assert.deepEqual(grepViaOptions.map(r => r.chapterId), [ch1]);

  // 2. search_story respects chapterId / narrativeScope and uses hybrid search
  const storyScoped = await bookTools.executeRead(bookId, 'search_story', { query: '青玉佩', topK: 5, chapterId: ch1 });
  assert.equal(Array.isArray(storyScoped), true);
  assert.ok(storyScoped.some(r => r.text.includes('古井旁')));
  assert.equal(storyScoped.some(r => r.text.includes('未来终局')), false, 'search_story 不得泄露未来章节');

  // 3. search_evidence native tool respects chapter_id arg and context.chapterId / context.narrativeScope
  const searchEvidenceTool = descriptor('search_evidence');
  const toolRes = await searchEvidenceTool.execute({
    bookId,
    chapterId: ch1,
    args: { query: '青玉佩', top_k: 8 },
  });
  assert.equal(toolRes.hits.some(h => h.location && h.location.chapterId === ch2), false, 'search_evidence 不得泄露未来章节');
  assert.ok(toolRes.hits.some(h => h.location && h.location.chapterId === ch1));

  // 4. characterAdvisor propagates chapterId and narrativeScope
  const advisorCtx = await advisor.buildContext(bookId, char.id, {
    chapterId: ch1,
    question: '青玉佩',
  });
  assert.equal(
    advisorCtx.evidence.some(e => e.quote && e.quote.includes('未来终局')),
    false,
    'characterAdvisor 在历史 chapterId 边界下不得泄露未来章节证据'
  );
});
