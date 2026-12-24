const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const relations = require('../server/domain/relations');
const epistemic = require('../server/domain/epistemic');
const disclosureGate = require('../server/domain/disclosureGate');
const { narrativeScope } = require('../server/domain/narrativeScope');
const { assembleDetailed } = require('../server/context');
const advisor = require('../server/advisor/characterAdvisor');
const bookBackup = require('../server/bookBackup');
const { createApp } = require('../server/app');

async function setupScenario(t) {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['迷雾航线']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);

  const volId = db.run(
    'INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 1)',
    [bookId, '第一卷']
  ).lastInsertRowid;
  const ch1 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, '第一章 启航', '角辰与林墨在港口会合。', 1)",
    [bookId, volId]
  ).lastInsertRowid;
  const ch2 = db.run(
    "INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, '第二章 暗流', '雾气笼罩码头。', 2)",
    [bookId, volId]
  ).lastInsertRowid;

  const charA = characters.createCharacter(bookId, {
    name: '角辰',
    role: '主角',
    intro: '商船船长，重情义。',
  }).character;
  const charB = characters.createCharacter(bookId, {
    name: '林墨',
    role: '大副',
    intro: '表面忠厚，暗中另有盘算。',
  }).character;
  const charC = characters.createCharacter(bookId, {
    name: '苏晴',
    role: '情报员',
    intro: '掌握港口暗线消息。',
  }).character;

  const relTypes = relations.listRelationTypes(bookId);
  const allyType = relTypes.find(rt => rt.type_key === 'ally') || relTypes[0];
  const enemyType = relTypes.find(rt => rt.type_key === 'enemy') || relTypes[1] || relTypes[0];

  // Public relation: A <-> B allies
  const publicRelRes = relations.recordRelationChange(bookId, {
    event: {
      title: '公开结盟',
      summary: '角辰与林墨在港口公开缔结航运同盟',
      chapter_id: ch1,
      witnesses: [
        { character_id: charA.id, witness_role: 'direct' },
        { character_id: charB.id, witness_role: 'direct' },
      ],
    },
    relation: {
      character_a_id: charA.id,
      character_b_id: charB.id,
      relation_type_id: allyType.id,
      strength: 4,
      polarity: 'positive',
      secrecy: 'public',
      note: '公开航运搭档',
    },
  });
  const publicRelId = publicRelRes.event.changes[0].subject_ref;

  // Secret relation: B <-> C secret collusion (unbeknownst to A)
  const secretRelRes = relations.recordRelationChange(bookId, {
    event: {
      title: '暗中勾结海盗',
      summary: '林墨深夜秘密出卖角辰的黄金航线给黑帆海盗',
      chapter_id: ch1,
      witnesses: [
        { character_id: charB.id, witness_role: 'direct' },
        { character_id: charC.id, witness_role: 'overheard' },
      ],
    },
    relation: {
      character_a_id: charB.id,
      character_b_id: charC.id,
      relation_type_id: enemyType.id,
      strength: 5,
      polarity: 'negative',
      secrecy: 'secret',
      note: '黑帆密约：林墨暗中出卖角辰的航线',
    },
  });
  const secretRelId = secretRelRes.event.changes[0].subject_ref;
  const secretEventId = secretRelRes.event.id;

  // False belief for A: A firmly believes B is a completely loyal partner
  const falseBelief = epistemic.upsertBelief(bookId, {
    character_id: charA.id,
    subject_kind: 'fact',
    subject_ref: 'b_loyalty',
    fact_key: 'fact:b_loyalty',
    status: 'false_belief',
    belief_claim: '林墨是最值得信赖的忠诚大副，绝不会背叛商船',
    updated_chapter_id: ch1,
  });

  // Explicit unknown secret belief for A with keywords
  const unknownSecret = epistemic.upsertBelief(bookId, {
    character_id: charA.id,
    subject_kind: 'event',
    subject_ref: String(secretEventId),
    fact_key: `event:${secretEventId}`,
    status: 'unknown',
    belief_claim: '林墨暗中出卖黄金航线给黑帆海盗',
    secret_keywords: ['黑帆密约', '出卖黄金航线', '暗中勾结海盗'],
    source_event_id: secretEventId,
    updated_chapter_id: ch1,
  });

  return {
    location,
    book,
    bookId,
    ch1,
    ch2,
    charA,
    charB,
    charC,
    publicRelId,
    secretRelId,
    secretEventId,
    falseBelief,
    unknownSecret,
  };
}

test('objective canon stays separated from subjective character_beliefs updates', async t => {
  const env = await setupScenario(t);

  const beforeRel = db.get('SELECT * FROM character_relations WHERE public_id = ?', [env.secretRelId]);
  const beforeEvent = db.get('SELECT * FROM story_events WHERE id = ?', [env.secretEventId]);

  // Updating character A's belief does not modify canonical relations or story_events
  epistemic.upsertBelief(env.bookId, {
    character_id: env.charA.id,
    subject_kind: 'relation',
    subject_ref: env.secretRelId,
    status: 'false_belief',
    belief_claim: '林墨和苏晴毫无往来',
  });

  const afterRel = db.get('SELECT * FROM character_relations WHERE public_id = ?', [env.secretRelId]);
  const afterEvent = db.get('SELECT * FROM story_events WHERE id = ?', [env.secretEventId]);
  assert.deepEqual(afterRel, beforeRel, '主观认知写入不得修改客观关系正典');
  assert.deepEqual(afterEvent, beforeEvent, '主观认知写入不得修改客观事件正典');
});

test('assembleDetailed in POV mode excludes secret relations and unwitnessed events from hub and retrieval, while injecting false_belief', async t => {
  const env = await setupScenario(t);

  // Omniscient mode (default when viewerCharacterId is omitted): backward-compatible, sees secret relation & event
  const omniscient = await assembleDetailed({
    book: env.book,
    chapterId: env.ch2,
    db,
    query: '暗中勾结海盗',
    systemTokenBudget: 999999,
  });
  assert.ok(omniscient.text.includes('黑帆密约'), '全知模式下 hub/检索应包含保密关系');
  assert.ok(omniscient.text.includes('暗中勾结海盗'), '全知模式下检索应包含未见证事件');

  // POV mode for Character A: secret relation and unwitnessed event are excluded; false_belief is injected
  const povCtx = {
    book: env.book,
    chapterId: env.ch2,
    db,
    query: '暗中勾结海盗',
    viewerCharacterId: env.charA.id,
    epistemicMode: 'pov',
    systemTokenBudget: 999999,
  };
  const pov = await assembleDetailed(povCtx);
  assert.equal(povCtx.narrativeScope.epistemicMode, 'pov');
  assert.equal(povCtx.narrativeScope.viewerCharacterId, env.charA.id);
  assert.ok(!pov.text.includes('黑帆密约'), 'POV 模式下 hub 与检索不得泄露保密关系备注');
  assert.ok(!pov.text.includes('暗中勾结海盗'), 'POV 模式下检索不得泄露未见证事件');
  assert.ok(!pov.text.includes('出卖角辰的航线'), 'POV 模式下不得泄露秘密内容');
  assert.ok(pov.text.includes('公开航运搭档'), 'POV 模式下公开关系仍应可见');
  assert.ok(
    pov.text.includes('林墨是最值得信赖的忠诚大副，绝不会背叛商船'),
    'POV 模式下应显式注入角色当前坚信的 false_belief'
  );
});

test('narrativeScope supports POV mode even when chapterId is omitted, and defaults to omniscient when viewerCharacterId is omitted', async t => {
  const env = await setupScenario(t);

  assert.equal(narrativeScope(env.bookId, null), null, '无章无视角时返回 null 保持兼容');
  const chOnly = narrativeScope(env.bookId, env.ch2);
  assert.equal(chOnly.epistemicMode, 'omniscient');
  assert.equal(chOnly.viewerCharacterId, null);

  const povNoChapter = narrativeScope(env.bookId, null, null, { viewerCharacterId: env.charA.id });
  assert.equal(povNoChapter.epistemicMode, 'pov');
  assert.equal(povNoChapter.viewerCharacterId, env.charA.id);
  assert.equal(povNoChapter.allowedIds, null);
});

test('characterAdvisor buildContext in POV mode excludes secret relations and unwitnessed events and injects false_belief', async t => {
  const env = await setupScenario(t);

  // Add a secret relation directly involving Character A & B so characterAdvisor(A) would normally load it
  const relTypes = relations.listRelationTypes(env.bookId);
  const betrayType = relTypes.find(rt => rt.type_key === 'enemy') || relTypes[0];
  const hiddenBetrayal = relations.recordRelationChange(env.bookId, {
    event: {
      title: '背刺协议',
      summary: '林墨暗中将角辰列为清除目标',
      chapter_id: env.ch1,
      witnesses: [{ character_id: env.charB.id, witness_role: 'direct' }],
    },
    relation: {
      character_a_id: env.charA.id,
      character_b_id: env.charB.id,
      relation_type_id: betrayType.id,
      strength: 5,
      polarity: 'negative',
      secrecy: 'secret',
      note: '绝密背刺计划：林墨欲在雷暴夜夺船',
    },
  });
  const hiddenRelId = hiddenBetrayal.event.changes[0].subject_ref;

  // Omniscient advisor sees the secret relation
  const omniCtx = await advisor.buildContext(env.bookId, env.charA.id, { focus: '与林墨谈判' });
  assert.equal(omniCtx.epistemicMode, 'omniscient');
  assert.ok(omniCtx.relations.some(r => r.public_id === hiddenRelId), '全知顾问应看到保密关系');

  // POV advisor excludes the secret relation and unwitnessed event, and injects false_belief
  const povCtx = await advisor.buildContext(env.bookId, env.charA.id, {
    focus: '与林墨谈判',
    epistemicMode: 'pov',
    viewerCharacterId: env.charA.id,
  });
  assert.equal(povCtx.epistemicMode, 'pov');
  assert.ok(!povCtx.relations.some(r => r.public_id === hiddenRelId), 'POV 顾问不得加载保密关系');
  assert.ok(!povCtx.events.some(e => e.id === hiddenBetrayal.event.id), 'POV 顾问不得加载未见证事件');
  assert.ok(
    povCtx.beliefs.some(b => b.status === 'false_belief' && b.belief_claim.includes('忠诚大副')),
    'POV 顾问应包含角色的 false_belief'
  );
  assert.ok(
    povCtx.evidence.some(hit => hit.anchor === `belief:${env.falseBelief.id}`),
    'POV 顾问应将 false_belief 注册为可引用锚点'
  );
});

test('post-turn disclosure gate blocks leaked unknown secrets, returns failing fact IDs, and supports rewrite + optional LLM verifier', async t => {
  const env = await setupScenario(t);

  // 1. Deterministic check blocks synthetic response leaking unknown secret
  const leakedText = '角辰冷笑一声：“我早就知道你们签了黑帆密约，林墨一直在暗中勾结海盗。”';
  const blocked = await disclosureGate.verifyDisclosure(env.bookId, env.charA.id, leakedText);
  assert.equal(blocked.passed, false);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.stage, 'deterministic');
  assert.ok(blocked.leakedFactIds.includes(`belief:${env.unknownSecret.id}`), '应返回违规的 unknown belief factId');
  assert.ok(blocked.leakedFactIds.includes(`relation:${env.secretRelId}`), '应返回违规的保密关系 factId');

  // 2. Clean response consistent with false_belief passes deterministic gate
  const cleanText = '角辰拍了拍林墨的肩膀，笑着把航线图交给他：“这趟远航全靠你这个老搭档了。”';
  const passed = await disclosureGate.verifyDisclosure(env.bookId, env.charA.id, cleanText);
  assert.equal(passed.passed, true);
  assert.equal(passed.blocked, false);
  assert.deepEqual(passed.leakedFactIds, []);

  // 3. Optional LLM semantic verifier catches paraphrased leak when deterministic passes
  let llmCalled = 0;
  const semanticBlocked = await disclosureGate.verifyDisclosure(
    env.bookId,
    env.charA.id,
    '角辰突然把林墨关进禁闭室，怀疑他早已把船队卖给了海上匪徒。',
    {
      enableLlmCheck: true,
      llmVerifier: async () => {
        llmCalled += 1;
        return JSON.stringify({
          leaked: true,
          leakedFactIds: [`belief:${env.unknownSecret.id}`],
          reason: '语义上预设了林墨出卖航线给海盗的未公开事实',
        });
      },
    }
  );
  assert.equal(llmCalled, 1);
  assert.equal(semanticBlocked.passed, false);
  assert.equal(semanticBlocked.blocked, true);
  assert.equal(semanticBlocked.stage, 'llm');
  assert.deepEqual(semanticBlocked.leakedFactIds, [`belief:${env.unknownSecret.id}`]);

  // 4. Advisor POV consultCharacter triggers rewrite retry on leak, and rejects if retry still leaks
  let attempts = 0;
  const leakingThenCleanModel = async messages => {
    attempts += 1;
    const payload = JSON.parse(messages.find(m => m.role === 'user').content);
    const anchor = payload.evidence.find(h => h.anchor.startsWith('belief:'))?.anchor || payload.evidence[0].anchor;
    if (attempts === 1) {
      return JSON.stringify({
        suggestions: [{
          type: 'A',
          title: '揭穿黑帆密约',
          conclusion: '角辰当面质问林墨为何暗中勾结海盗。',
          inference: '他已察觉背叛。',
          assumptions: [],
          impacts: [],
          anchors: [anchor],
        }],
      });
    }
    return JSON.stringify({
      suggestions: [{
        type: 'A',
        title: '委托大副统筹航线',
        conclusion: '角辰基于对林墨的信任，将补给与值班交由林墨安排。',
        inference: '视角人物当前坚信林墨是忠诚搭档。',
        assumptions: ['林墨会按计划执行'],
        impacts: ['角辰进一步放下戒备'],
        anchors: [anchor],
      }],
    });
  };
  const rewritten = await advisor.consultCharacter(
    env.bookId,
    env.charA.id,
    { focus: '谈判决策', epistemicMode: 'pov', viewerCharacterId: env.charA.id },
    leakingThenCleanModel
  );
  assert.equal(attempts, 2, '首次泄露后应触发一次定向重写');
  assert.equal(rewritten.suggestions.length, 1);
  assert.equal(rewritten.suggestions[0].title, '委托大副统筹航线');

  // Always-leaking model must be rejected with DISCLOSURE_GATE_BLOCKED and failing factIds
  const alwaysLeakingModel = async messages => {
    const payload = JSON.parse(messages.find(m => m.role === 'user').content);
    const anchor = payload.evidence[0].anchor;
    return JSON.stringify({
      suggestions: [{
        type: 'A',
        title: '质问黑帆密约',
        conclusion: '角辰直接点破林墨暗中勾结海盗的真相。',
        inference: '测试硬拦截',
        assumptions: [],
        impacts: [],
        anchors: [anchor],
      }],
    });
  };
  await assert.rejects(
    () => advisor.consultCharacter(
      env.bookId,
      env.charA.id,
      { focus: '硬拦截验证', epistemicMode: 'pov', viewerCharacterId: env.charA.id },
      alwaysLeakingModel
    ),
    err => err.code === 'DISCLOSURE_GATE_BLOCKED'
      && err.status === 422
      && Array.isArray(err.details?.leakedFactIds)
      && err.details.leakedFactIds.includes(`belief:${env.unknownSecret.id}`)
  );
});

test('reveal event records witness and transitions false_belief -> known, making secret visible in subsequent POV prompts', async t => {
  const env = await setupScenario(t);

  // Reveal the betrayal event and secret relation to Character A in chapter 2
  const revealed = epistemic.revealFactToCharacter(env.bookId, {
    character_id: env.charA.id,
    event_id: env.secretEventId,
    witness_role: 'reported',
    chapter_id: env.ch2,
    belief_claim: '苏晴告知角辰：林墨暗中勾结海盗出卖了黄金航线',
  });
  assert.equal(revealed.witness.witness_role, 'reported');
  assert.equal(revealed.belief.status, 'known');

  epistemic.upsertBelief(env.bookId, {
    character_id: env.charA.id,
    subject_kind: 'relation',
    subject_ref: env.secretRelId,
    status: 'known',
    belief_claim: '林墨与苏晴所掌握的黑帆密约属实',
    updated_chapter_id: env.ch2,
  });
  epistemic.upsertBelief(env.bookId, {
    character_id: env.charA.id,
    subject_kind: 'fact',
    subject_ref: 'b_loyalty',
    fact_key: 'fact:b_loyalty',
    status: 'known',
    belief_claim: '林墨并非忠诚大副，而是内奸',
    updated_chapter_id: env.ch2,
  });

  // Subsequent POV prompt now includes the revealed event and secret relation
  const povAfterReveal = await assembleDetailed({
    book: env.book,
    chapterId: env.ch2,
    db,
    query: '暗中勾结海盗',
    viewerCharacterId: env.charA.id,
    epistemicMode: 'pov',
    systemTokenBudget: 999999,
  });
  assert.ok(povAfterReveal.text.includes('黑帆密约'), '揭示后 POV 上下文应可见该保密关系');
  assert.ok(povAfterReveal.text.includes('暗中勾结海盗'), '揭示后 POV 检索应可见该事件');

  // Disclosure gate now allows referencing the revealed secret
  const checkAfter = await disclosureGate.verifyDisclosure(
    env.bookId,
    env.charA.id,
    '角辰沉声道：“黑帆密约的事，苏晴已经告诉我了。”'
  );
  assert.equal(checkAfter.passed, true, '揭示后提及该事实不应再被保密门禁拦截');
});

test('REST API endpoints support knowledge matrix inspection, belief override, witness CRUD, reveal, and disclosure check', async t => {
  const env = await setupScenario(t);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const request = async (method, urlPath, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  // GET knowledge matrix
  const matrixRes = await request('GET', `/api/books/${env.bookId}/epistemic/matrix`);
  assert.equal(matrixRes.status, 200);
  assert.equal(matrixRes.data.characters.length, 3);
  const secretRelFact = matrixRes.data.facts.find(f => f.fact_key === `relation:${env.secretRelId}`);
  assert.ok(secretRelFact, '知识矩阵应包含活跃保密关系');
  assert.equal(secretRelFact.states[env.charA.id].status, 'unknown');
  const secretEventFact = matrixRes.data.facts.find(f => f.fact_key === `event:${env.secretEventId}`);
  assert.ok(secretEventFact, '知识矩阵应包含关键事件');
  assert.equal(secretEventFact.states[env.charA.id].status, 'unknown');
  assert.equal(secretEventFact.states[env.charB.id].status, 'known');
  assert.equal(secretEventFact.states[env.charC.id].witness_role, 'overheard');

  // Override cell via PUT /epistemic/beliefs
  const overrideRes = await request('PUT', `/api/books/${env.bookId}/epistemic/beliefs`, {
    character_id: env.charA.id,
    subject_kind: 'relation',
    subject_ref: env.secretRelId,
    status: 'suspected',
    belief_claim: '角辰隐约怀疑林墨和苏晴私下有接触',
  });
  assert.equal(overrideRes.status, 200);
  assert.equal(overrideRes.data.belief.status, 'suspected');

  // POST /epistemic/disclosure-check
  const checkRes = await request('POST', `/api/books/${env.bookId}/epistemic/disclosure-check`, {
    viewer_character_id: env.charA.id,
    text: '角辰说：“我知道你们签了黑帆密约。”',
  });
  assert.equal(checkRes.status, 200);
  assert.equal(checkRes.data.blocked, true);
  assert.ok(checkRes.data.leakedFactIds.includes(`belief:${env.unknownSecret.id}`));
});

test('bookBackup exports and restores event_witnesses and character_beliefs', async t => {
  const env = await setupScenario(t);
  const exported = bookBackup.exportBookBackup(env.bookId);
  assert.ok(exported?.file);

  // Delete book (cascades witnesses and beliefs) and restore from backup
  db.run('DELETE FROM books WHERE id = ?', [env.bookId]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM event_witnesses').n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM character_beliefs').n, 0);

  const restored = bookBackup.restoreBookBackup(exported.file);
  assert.equal(restored.book.id, env.bookId);
  assert.ok(db.get('SELECT COUNT(*) AS n FROM event_witnesses WHERE book_id = ?', [env.bookId]).n >= 4);
  assert.ok(db.get('SELECT COUNT(*) AS n FROM character_beliefs WHERE book_id = ?', [env.bookId]).n >= 2);
});

test('all 6 character-profile tools enforce viewerCharacterId epistemic filtering even when chapterId is null', async t => {
  const env = await setupScenario(t);
  const { executeTool } = require('../server/tools/executor');
  const ledger = require('../server/domain/storyLedger');
  const threads = require('../server/domain/threads');

  // Seed an unwitnessed state change on charB (only witnessed by charB)
  const secretStateEvt = ledger.commitEvent(env.bookId, {
    title: '林墨潜往黑帆暗礁',
    summary: '林墨独自前往黑帆暗礁接头',
    chapter_id: env.ch1,
    witnesses: [{ character_id: env.charB.id, witness_role: 'direct' }],
    changes: [{
      change_kind: 'character_state',
      subject_ref: String(env.charB.id),
      field_key: 'location',
      old_value: null,
      new_value: '黑帆暗礁',
    }],
  });

  // Seed a witnessed state change on charA
  const publicStateEvt = ledger.commitEvent(env.bookId, {
    title: '角辰登船巡视',
    summary: '角辰在甲板巡视商船',
    chapter_id: env.ch1,
    witnesses: [{ character_id: env.charA.id, witness_role: 'direct' }],
    changes: [{
      change_kind: 'character_state',
      subject_ref: String(env.charA.id),
      field_key: 'location',
      old_value: null,
      new_value: '商船甲板',
    }],
  });

  // Seed two threads: one public involving A, one secret involving B & C
  const publicThread = threads.createThread(env.bookId, {
    type: 'plan',
    title: '商船补给计划',
    summary: '角辰安排港口补给清单',
    character_ids: [env.charA.id],
  });
  const secretThread = threads.createThread(env.bookId, {
    type: 'plan',
    title: '黑帆密约接头计划',
    summary: '林墨与苏晴暗中联络海盗',
    character_ids: [env.charB.id, env.charC.id],
  });
  const bookWideSecretThread = threads.createThread(env.bookId, {
    type: 'mystery',
    title: '黄金航线泄密之谜',
    summary: '有人签了黑帆密约并暗中勾结海盗',
    character_ids: [],
  });

  // Context with viewerCharacterId set and chapterId OMITTED (null)
  const povToolCtx = {
    profile: 'character',
    bookId: env.bookId,
    viewerCharacterId: env.charA.id,
  };

  // 1. search_evidence preserves viewerCharacterId when chapterId == null
  const searchOut = await executeTool(povToolCtx, 'search_evidence', { query: '暗中勾结海盗' });
  const searchJson = JSON.stringify(searchOut);
  assert.ok(!searchJson.includes('黑帆密约'), 'search_evidence must hide secret relation when chapterId is null');
  assert.ok(!searchJson.includes('暗中勾结海盗'), 'search_evidence must hide unwitnessed event when chapterId is null');

  // 2. get_character_relations filters out secret relations not known to viewer
  const relsOut = await executeTool(povToolCtx, 'get_character_relations', { character_id: env.charB.id });
  assert.ok(!relsOut.some(r => r.public_id === env.secretRelId), 'get_character_relations must exclude unknown secret relation');
  assert.ok(relsOut.some(r => r.public_id === env.publicRelId), 'get_character_relations must preserve public relation');

  // 3. get_character_context filters current_states, relation_summary, timeline_summary, thread_summary
  const ctxB = await executeTool(povToolCtx, 'get_character_context', { character_id: env.charB.id });
  assert.ok(!ctxB.current_states.some(s => s.field_key === 'location' && s.value === '黑帆暗礁'), 'get_character_context must hide state from unwitnessed event');
  assert.equal(ctxB.relation_summary.secret, 0, 'get_character_context must not leak unknown secret relation count');
  assert.equal(ctxB.timeline_summary.events, 0, 'get_character_context must not count unwitnessed events');
  assert.equal(ctxB.thread_summary.total, 0, 'get_character_context must not count hidden threads');

  const ctxA = await executeTool(povToolCtx, 'get_character_context', { character_id: env.charA.id });
  assert.ok(ctxA.current_states.some(s => s.field_key === 'location' && s.value === '商船甲板'), 'get_character_context must keep witnessed state');
  assert.equal(ctxA.timeline_summary.events, 1);

  // 4. get_character_timeline excludes unwitnessed events and reports accurate total
  const timelineB = await executeTool(povToolCtx, 'get_character_timeline', { character_id: env.charB.id });
  assert.equal(timelineB.total, 0);
  assert.equal(timelineB.items.length, 0);

  const timelineA = await executeTool(povToolCtx, 'get_character_timeline', { character_id: env.charA.id });
  assert.equal(timelineA.total, 1);
  assert.equal(timelineA.items[0].id, publicStateEvt.event.id);

  // 5. get_story_event hides unwitnessed event with 404 EVENT_NOT_FOUND, allows witnessed event
  await assert.rejects(
    () => executeTool(povToolCtx, 'get_story_event', { event_id: secretStateEvt.event.id }),
    err => err && err.code === 'EVENT_NOT_FOUND' && err.status === 404
  );
  const visibleEvt = await executeTool(povToolCtx, 'get_story_event', { event_id: publicStateEvt.event.id });
  assert.equal(visibleEvt.id, publicStateEvt.event.id);

  // 6. get_story_threads hides threads for other characters and threads mentioning gated secrets
  const threadsOut = await executeTool(povToolCtx, 'get_story_threads', {});
  assert.ok(threadsOut.some(th => th.id === publicThread.id), 'public thread involving viewer should be visible');
  assert.ok(!threadsOut.some(th => th.id === secretThread.id), 'thread involving only other characters must be hidden');
  assert.ok(!threadsOut.some(th => th.id === bookWideSecretThread.id), 'thread leaking gated secret must be hidden');
});

test('changeSchema in server/tools/registry.js accepts world_entity and propose_story_event creates valid ontology proposal', async t => {
  const env = await setupScenario(t);
  const { descriptor } = require('../server/tools/registry');
  const { executeTool } = require('../server/tools/executor');
  const worldEntities = require('../server/domain/worldEntities');

  // Verify schema explicitly includes 'world_entity'
  const proposeTool = descriptor('propose_story_event');
  const kindEnum = proposeTool.inputSchema.properties.changes.items.properties.change_kind.enum;
  assert.ok(kindEnum.includes('world_entity'), "changeSchema must include 'world_entity'");

  // Create a world entity and submit a proposal using change_kind: 'world_entity'
  const compass = worldEntities.createEntity(env.bookId, {
    entity_type: 'item',
    name: '星象罗盘',
    summary: '指引黄金航线的古董罗盘',
  });
  const ctx = { profile: 'agent', bookId: env.bookId, actor: 'agent', sessionId: 'test:ontology' };
  const args = {
    title: '角辰获得星象罗盘',
    summary: '角辰在港口旧货铺购得星象罗盘。',
    chapter_id: env.ch1,
    changes: [{
      change_kind: 'world_entity',
      subject_ref: String(compass.id),
      field_key: 'holder',
      old_value: null,
      new_value: env.charA.id,
    }],
  };
  const pendingConfirm = await executeTool(ctx, 'propose_story_event', args);
  assert.equal(pendingConfirm.status, 'confirmation_required');
  const proposal = await executeTool(ctx, 'propose_story_event', args, pendingConfirm.confirmation.id);
  assert.ok(proposal && proposal.id > 0);
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.changes.length, 1);
  assert.equal(proposal.changes[0].change_kind, 'world_entity_state');
  assert.equal(proposal.changes[0].subject_ref, String(compass.id));
});

test('POV searchEvidence leaks zero secretKeywords across FTS5, draftLexical, graphRag, semantic, and structured channels', async t => {
  const env = await setupScenario(t);
  const { searchEvidence } = require('../server/evidence/search');
  const { searchStructured } = require('../server/evidence/structured');
  const { syncBookFts } = require('../server/evidence/ftsIndex');
  const worldEntities = require('../server/domain/worldEntities');

  const secretKeyword = '刺客暗杀契约';
  epistemic.upsertBelief(env.bookId, {
    character_id: env.charA.id,
    subject_kind: 'fact',
    subject_ref: 'assassin_contract',
    fact_key: 'fact:assassin_contract',
    status: 'unknown',
    belief_claim: '林墨秘密签署了刺客暗杀契约',
    secret_keywords: [secretKeyword],
    updated_chapter_id: env.ch1,
  });

  // Put the secret keyword into a draft chapter, a locked FTS5 chapter, a character note, and a world entry
  db.run(
    'UPDATE chapters SET content = ?, locked = 0 WHERE id = ?',
    [`码头雾色深沉。\n林墨在船舱悄悄藏好了${secretKeyword}的抄本。`, env.ch1]
  );
  db.run(
    'UPDATE chapters SET content = ?, locked = 1 WHERE id = ?',
    [`夜色降临。\n黑帆使者核验了${secretKeyword}的火漆印。`, env.ch2]
  );
  syncBookFts(env.bookId);
  db.run(
    'UPDATE characters SET note = ?, background = ? WHERE id = ?',
    [`作者秘密备注：持有${secretKeyword}`, `曾参与${secretKeyword}`, env.charB.id]
  );
  db.run(
    'INSERT INTO world_entries (book_id, title, content) VALUES (?, ?, ?)',
    [env.bookId, secretKeyword, `关于${secretKeyword}的地下组织密文规则。`]
  );
  worldEntities.createEntity(env.bookId, {
    entity_type: 'item',
    name: `${secretKeyword}卷轴`,
    summary: `记录${secretKeyword}条款的羊皮卷`,
  });

  // Confirm getViewerEpistemicState exposes secretKeywords
  const viewerState = epistemic.getViewerEpistemicState(env.bookId, env.charA.id);
  assert.ok(viewerState.secretKeywords.includes(secretKeyword), 'getViewerEpistemicState must expose secretKeywords');

  // Confirm omniscient search finds the secret keyword
  const omniRes = await searchEvidence(env.bookId, secretKeyword, { chapterId: env.ch2 });
  assert.ok(omniRes.hits.length > 0, 'omniscient search should find secret keyword');

  // POV search across ALL 5 channels (including injected semantic & graph hits containing secretKeyword)
  const povScope = narrativeScope(env.bookId, env.ch2, null, {
    viewerCharacterId: env.charA.id,
    epistemicMode: 'pov',
  });
  const povRes = await searchEvidence(
    env.bookId,
    secretKeyword,
    {
      chapterId: env.ch2,
      viewerCharacterId: env.charA.id,
      epistemicMode: 'pov',
      narrativeScope: povScope,
    },
    {
      semantic: async () => [{
        source_type: 'chapter_final',
        chapter_id: env.ch2,
        chapter_title: '第二章 暗流',
        paragraph_start: 1,
        text: `语义命中：${secretKeyword}的火漆印`,
        score: 0.95,
      }],
      graph: () => [{
        anchor: `ch:${env.ch2}:p1:graph`,
        sourceType: 'chapter_final',
        sourceId: String(env.ch2),
        title: '图谱扩展命中',
        quote: `图谱段落提及${secretKeyword}`,
        context: `上下文包含${secretKeyword}`,
        relevance: 0.9,
        location: { chapterId: env.ch2, paragraphIndex: 1 },
      }],
    }
  );
  assert.equal(povRes.hits.length, 0, `POV searchEvidence must return 0 hits for secretKeyword, got: ${JSON.stringify(povRes.hits)}`);

  // Direct searchStructured call in POV mode also returns 0 secret leaks
  const directStructured = searchStructured(env.bookId, secretKeyword, { narrativeScope: povScope });
  assert.equal(directStructured.length, 0, 'direct searchStructured must filter secretKeywords in POV mode');
});

test('POV context providers redact/omit global secrets, secret character notes, and unwitnessed state', async t => {
  const env = await setupScenario(t);
  const threads = require('../server/domain/threads');
  const secretToken = '幽灵密令';

  epistemic.upsertBelief(env.bookId, {
    character_id: env.charA.id,
    subject_kind: 'fact',
    subject_ref: 'ghost_order',
    fact_key: 'fact:ghost_order',
    status: 'unknown',
    belief_claim: '林墨接到了幽灵密令',
    secret_keywords: [secretToken],
    updated_chapter_id: env.ch1,
  });

  // Seed omniscient secrets across all 7 context providers
  db.run('UPDATE books SET master_outline = ? WHERE id = ?', [`总纲剧透：林墨将在结局执行${secretToken}。`, env.bookId]);
  db.run('UPDATE volumes SET outline = ? WHERE book_id = ?', [`本卷大纲：揭露${secretToken}。`, env.bookId]);
  db.run('UPDATE chapters SET beat = ?, summary = ?, content = ? WHERE id = ?', [
    `正常节拍：角辰巡视甲板。\n隐藏节拍：林墨密谋${secretToken}。`,
    `港口启航。\n林墨暗藏${secretToken}。`,
    `角辰站在甲板上吹海风。\n林墨在舱底翻看${secretToken}。`,
    env.ch1,
  ]);
  db.run('UPDATE characters SET note = ?, background = ? WHERE id = ?', [
    '大副私密备注：绝密卧底身份',
    `背景含${secretToken}`,
    env.charB.id,
  ]);
  db.run(
    "INSERT INTO story_state (book_id, kind, content, updated_at) VALUES (?, 'foreshadowing', ?, ?)",
    [env.bookId, `作者伏笔草稿：${secretToken}将在第三章引爆`, new Date().toISOString()]
  );
  db.run(
    "INSERT INTO story_state (book_id, kind, content, updated_at) VALUES (?, 'book_summary', ?, ?)",
    [env.bookId, `全书摘要：围绕${secretToken}的阴谋`, new Date().toISOString()]
  );
  db.run(
    'INSERT INTO world_entries (book_id, title, content) VALUES (?, ?, ?)',
    [env.bookId, '港口律法', '商船进出港须登记货单。']
  );
  db.run(
    'INSERT INTO world_entries (book_id, title, content) VALUES (?, ?, ?)',
    [env.bookId, `${secretToken}条例`, `持有${secretToken}者可调动海盗。`]
  );
  threads.createThread(env.bookId, {
    type: 'plan',
    title: '商船补给线',
    summary: '角辰采购淡水和干粮',
    character_ids: [env.charA.id],
  });
  threads.createThread(env.bookId, {
    type: 'plan',
    title: `${secretToken}接头`,
    summary: '林墨与苏晴秘密接头',
    character_ids: [env.charB.id, env.charC.id],
  });

  const pov = await assembleDetailed({
    book: db.get('SELECT * FROM books WHERE id = ?', [env.bookId]),
    chapterId: env.ch2,
    db,
    query: '港口巡视',
    viewerCharacterId: env.charA.id,
    epistemicMode: 'pov',
    systemTokenBudget: 999999,
  });

  assert.ok(!pov.text.includes(secretToken), 'POV context must not leak secretKeyword from any provider');
  assert.ok(!pov.text.includes('总纲剧透'), 'POV outline provider must omit master_outline');
  assert.ok(!pov.text.includes('本卷大纲'), 'POV outline provider must omit volume outline');
  assert.ok(!pov.text.includes('大副私密备注'), 'POV characters provider must omit non-viewer notes');
  assert.ok(!pov.text.includes('作者伏笔草稿'), 'POV storyState provider must omit omniscient draft');
  assert.ok(!pov.text.includes('全书摘要'), 'POV memory provider must omit omniscient book_summary');
  assert.ok(pov.text.includes('港口律法'), 'POV worldview provider must retain non-secret entries');
  assert.ok(pov.text.includes('商船补给线'), 'POV threads provider must retain viewer-visible threads');
});

test('temporal character_beliefs versioning preserves historical snapshots for flashback POV queries', async t => {
  const env = await setupScenario(t);

  // In ch1 (story_time_order=10), charA has false_belief and unknown secret (seeded in setupScenario)
  // Now in ch2 (story_time_order=20), charA learns the truth via revealFactToCharacter + upsertBelief
  epistemic.revealFactToCharacter(env.bookId, {
    character_id: env.charA.id,
    event_id: env.secretEventId,
    witness_role: 'reported',
    chapter_id: env.ch2,
    belief_claim: '第二章揭晓：林墨出卖了黄金航线',
  });
  const ch2Loyalty = epistemic.upsertBelief(env.bookId, {
    character_id: env.charA.id,
    subject_kind: 'fact',
    subject_ref: 'b_loyalty',
    fact_key: 'fact:b_loyalty',
    status: 'known',
    belief_claim: '第二章真相：林墨其实是叛徒',
    effective_chapter_id: env.ch2,
    story_time_order: 20,
  });
  assert.equal(ch2Loyalty.version, 2, 'updating belief in a later chapter should append version 2');

  // Verify both versions exist in DB
  const versions = db.all(
    "SELECT * FROM character_beliefs WHERE book_id = ? AND character_id = ? AND fact_key = 'fact:b_loyalty' ORDER BY version",
    [env.bookId, env.charA.id]
  );
  assert.equal(versions.length, 2, 'earlier belief snapshot must be preserved');
  assert.equal(versions[0].status, 'false_belief');
  assert.equal(versions[1].status, 'known');

  // Flashback POV query at ch1 resolves historical false_belief & unknown secret
  const flashbackScope = narrativeScope(env.bookId, env.ch1, null, {
    viewerCharacterId: env.charA.id,
    epistemicMode: 'pov',
  });
  const ch1Loyalty = flashbackScope.epistemic.allBeliefs.find(b => b.fact_key === 'fact:b_loyalty');
  assert.equal(ch1Loyalty.status, 'false_belief', 'flashback at ch1 must resolve false_belief');
  assert.ok(ch1Loyalty.belief_claim.includes('忠诚大副'));
  assert.ok(flashbackScope.epistemic.secretKeywords.includes('黑帆密约'), 'flashback at ch1 must still gate secret_keywords');
  assert.equal(epistemic.isEventVisibleToViewer(env.secretEventId, flashbackScope.epistemic), false, 'flashback at ch1 must hide secret event');

  // Present POV query at ch2 resolves updated known belief
  const presentScope = narrativeScope(env.bookId, env.ch2, null, {
    viewerCharacterId: env.charA.id,
    epistemicMode: 'pov',
  });
  const ch2Resolved = presentScope.epistemic.allBeliefs.find(b => b.fact_key === 'fact:b_loyalty');
  assert.equal(ch2Resolved.status, 'known', 'query at ch2 must resolve updated known belief');
  assert.ok(ch2Resolved.belief_claim.includes('叛徒'));
  assert.equal(epistemic.isEventVisibleToViewer(env.secretEventId, presentScope.epistemic), true, 'query at ch2 must see revealed event');
});

test('disclosureGate includes future-chapter unwitnessed events, exceeds LIMIT 100, and survives malformed LLM JSON', async t => {
  const env = await setupScenario(t);
  const ledger = require('../server/domain/storyLedger');

  // Commit a future-chapter unwitnessed event in ch2
  const futureEvt = ledger.commitEvent(env.bookId, {
    title: '未来密室政变',
    summary: '第二章才会发生的夺权密谋',
    chapter_id: env.ch2,
    witnesses: [{ character_id: env.charB.id, witness_role: 'direct' }],
    changes: [{
      change_kind: 'plot_event',
      subject_ref: String(env.bookId),
      field_key: 'plot',
      old_value: null,
      new_value: '未来密室政变',
    }],
  });

  // Also insert 105 older unwitnessed events to confirm LIMIT 100 truncation is removed
  const oldTarget = ledger.commitEvent(env.bookId, {
    title: '远古沉船密码',
    summary: '一百多条事件之前的隐秘线索',
    chapter_id: env.ch1,
    witnesses: [{ character_id: env.charB.id, witness_role: 'direct' }],
    changes: [{
      change_kind: 'plot_event',
      subject_ref: String(env.bookId),
      field_key: 'plot',
      old_value: null,
      new_value: '远古沉船密码',
    }],
  });
  const now = new Date().toISOString();
  for (let i = 0; i < 105; i += 1) {
    db.run(
      `INSERT INTO story_events (book_id, title, summary, chapter_id, narrative_sequence, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [env.bookId, `常规事件${i}`, `摘要${i}`, env.ch1, i + 10, now]
    );
  }

  // Querying disclosureGate at ch1 must STILL gate the future ch2 event AND the >100-old event
  const ch1Scope = narrativeScope(env.bookId, env.ch1, null, {
    viewerCharacterId: env.charA.id,
    epistemicMode: 'pov',
  });
  const futureCheck = await disclosureGate.verifyDisclosure(
    env.bookId,
    env.charA.id,
    '角辰突然提到未来密室政变。',
    { allowedIdSet: ch1Scope.allowedIdSet }
  );
  assert.equal(futureCheck.blocked, true, 'future-chapter unwitnessed event must be gated');
  assert.ok(futureCheck.leakedFactIds.includes(`event:${futureEvt.event.id}`));

  const oldCheck = await disclosureGate.verifyDisclosure(
    env.bookId,
    env.charA.id,
    '角辰脱口说出远古沉船密码。',
    { allowedIdSet: ch1Scope.allowedIdSet }
  );
  assert.equal(oldCheck.blocked, true, 'unwitnessed event beyond 100 rows must not be truncated');
  assert.ok(oldCheck.leakedFactIds.includes(`event:${oldTarget.event.id}`));

  // Malformed LLM JSON must return safe fallback without throwing
  const malformedCheck = await disclosureGate.verifyDisclosure(
    env.bookId,
    env.charA.id,
    '角辰平静地望着海面。',
    {
      enableLlmCheck: true,
      llmVerifier: async () => 'NOT VALID JSON {{{ broken',
    }
  );
  assert.equal(malformedCheck.passed, true);
  assert.equal(malformedCheck.blocked, false);
  assert.equal(malformedCheck.parseError, true);
});

test('proposals.acceptProposal forwards witnesses and persists event_witnesses in the same transaction', async t => {
  const env = await setupScenario(t);
  const proposals = require('../server/domain/proposals');

  const created = proposals.createProposal(env.bookId, {
    title: '港口灯塔交接',
    summary: '角辰在灯塔下接收补给清单',
    chapter_id: env.ch2,
    source_type: 'manual',
    witnesses: [
      { character_id: env.charA.id, witness_role: 'direct', note: '亲临现场' },
    ],
    changes: [{
      change_kind: 'character_state',
      subject_ref: String(env.charA.id),
      field_key: 'location',
      old_value: null,
      new_value: '港口灯塔',
    }],
  });
  assert.equal(created.witnesses.length, 1);

  const accepted = proposals.acceptProposal(env.bookId, created.id, { actor: 'author' });
  const eventId = accepted.event_id;
  assert.ok(eventId > 0);

  const witnessRows = epistemic.listWitnesses(env.bookId, { event_id: eventId });
  assert.equal(witnessRows.length, 1, 'event_witnesses row must be recorded in same transaction');
  assert.equal(witnessRows[0].character_id, env.charA.id);
  assert.equal(witnessRows[0].witness_role, 'direct');

  // Witnessing character sees the event in POV mode; non-witnessing character does not
  const stateA = epistemic.getViewerEpistemicState(env.bookId, env.charA.id);
  const stateB = epistemic.getViewerEpistemicState(env.bookId, env.charB.id);
  assert.equal(epistemic.isEventVisibleToViewer(eventId, stateA), true);
  assert.equal(epistemic.isEventVisibleToViewer(eventId, stateB), false);
});

