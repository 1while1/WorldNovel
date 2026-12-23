const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const { listen, json } = require('./helpers/http');
const { installFetchStub, jsonStub, chatPayload } = require('./helpers/llm-stub');
const { assembleDetailed, PROVIDER_FLOORS } = require('../server/context');
const hubProvider = require('../server/context/providers/hub');
const threadsProvider = require('../server/context/providers/threads');
const memoryProvider = require('../server/context/providers/memory');
const styleProvider = require('../server/context/providers/style');
const characters = require('../server/domain/characters');
const relations = require('../server/domain/relations');
const ledger = require('../server/domain/storyLedger');
const threads = require('../server/domain/threads');
const worldEntities = require('../server/domain/worldEntities');
const proposals = require('../server/domain/proposals');
const { checkChapterInvariants, checkProposalInvariants } = require('../server/domain/consistencyInvariants');
const { verifyChapterConsistency, collectCanonicalLedgerEntries } = require('../server/domain/consistencyVerifier');
const anchors = require('../server/evidence/anchors');
const llm = require('../server/llm');

async function createTestBook(t, title = '一致性测试书') {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));
  const bookId = db.run('INSERT INTO books (title, master_outline) VALUES (?, ?)', [title, '主角林青调查古塔失踪案并守护青铜印。']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  return {
    location,
    bookId,
    book: db.get('SELECT * FROM books WHERE id = ?', [bookId]),
  };
}

test('two-pass tiered allocator reserves floors for hub, memory, worldview, threads, and retrieval under tight budget with 48k style pack', async t => {
  const { bookId } = await createTestBook(t, '分级预算书');

  // Create a massive ~48,000-char style pack bound to this book
  const packId = db.run(
    `INSERT INTO style_packs (name, kind, persona, enabled)
     VALUES ('超长文风包', 'preset', ?, 1)`,
    ['冷峻克制叙事人设。'.repeat(120)]
  ).lastInsertRowid;
  for (let i = 1; i <= 30; i++) {
    db.run(
      `INSERT INTO style_rules (pack_id, category, title, rule, severity, sort_order, enabled)
       VALUES (?, 'prose', ?, ?, ?, ?, 1)`,
      [packId, `规则${i}`, `保持短句与冷峻节奏的详细说明${i}。`.repeat(90), i <= 10 ? 'must' : 'normal', i]
    );
  }
  db.run('UPDATE books SET style_pack_id = ? WHERE id = ?', [packId, bookId]);

  // Populate worldview, hub, threads, memory, and retrieval targets
  db.run('INSERT INTO world_entries (book_id, title, content) VALUES (?, ?, ?)', [
    bookId,
    '青铜印法则',
    '青铜印是古塔唯一信物，持有者方能开启石门。'.repeat(8),
  ]);

  const hero = characters.createCharacter(bookId, { name: '林青', role: '主角' }).character;
  ledger.commitEvent(bookId, {
    title: '林青负伤',
    changes: [
      { change_kind: 'character_state', subject_ref: hero.id, field_key: 'health', new_value: '重伤' },
      { change_kind: 'character_state', subject_ref: hero.id, field_key: 'location', new_value: '古塔一层' },
    ],
  });

  threads.createThread(bookId, {
    type: 'mystery',
    title: '古塔密室失踪案',
    summary: '守塔人昨夜凭空消失，只留下一枚铜钥。',
    status: 'open',
    importance: 'high',
    character_ids: [hero.id],
  });

  const volId = db.run("INSERT INTO volumes (book_id, title, sort_order) VALUES (?, '第一卷', 1)", [bookId]).lastInsertRowid;
  db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, summary, sort_order) VALUES (?, ?, '第一章 雾港', ?, '林青在雾港拿到青铜印线索。', 1)",
    [bookId, volId, '林青在雾港茶馆打听青铜印下落，老船夫低声提到古塔密室。']
  );
  const ch2Id = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, summary, sort_order) VALUES (?, ?, '第二章 古塔', ?, '', 2)",
    [bookId, volId, '林青推开古塔石门，听见上方传来低沉脚步声。']
  ).lastInsertRowid;

  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const assembled = await assembleDetailed({
    book,
    db,
    chapterId: ch2Id,
    query: '继续写林青在古塔调查青铜印',
    systemTokenBudget: 4000,
  });

  const partNames = assembled.parts.map(p => p.name);
  assert.ok(partNames.includes('世界观设定'), 'tight budget must preserve worldview floor');
  assert.ok(partNames.includes('人物中枢快照（正典投影）'), 'tight budget must preserve hub floor');
  assert.ok(partNames.includes('未结故事线索'), 'tight budget must preserve threads floor');
  assert.ok(partNames.includes('前情记忆'), 'tight budget must preserve memory floor');
  assert.ok(partNames.includes('相关证据（正典资料、定稿正文与草稿命中）'), 'tight budget must preserve retrieval floor');

  const stylePart = assembled.parts.find(p => p.name === styleProvider.title);
  assert.ok(!stylePart || stylePart.tokens <= Math.floor(4000 * styleProvider.STYLE_MAX_TOKEN_SHARE) + 5,
    'style must be dynamically bounded under tight systemTokenBudget');
  assert.ok(PROVIDER_FLOORS.hub >= 500 && PROVIDER_FLOORS.memory >= 800, 'floors should be exported');

  // Verify read-only decoupling when style_layer_enabled = 0
  db.run("INSERT INTO settings (key, value) VALUES ('style_layer_enabled', '0') ON CONFLICT(key) DO UPDATE SET value = '0'");
  const withoutStyle = await assembleDetailed({
    book,
    db,
    chapterId: ch2Id,
    query: '继续写林青在古塔调查青铜印',
    systemTokenBudget: 4000,
  });
  assert.ok(!withoutStyle.parts.some(p => p.name === styleProvider.title), 'disabling style_layer_enabled removes style cleanly');
});

test('hub.js ranks scene-relevant characters (query, alias, active chapter tail) ahead of newer unrelated characters and lifts 8-char/4-field limits', async t => {
  const { bookId, book } = await createTestBook(t, '场景排序书');

  // Add custom state fields so a character can hold > 4 fields
  ledger.createStateField(bookId, { field_key: 'weapon', label: '佩剑', value_type: 'text' });
  ledger.createStateField(bookId, { field_key: 'faction', label: '所属', value_type: 'text' });

  // Create 10 characters; first 2 are scene-relevant, last 8 are unrelated with newer timestamps
  const sceneChar = characters.createCharacter(bookId, { name: '沈渊', role: '主角' }).character;
  const aliasChar = characters.createCharacter(bookId, { name: '苏晚', role: '同伴' }).character;
  db.run(
    "INSERT INTO character_aliases (book_id, character_id, alias, alias_normalized, created_at) VALUES (?, ?, '阿晚', '阿晚', datetime('now'))",
    [bookId, aliasChar.id]
  );

  // Commit 6 fields on sceneChar with older timestamp
  ledger.commitEvent(bookId, {
    title: '沈渊初始状态',
    changes: [
      { change_kind: 'character_state', subject_ref: sceneChar.id, field_key: 'location', new_value: '寒江渡口' },
      { change_kind: 'character_state', subject_ref: sceneChar.id, field_key: 'health', new_value: '轻伤' },
      { change_kind: 'character_state', subject_ref: sceneChar.id, field_key: 'goal', new_value: '护送密信' },
      { change_kind: 'character_state', subject_ref: sceneChar.id, field_key: 'life_status', new_value: '存活' },
      { change_kind: 'character_state', subject_ref: sceneChar.id, field_key: 'weapon', new_value: '霜雪剑' },
      { change_kind: 'character_state', subject_ref: sceneChar.id, field_key: 'faction', new_value: '北境卫' },
    ],
  });
  ledger.commitEvent(bookId, {
    title: '苏晚状态',
    changes: [{ change_kind: 'character_state', subject_ref: aliasChar.id, field_key: 'location', new_value: '渡口客栈' }],
  });

  // Backdate sceneChar & aliasChar so unrelated characters have strictly newer updated_at
  db.run(
    "UPDATE character_state_values SET updated_at = '2025-01-01T00:00:00.000Z' WHERE book_id = ? AND character_id IN (?, ?)",
    [bookId, sceneChar.id, aliasChar.id]
  );

  const unrelated = [];
  for (let i = 1; i <= 9; i++) {
    const c = characters.createCharacter(bookId, { name: `路人${i}`, role: '配角' }).character;
    unrelated.push(c);
    ledger.commitEvent(bookId, {
      title: `路人${i}近况`,
      changes: [{ change_kind: 'character_state', subject_ref: c.id, field_key: 'location', new_value: `城镇${i}` }],
    });
  }
  db.run(
    "UPDATE character_state_values SET updated_at = '2026-12-01T00:00:00.000Z' WHERE book_id = ? AND character_id NOT IN (?, ?)",
    [bookId, sceneChar.id, aliasChar.id]
  );

  // Add relations: one relevant (sceneChar <-> aliasChar, strength 2), one unrelated (strength 5)
  const relType = relations.listRelationTypes(bookId)[0];
  relations.recordRelationChange(bookId, {
    event: { title: '路人结盟' },
    relation: { character_a_id: unrelated[0].id, character_b_id: unrelated[1].id, relation_type_id: relType.id, strength: 5, polarity: 'positive' },
  });
  relations.recordRelationChange(bookId, {
    event: { title: '主角同行' },
    relation: { character_a_id: sceneChar.id, character_b_id: aliasChar.id, relation_type_id: relType.id, strength: 2, polarity: 'positive', note: '并肩护信' },
  });

  const chId = db.run(
    "INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '渡口夜雨', ?, 1)",
    [bookId, '雨夜寒风吹过渡口，沈渊按住剑柄望向江面。']
  ).lastInsertRowid;

  const out = hubProvider.build({
    book,
    db,
    chapterId: chId,
    query: '写阿晚在客栈接应的戏份',
  });

  assert.ok(hubProvider.budget > 800, 'hub budget should be expanded above 800 chars');
  assert.ok(out.includes('苏晚'), 'alias-mentioned character must appear');
  assert.ok(out.includes('沈渊'), 'active chapter tail character must appear');
  assert.ok(out.indexOf('苏晚') < out.indexOf('路人1'), 'query alias match should rank ahead of newer unrelated characters');
  assert.ok(out.indexOf('沈渊') < out.indexOf('路人1'), 'scene tail character should rank ahead of newer unrelated characters');
  // All 6 fields of 沈渊 must be present (4-field cap lifted)
  assert.ok(out.includes('霜雪剑') && out.includes('北境卫'), 'hub should lift the 4-field cap');
  // Relevant relation ranks ahead of higher-strength unrelated relation
  assert.ok(out.indexOf('沈渊 与 苏晚') < out.indexOf('路人1 与 路人2'), 'scene-relevant relation should rank first');
});

test('threads.js provider injects open/progressing threads ranked by scene participants and target chapter', async t => {
  const { bookId, book } = await createTestBook(t, '线索测试书');
  const hero = characters.createCharacter(bookId, { name: '周恒', role: '主角' }).character;
  const other = characters.createCharacter(bookId, { name: '赵明', role: '配角' }).character;
  const chId = db.run(
    "INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第3章', '周恒在书房翻找旧账本。', 1)",
    [bookId]
  ).lastInsertRowid;

  threads.createThread(bookId, {
    type: 'foreshadow',
    title: '远方商队传闻',
    summary: '边境商队滞留。',
    status: 'open',
    importance: 'normal',
    character_ids: [other.id],
  });
  threads.createThread(bookId, {
    type: 'mystery',
    title: '旧账本缺页之谜',
    summary: '第三页被人撕去，指向周恒父亲。',
    status: 'progressing',
    importance: 'high',
    target_chapter_id: chId,
    character_ids: [hero.id],
  });
  threads.createThread(bookId, {
    type: 'debt',
    title: '已完结的旧赌债',
    summary: '早已还清。',
    status: 'resolved',
    importance: 'critical',
    character_ids: [hero.id],
  });

  const out = threadsProvider.build({ book, db, chapterId: chId, query: '继续写周恒查账' });
  assert.ok(out.includes('旧账本缺页之谜'), 'relevant open/progressing thread must appear');
  assert.ok(!out.includes('已完结的旧赌债'), 'resolved thread must not be injected');
  assert.ok(out.indexOf('旧账本缺页之谜') < out.indexOf('远方商队传闻'), 'scene participant & target chapter thread must rank first');
});

test('memory.js surfaces explicit staleness warning when volumes.summary_stale = 1', async t => {
  const { bookId, book } = await createTestBook(t, '分卷过期测试书');
  const v1 = db.run(
    "INSERT INTO volumes (book_id, title, summary, summary_stale, sort_order) VALUES (?, '第一卷·起风', '第一卷旧概要。', 1, 1)",
    [bookId]
  ).lastInsertRowid;
  const v2 = db.run(
    "INSERT INTO volumes (book_id, title, summary, summary_stale, sort_order) VALUES (?, '第二卷·破局', '', 0, 2)",
    [bookId]
  ).lastInsertRowid;
  const ch2 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, '二卷一章', '新章正文。', 1)",
    [bookId, v2]
  ).lastInsertRowid;

  const staleOut = memoryProvider.build({ book, db, chapterId: ch2 });
  assert.ok(staleOut.includes('《第一卷·起风》'), 'previous volume summary should be present');
  assert.ok(staleOut.includes('可能过期') || staleOut.includes('底料已变化'), 'stale volume summary must carry explicit warning');

  db.run('UPDATE volumes SET summary_stale = 0 WHERE id = ?', [v1]);
  const freshOut = memoryProvider.build({ book, db, chapterId: ch2 });
  assert.ok(!freshOut.includes('分卷概要可能过期'), 'non-stale volume summary should not carry staleness warning');
});

test('Tier 1 deterministic SQLite invariants catch dead character acting, unique item conflicts, location conflicts, and projection integrity at zero LLM cost with retcon override', async t => {
  const { bookId } = await createTestBook(t, '不变量书');
  const volId = db.run("INSERT INTO volumes (book_id, title, sort_order) VALUES (?, '卷一', 1)", [bookId]).lastInsertRowid;
  const ch1 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, '第一章', '反派顾玄坠崖身亡。', 1)",
    [bookId, volId]
  ).lastInsertRowid;
  const ch2 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, '第二章', '初始草稿。', 2)",
    [bookId, volId]
  ).lastInsertRowid;

  const deadChar = characters.createCharacter(bookId, { name: '顾玄', role: '反派' }).character;
  const hero = characters.createCharacter(bookId, { name: '陆尘', role: '主角' }).character;
  const ally = characters.createCharacter(bookId, { name: '白璃', role: '同伴' }).character;

  const sword = worldEntities.createEntity(bookId, {
    entity_type: 'item',
    name: '玄铁重剑',
    is_unique: true,
    summary: '传世唯一神兵',
  });

  ledger.commitEvent(bookId, {
    title: '顾玄坠崖身亡',
    chapter_id: ch1,
    changes: [
      { change_kind: 'character_state', subject_ref: deadChar.id, field_key: 'life_status', new_value: '死亡' },
      { change_kind: 'character_state', subject_ref: hero.id, field_key: 'location', new_value: '京城' },
      { change_kind: 'character_state', subject_ref: ally.id, field_key: 'location', new_value: '江南' },
      { change_kind: 'world_entity_state', subject_ref: sword.id, field_key: 'holder', new_value: hero.id },
    ],
  });

  // 1) Dead character acting + unique item wielded by non-owner + conflicting locations
  const draft = [
    '顾玄缓缓起身，冷笑道：“你们以为我死了吗？”',
    '白璃拔出玄铁重剑，指向陆尘。',
    '陆尘与白璃在酒楼对坐饮茶。',
  ].join('\n\n');

  const report = checkChapterInvariants(bookId, { chapterId: ch2, content: draft });
  assert.equal(report.blocked, true);
  assert.ok(report.findings.some(f => f.rule === 'dead_character_acting' && f.source_anchor === `character_state:${deadChar.id}:life_status`));
  assert.ok(report.findings.some(f => f.rule === 'missing_tracked_item' && f.source_anchor === `world_entity:${sword.id}:holder`));
  assert.ok(report.findings.some(f => f.rule === 'conflicting_location'));

  // Flashback mention should NOT be flagged as dead_character_acting
  const flashbackReport = checkChapterInvariants(bookId, {
    chapterId: ch2,
    content: '陆尘回忆起顾玄生前曾说过的话，心中微沉。',
  });
  assert.equal(flashbackReport.blocked, false, 'flashback mention of dead character must not block');

  // 2) REST chapter write blocked by Tier 1, then allowed with explicit allow_retcon: true
  const http = await listen(createApp());
  t.after(() => http.close());
  const ch2Row = db.get('SELECT revision FROM chapters WHERE id = ?', [ch2]);

  const blockedPut = await json(http.baseUrl, 'PUT', `/api/books/${bookId}/chapters/${ch2}`, {
    expected_revision: ch2Row.revision,
    content: '顾玄推门走进大殿，笑道：“我回来了。”',
  });
  assert.equal(blockedPut.status, 409);
  assert.equal(blockedPut.body.code, 'CONSISTENCY_VIOLATION');
  assert.equal(blockedPut.body.details.can_override, true);

  const retconPut = await json(http.baseUrl, 'PUT', `/api/books/${bookId}/chapters/${ch2}`, {
    expected_revision: ch2Row.revision,
    content: '顾玄推门走进大殿，笑道：“我回来了。”',
    allow_retcon: true,
    retcon_reason: '刻意吃书：顾玄此前系假死脱身',
  });
  assert.equal(retconPut.status, 200);
  assert.equal(retconPut.body.verification.overridden, true);
  assert.equal(retconPut.body.verification.retcon_reason, '刻意吃书：顾玄此前系假死脱身');

  // 3) Proposal Tier 1 invariant check + accept block + retcon override
  const prop = proposals.createProposal(bookId, {
    title: '顾玄移动至北境',
    changes: [{ change_kind: 'character_state', subject_ref: String(deadChar.id), field_key: 'location', new_value: '北境' }],
  });
  const propVerify = await json(http.baseUrl, 'POST', `/api/books/${bookId}/ledger/proposals/${prop.id}/verify`);
  assert.equal(propVerify.status, 200);
  assert.equal(propVerify.body.blocked, true);
  assert.ok(propVerify.body.findings.some(f => f.rule === 'dead_character_acting'));

  const blockedAccept = await json(http.baseUrl, 'POST', `/api/books/${bookId}/ledger/proposals/${prop.id}/accept`, {});
  assert.equal(blockedAccept.status, 409);
  assert.equal(blockedAccept.body.error.code, 'CONSISTENCY_VIOLATION');

  const retconAccept = await json(http.baseUrl, 'POST', `/api/books/${bookId}/ledger/proposals/${prop.id}/accept`, {
    allow_retcon: true,
    retcon_reason: '假死复出线',
  });
  assert.equal(retconAccept.status, 200);
  assert.equal(retconAccept.body.verification.overridden, true);

  // 4) Projection integrity mismatch check
  db.run(
    "UPDATE character_state_values SET value_json = '\"篡改位置\"' WHERE book_id = ? AND character_id = ? AND field_key = 'location'",
    [bookId, hero.id]
  );
  const integrityReport = checkProposalInvariants(bookId, {
    changes: [{ change_kind: 'character_state', subject_ref: String(hero.id), field_key: 'health', new_value: '健康' }],
  });
  assert.ok(integrityReport.findings.some(f => f.rule === 'projection_integrity'), 'tampered projection must be surfaced');
});

test('Tier 2 verifier and checkDrift inspect full chapter text past 2,000 chars and attach exact source anchors', async t => {
  const { bookId, book } = await createTestBook(t, '长章核验书');
  const stub = installFetchStub();
  t.after(() => stub.restore());
  db.run("INSERT INTO settings (key, value) VALUES ('base_url', ?), ('api_key', ?), ('model', ?)", [
    'http://llm-stub.local/v1',
    'sk-test-xxx',
    'test-model',
  ]);

  const hero = characters.createCharacter(bookId, { name: '林青', role: '主角' }).character;
  ledger.commitEvent(bookId, {
    title: '林青右臂骨折',
    changes: [{ change_kind: 'character_state', subject_ref: hero.id, field_key: 'health', new_value: '重伤' }],
  });

  const volId = db.run("INSERT INTO volumes (book_id, title, sort_order) VALUES (?, '第一卷', 1)", [bookId]).lastInsertRowid;
  db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, summary, sort_order) VALUES (?, ?, '第一章 受伤', '林青右臂在古塔断成两截，大夫叮嘱三个月内绝不可提剑。', '林青右臂骨折。', 1)",
    [bookId, volId]
  );

  // Build chapter > 2,600 chars where the contradiction appears AFTER char 2,200
  const padding = '夜雨敲打着古塔青瓦，灯火在长廊尽头明灭不定。'.repeat(110); // ~2,420 chars
  const lateContradiction = '林青右手稳稳挥舞重剑，一连斩断三根铁链。';
  const longContent = `${padding}\n\n${lateContradiction}`;
  assert.ok(longContent.length > 2400);

  const ch2Id = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, summary, sort_order) VALUES (?, ?, '第二章 激战', ?, '林青在长廊突围。', 2)",
    [bookId, volId, longContent]
  ).lastInsertRowid;

  // 1) checkDrift must NOT truncate at 2,000 chars
  stub.responders.push(() => jsonStub(chatPayload({ content: '符合\n与大纲一致' })));
  const driftRes = await llm.checkDrift(book, db.get('SELECT * FROM chapters WHERE id = ?', [ch2Id]));
  assert.equal(driftRes.status, 'ok');
  const driftUserMsg = stub.calls[0].body.messages[1].content;
  assert.ok(driftUserMsg.includes(lateContradiction), 'checkDrift must inspect full chapter text beyond 2,000 chars');

  // 2) Tier 2 evidence-grounded atomic-claim verifier via REST endpoint
  stub.responders.push(() => jsonStub(chatPayload({
    content: JSON.stringify({
      claims: [
        {
          id: 'c1',
          category: 'character_state',
          subject: '林青',
          claim: '林青用右手稳稳挥舞重剑斩断铁链',
          quote: lateContradiction,
        },
      ],
    }),
  })));
  stub.responders.push(() => jsonStub(chatPayload({
    content: JSON.stringify({
      findings: [
        {
          claim_id: 'c1',
          severity: 'high',
          category: 'character_state',
          message: '林青正典状态为右臂骨折无法提剑，但本章2400字后描写其右手稳稳挥舞重剑',
          conflicting_quote: lateContradiction,
          evidence_quote: '林青的健康状态为「右臂骨折无法提剑」',
          source_anchor: `char:${hero.id}:health`,
          suggestion: '改为左手勉强招架或先交代伤势痊愈事件',
        },
      ],
    }),
  })));

  const http = await listen(createApp());
  t.after(() => http.close());
  const verifyRes = await json(http.baseUrl, 'POST', `/api/books/${bookId}/chapters/${ch2Id}/verify-consistency`, {
    run_tier1: true,
    run_tier2: true,
  });

  assert.equal(verifyRes.status, 200);
  assert.equal(verifyRes.body.tier2.ran, true);
  assert.equal(verifyRes.body.tier2.claims_checked, 1);
  assert.equal(verifyRes.body.tier2.findings.length, 1);
  const finding = verifyRes.body.tier2.findings[0];
  assert.equal(finding.tier, 2);
  assert.equal(finding.severity, 'high');
  assert.equal(finding.conflicting_quote, lateContradiction);
  assert.equal(finding.source_anchor, `char:${hero.id}:health`);
  assert.ok(finding.citation && finding.citation.anchor === `char:${hero.id}:health`, 'finding must attach exact ledger citation');

  // Verify the decompose LLM call received the full text past 2,000 chars
  const decomposePrompt = stub.calls[1].body.messages[1].content;
  assert.ok(decomposePrompt.includes(lateContradiction), 'Tier 2 claim decomposition must inspect text past 2,000 chars');

  // Direct unit check with injectable searchEvidence verifying searchEvidence is called
  let searchCalled = 0;
  const direct = await verifyChapterConsistency(bookId, {
    chapterId: ch2Id,
    content: longContent,
    evidenceSearch: async () => {
      searchCalled++;
      return {
        hits: [
          { anchor: 'chapter:1#p1', title: '第一章 受伤', quote: '林青右臂在古塔断成两截', trustClass: 'chapter_final' },
        ],
      };
    },
    llmCall: async (_msgs, opts) => {
      if (opts.meta.scope === 'consistency-decompose') {
        return JSON.stringify({ claims: [{ id: 'c1', category: 'character_state', subject: '林青', claim: '右手挥剑', quote: lateContradiction }] });
      }
      return JSON.stringify({
        findings: [{
          claim_id: 'c1',
          severity: 'high',
          category: 'factual',
          message: '与第一章右臂断折冲突',
          conflicting_quote: lateContradiction,
          evidence_quote: '林青右臂在古塔断成两截',
          source_anchor: 'chapter:1#p1',
        }],
      });
    },
  });
  assert.equal(searchCalled, 1, 'Tier 2 verifier must call searchEvidence');
  assert.equal(direct.tier2.findings[0].source_anchor, 'chapter:1#p1');
  assert.equal(direct.tier2.findings[0].citation.title, '第一章 受伤');
});

test('consistencyVerifier emits canonical anchors (char:, rel:, world:, thread:) that parse via anchors.js and resolve cleanly', async t => {
  const { bookId } = await createTestBook(t, '锚点对齐验证书');
  const volId = db.run("INSERT INTO volumes (book_id, title, sort_order) VALUES (?, '第一卷', 1)", [bookId]).lastInsertRowid;
  const ch1 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '第一章', '林青与苏晚结盟守护青铜古剑。', 1, 1)",
    [bookId, volId]
  ).lastInsertRowid;

  const hero = characters.createCharacter(bookId, { name: '林青', role: '主角', intro: '北境剑客。' }).character;
  const ally = characters.createCharacter(bookId, { name: '苏晚', role: '同伴', intro: '星象师。' }).character;
  const sword = worldEntities.createEntity(bookId, {
    entity_type: 'item',
    name: '青铜古剑',
    is_unique: true,
    summary: '镇守北境古塔的神兵。',
  });
  // Create a matching legacy world_entries row with same id so HTTP world anchor resolution can also be exercised
  db.run('INSERT OR IGNORE INTO world_entries (id, book_id, title, content) VALUES (?, ?, ?, ?)', [
    sword.id,
    bookId,
    '青铜古剑',
    '镇守北境古塔的神兵。',
  ]);

  ledger.commitEvent(bookId, {
    title: '林青持剑赴北境',
    chapter_id: ch1,
    changes: [
      { change_kind: 'character_state', subject_ref: hero.id, field_key: 'location', new_value: '北境古塔' },
      { change_kind: 'world_entity_state', subject_ref: sword.id, field_key: 'holder', new_value: hero.id },
      { change_kind: 'world_entity_state', subject_ref: sword.id, field_key: 'status', new_value: '完好' },
    ],
  });

  const relType = relations.listRelationTypes(bookId)[0];
  const relRes = relations.recordRelationChange(bookId, {
    event: { title: '北境结盟', summary: '林青与苏晚结为盟友', chapter_id: ch1 },
    relation: {
      character_a_id: hero.id,
      character_b_id: ally.id,
      relation_type_id: relType.id,
      strength: 5,
      polarity: 'positive',
      secrecy: 'public',
      note: '生死盟友',
    },
  });
  const relPublicId = relRes.event.changes[0].subject_ref;

  const thread = threads.createThread(bookId, {
    type: 'mystery',
    title: '古塔地宫之谜',
    summary: '地宫深处封印着古剑来源。',
    status: 'open',
    importance: 'high',
    opened_chapter_id: ch1,
    character_ids: [hero.id],
  });

  const ledgerEntries = collectCanonicalLedgerEntries(bookId);
  assert.ok(ledgerEntries.length >= 4, '应包含人物状态、关系、世界实体与线索四类正典台账');

  const expectedAnchors = [
    anchors.character(hero.id, 'location'),
    anchors.relation(relPublicId),
    anchors.world(sword.id),
    anchors.thread(thread.id),
  ];
  for (const expected of expectedAnchors) {
    assert.ok(ledgerEntries.some(e => e.anchor === expected), `台账应输出规范锚点 ${expected}`);
  }

  // Every single emitted anchor must parse cleanly via anchors.parseAnchor (zero legacy prefixes)
  for (const entry of ledgerEntries) {
    assert.ok(!entry.anchor.startsWith('character_state:'), `不得再输出旧前缀: ${entry.anchor}`);
    assert.ok(!entry.anchor.startsWith('relation:'), `不得再输出旧前缀: ${entry.anchor}`);
    assert.ok(!entry.anchor.startsWith('world_entity:'), `不得再输出旧前缀: ${entry.anchor}`);
    const parsed = anchors.parseAnchor(entry.anchor);
    assert.ok(parsed, `锚点 ${entry.anchor} 必须能被 anchors.parseAnchor 正确解析`);
  }

  // Multiple entity_state_values on the same world_entity are merged under one unique world:<id> anchor
  const worldEntry = ledgerEntries.find(e => e.anchor === anchors.world(sword.id));
  assert.ok(worldEntry.quote.includes('holder') && worldEntry.quote.includes('status'), '同一实体的多字段状态应合并保留');

  // End-to-end Tier 2 verification + HTTP anchor resolution for rel:, world:, thread:
  const verified = await verifyChapterConsistency(bookId, {
    chapterId: ch1,
    content: '苏晚独自在江南卖掉了青铜古剑，并与林青形同陌路。',
    runTier1: false,
    evidenceSearch: async () => ({ hits: [] }),
    llmCall: async (_msgs, opts) => {
      if (opts.meta.scope === 'consistency-decompose') {
        return JSON.stringify({
          claims: [
            { id: 'c1', category: 'relation', subject: '林青', claim: '与苏晚形同陌路', quote: '与林青形同陌路' },
            { id: 'c2', category: 'item', subject: '青铜古剑', claim: '被苏晚卖掉', quote: '卖掉了青铜古剑' },
          ],
        });
      }
      return JSON.stringify({
        findings: [
          {
            claim_id: 'c1',
            severity: 'high',
            category: 'relation',
            message: '与正典生死盟友关系冲突',
            source_anchor: anchors.relation(relPublicId),
          },
          {
            claim_id: 'c2',
            severity: 'high',
            category: 'item',
            message: '与正典青铜古剑归属状态冲突',
            source_anchor: anchors.world(sword.id),
          },
        ],
      });
    },
  });

  assert.equal(verified.tier2.findings.length, 2);
  const http = await listen(createApp());
  t.after(() => http.close());
  for (const f of verified.tier2.findings) {
    assert.ok(anchors.parseAnchor(f.source_anchor), `finding source_anchor ${f.source_anchor} 必须能被解析`);
    assert.ok(f.citation && f.citation.anchor === f.source_anchor, 'finding 必须关联到正典台账 citation');
    const res = await fetch(`${http.baseUrl}/api/books/${bookId}/evidence/anchors/${encodeURIComponent(f.source_anchor)}`);
    assert.equal(res.status, 200, `锚点 ${f.source_anchor} 应通过证据解析端点返回 HTTP 200`);
  }
});
