// Headless Game Master & character simulation runtime tests.
// Covers per-role model routing, character tool profile wiring & TOOL_FORBIDDEN,
// sandboxed scratchpad mode (no RUN_PAUSED, canon immutable, batch event_proposals promotion),
// 3-turn Concordia headless simulation without Express res, concurrent writing-chat without lock contention,
// SSE disconnect safety vs explicit cancellation, and headless watchdog enforcement.
const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { installFetchStub, sseStub, waitUntil } = require('./helpers/llm-stub');
const { listen } = require('./helpers/http');

const enc = (s) => new TextEncoder().encode(s);

function sseText(text, usage = { prompt_tokens: 12, completion_tokens: 8 }) {
  return sseStub([
    { choices: [{ delta: { role: 'assistant', content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage },
  ]);
}

function sseToolCall(id, name, args) {
  return sseStub([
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
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 10 } },
  ]);
}

function seedBookWithCharacters() {
  const { seedBook } = require('../server/migrations/001-character-hub');
  const characters = require('../server/domain/characters');
  const bookId = db.run("INSERT INTO books (title) VALUES ('沙盒测试书')").lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const chapterId = db.run(
    "INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章 雨夜', '雨夜古宅，门铃骤响。', 1)",
    [bookId]
  ).lastInsertRowid;
  const aliceRes = characters.createCharacter(bookId, {
    name: '林雾',
    role: '侦探',
    intro: '冷静的私家侦探',
    personality: '多疑、敏锐',
  });
  const bobRes = characters.createCharacter(bookId, {
    name: '沈墨',
    role: '管家',
    intro: '古宅的老管家',
    personality: '克制、守口如瓶',
  });
  const alice = aliceRes.character || aliceRes;
  const bob = bobRes.character || bobRes;
  return { bookId, chapterId, alice, bob };
}

test('server/agent/model.js routes game_master/character/critic roles and falls back to llmConfig', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'https://api.example.com/v1')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', 'sk-test-default')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'default-writer-model')");
  db.run(
    "INSERT OR REPLACE INTO settings (key, value) VALUES ('role_models', ?)",
    [JSON.stringify({
      game_master: 'gm-reasoning-model',
      character: 'actor-fast-model',
      critic: { model: 'critic-review-model', base_url: 'https://critic.example.com/v1' },
    })]
  );

  const { resolveModelConfig, getModel } = require('../server/agent/model');

  // Default fallback when role is omitted
  const fallback = resolveModelConfig();
  assert.equal(fallback.model, 'default-writer-model');
  assert.equal(fallback.baseUrl, 'https://api.example.com/v1');

  // Role routing via settings
  const gm = resolveModelConfig({ role: 'game_master' });
  assert.equal(gm.model, 'gm-reasoning-model');
  assert.equal(gm.baseUrl, 'https://api.example.com/v1');

  const actor = resolveModelConfig({ role: 'character' });
  assert.equal(actor.model, 'actor-fast-model');

  const critic = resolveModelConfig({ role: 'critic' });
  assert.equal(critic.model, 'critic-review-model');
  assert.equal(critic.baseUrl, 'https://critic.example.com/v1');

  // Explicit modelOverride takes precedence over role settings
  const overridden = await getModel({ role: 'character', modelOverride: 'explicit-actor-v2' });
  assert.equal(overridden.modelName, 'explicit-actor-v2');

  // Unknown role falls back to llm.llmConfig()
  const unknown = resolveModelConfig({ role: 'narrator_unknown' });
  assert.equal(unknown.model, 'default-writer-model');
});

test('character tool profile exposes the 6 read-only tools and blocks write tools with TOOL_FORBIDDEN', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const { bookId, alice } = seedBookWithCharacters();
  const { buildTools } = require('../server/agent/tools');
  const { executeTool } = require('../server/tools/executor');
  const characterProfile = require('../server/tools/profiles/character');
  const { createScratchpad } = require('../server/simulation/scratchpad');

  const tools = await buildTools({
    toolProfile: 'character',
    bookId,
    autonomyMode: 'sandbox',
    viewerCharacterId: alice.id,
    scratchpad: createScratchpad({ simId: 'sim-test-1', bookId }),
  });

  assert.deepEqual(
    Object.keys(tools).sort(),
    [...characterProfile].sort(),
    'character profile must expose the exact 6 read-only tools'
  );

  // Read tool works
  const readOut = await executeTool(
    { profile: 'character', bookId, autonomyMode: 'sandbox', viewerCharacterId: alice.id },
    'get_character_context',
    { character_id: alice.id }
  );
  assert.equal(readOut.character.id, alice.id);

  // Write tool is blocked with TOOL_FORBIDDEN even in sandbox mode
  await assert.rejects(
    () => executeTool(
      {
        profile: 'character',
        bookId,
        autonomyMode: 'sandbox',
        viewerCharacterId: alice.id,
        scratchpad: createScratchpad({ simId: 'sim-test-1', bookId }),
      },
      'propose_story_event',
      { title: '非法写入', changes: [{ change_kind: 'character_state', subject_ref: String(alice.id), field_key: 'location', new_value: '书房' }] }
    ),
    (err) => err && err.code === 'TOOL_FORBIDDEN'
  );
});

test('sandboxed scratchpad accumulates write proposals without RUN_PAUSED, keeps canon immutable, and promotes cleanly', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const { bookId, chapterId, alice } = seedBookWithCharacters();
  const { executeForModel } = require('../server/tools/executor');
  const runPolicy = require('../server/chat/run-policy');
  const { createScratchpad } = require('../server/simulation/scratchpad');
  const proposalsDomain = require('../server/domain/proposals');

  const scratchpad = createScratchpad({ simId: 'sim-scratch-1', bookId, chapterId });
  const gate = runPolicy.createToolGate(runPolicy.createBudget({ maxSteps: 10 }), { autonomyMode: 'sandbox' });

  const ctx = {
    profile: 'agent',
    bookId,
    autonomyMode: 'sandbox',
    scratchpad,
    role: 'game_master',
    turn: 1,
    sessionId: 'sim:sim-scratch-1',
    model: 'gm-model',
  };

  // First write proposal recorded into scratchpad without pausing gate
  const out1 = await gate.execute('propose_story_event', () => executeForModel(ctx, 'propose_story_event', {
    title: '林雾抵达大厅',
    summary: '林雾推门进入古宅大厅。',
    chapter_id: chapterId,
    changes: [{
      change_kind: 'character_state',
      subject_ref: String(alice.id),
      field_key: 'location',
      old_value: null,
      new_value: '古宅大厅',
    }],
  }));
  assert.equal(out1.ok, true);
  assert.equal(out1.data.status, 'scratchpad_recorded');
  assert.equal(gate.state, null, 'sandbox write must NOT pause gate with awaiting_confirmation');

  // Second write proposal in the same turn also succeeds (no RUN_PAUSED)
  const out2 = await gate.execute('propose_story_event', () => executeForModel(ctx, 'propose_story_event', {
    title: '林雾发现血迹',
    summary: '林雾在壁炉旁发现干涸血迹。',
    chapter_id: chapterId,
    changes: [{
      change_kind: 'character_state',
      subject_ref: String(alice.id),
      field_key: 'mood',
      old_value: null,
      new_value: '警觉',
    }],
  }));
  assert.equal(out2.ok, true);
  assert.equal(out2.data.status, 'scratchpad_recorded');
  assert.equal(gate.state, null);

  // Canonical tables and event_proposals remain untouched before promotion
  assert.equal(db.all('SELECT id FROM story_events WHERE book_id = ?', [bookId]).length, 0);
  assert.equal(db.all('SELECT id FROM event_proposals WHERE book_id = ?', [bookId]).length, 0);
  assert.equal(scratchpad.snapshot().proposals.length, 2);

  // Author promotes scratchpad deltas into pending event_proposals
  const promoted = scratchpad.promoteToEventProposals({ bookId, model: 'gm-model' });
  assert.equal(promoted.errors.length, 0);
  assert.equal(promoted.promoted.length, 2);

  const pendingRows = proposalsDomain.listProposals(bookId, { status: 'pending' });
  assert.equal(pendingRows.length, 2);
  assert.ok(pendingRows.every(p => p.status === 'pending' && p.created_via === 'simulation_promote'));

  // Canon is STILL untouched until author explicitly accepts the proposals
  assert.equal(db.all('SELECT id FROM story_events WHERE book_id = ?', [bookId]).length, 0);

  // Re-promoting is idempotent
  const promotedAgain = scratchpad.promoteToEventProposals({ bookId, model: 'gm-model' });
  assert.equal(promotedAgain.promoted.length, 0);
  assert.equal(promotedAgain.skipped.length, 2);
});

test('headless 3-turn Concordia simulation with 1 GM and 2 characters runs without Express res and routes per-role models', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const stub = installFetchStub();
  t.after(() => stub.restore());

  const { bookId, chapterId, alice, bob } = seedBookWithCharacters();
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'http://llm-stub.local/v1')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', 'sk-test-sim')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'default-model')");
  db.run(
    "INSERT OR REPLACE INTO settings (key, value) VALUES ('role_models', ?)",
    [JSON.stringify({ game_master: 'gm-reasoner-v1', character: 'actor-fast-v1' })]
  );

  const sim = require('../server/simulation/orchestrator');
  t.after(() => sim.clearSessions());

  // Script 3 turns:
  // Each turn:
  //   1. GM observation (text)
  //   2. Alice calls get_character_context (from character profile) -> then proposes action
  //   3. Bob calls get_character_relations (from character profile) -> then proposes action
  //   4. GM resolves: calls propose_story_event into scratchpad -> then outputs resolution text
  for (let turn = 1; turn <= 3; turn += 1) {
    // 1. Per-character GM observations (Alice, then Bob)
    stub.responders.push(() => sseText(`第${turn}回合林雾观察：大厅烛火摇曳。`));
    stub.responders.push(() => sseText(`第${turn}回合沈墨观察：门口风声渐紧。`));
    // 2. Alice tool call + action
    stub.responders.push(() => sseToolCall(`tc_a_${turn}`, 'get_character_context', { character_id: alice.id }));
    stub.responders.push(() => sseText(JSON.stringify({ inner_monologue: `第${turn}回合思考`, public_action: `林雾在第${turn}回合审视沈墨的袖口。` })));
    // 3. Bob tool call + action
    stub.responders.push(() => sseToolCall(`tc_b_${turn}`, 'get_character_relations', { character_id: bob.id }));
    stub.responders.push(() => sseText(JSON.stringify({ inner_monologue: `第${turn}回合保持镇定`, public_action: `沈墨在第${turn}回合低头添茶。` })));
    // 4. GM resolution with sandboxed propose_story_event + narrative outcome
    stub.responders.push(() => sseToolCall(`tc_gm_${turn}`, 'propose_story_event', {
      book_id: bookId,
      title: `第${turn}回合大厅试探`,
      summary: `第${turn}回合林雾试探沈墨。`,
      chapter_id: chapterId,
      changes: [{
        change_kind: 'character_state',
        subject_ref: String(alice.id),
        field_key: 'location',
        old_value: null,
        new_value: `大厅-第${turn}回合`,
      }],
    }));
    stub.responders.push(() => sseText(`${JSON.stringify({
      action_outcomes: [
        { character_id: alice.id, status: 'succeeded' },
        { character_id: bob.id, status: 'succeeded' },
      ],
    })}\n第${turn}回合裁决：两人气氛愈发紧张。`));
  }

  const result = await sim.runSimulation({
    bookId,
    chapterId,
    premise: '雨夜古宅大厅，侦探林雾与管家沈墨首次对峙。',
    characterIds: [alice.id, bob.id],
    turns: 3,
  });

  assert.equal(result.status, 'finished');
  assert.equal(result.transcript.length, 3);
  assert.equal(result.scratchpad.proposals.length, 3);

  // Verify character tools executed during turns
  for (const turnEntry of result.transcript) {
    assert.equal(turnEntry.actions.length, 2);
    assert.equal(turnEntry.actions[0].toolEvents[0].name, 'get_character_context');
    assert.equal(turnEntry.actions[0].toolEvents[0].out.ok, true);
    assert.equal(turnEntry.actions[1].toolEvents[0].name, 'get_character_relations');
    assert.equal(turnEntry.actions[1].toolEvents[0].out.ok, true);
  }

  // Verify distinct models were actually sent in LLM requests
  const gmModels = new Set(stub.calls.filter(c => c.body && c.body.model === 'gm-reasoner-v1').map(c => c.body.model));
  const actorModels = new Set(stub.calls.filter(c => c.body && c.body.model === 'actor-fast-v1').map(c => c.body.model));
  assert.ok(gmModels.has('gm-reasoner-v1'), 'GM turns must route to gm-reasoner-v1');
  assert.ok(actorModels.has('actor-fast-v1'), 'Character turns must route to actor-fast-v1');

  // Canon still untouched; promotion creates 3 pending event_proposals
  assert.equal(db.all('SELECT id FROM story_events WHERE book_id = ?', [bookId]).length, 0);
  const promoted = sim.promoteSimulationProposals(result.id);
  assert.equal(promoted.promoted.length, 3);
  assert.equal(db.all("SELECT id FROM event_proposals WHERE book_id = ? AND status = 'pending'", [bookId]).length, 3);
});

test('concurrent writing-chat succeeds on the same book while simulation holds sim:session:<simId> lock', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const stub = installFetchStub();
  t.after(() => stub.restore());

  const { bookId, alice } = seedBookWithCharacters();
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'http://llm-stub.local/v1')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', 'sk-test-conc')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'default-model')");

  const sim = require('../server/simulation/orchestrator');
  const runSvc = require('../server/runtime/run-service');
  t.after(() => sim.clearSessions());

  const { createApp } = require('../server/app');
  const http = await listen(createApp());
  t.after(() => http.close());

  let releaseSimTurn;
  const simTurnGate = new Promise(resolve => { releaseSimTurn = resolve; });
  let simEntered = false;

  const { session, promise: simPromise } = sim.startSimulation({
    bookId,
    premise: '并行测试场景',
    characterIds: [alice.id],
    turns: 1,
    headlessRunner: async (messages, spec) => {
      if (spec.role === 'game_master' && !simEntered) {
        simEntered = true;
        await simTurnGate;
      }
      const content = spec.role === 'character'
        ? JSON.stringify({ inner_monologue: '思考', public_action: `${spec.role} 完成` })
        : (spec.role === 'game_master' && !spec.targetCharacterId
          ? `${JSON.stringify({ action_outcomes: [{ character_id: alice.id, status: 'succeeded' }] })}\n${spec.role} 完成`
          : `${spec.role} 完成`);
      return {
        text: content,
        finalContent: content,
        outcome: { status: 'finished', reason: null },
        state: { status: 'finished', steps: 1 },
        toolEvents: [],
        usage: {},
        finishReason: 'stop',
        modelName: 'stub-model',
        steps: 1,
      };
    },
  });

  await waitUntil(() => simEntered);

  // Verify simulation holds sim:session:<simId> and NOT book:write:<bookId>
  const locks = runSvc.lockSnapshot();
  assert.ok(locks.some(l => l.scope === `sim:session:${session.id}`), 'simulation must hold sim:session:<simId>');
  assert.ok(!locks.some(l => l.scope === `book:write:${bookId}`), 'simulation must NOT hold book:write:<bookId>');

  // Concurrently invoke writing-chat on the same book!
  stub.responders.push(() => sseText('写作助手正常回复，未被推演阻塞。'));
  const chatRes = await fetch(`${http.baseUrl}/api/books/${bookId}/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '帮我润色一下开场白' }),
  });
  assert.equal(chatRes.status, 200, 'concurrent writing-chat must NOT return 409 BOOK_BUSY/CHAT_BUSY');
  const chatBody = await chatRes.text();
  assert.ok(chatBody.includes('写作助手正常回复'), 'writing-chat must stream its normal reply');

  // Now let simulation finish and verify all locks are released
  releaseSimTurn();
  const doneSim = await simPromise;
  assert.equal(doneSim.status, 'finished');
  assert.equal(runSvc.lockSnapshot().length, 0, 'all locks must be released after completion');
});

test('SSE subscriber disconnect never aborts an active simulation, while explicit cancel does', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const { bookId, alice } = seedBookWithCharacters();
  const sim = require('../server/simulation/orchestrator');
  t.after(() => sim.clearSessions());

  const { createApp } = require('../server/app');
  const http = await listen(createApp());
  t.after(() => http.close());

  // 1. Disconnect-safe SSE observation
  let releaseFirst;
  const gate1 = new Promise(resolve => { releaseFirst = resolve; });
  let started1 = false;
  const { session: s1, promise: p1 } = sim.startSimulation({
    bookId,
    premise: '断连安全测试',
    characterIds: [alice.id],
    turns: 1,
    headlessRunner: async (messages, spec) => {
      if (!started1) {
        started1 = true;
        await gate1;
      }
      const content = spec.role === 'character'
        ? JSON.stringify({ inner_monologue: 'ok', public_action: 'ok' })
        : (spec.role === 'game_master' && !spec.targetCharacterId
          ? `${JSON.stringify({ action_outcomes: [{ character_id: alice.id, status: 'succeeded' }] })}\nok`
          : 'ok');
      return {
        text: content,
        finalContent: content,
        outcome: { status: 'finished', reason: null },
        state: { status: 'finished', steps: 1 },
        toolEvents: [],
        usage: {},
        finishReason: 'stop',
        modelName: 'stub',
        steps: 1,
      };
    },
  });
  await waitUntil(() => started1);

  const ac = new AbortController();
  const sseRes = await fetch(`${http.baseUrl}/api/books/${bookId}/simulations/${s1.id}/stream`, { signal: ac.signal });
  assert.equal(sseRes.status, 200);
  // Abort client SSE connection immediately
  ac.abort();
  await new Promise(r => setTimeout(r, 80));

  // Simulation must STILL be running
  assert.equal(sim.getSimulation(s1.id).status, 'running');
  releaseFirst();
  const finished1 = await p1;
  assert.equal(finished1.status, 'finished');

  // 2. Explicit cancel endpoint aborts active simulation
  const { session: s2, promise: p2 } = sim.startSimulation({
    bookId,
    premise: '显式取消测试',
    characterIds: [alice.id],
    turns: 2,
    headlessRunner: async (messages, spec) => {
      await new Promise((resolve) => {
        if (spec.signal && spec.signal.aborted) return resolve();
        if (spec.signal) spec.signal.addEventListener('abort', resolve, { once: true });
      });
      return {
        text: '',
        finalContent: '',
        outcome: { status: 'cancelled', reason: 'user_abort' },
        state: { status: 'cancelled', reason: 'user_abort', steps: 0 },
        toolEvents: [],
        usage: {},
        finishReason: '',
        modelName: 'stub',
        steps: 0,
      };
    },
  });

  const cancelRes = await fetch(`${http.baseUrl}/api/books/${bookId}/simulations/${s2.id}/cancel`, { method: 'POST' });
  assert.equal(cancelRes.status, 200);
  const cancelled = await p2;
  assert.equal(cancelled.status, 'cancelled');
});

test('runAgentHeadless enforces watchdog timeout without an Express res object', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const stub = installFetchStub();
  t.after(() => stub.restore());

  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'http://llm-stub.local/v1')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', 'sk-test-wd')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'default-model')");

  let streamCtl;
  const hangingBody = new ReadableStream({
    start(controller) {
      streamCtl = controller;
      controller.enqueue(enc(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: '半句' } }] })}\n\n`));
    },
  });
  t.after(() => { try { streamCtl.close(); } catch (_) {} });
  stub.responders.push(() => ({
    ok: true,
    status: 200,
    body: hangingBody,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
  }));

  const { runAgentHeadless } = require('../server/agent/agent');
  const out = await Promise.race([
    runAgentHeadless(
      [{ role: 'user', content: '挂起测试' }],
      { role: 'game_master', toolProfile: 'agent-discuss', autonomyMode: 'sandbox', watchdogMs: 250 },
      { sessionId: 'sim:watchdog' }
    ),
    new Promise(r => setTimeout(() => r({ timedOutTest: true }), 4000)),
  ]);

  assert.ok(!out.timedOutTest, 'runAgentHeadless must return promptly when watchdog fires');
  assert.equal(out.outcome.status, 'failed');
  assert.equal(out.outcome.reason, 'watchdog_timeout');
});

test('character simulation enforces disclosureGate with bounded retry, redaction, and structured disclosure_gate events', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const { bookId, chapterId, alice, bob } = seedBookWithCharacters();
  const epistemic = require('../server/domain/epistemic');
  const sim = require('../server/simulation/orchestrator');
  t.after(() => sim.clearSessions());

  // Seed an unknown secret for Alice (林雾)
  const secretBelief = epistemic.upsertBelief(bookId, {
    character_id: alice.id,
    subject_kind: 'fact',
    subject_ref: 'cellar_key',
    fact_key: 'fact:cellar_key',
    status: 'unknown',
    belief_claim: '管家把密室钥匙藏在壁炉暗格里',
    secret_keywords: ['壁炉暗格', '密室钥匙'],
  });

  // Case 1: First character output leaks secret -> bounded retry receives feedback -> clean output passes
  let aliceCalls = 0;
  let retryPromptSawFeedback = false;
  const resRetry = await sim.runSimulation({
    bookId,
    chapterId,
    premise: '古宅大厅对峙',
    characterIds: [alice.id],
    turns: 1,
    headlessRunner: async (messages, spec) => {
      if (spec.role === 'character') {
        aliceCalls += 1;
        if (aliceCalls === 1) {
          const leaked = JSON.stringify({
            inner_monologue: '我要揭穿他。',
            public_action: '林雾冷笑：“我知道你把密室钥匙藏在壁炉暗格里了！”',
          });
          return {
            text: leaked,
            finalContent: leaked,
            outcome: { status: 'finished', reason: null },
            toolEvents: [],
            modelName: 'actor-stub',
          };
        }
        const lastMsg = messages[messages.length - 1]?.content || '';
        retryPromptSawFeedback = lastMsg.includes(`belief:${secretBelief.id}`) && !lastMsg.includes('壁炉暗格');
        const clean = JSON.stringify({
          inner_monologue: '先旁敲侧击试探一下。',
          public_action: '林雾打量着大厅壁炉，试探性地询问管家昨晚的去向。',
        });
        return {
          text: clean,
          finalContent: clean,
          outcome: { status: 'finished', reason: null },
          toolEvents: [],
          modelName: 'actor-stub',
        };
      }
      const gmContent = spec.role === 'game_master' && !spec.targetCharacterId
        ? `${JSON.stringify({ action_outcomes: [{ character_id: alice.id, status: 'succeeded' }] })}\n${spec.role} 正常输出`
        : `${spec.role} 正常输出`;
      return {
        text: gmContent,
        finalContent: gmContent,
        outcome: { status: 'finished', reason: null },
        toolEvents: [],
        modelName: 'gm-stub',
      };
    },
  });

  assert.equal(resRetry.status, 'finished');
  assert.equal(aliceCalls, 2, 'should retry once after initial disclosure leak');
  assert.equal(retryPromptSawFeedback, true, 'retry feedback should include leakedFactId without leaking secret text');
  const retryAction = resRetry.transcript[0].actions[0];
  assert.ok(!retryAction.action.includes('壁炉暗格'), 'persisted transcript must not contain leaked secret');
  assert.equal(retryAction.disclosure.passed, true);
  assert.equal(retryAction.disclosure.redacted, false);
  assert.equal(retryAction.disclosure.attempts, 2);
  const retryEvents = sim.listSimulationEvents(resRetry.id);
  const gateEvents1 = retryEvents.filter(e => e.type === 'disclosure_gate');
  assert.equal(gateEvents1.length, 2);
  assert.equal(gateEvents1[0].payload.outcome, 'retry');
  assert.ok(gateEvents1[0].payload.leakedFactIds.includes(`belief:${secretBelief.id}`));
  assert.equal(gateEvents1[1].payload.outcome, 'passed_after_retry');

  // Case 2: Persistent leak across all retries -> redacted before persisting or emitting character_action
  const resRedact = await sim.runSimulation({
    bookId,
    chapterId,
    premise: '古宅大厅二次对峙',
    characterIds: [alice.id, bob.id],
    turns: 1,
    disclosureGate: { maxRetries: 1 },
    headlessRunner: async (_messages, spec) => {
      if (spec.role === 'character' && spec.viewerCharacterId === alice.id) {
        const leaked = JSON.stringify({
          inner_monologue: '直接点破。',
          public_action: '林雾直接点破：“壁炉暗格里藏着密室钥匙！”',
        });
        return {
          text: leaked,
          finalContent: leaked,
          outcome: { status: 'finished', reason: null },
          toolEvents: [],
          modelName: 'actor-stub',
        };
      }
      if (spec.role === 'character') {
        const normal = JSON.stringify({
          inner_monologue: '保持镇定。',
          public_action: `${spec.role} 正常回应`,
        });
        return {
          text: normal,
          finalContent: normal,
          outcome: { status: 'finished', reason: null },
          toolEvents: [],
          modelName: 'stub',
        };
      }
      const gmOut = spec.role === 'game_master' && !spec.targetCharacterId
        ? `${JSON.stringify({
          action_outcomes: [
            { character_id: alice.id, status: 'succeeded' },
            { character_id: bob.id, status: 'succeeded' },
          ],
        })}\n${spec.role} 正常回应`
        : `${spec.role} 正常回应`;
      return {
        text: gmOut,
        finalContent: gmOut,
        outcome: { status: 'finished', reason: null },
        toolEvents: [],
        modelName: 'stub',
      };
    },
  });

  assert.equal(resRedact.status, 'finished');
  const redactedAction = resRedact.transcript[0].actions[0];
  assert.equal(redactedAction.action, sim.REDACTED_ACTION_TEXT);
  assert.equal(redactedAction.disclosure.passed, false);
  assert.equal(redactedAction.disclosure.redacted, true);
  assert.ok(redactedAction.disclosure.leakedFactIds.includes(`belief:${secretBelief.id}`));

  const redactEvents = sim.listSimulationEvents(resRedact.id);
  const charActionEvts = redactEvents.filter(e => e.type === 'character_action' && e.payload.characterId === alice.id);
  assert.equal(charActionEvts.length, 1);
  assert.equal(charActionEvts[0].payload.action, sim.REDACTED_ACTION_TEXT);
  assert.equal(charActionEvts[0].payload.redacted, true);
  assert.ok(!JSON.stringify(charActionEvts).includes('壁炉暗格'), 'SSE character_action must never leak secret');
  assert.ok(redactEvents.some(e => e.type === 'disclosure_gate' && e.payload.outcome === 'redacted'));
});

test('SSE /stream closes cleanly when simulation_paused is emitted on time budget exhaustion', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const { bookId, alice } = seedBookWithCharacters();
  const sim = require('../server/simulation/orchestrator');
  t.after(() => sim.clearSessions());

  const { createApp } = require('../server/app');
  const http = await listen(createApp());
  t.after(() => http.close());

  let releaseFirst;
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  let entered = false;

  const { session, promise } = sim.startSimulation({
    bookId,
    premise: '时间预算暂停测试',
    characterIds: [alice.id],
    turns: 3,
    budgets: { maxDurationMs: 60 },
    headlessRunner: async () => {
      if (!entered) {
        entered = true;
        await gate;
      }
      await new Promise(r => setTimeout(r, 80));
      return {
        text: 'ok',
        finalContent: 'ok',
        outcome: { status: 'finished', reason: null },
        toolEvents: [],
        modelName: 'stub',
      };
    },
  });

  await waitUntil(() => entered);

  const ssePromise = fetch(`${http.baseUrl}/api/books/${bookId}/simulations/${session.id}/stream`)
    .then(async res => ({ status: res.status, body: await res.text() }));

  // Give SSE listener a moment to subscribe while running, then let simulation hit time budget
  await new Promise(r => setTimeout(r, 30));
  releaseFirst();

  const sseResult = await Promise.race([
    ssePromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('SSE stream hung after simulation_paused')), 4000)),
  ]);

  const done = await promise;
  assert.equal(done.status, 'paused');
  assert.equal(done.reason, 'time_budget');
  assert.equal(sseResult.status, 200);
  assert.ok(sseResult.body.includes('event: simulation_paused'), 'SSE stream must deliver simulation_paused and close');
});

test('simulation sessions and turns persist to SQLite, evict after TTL, and hydrate cleanly on reload', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const { bookId, chapterId, alice } = seedBookWithCharacters();
  const sim = require('../server/simulation/orchestrator');
  t.after(() => {
    sim.setSessionTtlMs(30 * 60 * 1000);
    sim.clearSessions();
  });

  const finished = await sim.runSimulation({
    bookId,
    chapterId,
    premise: '持久化与淘汰重载测试',
    characterIds: [alice.id],
    turns: 2,
    headlessRunner: async (messages, spec) => {
      if (spec.role === 'game_master' && spec.scratchpad && spec.turn === 1 && messages[0].content.includes('裁决')) {
        spec.scratchpad.addProposalDelta({
          turn: 1,
          tool: 'propose_story_event',
          title: '持久化提案',
          summary: '推演中生成的暂存提案',
          chapter_id: chapterId,
          changes: [{
            change_kind: 'character_state',
            subject_ref: String(alice.id),
            field_key: 'location',
            old_value: null,
            new_value: '二楼书房',
          }],
        });
      }
      const out = spec.role === 'character'
        ? JSON.stringify({ inner_monologue: `t${spec.turn}`, public_action: `${spec.role}-t${spec.turn}` })
        : (spec.role === 'game_master' && !spec.targetCharacterId
          ? `${JSON.stringify({ action_outcomes: [{ character_id: alice.id, status: 'succeeded' }] })}\n${spec.role}-t${spec.turn}`
          : `${spec.role}-t${spec.turn}`);
      return {
        text: out,
        finalContent: out,
        outcome: { status: 'finished', reason: null },
        toolEvents: [],
        modelName: 'stub',
      };
    },
  });

  assert.equal(finished.status, 'finished');
  assert.equal(finished.transcript.length, 2);
  assert.equal(finished.scratchpad.proposals.length, 1);

  // Verify SQLite rows exist
  const sessionRow = db.get('SELECT * FROM simulation_sessions WHERE id = ?', [finished.id]);
  assert.ok(sessionRow, 'simulation_sessions row must be persisted');
  assert.equal(sessionRow.status, 'finished');
  const turnRows = db.all('SELECT * FROM simulation_turns WHERE sim_id = ? ORDER BY turn', [finished.id]);
  assert.equal(turnRows.length, 2, 'both turns must be persisted in simulation_turns');

  // Trigger TTL eviction from in-memory Map
  sim.setSessionTtlMs(0);
  const evictedCount = sim.evictExpiredSessions(Date.now() + 1000);
  assert.ok(evictedCount >= 1);
  assert.equal(sim.hasInMemorySession(finished.id), false, 'finished session must be evicted from in-memory Map');

  // Restore normal TTL and verify hydration from SQLite
  sim.setSessionTtlMs(30 * 60 * 1000);
  const listed = sim.listSimulations(bookId);
  assert.ok(listed.some(s => s.id === finished.id && s.transcript.length === 2), 'listSimulations must include persisted DB sessions');

  const reloaded = sim.getSimulation(finished.id);
  assert.equal(reloaded.id, finished.id);
  assert.equal(reloaded.status, 'finished');
  assert.equal(reloaded.transcript.length, 2);
  assert.equal(reloaded.transcript[0].observation, 'game_master-t1');
  assert.equal(reloaded.scratchpad.proposals.length, 1);
  assert.equal(sim.hasInMemorySession(finished.id), true, 'getSimulation should hydrate back into in-memory Map');

  const reloadedEvents = sim.listSimulationEvents(finished.id);
  assert.ok(reloadedEvents.some(e => e.type === 'simulation_finished'), 'persisted events must survive eviction');

  // Promote scratchpad proposals after SQLite hydration
  const promoted = sim.promoteSimulationProposals(finished.id);
  assert.equal(promoted.promoted.length, 1);
  assert.equal(db.all("SELECT id FROM event_proposals WHERE book_id = ? AND status = 'pending'", [bookId]).length, 1);
});

test('simulation delivers private per-character GM observations and withholds raw unadjudicated peer actions', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const { bookId, chapterId, alice, bob } = seedBookWithCharacters();
  const sim = require('../server/simulation/orchestrator');
  t.after(() => sim.clearSessions());

  const capturedPrompts = [];
  const res = await sim.runSimulation({
    bookId,
    chapterId,
    premise: '密室对峙：管家藏有秘密纸条',
    characterIds: [alice.id, bob.id],
    turns: 1,
    headlessRunner: async (messages, spec) => {
      const prompt = messages[0]?.content || '';
      capturedPrompts.push({ role: spec.role, targetCharacterId: spec.targetCharacterId, viewerCharacterId: spec.viewerCharacterId, prompt });
      if (spec.role === 'game_master' && spec.targetCharacterId === alice.id) {
        return {
          text: '林雾只看到壁炉灰烬和紧闭的窗帘。',
          finalContent: '林雾只看到壁炉灰烬和紧闭的窗帘。',
          outcome: { status: 'finished', reason: null },
          toolEvents: [],
          modelName: 'gm-stub',
        };
      }
      if (spec.role === 'game_master' && spec.targetCharacterId === bob.id) {
        return {
          text: '沈墨摸到袖中藏着的密室纸条。',
          finalContent: '沈墨摸到袖中藏着的密室纸条。',
          outcome: { status: 'finished', reason: null },
          toolEvents: [],
          modelName: 'gm-stub',
        };
      }
      if (spec.role === 'character' && spec.viewerCharacterId === alice.id) {
        const out = JSON.stringify({ inner_monologue: '防身准备。', public_action: '林雾悄悄拔出袖中银针准备试探。' });
        return {
          text: out,
          finalContent: out,
          outcome: { status: 'finished', reason: null },
          toolEvents: [],
          modelName: 'actor-stub',
        };
      }
      if (spec.role === 'character' && spec.viewerCharacterId === bob.id) {
        const out = JSON.stringify({ inner_monologue: '维持礼仪。', public_action: '沈墨不动声色地整理茶盘。' });
        return {
          text: out,
          finalContent: out,
          outcome: { status: 'finished', reason: null },
          toolEvents: [],
          modelName: 'actor-stub',
        };
      }
      const gmOut = `${JSON.stringify({
        action_outcomes: [
          { character_id: alice.id, status: 'succeeded' },
          { character_id: bob.id, status: 'succeeded' },
        ],
      })}\n回合裁决：两人各自试探。`;
      return {
        text: gmOut,
        finalContent: gmOut,
        outcome: { status: 'finished', reason: null },
        toolEvents: [],
        modelName: 'gm-stub',
      };
    },
  });

  assert.equal(res.status, 'finished');
  assert.equal(res.transcript[0].observations.length, 2);

  const alicePrompt = capturedPrompts.find(p => p.role === 'character' && p.viewerCharacterId === alice.id).prompt;
  const bobPrompt = capturedPrompts.find(p => p.role === 'character' && p.viewerCharacterId === bob.id).prompt;

  assert.ok(alicePrompt.includes('壁炉灰烬'), 'Alice must receive her own private observation');
  assert.ok(!alicePrompt.includes('密室纸条'), 'Alice must NOT receive Bob private observation');
  assert.ok(bobPrompt.includes('密室纸条'), 'Bob must receive his own private observation');
  assert.ok(!bobPrompt.includes('壁炉灰烬'), 'Bob must NOT receive Alice private observation');
  assert.ok(!bobPrompt.includes('袖中银针'), 'Bob must NOT receive Alice raw unadjudicated peer action');
});

test('orchestrator inspects runner outcome.status for failed, paused, and cancelled transitions', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const { bookId, alice } = seedBookWithCharacters();
  const sim = require('../server/simulation/orchestrator');
  t.after(() => sim.clearSessions());

  // 1. failed outcome on character runner
  const failedRes = await sim.runSimulation({
    bookId,
    premise: '失败状态测试',
    characterIds: [alice.id],
    turns: 1,
    headlessRunner: async (_messages, spec) => {
      if (spec.role === 'character') {
        return {
          text: '',
          finalContent: '',
          outcome: { status: 'failed', reason: 'watchdog_timeout', error: 'character turn timed out' },
          toolEvents: [],
          modelName: 'actor-stub',
        };
      }
      return {
        text: '观察完成',
        finalContent: '观察完成',
        outcome: { status: 'finished', reason: null },
        toolEvents: [],
        modelName: 'gm-stub',
      };
    },
  });
  assert.equal(failedRes.status, 'failed');
  assert.equal(failedRes.reason, 'watchdog_timeout');
  assert.equal(failedRes.error, 'character turn timed out');
  const failEvts = sim.listSimulationEvents(failedRes.id);
  assert.ok(failEvts.some(e => e.type === 'simulation_error' && e.payload.code === 'watchdog_timeout'));

  // 2. paused outcome on GM resolution runner
  const pausedRes = await sim.runSimulation({
    bookId,
    premise: '暂停状态测试',
    characterIds: [alice.id],
    turns: 1,
    headlessRunner: async (messages, spec) => {
      if (spec.role === 'game_master' && messages[0].content.includes('裁决')) {
        return {
          text: '',
          finalContent: '',
          outcome: { status: 'paused', reason: 'step_budget' },
          toolEvents: [],
          modelName: 'gm-stub',
        };
      }
      return {
        text: '正常输出',
        finalContent: '正常输出',
        outcome: { status: 'finished', reason: null },
        toolEvents: [],
        modelName: 'stub',
      };
    },
  });
  assert.equal(pausedRes.status, 'paused');
  assert.equal(pausedRes.reason, 'step_budget');
  const pauseEvts = sim.listSimulationEvents(pausedRes.id);
  assert.ok(pauseEvts.some(e => e.type === 'simulation_paused' && e.payload.reason === 'step_budget'));
});

test('ephemeral text_delta chunks do not truncate >200-delta reconnect replay for structural and terminal events', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const { bookId, alice } = seedBookWithCharacters();
  const sim = require('../server/simulation/orchestrator');
  t.after(() => sim.clearSessions());

  const { createApp } = require('../server/app');
  const http = await listen(createApp());
  t.after(() => http.close());

  const finished = await sim.runSimulation({
    bookId,
    premise: '高频流式增量重放测试',
    characterIds: [alice.id],
    turns: 1,
    headlessRunner: async (_messages, spec) => {
      // Emit 260 ephemeral text_delta chunks per runner call (>200 total!)
      if (typeof spec.onEvent === 'function') {
        for (let i = 0; i < 260; i += 1) {
          spec.onEvent({ type: 'text_delta', role: spec.role, text: `字${i}` });
        }
      }
      const out = spec.role === 'character'
        ? JSON.stringify({ inner_monologue: 'done', public_action: `${spec.role}-done` })
        : (spec.role === 'game_master' && !spec.targetCharacterId
          ? `${JSON.stringify({ action_outcomes: [{ character_id: alice.id, status: 'succeeded' }] })}\n${spec.role}-done`
          : `${spec.role}-done`);
      return {
        text: out,
        finalContent: out,
        outcome: { status: 'finished', reason: null },
        toolEvents: [],
        modelName: 'stub',
      };
    },
  });

  assert.equal(finished.status, 'finished');
  const durableEvents = sim.listSimulationEvents(finished.id, { afterSeq: 0 });
  assert.ok(!durableEvents.some(e => e.type === 'agent_event' && e.payload?.type === 'text_delta'), 'ephemeral text_delta must not pollute durable events');
  assert.ok(durableEvents.some(e => e.type === 'gm_observation'));
  assert.ok(durableEvents.some(e => e.type === 'character_action'));
  assert.ok(durableEvents.some(e => e.type === 'gm_resolution'));
  assert.ok(durableEvents.some(e => e.type === 'simulation_finished'));

  // Reconnect via SSE /stream?afterSeq=0 must receive all structural and terminal events
  const sseRes = await fetch(`${http.baseUrl}/api/books/${bookId}/simulations/${finished.id}/stream?afterSeq=0`);
  assert.equal(sseRes.status, 200);
  const sseBody = await sseRes.text();
  assert.ok(sseBody.includes('event: gm_observation'));
  assert.ok(sseBody.includes('event: character_action'));
  assert.ok(sseBody.includes('event: gm_resolution'));
  assert.ok(sseBody.includes('event: simulation_finished'));
});

test('maxCachedSessions LRU eviction caps non-running in-memory sessions while preserving SQLite hydration', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const { bookId, alice } = seedBookWithCharacters();
  const sim = require('../server/simulation/orchestrator');
  t.after(() => {
    sim.setMaxCachedSessions(100);
    sim.clearSessions();
  });

  sim.setMaxCachedSessions(2);
  const okRunner = async (_messages, spec) => {
    const out = spec.role === 'character'
      ? JSON.stringify({ inner_monologue: 'ok', public_action: 'ok' })
      : (spec.role === 'game_master' && !spec.targetCharacterId
        ? `${JSON.stringify({ action_outcomes: [{ character_id: alice.id, status: 'succeeded' }] })}\nok`
        : 'ok');
    return {
      text: out,
      finalContent: out,
      outcome: { status: 'finished', reason: null },
      toolEvents: [],
      modelName: 'stub',
    };
  };

  const s1 = await sim.runSimulation({ bookId, premise: '会话1', characterIds: [alice.id], turns: 1, headlessRunner: okRunner });
  const s2 = await sim.runSimulation({ bookId, premise: '会话2', characterIds: [alice.id], turns: 1, headlessRunner: okRunner });
  const s3 = await sim.runSimulation({ bookId, premise: '会话3', characterIds: [alice.id], turns: 1, headlessRunner: okRunner });
  sim.evictExpiredSessions();

  assert.equal(sim.hasInMemorySession(s1.id), false, 'oldest non-running session must be evicted when exceeding maxCachedSessions');
  assert.equal(sim.hasInMemorySession(s2.id), true);
  assert.equal(sim.hasInMemorySession(s3.id), true);

  // Hydrates cleanly from SQLite on demand
  const hydrated = sim.getSimulation(s1.id);
  assert.equal(hydrated.id, s1.id);
  assert.equal(hydrated.status, 'finished');
});
