const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { installFetchStub } = require('./helpers/llm-stub');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const ledger = require('../server/domain/storyLedger');
const { runTier2Verification } = require('../server/domain/consistencyVerifier');
const {
  extractChapterProposals,
  STAGE1_INITIAL_MAX_TOKENS,
  STAGE1_RETRY_MAX_TOKENS,
  STAGE1_FALLBACK_MAX_TOKENS,
} = require('../server/domain/chapterSummaryProposals');
const llm = require('../server/llm');
const { buildModelOptions } = require('../server/runtime/model-options');
const orchestrator = require('../server/simulation/orchestrator');
const proseRenderer = require('../server/simulation/proseRenderer');
const storylinePlanner = require('../server/simulation/storylinePlanner');
const runPolicy = require('../server/chat/run-policy');
const { parseArgs, runWorldModelAcceptance } = require('../tools/run-world-model-acceptance');
const { seedGoldenCorpus } = require('./eval/corpus');

async function createIsolatedDb(t) {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => {
    orchestrator.clearSessions();
    cleanup(location);
  });
  return location;
}

function makeSseResponse(chunks) {
  const payload = `${chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

test('consistencyVerifier uses reasoning-safe maxTokens (4096/6000) and retries once on LLM_EMPTY_OUTPUT (8192/10000)', async t => {
  await createIsolatedDb(t);
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('一致性推理测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const hero = characters.createCharacter(bookId, { name: '林青', role: '主角' }).character;
  ledger.commitEvent(bookId, {
    title: '初始位置',
    changes: [{ change_kind: 'character_state', subject_ref: hero.id, field_key: 'location', new_value: '青岚港' }],
  });

  const calls = [];
  const emptyErr = Object.assign(new Error('empty output'), { code: 'LLM_EMPTY_OUTPUT' });
  const llmCall = async (_messages, opts) => {
    calls.push({ scope: opts.meta?.scope, maxTokens: opts.maxTokens });
    if (opts.meta?.scope === 'consistency-decompose' && opts.maxTokens === 4096) {
      throw emptyErr;
    }
    if (opts.meta?.scope === 'consistency-decompose') {
      return JSON.stringify({
        claims: [{ id: 'c1', category: 'location', subject: '林青', claim: '林青身在南港', quote: '林青站在南港码头。' }],
      });
    }
    if (opts.meta?.scope === 'consistency-verify' && opts.maxTokens === 6000) {
      throw emptyErr;
    }
    return JSON.stringify({ findings: [] });
  };

  const result = await runTier2Verification(bookId, {
    title: '第一章',
    content: '林青站在南港码头。',
    llmCall,
    evidenceSearch: async () => ({ hits: [] }),
  });

  assert.equal(result.ran, true);
  assert.equal(result.claims_checked, 1);
  assert.deepEqual(calls, [
    { scope: 'consistency-decompose', maxTokens: 4096 },
    { scope: 'consistency-decompose', maxTokens: 8192 },
    { scope: 'consistency-verify', maxTokens: 6000 },
    { scope: 'consistency-verify', maxTokens: 10000 },
  ]);

  // Non-LLM_EMPTY_OUTPUT errors must not be retried
  const nonRetryCalls = [];
  await assert.rejects(
    () => runTier2Verification(bookId, {
      title: '第一章',
      content: '林青站在南港码头。',
      llmCall: async (_m, opts) => {
        nonRetryCalls.push(opts.maxTokens);
        throw Object.assign(new Error('upstream 500'), { code: 'UPSTREAM_ERROR' });
      },
      evidenceSearch: async () => ({ hits: [] }),
    }),
    /upstream 500/
  );
  assert.deepEqual(nonRetryCalls, [4096]);
});

test('orchestrator raises default simulation maxResultChars to 64000, preserves explicit overrides, and guides GM prompts', async t => {
  await createIsolatedDb(t);
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('推演预算测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const c1 = characters.createCharacter(bookId, { name: '林栖舟', role: '主角' }).character;

  assert.equal(runPolicy.DEFAULT_MAX_RESULT_CHARS, 12000, 'chat default maxResultChars must stay 12000');

  const seenSpecs = [];
  const seenObsPrompts = [];
  const mockRunner = async (messages, spec) => {
    seenSpecs.push({ role: spec.role, maxResultChars: spec.maxResultChars, systemPrompt: spec.systemPrompt });
    if (spec.role === 'game_master' && spec.targetCharacterId) {
      seenObsPrompts.push(messages.map(m => m.content).join('\n'));
      return {
        finalContent: '码头风平浪静。',
        modelName: 'test-gm',
        usage: { prompt_tokens: 100, completion_tokens: 40, reasoning_tokens: 25, total_tokens: 140, cost_usd: 0.001 },
        outcome: { status: 'completed' },
      };
    }
    if (spec.role === 'character') {
      return {
        finalContent: JSON.stringify({ inner_monologue: '观察潮汐', public_action: '林栖舟检查航图。' }),
        modelName: 'test-char',
        usage: { prompt_tokens: 80, completion_tokens: 30, reasoning_tokens: 15, total_tokens: 110, cost_usd: 0.0005 },
        outcome: { status: 'completed' },
      };
    }
    return {
      finalContent: `本回合结束。\n{"action_outcomes":[{"character_id":${c1.id},"status":"succeeded"}]}`,
      modelName: 'test-gm',
      usage: { prompt_tokens: 120, completion_tokens: 50, reasoning_tokens: 30, total_tokens: 170, cost_usd: 0.0012 },
      outcome: { status: 'completed' },
    };
  };

  const sim = await orchestrator.runSimulation({
    bookId,
    premise: '测试默认预算与提示词',
    characterIds: [c1.id],
    turns: 1,
    offscreenEnabled: false,
    headlessRunner: mockRunner,
  });

  assert.equal(sim.status, 'finished');
  assert.ok(seenSpecs.length >= 3);
  assert.ok(seenSpecs.every(s => s.maxResultChars === 64000), 'default simulation maxResultChars must be 64000');
  assert.ok(
    seenSpecs.find(s => s.role === 'game_master').systemPrompt.includes('不要调用批量读取'),
    'GM_SYSTEM_PROMPT must instruct GM not to call bulk read tools'
  );
  assert.ok(
    seenObsPrompts[0].includes('无需调用读取类工具'),
    'obsPrompt must instruct GM to respond directly without read tools'
  );

  // Verify reasoning_tokens persisted in llm_calls
  const llmRows = db.all('SELECT scope, simulation_id, reasoning_tokens, cost_usd FROM llm_calls WHERE simulation_id = ? ORDER BY id ASC', [sim.id]);
  assert.equal(llmRows.length, 3);
  assert.deepEqual(llmRows.map(r => r.reasoning_tokens), [25, 15, 30]);

  // Explicit override must still be respected
  const overrideSpecs = [];
  await orchestrator.runSimulation({
    bookId,
    premise: '显式覆盖测试',
    characterIds: [c1.id],
    turns: 1,
    offscreenEnabled: false,
    budgets: { maxResultChars: 9999 },
    headlessRunner: async (messages, spec) => {
      overrideSpecs.push(spec.maxResultChars);
      return mockRunner(messages, spec);
    },
  });
  assert.ok(overrideSpecs.every(v => v === 9999), 'explicit maxResultChars override must be honored');
});

test('orchestrator with runAgentHeadless logs exactly one llm_calls row per call with simulation_id, cost_usd, and reasoning_tokens', async t => {
  await createIsolatedDb(t);
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('单行日志测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const c1 = characters.createCharacter(bookId, { name: '苏微澜', role: '主角' }).character;

  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', 'sk-test-fake')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'https://llm-test.local/v1')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'deepseek-reasoner')");

  const stub = installFetchStub();
  t.after(() => stub.restore());

  const responses = [
    '苏微澜在档案局外观察风向。',
    JSON.stringify({ inner_monologue: '保持警惕', public_action: '苏微澜整理密档。' }),
    `裁决完成。\n{"action_outcomes":[{"character_id":${c1.id},"status":"succeeded"}]}`,
  ];
  for (const content of responses) {
    stub.responders.push(() => makeSseResponse([
      { choices: [{ delta: { role: 'assistant', content } }] },
      {
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 40,
          total_tokens: 140,
          completion_tokens_details: { reasoning_tokens: 18 },
        },
      },
    ]));
  }

  const sim = await orchestrator.runSimulation({
    bookId,
    premise: '验证 runAgentHeadless 单行日志',
    characterIds: [c1.id],
    turns: 1,
    offscreenEnabled: false,
  });

  assert.equal(sim.status, 'finished');
  assert.equal(stub.calls.length, 3);

  const allRows = db.all('SELECT scope, simulation_id, prompt_tokens, completion_tokens, reasoning_tokens, cost_usd FROM llm_calls ORDER BY id ASC');
  assert.equal(allRows.length, 3, `expected exactly 3 llm_calls rows (no double-logging), got ${allRows.length}: ${JSON.stringify(allRows)}`);
  for (const row of allRows) {
    assert.ok(row.scope.startsWith('simulation:'), `expected simulation:* scope, got ${row.scope}`);
    assert.equal(row.simulation_id, sim.id);
    assert.ok(Number(row.cost_usd) > 0, 'cost_usd must be positive');
    assert.equal(Number(row.reasoning_tokens), 18, 'reasoning_tokens must be preserved');
  }
});

test('proseRenderer and storylinePlanner pass reasoning-safe maxOutputTokens and providerOptions to generateText', async t => {
  await createIsolatedDb(t);
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('渲染规划测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const c1 = characters.createCharacter(bookId, { name: '林栖舟', role: '主角' }).character;

  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', 'sk-test-fake')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'https://llm-test.local/v1')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'deepseek-reasoner')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('disable_thinking_models', 'deepseek-reasoner')");

  const sim = await orchestrator.runSimulation({
    bookId,
    premise: '青岚码头测绘',
    characterIds: [c1.id],
    turns: 1,
    offscreenEnabled: false,
    headlessRunner: async (_messages, spec) => {
      if (spec.role === 'game_master' && spec.targetCharacterId) {
        return { finalContent: '码头风起。', modelName: 'mock', outcome: { status: 'completed' } };
      }
      if (spec.role === 'character') {
        return { finalContent: JSON.stringify({ inner_monologue: '检查潮汐', public_action: '林栖舟校准航图。' }), modelName: 'mock', outcome: { status: 'completed' } };
      }
      return { finalContent: `航图完成。\n{"action_outcomes":[{"character_id":${c1.id},"status":"succeeded"}]}`, modelName: 'mock', outcome: { status: 'completed' } };
    },
  });

  const stub = installFetchStub();
  t.after(() => stub.restore());

  stub.responders.push(() => new Response(JSON.stringify({
    id: 'chatcmpl-plan',
    object: 'chat.completion',
    created: 1,
    model: 'deepseek-reasoner',
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: JSON.stringify({
          candidates: [
            { candidateId: 'c1', title: '主线', angle: 'causal', summary: '顺叙', beats: [{ beatId: 'b1', title: '校准', summary: '林栖舟校准航图', sourceTurnIds: [1], narrativeOrder: 1 }] },
            { candidateId: 'c2', title: '人物线', angle: 'character', summary: '倒叙', beats: [{ beatId: 'b2', title: '风起', summary: '码头风起', sourceTurnIds: [1], narrativeOrder: 1 }] },
          ],
        }),
      },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  }), { status: 200, headers: { 'content-type': 'application/json' } }));

  stub.responders.push(() => new Response(JSON.stringify({
    id: 'chatcmpl-prose',
    object: 'chat.completion',
    created: 1,
    model: 'deepseek-reasoner',
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: JSON.stringify({
          prose: '青岚码头风声渐紧，林栖舟俯身校准航图。',
          sceneMetadata: { title: '码头校准', abstract_act: '校准航图' },
        }),
      },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  }), { status: 200, headers: { 'content-type': 'application/json' } }));

  const storyline = await storylinePlanner.planSimulationStoryline(sim.id, { bookId, useLlm: true });
  assert.ok(storyline.candidates.length >= 2);

  const render = await proseRenderer.renderSimulationProse(sim.id, {
    bookId,
    povCharacterId: c1.id,
    storylineId: storyline.id,
    styleEnabled: false,
  });
  assert.ok(render.renderedProse.includes('林栖舟'));

  assert.equal(stub.calls.length, 2);
  const planBody = stub.calls[0].body;
  const proseBody = stub.calls[1].body;
  assert.ok((planBody.max_completion_tokens || planBody.max_tokens) >= 4096, 'storylinePlanner must request >= 4096 output tokens');
  assert.equal(planBody.enable_thinking, false, 'storylinePlanner must forward providerOptions requestOverrides');
  assert.deepEqual(planBody.thinking, { type: 'disabled' }, 'storylinePlanner must forward thinking:{type:"disabled"}');
  assert.ok((proseBody.max_completion_tokens || proseBody.max_tokens) >= 6000, 'proseRenderer must request >= 6000 output tokens');
  assert.equal(proseBody.enable_thinking, false, 'proseRenderer must forward providerOptions requestOverrides');
  assert.deepEqual(proseBody.thinking, { type: 'disabled' }, 'proseRenderer must forward thinking:{type:"disabled"}');
});

test('corpus.js aligns extraction-target chapter text with extChA and extChB for both 20 and 30 chapters', async () => {
  for (const chapterCount of [20, 30]) {
    const location = createTempLocation();
    await db.init({ filePath: location.filePath });
    try {
      const corpus = seedGoldenCorpus(db, { chapters: chapterCount });
      assert.equal(corpus.chapterCount, chapterCount);
      assert.equal(corpus.extractionCases.length, 2);

      const caseA = corpus.extractionCases[0];
      const caseB = corpus.extractionCases[1];
      assert.equal(caseA.chapter.number, Math.min(24, chapterCount - 1));
      assert.equal(caseB.chapter.number, Math.min(30, chapterCount));

      for (const expected of caseA.expectedProposals) {
        assert.ok(
          caseA.chapter.content.includes(expected.source_quote),
          `chapters=${chapterCount}: extChA (Ch${caseA.chapter.number}) must contain quote "${expected.source_quote}"`
        );
      }
      for (const expected of caseB.expectedProposals) {
        assert.ok(
          caseB.chapter.content.includes(expected.source_quote),
          `chapters=${chapterCount}: extChB (Ch${caseB.chapter.number}) must contain quote "${expected.source_quote}"`
        );
      }
    } finally {
      cleanup(location);
    }
  }
});

test('run-world-model-acceptance parses --turns, supports custom turn counts, and fails fast in live mode without credentials', async t => {
  assert.equal(parseArgs([]).turns, 10);
  assert.equal(parseArgs(['--turns=4']).turns, 4);
  assert.equal(parseArgs(['--turns', '6']).turns, 6);

  // Custom --turns in mock mode with skipStability
  const { report } = await runWorldModelAcceptance({
    mode: 'mock',
    chapters: 20,
    turns: 3,
    skipStability: true,
  });
  assert.equal(report.verdicts.executedStagesPassed, true);
  assert.equal(report.verdicts.allStagesExecuted, false);
  assert.equal(report.verdicts.allPassed, false);
  assert.equal(report.verdicts.fullAcceptanceCertified, false);
  assert.equal(report.stages.stage6StabilityArchive.status, 'skipped');
  assert.equal(report.stages.stage6StabilityArchive.passed, null);
  assert.equal(report.inputs.turns, 3);
  assert.equal(report.stages.stage2ThirtyDayOffscreen.turnsExecuted, 3);
  assert.ok(report.stages.stage2ThirtyDayOffscreen.worldDayReached >= 30);

  // Live mode without credentials throws a clear error
  const savedEnv = {
    NOVEL_EVAL_API_KEY: process.env.NOVEL_EVAL_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  };
  delete process.env.NOVEL_EVAL_API_KEY;
  delete process.env.OPENAI_API_KEY;
  t.after(() => {
    if (savedEnv.NOVEL_EVAL_API_KEY !== undefined) process.env.NOVEL_EVAL_API_KEY = savedEnv.NOVEL_EVAL_API_KEY;
    if (savedEnv.OPENAI_API_KEY !== undefined) process.env.OPENAI_API_KEY = savedEnv.OPENAI_API_KEY;
  });

  await assert.rejects(
    () => runWorldModelAcceptance({ mode: 'live', skipStability: true }),
    /NOVEL_EVAL_API_KEY/
  );
});

test('disable-thinking emits both enable_thinking:false and thinking:{type:"disabled"} while preserving reasoning capabilities and default no-op', async t => {
  await createIsolatedDb(t);

  // Default (unconfigured): no thinking-off fields injected
  const defaultOpts = buildModelOptions({ model: 'deepseek-reasoner', settings: {}, operation: 'chat' });
  assert.deepEqual(defaultOpts.requestOverrides, {});
  assert.equal(defaultOpts.omitTemperature, true);
  assert.equal(defaultOpts.useMaxCompletionTokens, true);

  // Explicit disableThinking:true works even when settings list is empty
  const explicitOpts = buildModelOptions({ model: 'o3', settings: {}, operation: 'agent', disableThinking: true });
  assert.deepEqual(explicitOpts.requestOverrides, {
    enable_thinking: false,
    thinking: { type: 'disabled' },
  });
  assert.equal(explicitOpts.omitTemperature, true, 'o3 capability flags must be preserved');
  assert.equal(explicitOpts.useMaxCompletionTokens, true, 'o3 capability flags must be preserved');

  // Configured via settings.disable_thinking_models -> llm gateway sends both fields and preserves reasoning rewrites
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', 'sk-test-fake')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'https://llm-test.local/v1')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'deepseek-reasoner')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('disable_thinking_models', 'deepseek-reasoner')");

  const stub = installFetchStub();
  t.after(() => stub.restore());

  stub.responders.push(() => new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }), { status: 200, headers: { 'content-type': 'application/json' } }));

  await llm.callLLMFull([{ role: 'user', content: 'ping' }], { maxTokens: 2000, temperature: 0.2 });
  assert.equal(stub.calls.length, 1);
  const sentConfigured = stub.calls[0].body;
  assert.equal(sentConfigured.enable_thinking, false);
  assert.deepEqual(sentConfigured.thinking, { type: 'disabled' });
  assert.equal(Object.hasOwn(sentConfigured, 'temperature'), false, 'reasoning model must still omit temperature');
  assert.equal(sentConfigured.max_completion_tokens, 2000, 'reasoning model must still use max_completion_tokens');

  // Clear setting: default call omits thinking-off fields, explicit disableThinking:true injects both
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('disable_thinking_models', '')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'gpt-4o')");

  stub.responders.push(() => new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: 'plain' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }), { status: 200, headers: { 'content-type': 'application/json' } }));
  stub.responders.push(() => new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: '{"json":1}' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }), { status: 200, headers: { 'content-type': 'application/json' } }));

  await llm.callLLMFull([{ role: 'user', content: 'normal' }], { maxTokens: 1000, temperature: 0.5 });
  await llm.callLLMFull([{ role: 'user', content: 'json' }], { maxTokens: 1000, temperature: 0.1, disableThinking: true });

  const sentPlain = stub.calls[1].body;
  assert.equal(Object.hasOwn(sentPlain, 'enable_thinking'), false);
  assert.equal(Object.hasOwn(sentPlain, 'thinking'), false);
  assert.equal(sentPlain.temperature, 0.5);
  assert.equal(sentPlain.max_tokens, 1000);

  const sentExplicit = stub.calls[2].body;
  assert.equal(sentExplicit.enable_thinking, false);
  assert.deepEqual(sentExplicit.thinking, { type: 'disabled' });
  assert.equal(sentExplicit.temperature, 0.1);
  assert.equal(sentExplicit.max_tokens, 1000);
});

test('chapter-extract-stage1 uses 8000/16000 token budgets and recovers via compact fallback on empty or truncated JSON', async t => {
  await createIsolatedDb(t);
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('一阶段预算与截断兜底测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const hero = characters.createCharacter(bookId, { name: '林青', role: '主角' }).character;
  const chapterId = Number(db.run(
    "INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第三十章', '林青抵达北港灯塔，接过旧海图。', 30)",
    [bookId]
  ).lastInsertRowid);
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const chapter = db.get('SELECT * FROM chapters WHERE id = ?', [chapterId]);

  assert.equal(STAGE1_INITIAL_MAX_TOKENS, 8000);
  assert.equal(STAGE1_RETRY_MAX_TOKENS, 16000);
  assert.equal(STAGE1_FALLBACK_MAX_TOKENS, 16000);

  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', 'sk-test-fake')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'https://llm-test.local/v1')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'deepseek-reasoner')");

  const stub = installFetchStub();
  t.after(() => stub.restore());

  // Attempt 1 (8000): empty content because reasoning consumed budget
  stub.responders.push(() => new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: '', reasoning_content: '长思考' }, finish_reason: 'length' }],
    usage: { prompt_tokens: 500, completion_tokens: 8000, completion_tokens_details: { reasoning_tokens: 7990 } },
  }), { status: 200, headers: { 'content-type': 'application/json' } }));

  // Attempt 2 (16000): truncated JSON output
  stub.responders.push(() => new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: '{"proposals":[{"title":"林青抵达北港","summary":"截断' }, finish_reason: 'length' }],
    usage: { prompt_tokens: 500, completion_tokens: 16000, completion_tokens_details: { reasoning_tokens: 15800 } },
  }), { status: 200, headers: { 'content-type': 'application/json' } }));

  // Attempt 3 (16000 compact fallback): valid JSON succeeds
  stub.responders.push(() => new Response(JSON.stringify({
    choices: [{
      message: {
        role: 'assistant',
        content: JSON.stringify({
          proposals: [{
            title: '林青抵达北港灯塔',
            summary: '抵达北港灯塔',
            paragraph_index: 0,
            source_quote: '林青抵达北港灯塔',
            changes: [{
              change_kind: 'character_state',
              subject_ref: String(hero.id),
              field_key: 'location',
              old_value: null,
              new_value: '北港灯塔',
            }],
          }],
        }),
      },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 520, completion_tokens: 220 },
  }), { status: 200, headers: { 'content-type': 'application/json' } }));

  const result = await extractChapterProposals(book, chapter, '林青抵达北港灯塔。', null, { enableStage2: false });
  assert.equal(result.warning, null);
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].title, '林青抵达北港灯塔');

  assert.equal(stub.calls.length, 3);
  assert.equal(stub.calls[0].body.max_completion_tokens, 8000);
  assert.equal(stub.calls[1].body.max_completion_tokens, 16000);
  assert.equal(stub.calls[2].body.max_completion_tokens, 16000);
  assert.ok(
    stub.calls[2].body.messages[0].content.includes('精简且完整的合法 JSON'),
    'Attempt 3 fallback must include compact JSON instruction'
  );

  // Non-truncation schema error on attempt 2 must not trigger attempt 3
  const schemaCalls = [];
  const schemaRes = await extractChapterProposals(book, chapter, '摘要', async (_messages, meta) => {
    schemaCalls.push(meta);
    return { content: JSON.stringify({ unexpected: true }) };
  }, { enableStage2: false });
  assert.equal(schemaRes.proposals.length, 0);
  assert.match(schemaRes.warning, /缺少 proposals 数组/);
  assert.equal(schemaCalls.length, 2, 'non-truncation schema error should stop after 2 attempts');
});

test('orchestrator scales multi-turn maxDurationMs linearly with turn count, caps at 30min, and honors explicit override', async t => {
  await createIsolatedDb(t);
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('推演时长缩放测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const c1 = characters.createCharacter(bookId, { name: '林栖舟', role: '主角' }).character;

  // Pure helper scaling & cap checks
  assert.equal(orchestrator.computeDefaultSimMaxDurationMs(1), 180_000);
  assert.equal(orchestrator.computeDefaultSimMaxDurationMs(3), 540_000);
  assert.equal(orchestrator.computeDefaultSimMaxDurationMs(10), 1_800_000);
  assert.equal(orchestrator.computeDefaultSimMaxDurationMs(20), orchestrator.MAX_SIM_DURATION_CAP_MS);

  const mockRunner = async (_messages, spec) => {
    if (spec.role === 'game_master' && spec.targetCharacterId) {
      return { finalContent: '港湾平静。', modelName: 'test-gm', outcome: { status: 'completed' } };
    }
    if (spec.role === 'character') {
      return {
        finalContent: JSON.stringify({ inner_monologue: '观察', public_action: '林栖舟巡视码头。' }),
        modelName: 'test-char',
        outcome: { status: 'completed' },
      };
    }
    return {
      finalContent: `回合完成。\n{"action_outcomes":[{"character_id":${c1.id},"status":"succeeded"}]}`,
      modelName: 'test-gm',
      outcome: { status: 'completed' },
    };
  };

  // 1-turn simulation -> 180s
  const sim1 = await orchestrator.runSimulation({
    bookId,
    premise: '单回合推演',
    characterIds: [c1.id],
    turns: 1,
    offscreenEnabled: false,
    headlessRunner: mockRunner,
  });
  assert.equal(sim1.budgets.maxDurationMs, 180_000);
  assert.equal(sim1.budgets.turnMaxDurationMs, 180_000);

  // 3-turn simulation -> 3 * 180s = 540s
  const sim3 = await orchestrator.runSimulation({
    bookId,
    premise: '三回合推演',
    characterIds: [c1.id],
    turns: 3,
    offscreenEnabled: false,
    headlessRunner: mockRunner,
  });
  assert.equal(sim3.budgets.maxDurationMs, 540_000);
  assert.equal(sim3.budgets.turnMaxDurationMs, 180_000);

  // Explicit override must be honored verbatim
  const simCustom = await orchestrator.runSimulation({
    bookId,
    premise: '自定义总时长推演',
    characterIds: [c1.id],
    turns: 3,
    offscreenEnabled: false,
    budgets: { maxDurationMs: 420_000 },
    headlessRunner: mockRunner,
  });
  assert.equal(simCustom.budgets.maxDurationMs, 420_000);
  assert.equal(simCustom.budgets.turnMaxDurationMs, 420_000);
});
