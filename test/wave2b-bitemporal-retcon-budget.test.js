const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const { listen, json } = require('./helpers/http');
const { installFetchStub, jsonStub, chatPayload } = require('./helpers/llm-stub');
const { assembleDetailed, truncateToTokens, PROVIDER_FLOORS } = require('../server/context');
const { estimateTokens, estimateMessagesTokens, estimateContextUsage } = require('../server/contextBudget');
const characters = require('../server/domain/characters');
const ledger = require('../server/domain/storyLedger');
const scenes = require('../server/domain/scenes');
const worldEntities = require('../server/domain/worldEntities');
const lifecycle = require('../server/domain/chapterLifecycle');
const { checkChapterInvariants } = require('../server/domain/consistencyInvariants');
const { selectBalancedEvidence, verifyChapterConsistency } = require('../server/domain/consistencyVerifier');
const actionStore = require('../server/actionStore');
const { executeTool } = require('../server/tools/executor');
const { listTools } = require('../server/tools/registry');
const indexer = require('../server/vector/indexer');
const summaryProposals = require('../server/domain/chapterSummaryProposals');

async function setupBook(t, title = 'Wave2B测试书') {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));
  const bookId = db.run(
    'INSERT INTO books (title, master_outline) VALUES (?, ?)',
    [title, '张三与李四围绕玄铁重剑展开恩怨。']
  ).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const volId = db.run(
    "INSERT INTO volumes (book_id, title, sort_order) VALUES (?, '第一卷', 1)",
    [bookId]
  ).lastInsertRowid;
  const ch1 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, '第一章 初遇', '初遇正文', 1)",
    [bookId, volId]
  ).lastInsertRowid;
  const ch5 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, '第五章 决战', '决战正文', 5)",
    [bookId, volId]
  ).lastInsertRowid;
  const ch10 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, '第十章 尾声', '尾声正文', 10)",
    [bookId, volId]
  ).lastInsertRowid;

  const zhangSan = characters.createCharacter(bookId, { name: '张三', role: '主角' }).character;
  const liSi = characters.createCharacter(bookId, { name: '李四', role: '反派' }).character;
  const wangWu = characters.createCharacter(bookId, { name: '王五', role: '配角' }).character;
  const sword = worldEntities.createEntity(bookId, {
    entity_type: 'item',
    name: '玄铁重剑',
    summary: '独一无二的重剑',
    attributes: { unique: true },
  });

  return { location, bookId, volId, ch1, ch5, ch10, zhangSan, liSi, wangWu, sword };
}

test('Part 1: bi-temporal getAsOfState allows editing earlier chapter before death & flashback scene before death', async t => {
  const { bookId, ch1, ch5, ch10, zhangSan, liSi, wangWu, sword } = await setupBook(t);

  // Ch 1 at story_time = 100: Li Si is alive, Zhang San holds the sword
  ledger.commitEvent(bookId, {
    title: '第一章设定',
    chapter_id: ch1,
    story_time_order: 100,
    changes: [
      { change_kind: 'character_state', subject_ref: String(liSi.id), field_key: 'life_status', new_value: '存活' },
      { change_kind: 'world_entity_state', subject_ref: String(sword.id), field_key: 'holder', new_value: `character:${zhangSan.id}` },
    ],
  });

  // Ch 5 at story_time = 200: Li Si dies, sword transferred to 王五
  ledger.commitEvent(bookId, {
    title: '第五章李四战死',
    chapter_id: ch5,
    story_time_order: 200,
    changes: [
      { change_kind: 'character_state', subject_ref: String(liSi.id), field_key: 'life_status', new_value: '死亡' },
      { change_kind: 'world_entity_state', subject_ref: String(sword.id), field_key: 'holder', new_value: `character:${wangWu.id}` },
    ],
  });

  // 1) Editing Ch 1 (before Ch 5 death & item transfer) should pass cleanly
  const ch1Check = checkChapterInvariants(bookId, {
    chapterId: ch1,
    content: '李四缓缓起身，拔剑笑道：“张三，接招！” 张三握紧玄铁重剑迎了上去。',
  });
  assert.equal(ch1Check.blocked, false, `Expected Ch 1 edit before death to pass, got: ${JSON.stringify(ch1Check.findings)}`);

  // 2) Editing Ch 10 (after Ch 5 death, no flashback scene) should block when dead Li Si acts
  const ch10Check = checkChapterInvariants(bookId, {
    chapterId: ch10,
    content: '李四缓缓起身，冷笑道：“我回来了。”',
  });
  assert.equal(ch10Check.blocked, true);
  assert.ok(ch10Check.findings.some(v => v.rule === 'dead_character_acting'));

  // 3) Adding a flashback scene to Ch 10 at story_time_order = 50 (before death at 200) should pass
  const flashback = scenes.createScene(bookId, {
    chapter_id: ch10,
    title: '十年前的往事',
    story_time_order: 50,
    story_time_label: '十年前',
  });
  const flashbackCheck = checkChapterInvariants(bookId, {
    chapterId: ch10,
    sceneId: flashback.id,
    storyTimeOrder: 50,
    content: '李四缓缓起身，拔剑笑道：“今日便分个高下。”',
  });
  assert.equal(flashbackCheck.blocked, false, `Expected flashback before death to pass, got: ${JSON.stringify(flashbackCheck.findings)}`);
});

test('Part 1: clause-level subject binding eliminates false positives for dead character references & unique items while blocking real violations', async t => {
  const { bookId, ch5, ch10, zhangSan, liSi, sword } = await setupBook(t);

  ledger.commitEvent(bookId, {
    title: '李四陨落且张三持有玄铁重剑',
    chapter_id: ch5,
    story_time_order: 200,
    changes: [
      { change_kind: 'character_state', subject_ref: String(liSi.id), field_key: 'life_status', new_value: '死亡' },
      { change_kind: 'world_entity_state', subject_ref: String(sword.id), field_key: 'holder', new_value: `character:${zhangSan.id}` },
    ],
  });

  // Case A: Zhang San attacks Li Si's statue with Zhang San's unique sword -> must NOT block
  const statueRes = checkChapterInvariants(bookId, {
    chapterId: ch10,
    content: '张三拔出玄铁重剑，劈向李四的雕像。',
  });
  assert.equal(statueRes.blocked, false, `Statue attack should not block: ${JSON.stringify(statueRes.findings)}`);

  // Case B: Zhang San waves goodbye to dead Li Si's coffin -> must NOT block
  const coffinRes = checkChapterInvariants(bookId, {
    chapterId: ch10,
    content: '张三向已故李四的棺材挥手告别，转身离开墓园。',
  });
  assert.equal(coffinRes.blocked, false, `Coffin farewell should not block: ${JSON.stringify(coffinRes.findings)}`);

  // Case C: Mentioning dead Li Si inside dialogue -> must NOT block
  const dialogueRes = checkChapterInvariants(bookId, {
    chapterId: ch10,
    content: '张三轻声道：“李四当年在这里拔剑退敌，何等威风。”',
  });
  assert.equal(dialogueRes.blocked, false, `Dialogue mention should not block: ${JSON.stringify(dialogueRes.findings)}`);

  // Case D: Dead Li Si acting as clause subject in Chinese -> MUST block
  const deadActZh = checkChapterInvariants(bookId, {
    chapterId: ch10,
    content: '李四缓缓起身，冷笑道：“我回来了。”',
  });
  assert.equal(deadActZh.blocked, true);
  assert.ok(deadActZh.findings.some(v => v.rule === 'dead_character_acting'));

  // Case E: Dead character acting as clause subject in English -> MUST block
  const john = characters.createCharacter(bookId, { name: 'John', role: '配角' }).character;
  ledger.commitEvent(bookId, {
    title: 'John dies',
    chapter_id: ch5,
    story_time_order: 201,
    changes: [
      { change_kind: 'character_state', subject_ref: String(john.id), field_key: 'life_status', new_value: '死亡' },
    ],
  });
  const deadActEn = checkChapterInvariants(bookId, {
    chapterId: ch10,
    content: 'John stood up and shouted across the hall.',
  });
  assert.equal(deadActEn.blocked, true);
  assert.ok(deadActEn.findings.some(v => v.rule === 'dead_character_acting'));

  const memorialEn = checkChapterInvariants(bookId, {
    chapterId: ch10,
    content: 'Alice placed flowers on John\'s grave and walked away.',
  });
  assert.equal(memorialEn.blocked, false, `English grave reference should not block: ${JSON.stringify(memorialEn.findings)}`);
});

test('Part 2: unified relockChapter, lock_chapter, allow_retcon audit, and verify_chapter_consistency tool', async t => {
  actionStore.clear();
  const { bookId, ch5, ch10, liSi } = await setupBook(t);
  t.mock.method(indexer, 'indexChapter', async () => ({ indexed: 0 }));
  t.mock.method(summaryProposals, 'scheduleChapterExtraction', () => 'scheduled');
  const ctx = { profile: 'agent', sessionId: 'wave2b-test', bookId, source: 'agent', actor: 'author' };

  ledger.commitEvent(bookId, {
    title: '李四死亡',
    chapter_id: ch5,
    story_time_order: 200,
    changes: [
      { change_kind: 'character_state', subject_ref: String(liSi.id), field_key: 'life_status', new_value: '死亡' },
    ],
  });

  // Put violating content in Ch 10 directly in DB to test relockChapter / lock_chapter
  db.run('UPDATE chapters SET content = ? WHERE id = ?', ['李四缓缓起身，冷笑道：“我回来了。”', ch10]);

  // 1) relockChapter without allow_retcon throws 409 CONSISTENCY_VIOLATION
  assert.throws(
    () => lifecycle.relockChapter(bookId, ch10),
    err => err && err.status === 409 && err.code === 'CONSISTENCY_VIOLATION'
  );

  // 2) lock_chapter tool via executeTool enforces the same invariant
  const lockArgs = { chapter_id: ch10 };
  const lockConf = await executeTool(ctx, 'lock_chapter', lockArgs);
  assert.equal(lockConf.status, 'confirmation_required');
  await assert.rejects(
    executeTool(ctx, 'lock_chapter', lockArgs, lockConf.confirmation.id),
    err => err && err.status === 409 && err.code === 'CONSISTENCY_VIOLATION'
  );

  // 3) lock_chapter tool with allow_retcon + retcon_reason succeeds and writes audit snapshot
  const retconLockArgs = {
    chapter_id: ch10,
    allow_retcon: true,
    retcon_reason: '假死伏笔回收',
  };
  const retconLockConf = await executeTool(ctx, 'lock_chapter', retconLockArgs);
  const allowedTool = await executeTool(ctx, 'lock_chapter', retconLockArgs, retconLockConf.confirmation.id);
  assert.equal(allowedTool.locked, true);
  assert.equal(allowedTool.verification.overridden, true);

  const auditRow = db.get(
    "SELECT reason, content FROM chapter_versions WHERE chapter_id = ? AND reason LIKE '%retcon-lock%' ORDER BY id DESC LIMIT 1",
    [ch10]
  );
  assert.ok(auditRow, 'Expected retcon-lock snapshot in chapter_versions');

  // 4) replace_chapter tool supports allow_retcon
  const repArgs = { chapterId: ch10, content: '李四再次拔剑冷笑。' };
  const repConf = await executeTool(ctx, 'replace_chapter', repArgs);
  await assert.rejects(
    executeTool(ctx, 'replace_chapter', actionStore.get(repConf.confirmation.id).args, repConf.confirmation.id),
    err => err && err.status === 409 && err.code === 'CONSISTENCY_VIOLATION'
  );

  const repAllowArgs = {
    chapterId: ch10,
    content: '李四再次拔剑冷笑。',
    allow_retcon: true,
    retcon_reason: '继续假死线',
  };
  const repAllowConf = await executeTool(ctx, 'replace_chapter', repAllowArgs);
  const replaceAllowed = await executeTool(ctx, 'replace_chapter', actionStore.get(repAllowConf.confirmation.id).args, repAllowConf.confirmation.id);
  assert.ok(replaceAllowed && replaceAllowed.ok !== false);

  // 5) verify_chapter_consistency is exposed in writing, agent, and agent-discuss profiles and executes cleanly
  for (const profile of ['writing', 'agent', 'agent-discuss']) {
    const names = listTools(profile).map(d => d.name);
    assert.ok(names.includes('verify_chapter_consistency'), `Expected verify_chapter_consistency in profile ${profile}`);
  }

  const verifyTool = await executeTool(ctx, 'verify_chapter_consistency', {
    chapter_id: ch10,
    run_tier1: true,
    run_tier2: false,
  });
  assert.equal(verifyTool.tier1.blocked, true);
  assert.ok(verifyTool.findings.some(f => f.rule === 'dead_character_acting'));
});

test('Part 3: Tier 2 selectBalancedEvidence preserves retrieved hits under 100+ ledger rows and requires verified citations for blocking', async t => {
  // 1) Balanced quota selection: 100 ledger items + 10 retrieved items -> all 10 retrieved preserved, total 80 (50 ledger + 10 retrieved + 20 spillover)
  const ledgerItems = Array.from({ length: 100 }, (_, i) => ({
    anchor: `ledger:char:${i + 1}`,
    kind: 'character_state',
    title: `角色${i + 1}`,
    excerpt: `状态${i + 1}`,
  }));
  const retrievedItems = Array.from({ length: 10 }, (_, i) => ({
    anchor: `ch:${i + 1}#p1`,
    kind: 'chapter_paragraph',
    title: `第${i + 1}章`,
    excerpt: `召回段落${i + 1}`,
  }));
  const balanced = selectBalancedEvidence(ledgerItems, retrievedItems);
  assert.equal(balanced.length, 80);
  const retrievedCount = balanced.filter(e => e.anchor.startsWith('ch:')).length;
  assert.equal(retrievedCount, 10, 'All 10 retrieved items must be preserved alongside 100 ledger rows');

  // 2) Citation grounding in runTier2Verification
  const { bookId, ch5, ch10, liSi } = await setupBook(t);
  ledger.commitEvent(bookId, {
    title: '李四重伤',
    chapter_id: ch5,
    story_time_order: 200,
    changes: [
      { change_kind: 'character_state', subject_ref: String(liSi.id), field_key: 'health', new_value: '重伤' },
    ],
  });

  const stub = installFetchStub();
  t.after(() => stub.restore());
  db.run("INSERT INTO settings (key, value) VALUES ('base_url', ?), ('api_key', ?), ('model', ?)", [
    'http://llm-stub.local/v1',
    'sk-test-xxx',
    'test-model',
  ]);
  stub.responders.push(() => jsonStub(chatPayload({
    content: JSON.stringify({
      claims: [
        {
          id: 'c1',
          category: 'character_state',
          subject: '李四',
          claim: '李四生龙活虎地跑了出来',
          quote: '李四生龙活虎地跑了出来。',
        },
      ],
    }),
  })));
  stub.responders.push(() => jsonStub(chatPayload({
    content: JSON.stringify({
      findings: [
        {
          claim_id: 'c1',
          category: 'character_state',
          severity: 'high',
          message: '捏造锚点的高危冲突',
          source_anchor: 'ch:999#p99',
          conflicting_quote: '测试摘录',
        },
        {
          claim_id: 'c1',
          category: 'character_state',
          severity: 'high',
          message: '有真实锚点的高危冲突',
          source_anchor: `char:${liSi.id}:health`,
          conflicting_quote: '测试摘录',
        },
      ],
    }),
  })));

  const report = await verifyChapterConsistency(bookId, {
    chapterId: ch10,
    content: '李四生龙活虎地跑了出来。',
    runTier1: false,
    runTier2: true,
    tier2TimeoutMs: 5000,
  });

  const hallucinated = report.findings.find(f => f.message === '捏造锚点的高危冲突');
  const grounded = report.findings.find(f => f.message === '有真实锚点的高危冲突');
  assert.ok(hallucinated, 'Expected hallucinated-anchor finding in report');
  assert.equal(hallucinated.citation, null);
  assert.equal(hallucinated.blocking, false, 'Uncited/hallucinated-anchor finding must be downgraded to non-blocking');

  assert.ok(grounded, 'Expected grounded-anchor finding in report');
  assert.ok(grounded.citation, 'Expected verified citation object');
  assert.equal(grounded.blocking, true, 'High-severity finding with verified citation must remain blocking');
});

test('Part 4: truncateToTokens, assembleDetailed XML hard cap, scene provider, PROVIDER_FLOORS, and CJK trailing usage', async t => {
  // 1) PROVIDER_FLOORS includes writingTarget, characters, scene
  assert.ok(PROVIDER_FLOORS.writingTarget > 0, 'PROVIDER_FLOORS should include writingTarget');
  assert.ok(PROVIDER_FLOORS.characters > 0, 'PROVIDER_FLOORS should include characters');
  assert.ok(PROVIDER_FLOORS.scene > 0, 'PROVIDER_FLOORS should include scene');

  // 2) truncateToTokens never exceeds maxTokens and preserves suffix when room allows
  const longCjk = '风雪夜归人，玄铁重剑寒光闪烁，古塔钟声回荡在群山之间。'.repeat(60);
  for (const cap of [5, 10, 20, 50, 120, 300]) {
    const out = truncateToTokens(longCjk, cap);
    assert.ok(estimateTokens(out) <= cap, `truncateToTokens exceeded cap ${cap}: got ${estimateTokens(out)}`);
    if (cap >= 20) {
      assert.ok(out.endsWith('（受整体预算限制已截断）'), `Expected truncation suffix for cap ${cap}, got: ${out}`);
    }
  }

  // 3) assembleDetailed stays strictly <= systemTokenBudget across budgets 100..8000 (with XML special chars)
  const { bookId, ch10, zhangSan } = await setupBook(t, '预算与场景测试<&>书');
  db.run('UPDATE books SET master_outline = ? WHERE id = ?', [
    '大纲<&>内容：张三在古塔中揭开秘密。'.repeat(40),
    bookId,
  ]);
  db.run('UPDATE chapters SET content = ? WHERE id = ?', [
    '正文<&>段落：寒风呼啸，张三推开石门。'.repeat(60),
    ch10,
  ]);

  // Without scenes: scene provider omitted cleanly
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const noSceneRes = await assembleDetailed({
    db,
    book,
    chapterId: ch10,
    systemTokenBudget: 2400,
  });
  assert.equal(noSceneRes.parts.some(p => p.name === '当前场景元信息'), false, 'Scene provider should be omitted when chapter has no scenes');

  // With scenes: scene provider included
  scenes.createScene(bookId, {
    chapter_id: ch10,
    title: '古塔密室对峙',
    pov_character_id: zhangSan.id,
    abstract_act: '张三在密室中发现暗道机关并警觉四周动静',
    story_time_order: 300,
    story_time_label: '第三年·冬夜',
  });

  const withSceneRes = await assembleDetailed({
    db,
    book,
    chapterId: ch10,
    systemTokenBudget: 2400,
  });
  assert.equal(withSceneRes.parts.some(p => p.name === '当前场景元信息'), true, 'Scene provider should be included when chapter has scenes');
  assert.ok(withSceneRes.text.includes('古塔密室对峙'));

  for (const budget of [100, 300, 600, 1200, 2400, 4000, 8000]) {
    const res = await assembleDetailed({
      db,
      book,
      chapterId: ch10,
      systemTokenBudget: budget,
    });
    const actualTokens = estimateTokens(res.text);
    assert.ok(
      actualTokens <= budget,
      `assembleDetailed exceeded systemTokenBudget=${budget}: actualTokens=${actualTokens}`
    );
  }

  // 4) estimateContextUsage uses CJK-aware estimateMessagesTokens for trailing turns after usage anchor
  const trailingTurn = {
    role: 'user',
    content: '请帮我续写张三在古塔密室中发现玄铁重剑秘密的这一段，注重环境描写和心理活动。',
  };
  const cjkMessages = [
    { role: 'user', content: '上一轮对话' },
    { role: 'assistant', content: '火折子微弱的火苗在潮湿的石壁间摇曳。' },
    trailingTurn,
  ];
  const usage = estimateContextUsage(cjkMessages, { promptTokens: 1000, completionTokens: 200 });
  assert.equal(usage.anchored, true);
  assert.equal(usage.trailingTokens, estimateMessagesTokens([trailingTurn]));
  assert.equal(usage.tokens, 1200 + estimateMessagesTokens([trailingTurn]));
});
