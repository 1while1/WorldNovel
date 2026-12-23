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
