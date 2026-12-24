const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const { listen, json } = require('./helpers/http');
const ledger = require('../server/domain/storyLedger');
const scenes = require('../server/domain/scenes');
const branches = require('../server/domain/branches');
const epistemic = require('../server/domain/epistemic');
const { executeTool } = require('../server/tools/executor');
const { buildTools } = require('../server/agent/tools');
const actionStore = require('../server/actionStore');
const { resetFtsCache } = require('../server/evidence/ftsIndex');
const { resetGraphCache } = require('../server/evidence/graphRag');

function scriptedUpstream(stepsRef) {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  const seen = [];
  let i = 0;
  app.post('/chat/completions', (req, res) => {
    seen.push({ index: i, body: req.body });
    const step = stepsRef[i];
    i += 1;
    if (!step) return res.status(500).json({ error: `script exhausted at ${i - 1}` });
    step(req, res);
  });
  return { app, seen, count: () => i };
}

function sendSse(res, frames) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  for (const frame of frames) {
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function textSseFrames(text) {
  return [
    { choices: [{ delta: { role: 'assistant', content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10 } },
  ];
}

function toolCallSseFrames(id, name, args) {
  return [
    {
      choices: [{
        delta: {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          }],
        },
      }],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ];
}

function extractPromptText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return messages.map(m => {
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) return m.content.map(p => p?.text || '').join('\n');
    return '';
  }).join('\n');
}

async function setupWorld(t) {
  const prevAllowPrivate = process.env.NOVEL_ALLOW_PRIVATE_BASE_URL;
  process.env.NOVEL_ALLOW_PRIVATE_BASE_URL = '1';
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  actionStore.clear();
  resetFtsCache();
  resetGraphCache();

  const steps = [];
  const upstream = scriptedUpstream(steps);
  const fake = await listen(upstream.app);
  let http = null;
  t.after(async () => {
    if (http?.server.closeAllConnections) http.server.closeAllConnections();
    if (fake.server.closeAllConnections) fake.server.closeAllConnections();
    if (http) await http.close();
    await fake.close();
    resetFtsCache();
    resetGraphCache();
    cleanup(location);
    if (prevAllowPrivate === undefined) delete process.env.NOVEL_ALLOW_PRIVATE_BASE_URL;
    else process.env.NOVEL_ALLOW_PRIVATE_BASE_URL = prevAllowPrivate;
  });

  db.run(
    "INSERT INTO settings (key, value) VALUES ('base_url', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [fake.baseUrl]
  );
  db.run(
    "INSERT INTO settings (key, value) VALUES ('api_key', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ['test-key']
  );
  db.run(
    "INSERT INTO settings (key, value) VALUES ('model', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ['test-scope-model']
  );

  const bookId = db.run(
    'INSERT INTO books (title, master_outline) VALUES (?, ?)',
    ['叙事视角路由测试书', '全书总纲：围绕青铜古钟展开。']
  ).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));

  const otherBookId = db.run('INSERT INTO books (title) VALUES (?)', ['外部对比书']).lastInsertRowid;
  db.transaction(() => seedBook(db, otherBookId));

  const vol1 = db.run(
    'INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 1)',
    [bookId, '第一卷']
  ).lastInsertRowid;
  const otherVol = db.run(
    'INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 1)',
    [otherBookId, '他书卷']
  ).lastInsertRowid;

  const ch1 = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, summary, beat, sort_order) VALUES (?, ?, ?, ?, ?, ?, 1)',
    [bookId, vol1, '第一章·雪夜立誓', '林青在雪夜山门拾得青铜铃。', '林青拾得青铜铃。', '开篇立誓']
  ).lastInsertRowid;
  const ch2 = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, summary, beat, sort_order) VALUES (?, ?, ?, ?, ?, ?, 2)',
    [bookId, vol1, '第二章·密室密谋', '沈默在密室中藏下幽冥密诏，并发出火攻指令。', '沈默暗藏幽冥密诏。', '密室风波']
  ).lastInsertRowid;
  const ch3 = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, summary, beat, sort_order) VALUES (?, ?, ?, ?, ?, ?, 3)',
    [bookId, vol1, '第三章·回溯往昔', '林青站在渡口回想五年前的雪夜。', '林青回想往昔。', '回忆旧事']
  ).lastInsertRowid;
  const otherCh = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, 1)',
    [otherBookId, otherVol, '他书第一章', '他书内容']
  ).lastInsertRowid;

  const charA = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [bookId, '林青', '主角']).lastInsertRowid;
  const charB = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [bookId, '沈默', '反派']).lastInsertRowid;
  const otherChar = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [otherBookId, '他书人', '配角']).lastInsertRowid;

  // Scenes: ch1 (t=3), ch2 (t=20), ch3 flashback (t=5, pov=charA), ch3 present (t=30, pov=charA)
  const sc1 = scenes.createScene(bookId, {
    chapter_id: ch1,
    title: '山门拾铃',
    story_time_order: 3,
    pov_character_id: charA,
  });
  const sc2 = scenes.createScene(bookId, {
    chapter_id: ch2,
    title: '密室藏诏',
    story_time_order: 20,
    pov_character_id: charB,
  });
  const scFlashback = scenes.createScene(bookId, {
    chapter_id: ch3,
    title: '五年前雪夜',
    story_time_order: 5,
    story_time_label: '五年前冬',
    pov_character_id: charA,
  });
  const scPresent = scenes.createScene(bookId, {
    chapter_id: ch3,
    title: '渡口现状',
    story_time_order: 30,
    story_time_label: '当下',
    pov_character_id: charA,
  });
  const otherScene = scenes.createScene(otherBookId, {
    chapter_id: otherCh,
    title: '他书场景',
    story_time_order: 1,
  });

  // Canonical public event in ch1 (t=3, witnessed by charA and charB)
  const evPublic = ledger.commitEvent(bookId, {
    chapter_id: ch1,
    scene_id: sc1.id,
    story_time_order: 3,
    title: '雪夜拾得青铜铃',
    summary: '林青在山门外拾得青铜铃。',
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '山门外' },
    ],
  }).event;
  epistemic.recordWitness(bookId, { event_id: evPublic.id, character_id: charA, witness_role: 'direct', chapter_id: ch1 });
  epistemic.recordWitness(bookId, { event_id: evPublic.id, character_id: charB, witness_role: 'direct', chapter_id: ch1 });

  // Canonical secret event in ch2 (t=20, witnessed ONLY by charB)
  const evSecret = ledger.commitEvent(bookId, {
    chapter_id: ch2,
    scene_id: sc2.id,
    story_time_order: 20,
    title: '沈默私藏幽冥密诏',
    summary: '沈默在密室藏匿幽冥密诏并计划夜袭。',
    changes: [
      { change_kind: 'character_state', subject_ref: String(charB), field_key: 'location', new_value: '幽冥密室' },
    ],
  }).event;
  epistemic.recordWitness(bookId, { event_id: evSecret.id, character_id: charB, witness_role: 'direct', chapter_id: ch2 });
  epistemic.upsertBelief(bookId, {
    character_id: charB,
    fact_key: 'secret_edict',
    fact_summary: '幽冥密诏',
    status: 'known',
    belief_claim: '幽冥密诏藏在北厢暗格',
  });
  epistemic.upsertBelief(bookId, {
    character_id: charA,
    fact_key: 'secret_edict',
    fact_summary: '幽冥密诏',
    status: 'unknown',
    secret_keywords: ['幽冥密诏'],
  });

  // Branch forked at ch1: tombstones evSecret and adds a branch-only event visible to charA
  const branch = branches.createBranch(bookId, {
    name: '和谈支线',
    fork_chapter_id: ch1,
  });
  branches.tombstoneCanonicalEvent(bookId, branch.id, evSecret.id, '支线中密室事件未发生');
  const evBranch = branches.commitBranchEvent(bookId, branch.id, {
    chapter_id: ch2,
    story_time_order: 20,
    title: '北境和谈签盟',
    summary: '林青与沈默在北境驿站签下和谈盟约。',
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '北境驿站' },
    ],
  }).event;
  epistemic.recordWitness(bookId, { event_id: evBranch.id, character_id: charA, witness_role: 'direct', chapter_id: ch2 });

  const otherBranch = branches.createBranch(otherBookId, { name: '他书分支' });

  const agentConversationId = crypto.randomUUID();
  db.run(
    `INSERT INTO conversations (id, kind, scope, book_id, title, status, context_policy_json)
     VALUES (?, 'agent', 'book', ?, '叙事视角Agent会话', 'active', '{}')`,
    [agentConversationId, bookId]
  );

  http = await listen(createApp());

  return {
    http,
    steps,
    upstream,
    bookId,
    otherBookId,
    agentConversationId,
    ch1,
    ch2,
    ch3,
    charA,
    charB,
    otherChar,
    sc1,
    sc2,
    scFlashback,
    scPresent,
    otherScene,
    branch,
    otherBranch,
    evPublic,
    evSecret,
    evBranch,
  };
}

test('route scope validation rejects invalid types, cross-book references, and scene/chapter mismatch with HTTP 400', async t => {
  const w = await setupWorld(t);

  // 1. context-breakdown invalid types & cross-book refs
  const r1 = await json(w.http.baseUrl, 'GET', `/api/books/${w.bookId}/context-breakdown?chapterId=${w.ch3}&branchId=${w.otherBranch.id}`);
  assert.equal(r1.status, 400);
  assert.equal(r1.body.error?.code, 'VALIDATION_ERROR');

  const r2 = await json(w.http.baseUrl, 'GET', `/api/books/${w.bookId}/context-breakdown?chapterId=${w.ch3}&sceneId=${w.sc1.id}`);
  assert.equal(r2.status, 400);
  assert.equal(r2.body.error?.code, 'VALIDATION_ERROR');

  const r3 = await json(w.http.baseUrl, 'GET', `/api/books/${w.bookId}/context-breakdown?epistemicMode=bad_mode`);
  assert.equal(r3.status, 400);
  assert.equal(r3.body.error?.code, 'VALIDATION_ERROR');

  // 2. POST /chat rejects cross-book viewerCharacterId
  const r4 = await json(w.http.baseUrl, 'POST', `/api/books/${w.bookId}/chat`, {
    content: '测试', chapterId: w.ch3, viewerCharacterId: w.otherChar,
  });
  assert.equal(r4.status, 400);
  assert.equal(r4.body.error?.code, 'VALIDATION_ERROR');

  // 3. POST /chat/stream rejects invalid scope BEFORE starting SSE (returns 400 JSON)
  const streamRes = await fetch(`${w.http.baseUrl}/api/books/${w.bookId}/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '测试', chapterId: w.ch3, sceneId: w.otherScene.id }),
  });
  assert.equal(streamRes.status, 400);
  assert.match(streamRes.headers.get('content-type') || '', /application\/json/);
  const streamErr = await streamRes.json();
  assert.equal(streamErr.error?.code, 'VALIDATION_ERROR');

  // 4. POST /consult rejects invalid storyTimeOrder
  const r5 = await json(w.http.baseUrl, 'POST', `/api/books/${w.bookId}/consult`, {
    question: '接下来怎么写？', chapterId: w.ch3, storyTimeOrder: 'not-a-number',
  });
  assert.equal(r5.status, 400);
  assert.equal(r5.body.error?.code, 'VALIDATION_ERROR');

  // 5. POST /api/agent/chat rejects cross-book branchId inside nested scope object
  const r6 = await json(w.http.baseUrl, 'POST', '/api/agent/chat', {
    book_id: w.bookId,
    conversation_id: w.agentConversationId,
    content: '检查当前时间线',
    scope: { chapterId: w.ch3, branchId: w.otherBranch.id },
  });
  assert.equal(r6.status, 400);
  assert.equal(r6.body.error?.code, 'VALIDATION_ERROR');
  assert.equal(w.upstream.count(), 0, 'invalid scope requests must fail before calling upstream LLM');
});

test('context-breakdown, /chat, /chat/stream, and /consult enforce POV isolation, branch overlay, and backward compatibility', async t => {
  const w = await setupWorld(t);

  // Baseline omniscient canonical context-breakdown
  const omni = await json(w.http.baseUrl, 'GET', `/api/books/${w.bookId}/context-breakdown?chapterId=${w.ch3}`);
  assert.equal(omni.status, 200);
  assert.equal(omni.body.narrativeScope?.chapterId, w.ch3);
  assert.equal(omni.body.narrativeScope?.branchId, null);
  assert.equal(omni.body.narrativeScope?.epistemicMode, 'omniscient');
  assert.ok(Array.isArray(omni.body.system?.parts));

  // POV + branch context-breakdown (via snake_case query params)
  const povBranch = await json(
    w.http.baseUrl,
    'GET',
    `/api/books/${w.bookId}/context-breakdown?chapterId=${w.ch3}&branch_id=${w.branch.id}&pov_character_id=${w.charA}&epistemic_mode=pov`
  );
  assert.equal(povBranch.status, 200);
  assert.equal(povBranch.body.narrativeScope?.branchId, w.branch.id);
  assert.equal(povBranch.body.narrativeScope?.viewerCharacterId, w.charA);
  assert.equal(povBranch.body.narrativeScope?.epistemicMode, 'pov');
  assert.equal(JSON.stringify(povBranch.body.system?.parts || []).includes('幽冥密诏'), false, 'POV context-breakdown must have 0% secret leakage');

  // POST /chat with POV + branch AND a tool call (get_character_timeline) executed inside settleToolCalls
  w.steps.push(
    (_req, res) => {
      res.json({
        choices: [{
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: 'call-tl-1',
              type: 'function',
              function: {
                name: 'get_character_timeline',
                arguments: JSON.stringify({ character_id: w.charA }),
              },
            }],
          },
          finish_reason: 'tool_calls',
        }],
      });
    },
    (_req, res) => {
      res.json({
        choices: [{
          message: { role: 'assistant', content: '林青只记得雪夜拾铃与北境和谈。' },
          finish_reason: 'stop',
        }],
      });
    }
  );

  const chatRes = await json(w.http.baseUrl, 'POST', `/api/books/${w.bookId}/chat`, {
    content: '帮我续写第三章渡口对话',
    chapterId: w.ch3,
    branchId: w.branch.id,
    sceneId: w.scPresent.id,
    epistemicMode: 'pov',
    povCharacterId: w.charA,
  });
  assert.equal(chatRes.status, 200);
  assert.equal(w.upstream.count(), 2);

  const firstPrompt = extractPromptText(w.upstream.seen[0].body);
  assert.equal(firstPrompt.includes('幽冥密诏'), false, '/chat system prompt must not leak POV secret');
  assert.ok(firstPrompt.includes('北境和谈签盟'), '/chat system prompt must include branch event');

  // Verify tool result fed back to LLM in turn 2 also respected branch + POV
  const secondTurnMessages = w.upstream.seen[1].body.messages || [];
  const toolMsg = secondTurnMessages.find(m => m.role === 'tool');
  assert.ok(toolMsg, 'second LLM turn must include tool result message');
  assert.equal(String(toolMsg.content).includes('幽冥密诏'), false, 'tool result must not leak secret');
  assert.ok(String(toolMsg.content).includes('北境和谈签盟'), 'tool result must include branch event');

  // POST /chat/stream with flashback sceneId (story_time_order = 5, pov = charA inherited from scene)
  w.steps.push((_req, res) => sendSse(res, textSseFrames('五年前的雪夜还很平静。')));
  const streamRes = await fetch(`${w.http.baseUrl}/api/books/${w.bookId}/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: '写一段五年前雪夜的回忆',
      chapterId: w.ch3,
      scene_id: w.scFlashback.id,
      epistemic_mode: 'pov',
    }),
  });
  assert.equal(streamRes.status, 200);
  const sseBody = await streamRes.text();
  assert.ok(sseBody.includes('五年前的雪夜还很平静'));
  const streamPrompt = extractPromptText(w.upstream.seen[2].body);
  assert.equal(streamPrompt.includes('幽冥密诏'), false, '/chat/stream flashback POV must not leak ch2 secret');
  assert.ok(streamPrompt.includes('五年前雪夜'), '/chat/stream prompt must include active flashback scene');

  // POST /consult with POV + branch
  w.steps.push((_req, res) => {
    res.json({
      choices: [{
        message: { role: 'assistant', content: '建议围绕北境和谈展开。' },
        finish_reason: 'stop',
      }],
    });
  });
  const consultRes = await json(w.http.baseUrl, 'POST', `/api/books/${w.bookId}/consult`, {
    question: '林青现在知道哪些线索？',
    chapterId: w.ch3,
    branchId: w.branch.id,
    viewerCharacterId: w.charA,
    epistemicMode: 'pov',
  });
  assert.equal(consultRes.status, 200);
  const consultPrompt = extractPromptText(w.upstream.seen[3].body);
  assert.equal(consultPrompt.includes('幽冥密诏'), false, '/consult prompt must not leak POV secret');
  assert.ok(consultPrompt.includes('北境和谈签盟'), '/consult prompt must include branch event');
});

test('tool registry and bookTools enforce branch isolation, flashback storyTimeOrder, and POV secret filtering', async t => {
  const w = await setupWorld(t);

  // 1. Canonical omniscient timeline for charB sees evSecret; POV for charA does not
  const povTimeline = await executeTool({
    bookId: w.bookId,
    chapterId: w.ch3,
    epistemicMode: 'pov',
    povCharacterId: w.charA,
  }, 'get_character_timeline', { character_id: w.charB });
  assert.ok(Array.isArray(povTimeline.items));
  assert.equal(
    povTimeline.items.some(e => e.id === w.evSecret.id),
    false,
    'POV get_character_timeline must hide unwitnessed secret event'
  );

  // 2. Branch timeline for charA includes evBranch and excludes tombstoned evSecret
  const branchTimeline = await executeTool({
    bookId: w.bookId,
    chapterId: w.ch3,
    branchId: w.branch.id,
  }, 'get_character_timeline', { character_id: w.charA });
  assert.ok(Array.isArray(branchTimeline.items));
  assert.ok(
    branchTimeline.items.some(e => e.id === w.evBranch.id),
    'branch get_character_timeline must include branch event'
  );

  // 3. Canonical (no branchId) get_story_event rejects branch-only event
  await assert.rejects(
    () => executeTool({ bookId: w.bookId, chapterId: w.ch3 }, 'get_story_event', { event_id: w.evBranch.id }),
    err => err.code === 'EVENT_NOT_FOUND'
  );

  // 4. Branch get_story_event rejects tombstoned canonical event
  await assert.rejects(
    () => executeTool({ bookId: w.bookId, chapterId: w.ch3, branchId: w.branch.id }, 'get_story_event', { event_id: w.evSecret.id }),
    err => err.code === 'EVENT_NOT_FOUND'
  );

  // 5. Flashback scene (story_time_order = 5) hides ch2 event (story_time_order = 20) even in omniscient mode
  await assert.rejects(
    () => executeTool({ bookId: w.bookId, chapterId: w.ch3, sceneId: w.scFlashback.id }, 'get_story_event', { event_id: w.evSecret.id }),
    err => err.code === 'EVENT_NOT_FOUND'
  );

  // 6. grep_chapters filters out POV secret keywords
  const grepPov = await executeTool({
    bookId: w.bookId,
    chapterId: w.ch3,
    epistemicMode: 'pov',
    viewerCharacterId: w.charA,
  }, 'grep_chapters', { keyword: '幽冥密诏' });
  assert.equal(JSON.stringify(grepPov).includes('密室中藏下幽冥密诏'), false);

  // 7. buildTools forwards branchId/sceneId/povCharacterId/epistemicMode to AI SDK tools
  const aiTools = await buildTools({
    bookId: w.bookId,
    chapterId: w.ch3,
    branchId: w.branch.id,
    povCharacterId: w.charA,
    epistemicMode: 'pov',
    mode: 'discuss',
  });
  const aiTimeline = await aiTools.get_character_timeline.execute({ character_id: w.charA });
  assert.equal(aiTimeline.ok, true);
  assert.ok(aiTimeline.data.items.some(e => e.id === w.evBranch.id));
  assert.equal(aiTimeline.data.items.some(e => e.id === w.evSecret.id), false);
});

test('POST /api/agent/chat accepts nested scope and persists scope across /api/agent/actions/:id/resume', async t => {
  const w = await setupWorld(t);

  // Turn 1: Agent calls a write tool (set_chapter_meta) -> triggers confirmation card
  w.steps.push(
    (_req, res) => sendSse(res, toolCallSseFrames('call-meta-1', 'set_chapter_meta', {
      book_id: w.bookId,
      chapterId: w.ch3,
      beat: '更新后的回忆节拍',
    })),
    // Turn 2 (after confirm + resume): Agent finishes with text
    (_req, res) => sendSse(res, textSseFrames('已完成章节节拍更新。'))
  );

  const agentRes = await fetch(`${w.http.baseUrl}/api/agent/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      book_id: w.bookId,
      conversation_id: w.agentConversationId,
      mode: 'execute',
      content: '把第三章的节拍改成更新后的回忆节拍',
      scope: {
        chapter_id: w.ch3,
        branch_id: w.branch.id,
        scene_id: w.scPresent.id,
        pov_character_id: w.charA,
        epistemic_mode: 'pov',
      },
    }),
  });
  assert.equal(agentRes.status, 200);
  const agentSse = await agentRes.text();

  // Extract confirmationId from SSE confirm event
  const confirmMatch = agentSse.match(/"confirmation_id":"([^"]+)"/) || agentSse.match(/"confirmationId":"([^"]+)"/);
  assert.ok(confirmMatch, `expected confirmationId in Agent SSE output, got: ${agentSse.slice(0, 500)}`);
  const confirmationId = confirmMatch[1];

  // Verify initial Agent turn prompt enforced POV + branch isolation
  assert.equal(w.upstream.count(), 1);
  const turn1Prompt = extractPromptText(w.upstream.seen[0].body);
  assert.equal(turn1Prompt.includes('幽冥密诏'), false, 'Agent turn 1 prompt must not leak POV secret');
  assert.ok(turn1Prompt.includes('北境和谈签盟'), 'Agent turn 1 prompt must include branch event');

  // Approve the pending confirmation action
  const approveRes = await json(w.http.baseUrl, 'POST', `/api/agent/actions/${confirmationId}/confirm`, {
    approve: true,
  });
  assert.equal(approveRes.status, 200);

  // Resume WITHOUT passing any scope fields — server must restore persisted scope from runId
  const resumeRes = await fetch(`${w.http.baseUrl}/api/agent/actions/${confirmationId}/resume`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(resumeRes.status, 200);
  const resumeSse = await resumeRes.text();
  assert.ok(resumeSse.includes('已完成章节节拍更新'));

  assert.equal(w.upstream.count(), 2);
  const turn2Prompt = extractPromptText(w.upstream.seen[1].body);
  assert.equal(turn2Prompt.includes('幽冥密诏'), false, 'Resumed Agent turn must preserve POV isolation (0% secret leakage)');
  assert.ok(turn2Prompt.includes('北境和谈签盟'), 'Resumed Agent turn must preserve branch overlay');
});
