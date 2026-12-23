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
    // 1. GM observation
    stub.responders.push(() => sseText(`第${turn}回合观察：大厅烛火摇曳。`));
    // 2. Alice tool call + action
    stub.responders.push(() => sseToolCall(`tc_a_${turn}`, 'get_character_context', { character_id: alice.id }));
    stub.responders.push(() => sseText(`林雾在第${turn}回合审视沈墨的袖口。`));
    // 3. Bob tool call + action
    stub.responders.push(() => sseToolCall(`tc_b_${turn}`, 'get_character_relations', { character_id: bob.id }));
    stub.responders.push(() => sseText(`沈墨在第${turn}回合低头添茶。`));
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
    stub.responders.push(() => sseText(`第${turn}回合裁决：两人气氛愈发紧张。`));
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
      return {
        text: `${spec.role} 完成`,
        finalContent: `${spec.role} 完成`,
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
      return {
        text: 'ok',
        finalContent: 'ok',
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
