// Wave 3: Deterministic 6-Caller Reasoning-Starvation Fault-Injection & Telemetry Contract Suite.
// Offline, mocked LLM transport (zero external API calls).
// Simulates finish_reason='length', empty visible content with full reasoning_tokens, and truncated JSON
// across all 6 structured callers:
//   1. server/domain/consistencyVerifier.js
//   2. server/domain/chapterSummaryProposals.js
//   3. server/simulation/orchestrator.js
//   4. server/simulation/storylinePlanner.js
//   5. server/simulation/proseRenderer.js
//   6. server/conversations/compression.js
// Verifies 100% retry recovery or explicit fail-closed error handling, plus strict llm_calls telemetry.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { installFetchStub } = require('./helpers/llm-stub');
const { seedBook } = require('../server/migrations/001-character-hub');
const llmCallLog = require('../server/llmCallLog');
const characters = require('../server/domain/characters');
const conversationSvc = require('../server/conversations/service');
const consistencyVerifier = require('../server/domain/consistencyVerifier');
const chapterSummaryProposals = require('../server/domain/chapterSummaryProposals');
const orchestrator = require('../server/simulation/orchestrator');
const storylinePlanner = require('../server/simulation/storylinePlanner');
const proseRenderer = require('../server/simulation/proseRenderer');
const compression = require('../server/conversations/compression');

async function initDb(t) {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  llmCallLog.resetLogFailureCount();
  t.after(() => {
    orchestrator.clearSessions();
    cleanup(location);
  });
  return location;
}

function seedSettings(overrides = {}) {
  const defaults = {
    base_url: 'http://stub.local/v1',
    api_base_url: 'http://stub.local/v1',
    api_key: 'sk-wave3-fault-test',
    model: 'deepseek-v4-flash',
    model_name: 'deepseek-v4-flash',
    context_window: '16384',
    ...overrides,
  };
  for (const [k, v] of Object.entries(defaults)) {
    db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [k, String(v)]);
  }
}

function makeChatResponse(content, {
  finishReason = 'stop',
  reasoning = '',
  promptTokens = 240,
  completionTokens = 120,
  reasoningTokens = 0,
  model = 'deepseek-v4-flash',
} = {}) {
  const message = { role: 'assistant', content };
  if (reasoning) message.reasoning_content = reasoning;
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-wave3-fault',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: finishReason }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
        ...(reasoningTokens > 0
          ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } }
          : {}),
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

function assertTelemetryContract(rows, { expectedScopes = [], requireSimulationId = false } = {}) {
  assert.equal(llmCallLog.getLogFailureCount(), 0, 'llmCallLog failure counter must remain 0');
  assert.ok(rows.length > 0, 'at least one llm_calls row must be recorded');
  for (const row of rows) {
    assert.ok(typeof row.scope === 'string' && row.scope.length > 0, 'scope must be non-empty');
    const cause = llmCallLog.usageCause(row.scope);
    assert.notEqual(cause, 'other', `scope "${row.scope}" must classify to a specific usageCause, not "other"`);
    assert.ok(row.truncated === 0 || row.truncated === 1, 'truncated must be 0 or 1');
    if (row.finish_reason === 'length') {
      assert.equal(row.truncated, 1, `scope "${row.scope}" with finish_reason=length must record truncated=1`);
    }
    assert.ok(typeof row.error_code === 'string', 'error_code column must be a string');
    assert.ok(Number.isFinite(Number(row.reasoning_tokens)) && Number(row.reasoning_tokens) >= 0, 'reasoning_tokens must be non-negative');
    assert.ok(Number.isFinite(Number(row.cost_usd)) && Number(row.cost_usd) >= 0, 'cost_usd must be non-negative');
    if (requireSimulationId) {
      assert.ok(row.simulation_id && String(row.simulation_id).length > 0, `scope "${row.scope}" must persist simulation_id`);
    }
  }
  for (const scope of expectedScopes) {
    assert.ok(rows.some(r => r.scope === scope), `expected llm_calls row with scope="${scope}"`);
  }
}

async function seedSimFixture(bookId) {
  const hero = characters.createCharacter(bookId, { name: '林栖舟', role: '主角' }).character;
  const ally = characters.createCharacter(bookId, { name: '沈青羽', role: '同伴' }).character;
  const sim = await orchestrator.runSimulation({
    bookId,
    premise: '北港雾夜调查走私账册',
    characterIds: [hero.id, ally.id],
    turns: 2,
    offscreenEnabled: false,
    headlessRunner: async (_messages, spec) => {
      if (spec.role === 'game_master' && spec.targetCharacterId) {
        return { finalContent: '码头浓雾弥漫，潮声拍岸。', modelName: 'test-gm', finishReason: 'stop' };
      }
      if (spec.role === 'character') {
        return {
          finalContent: JSON.stringify({
            inner_monologue: `机密独白_${spec.turnIndex || 1}`,
            public_action: `${spec.characterName || '林栖舟'}在北港栈桥核对货箱火漆。`,
          }),
          modelName: 'test-char',
          finishReason: 'stop',
        };
      }
      return {
        finalContent: `${JSON.stringify({
          action_outcomes: [
            { character_id: hero.id, status: 'succeeded' },
            { character_id: ally.id, status: 'succeeded' },
          ],
        })}\n两人完成本轮查探。`,
        modelName: 'test-gm',
        finishReason: 'stop',
      };
    },
  });
  return { sim, hero, ally };
}

test('Caller 1 (consistencyVerifier): recovers from empty reasoning-starvation & fails closed on persistent truncated JSON with full telemetry', async t => {
  await initDb(t);
  seedSettings();
  const stub = installFetchStub();
  t.after(() => stub.restore());

  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('一致性注入测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const chapterContent = '林栖舟右手持刀走进北港仓库，发现失踪的火漆印章。';
  const chId = Number(
    db.run(
      'INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, ?, ?, 1)',
      [bookId, '第一章', chapterContent]
    ).lastInsertRowid
  );
  const evidenceSearch = async () => ({
    hits: [
      { anchor: 'ev:canon:1', title: '前文正典', quote: '林栖舟此前在北港负伤，右手无法握刀。', trustClass: 'canonical' },
    ],
  });

  // Fault A: Stage 1 (claims) hits empty visible content + full reasoning_tokens + finish_reason='length' -> callLLMFull retries & recovers;
  // Stage 2 (verify) hits truncated JSON + finish_reason='length' -> verifier retries & recovers.
  stub.responders.push(() =>
    makeChatResponse('', {
      finishReason: 'length',
      reasoning: '正在思考如何拆分原子声明…'.repeat(20),
      completionTokens: 512,
      reasoningTokens: 512,
    })
  );
  stub.responders.push(() =>
    makeChatResponse(
      JSON.stringify({
        claims: [
          {
            subject: '林栖舟',
            claim: '林栖舟右手持刀走进北港仓库',
            category: 'character_state',
            entity_names: ['林栖舟'],
            source_excerpt: '林栖舟右手持刀走进北港仓库',
          },
        ],
      }),
      { finishReason: 'stop', completionTokens: 90, reasoningTokens: 20 }
    )
  );
  stub.responders.push(() =>
    makeChatResponse('{"findings":[{"category":"character_state","severity":"warning"', {
      finishReason: 'length',
      completionTokens: 256,
      reasoningTokens: 180,
    })
  );
  stub.responders.push(() =>
    makeChatResponse(JSON.stringify({ findings: [] }), { finishReason: 'stop', completionTokens: 40 })
  );

  const recovered = await consistencyVerifier.runTier2Verification(bookId, {
    chapterId: chId,
    title: '第一章',
    content: chapterContent,
    evidenceSearch,
  });
  assert.ok(Array.isArray(recovered.findings), 'recovered verification must return findings array');
  assert.equal(stub.calls.length, 4, 'both starvation and truncated JSON must trigger retry recovery');

  // Fault B: Persistent truncated JSON must fail closed (never silent empty pass)
  stub.responders.push(() =>
    makeChatResponse('{"claims":[{"claim":"未闭合', { finishReason: 'length', completionTokens: 300, reasoningTokens: 240 })
  );
  stub.responders.push(() =>
    makeChatResponse('{"claims":[{"claim":"仍未闭合', { finishReason: 'length', completionTokens: 400, reasoningTokens: 320 })
  );
  await assert.rejects(
    () => consistencyVerifier.runTier2Verification(bookId, { chapterId: chId, title: '第一章', content: chapterContent, evidenceSearch }),
    err => err && (err.code === 'CONSISTENCY_LLM_TRUNCATED' || err.code === 'LLM_TRUNCATED_OUTPUT')
  );

  const rows = db.all('SELECT * FROM llm_calls WHERE book_id = ? ORDER BY id ASC', [bookId]);
  assertTelemetryContract(rows, { expectedScopes: ['consistency-decompose', 'consistency-verify'] });
  assert.ok(rows.some(r => r.finish_reason === 'length' && r.truncated === 1 && r.reasoning_tokens === 512));
  assert.ok(rows.some(r => r.error_code === 'LLM_EMPTY_OUTPUT'));
});

test('Caller 2 (chapterSummaryProposals): recovers from reasoning starvation & truncated JSON in Stage 1/Stage 2 and logs classified telemetry', async t => {
  await initDb(t);
  seedSettings();
  const stub = installFetchStub();
  t.after(() => stub.restore());

  const now = new Date().toISOString();
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('章节抽取注入测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const hero = characters.createCharacter(bookId, { name: '林栖舟', role: '主角' }).character;
  const content = '林栖舟在北港码头打开铁盒，取出半块青铜罗盘，决定连夜前往钟楼。';
  const chId = Number(
    db.run(
      'INSERT INTO chapters (book_id, title, content, sort_order, updated_at) VALUES (?, ?, ?, 1, ?)',
      [bookId, '第一章·铁盒', content, now]
    ).lastInsertRowid
  );
  const book = { id: bookId, title: '章节抽取注入测试' };
  const chapter = { id: chId, chapter_number: 1, title: '第一章·铁盒', content };

  // Stage 1 attempt 1: empty visible content + full reasoning_tokens + finish_reason='length'
  stub.responders.push(() =>
    makeChatResponse('', {
      finishReason: 'length',
      reasoning: '分析章节事件中…'.repeat(25),
      completionTokens: 600,
      reasoningTokens: 600,
    })
  );
  // Stage 1 retry: valid proposal JSON with concrete change
  stub.responders.push(() =>
    makeChatResponse(
      JSON.stringify({
        proposals: [
          {
            title: '林栖舟取得青铜罗盘',
            summary: '林栖舟在北港码头打开铁盒取出半块青铜罗盘',
            paragraph_index: 0,
            source_quote: '林栖舟在北港码头打开铁盒，取出半块青铜罗盘',
            changes: [
              {
                change_kind: 'character_state',
                subject_ref: String(hero.id),
                field_key: 'location',
                old_value: null,
                new_value: '北港码头',
              },
            ],
          },
        ],
      }),
      { finishReason: 'stop', completionTokens: 140, reasoningTokens: 30 }
    )
  );
  // Stage 2 attempt 1: truncated JSON + finish_reason='length'
  stub.responders.push(() =>
    makeChatResponse('{"mental_changes":[{"character_id":1,"belief":"未闭合', {
      finishReason: 'length',
      completionTokens: 200,
      reasoningTokens: 160,
    })
  );
  // Stage 2 retry: valid JSON
  stub.responders.push(() =>
    makeChatResponse(
      JSON.stringify({
        mental_changes: [],
      }),
      { finishReason: 'stop', completionTokens: 110 }
    )
  );

  const res = await chapterSummaryProposals.extractChapterProposals(book, chapter, '林栖舟取得罗盘。');
  assert.ok(Array.isArray(res.proposals) && res.proposals.length >= 1, 'Stage 1 must recover and create proposal');
  assert.equal(stub.calls.length, 4, 'both Stage 1 empty-reasoning and Stage 2 truncated JSON must recover via retry');

  const rows = db.all('SELECT * FROM llm_calls WHERE book_id = ? ORDER BY id ASC', [bookId]);
  assertTelemetryContract(rows, { expectedScopes: ['chapter-extract-stage1', 'chapter-extract-stage2'] });
  assert.ok(rows.some(r => r.scope === 'chapter-extract-stage1' && r.finish_reason === 'length' && r.truncated === 1 && r.reasoning_tokens === 600));
  assert.ok(rows.some(r => r.scope === 'chapter-extract-stage2' && r.finish_reason === 'length' && r.truncated === 1));
});

test('Caller 3 (simulation/orchestrator): fail-closed on character/GM/critic starvation & unified llmCallLog telemetry without raw SQL', async t => {
  await initDb(t);
  seedSettings();

  // Contract check: recordSimulationLlmCall must not use raw SQL INSERT INTO llm_calls or hardcode finish_reason='stop'
  const orchSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'simulation', 'orchestrator.js'), 'utf8');
  const fnStart = orchSrc.indexOf('function recordSimulationLlmCall(');
  assert.ok(fnStart >= 0, 'recordSimulationLlmCall must exist in orchestrator.js');
  const fnBody = orchSrc.slice(fnStart, fnStart + 1400);
  assert.ok(!/INSERT\s+INTO\s+llm_calls/i.test(fnBody), 'recordSimulationLlmCall must not execute raw SQL INSERT INTO llm_calls');
  assert.ok(fnBody.includes('llmCallLog.record('), 'recordSimulationLlmCall must route through llmCallLog.record');
  assert.ok(!/finish_reason\s*=\s*'stop'/i.test(fnBody), 'recordSimulationLlmCall must not hardcode finish_reason=stop');

  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('推演注入测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const chId = Number(
    db.run('INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, ?, ?, 1)', [bookId, '第一章', '夜雨连绵。']).lastInsertRowid
  );
  const hero = characters.createCharacter(bookId, { name: '林栖舟', role: '主角' }).character;
  const SECRET = '绝密内心独白_STARVATION_SECRET';
  let charCalls = 0;

  const simRes = await orchestrator.runSimulation({
    bookId,
    chapterId: chId,
    characterIds: [hero.id],
    premise: '林栖舟在阁楼排查暗账。',
    turns: 1,
    includeCritic: true,
    headlessRunner: async (messages, spec) => {
      if (spec.role === 'game_master' && spec.targetCharacterId) {
        return {
          finalContent: '阁楼灯光微弱。',
          modelName: 'deepseek-v4-flash',
          finishReason: 'stop',
          usage: { promptTokens: 120, completionTokens: 40, reasoningTokens: 0 },
        };
      }
      if (spec.role === 'character') {
        charCalls += 1;
        if (charCalls === 1) {
          // Empty visible content with full reasoning_tokens + finish_reason='length'
          return {
            finalContent: '',
            modelName: 'deepseek-v4-flash',
            finishReason: 'length',
            truncated: true,
            usage: { promptTokens: 300, completionTokens: 512, reasoningTokens: 512 },
          };
        }
        // Truncated JSON with sensitive inner_monologue -> must fail closed and never leak
        return {
          finalContent: `{"inner_monologue":"${SECRET}","public_action":"半截`,
          modelName: 'deepseek-v4-flash',
          finishReason: 'length',
          truncated: true,
          usage: { promptTokens: 320, completionTokens: 640, reasoningTokens: 500 },
        };
      }
      if (spec.role === 'critic') {
        // Critic starved with empty visible content + finish_reason='length' -> must fail closed to pause_for_author
        return {
          finalContent: '',
          modelName: 'deepseek-v4-flash',
          finishReason: 'length',
          truncated: true,
          usage: { promptTokens: 280, completionTokens: 512, reasoningTokens: 512 },
        };
      }
      // GM resolution
      return {
        finalContent: `${JSON.stringify({
          action_outcomes: [{ character_id: hero.id, status: 'partial' }],
        })}\n林栖舟暂缓行动。`,
        modelName: 'deepseek-v4-flash',
        finishReason: 'stop',
        usage: { promptTokens: 220, completionTokens: 80, reasoningTokens: 10 },
      };
    },
  });

  // Character exhausted retries -> fell back to safe REDACTED_ACTION_TEXT without leaking secret
  assert.ok(!JSON.stringify(simRes.transcript).includes(SECRET), 'transcript must never leak inner_monologue');
  assert.equal(simRes.transcript[0].actions[0].action, orchestrator.REDACTED_ACTION_TEXT);
  // Critic starved -> fail-closed paused (never silent approve)
  assert.equal(simRes.status, 'paused', 'starved critic must fail closed to paused');

  // Verify llm_calls telemetry for simulation roles
  const rows = db.all('SELECT * FROM llm_calls WHERE simulation_id = ? ORDER BY id ASC', [simRes.id]);
  assertTelemetryContract(rows, { requireSimulationId: true });
  assert.ok(rows.some(r => r.scope === 'simulation:character' && r.finish_reason === 'length' && r.truncated === 1 && r.reasoning_tokens === 512));
  assert.ok(rows.some(r => r.scope === 'simulation:critic' && r.finish_reason === 'length' && r.truncated === 1 && r.reasoning_tokens === 512));
});

test('Caller 4 (storylinePlanner): fails closed with explicit diagnostics on empty reasoning-starvation & truncated JSON + logs telemetry', async t => {
  await initDb(t);
  seedSettings();
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('故事线注入测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const { sim } = await seedSimFixture(bookId);

  const stub = installFetchStub();
  t.after(() => stub.restore());

  // Fault A: empty visible content + full reasoning_tokens + finish_reason='length'
  stub.responders.push(() =>
    makeChatResponse('', {
      finishReason: 'length',
      reasoning: '推演分支规划思考…'.repeat(25),
      completionTokens: 512,
      reasoningTokens: 512,
    })
  );
  const emptyRes = await storylinePlanner.planSimulationStoryline(sim.id, {
    bookId,
    turnRange: { from: 1, to: 2 },
    useLlm: true,
  });
  assert.equal(emptyRes.truncated, true);
  assert.equal(emptyRes.heuristicFallback, true);
  assert.equal(emptyRes.fallbackReason, 'llm_output_truncated');
  assert.ok(Array.isArray(emptyRes.candidates) && emptyRes.candidates.length >= 2);

  // Fault B: truncated JSON + finish_reason='length'
  stub.responders.push(() =>
    makeChatResponse('{"candidates":[{"title":"未闭合分支","summary":"', {
      finishReason: 'length',
      completionTokens: 256,
      reasoningTokens: 200,
    })
  );
  const truncRes = await storylinePlanner.planSimulationStoryline(sim.id, {
    bookId,
    turnRange: { from: 1, to: 2 },
    useLlm: true,
  });
  assert.equal(truncRes.truncated, true);
  assert.equal(truncRes.heuristicFallback, true);
  assert.equal(truncRes.fallbackReason, 'llm_output_truncated');

  const rows = db.all("SELECT * FROM llm_calls WHERE simulation_id = ? AND scope = 'storyline_plan' ORDER BY id ASC", [sim.id]);
  assertTelemetryContract(rows, { expectedScopes: ['storyline_plan'], requireSimulationId: true });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].finish_reason, 'length');
  assert.equal(rows[0].truncated, 1);
  assert.equal(rows[0].reasoning_tokens, 512);
});

test('Caller 5 (proseRenderer): continues on length truncation, rejects empty reasoning-starvation & broken JSON fail-closed + logs telemetry', async t => {
  await initDb(t);
  seedSettings();
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('渲染注入测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const { sim } = await seedSimFixture(bookId);

  const stub = installFetchStub();
  t.after(() => stub.restore());

  // Fault A: empty visible content + full reasoning_tokens + finish_reason='length' -> must fail closed with PROSE_RENDER_EMPTY
  stub.responders.push(() =>
    makeChatResponse('', {
      finishReason: 'length',
      reasoning: '构思开篇描写…'.repeat(20),
      completionTokens: 512,
      reasoningTokens: 512,
    })
  );
  await assert.rejects(
    () => proseRenderer.renderSimulationProse(sim.id, { bookId, turnRange: { from: 1, to: 2 }, styleEnabled: false }),
    err => err && err.code === 'PROSE_RENDER_EMPTY'
  );

  // Fault B: truncated raw JSON returned as prose -> must be rejected fail-closed with PROSE_RENDER_EMPTY
  stub.responders.push(() =>
    makeChatResponse('{"prose":"林栖舟推开木门，雾气涌入', {
      finishReason: 'length',
      completionTokens: 200,
      reasoningTokens: 120,
    })
  );
  await assert.rejects(
    () => proseRenderer.renderSimulationProse(sim.id, { bookId, turnRange: { from: 1, to: 2 }, styleEnabled: false }),
    err => err && err.code === 'PROSE_RENDER_EMPTY'
  );

  // Recovery C: length-truncated Markdown prose -> continues cleanly + metadata truncated JSON fails closed cleanly
  stub.responders.push(() =>
    makeChatResponse('北港的雾压低了栈桥的灯火。林栖舟停在货箱旁，', {
      finishReason: 'length',
      completionTokens: 300,
      reasoningTokens: 150,
    })
  );
  stub.responders.push(() =>
    makeChatResponse('低头辨认出箱盖边缘残存的暗红火漆印。', {
      finishReason: 'stop',
      completionTokens: 120,
    })
  );
  stub.responders.push(() =>
    makeChatResponse('{"title":"未闭合元信息', {
      finishReason: 'length',
      completionTokens: 100,
      reasoningTokens: 80,
    })
  );

  const okRender = await proseRenderer.renderSimulationProse(sim.id, {
    bookId,
    turnRange: { from: 1, to: 2 },
    styleEnabled: false,
  });
  assert.ok(okRender.renderedProse.includes('北港的雾压低了栈桥的灯火'));
  assert.ok(okRender.renderedProse.includes('暗红火漆印'));
  assert.equal(okRender.diagnostics.continuationsUsed, 1);

  const rows = db.all("SELECT * FROM llm_calls WHERE simulation_id = ? AND scope LIKE 'prose_render%' ORDER BY id ASC", [sim.id]);
  assertTelemetryContract(rows, {
    expectedScopes: ['prose_render', 'prose_render_continue', 'prose_render_metadata'],
    requireSimulationId: true,
  });
  assert.ok(rows.some(r => r.scope === 'prose_render' && r.finish_reason === 'length' && r.truncated === 1 && r.reasoning_tokens === 512));
});

test('Caller 6 (conversations/compression): recovers from reasoning starvation via retry escalation & fails closed atomically on persistent length truncation', async t => {
  await initDb(t);
  seedSettings();
  const stub = installFetchStub();
  t.after(() => stub.restore());

  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('压缩注入测试')").lastInsertRowid);
  const conv = conversationSvc.createConversation({ kind: 'writing', scope: 'book', bookId });
  for (let i = 1; i <= 6; i++) {
    conversationSvc.appendMessage({
      conversationId: conv.id,
      role: i % 2 === 1 ? 'user' : 'assistant',
      content: `压缩测试第${i}轮：` + '关于北港沉船暗账与角色动机的详细讨论内容。'.repeat(20),
    });
  }

  // Fault A: empty visible content + full reasoning_tokens + finish_reason='length' -> retries with escalated max_tokens and recovers
  stub.responders.push(() =>
    makeChatResponse('', {
      finishReason: 'length',
      reasoning: '整理对话要点…'.repeat(30),
      completionTokens: 512,
      reasoningTokens: 512,
    })
  );
  stub.responders.push(() =>
    makeChatResponse('【已确认的资料与设定】\n- 北港沉船暗账确认。\n【已执行的动作与结果】\n- 无。\n【未决问题】\n- 钟楼密室入口。\n【作者尚未采纳的设想】\n- 暂无。', {
      finishReason: 'stop',
      completionTokens: 120,
      reasoningTokens: 24,
    })
  );

  const recovered = await compression.compressConversation({ conversationId: conv.id, targetTokens: 50 });
  assert.ok(recovered.summaryId > 0, 'compaction must recover on retry');
  assert.equal(stub.calls.length, 2, 'empty reasoning starvation must trigger retry escalation');

  // Fault B: persistent length truncation -> fails closed atomically with zero DB mutations
  for (let i = 7; i <= 10; i++) {
    conversationSvc.appendMessage({
      conversationId: conv.id,
      role: i % 2 === 1 ? 'user' : 'assistant',
      content: `新增第${i}轮：` + '继续讨论第二章的钟楼对峙。'.repeat(20),
    });
  }
  const beforeCount = db.get('SELECT COUNT(*) AS n FROM conversation_summaries WHERE conversation_id = ?', [conv.id]).n;
  const beforeCompressed = db.get('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND compressed = 1', [conv.id]).n;

  stub.responders.push(() =>
    makeChatResponse('被截断的摘要片段', { finishReason: 'length', completionTokens: 400, reasoningTokens: 320 })
  );
  stub.responders.push(() =>
    makeChatResponse('重试仍被截断', { finishReason: 'length', completionTokens: 600, reasoningTokens: 480 })
  );

  await assert.rejects(
    () => compression.compressConversation({ conversationId: conv.id, targetTokens: 50 }),
    err => err && err.code === 'LLM_TRUNCATED_OUTPUT'
  );
  assert.equal(db.get('SELECT COUNT(*) AS n FROM conversation_summaries WHERE conversation_id = ?', [conv.id]).n, beforeCount, 'failed compaction must not insert summary row');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND compressed = 1', [conv.id]).n, beforeCompressed, 'failed compaction must not mark messages compressed');

  const rows = db.all('SELECT * FROM llm_calls WHERE book_id = ? ORDER BY id ASC', [bookId]);
  assertTelemetryContract(rows, { expectedScopes: ['conversation-compact'] });
  assert.ok(rows.some(r => r.scope === 'conversation-compact' && r.finish_reason === 'length' && r.truncated === 1 && r.reasoning_tokens === 512));
  assert.ok(rows.some(r => r.error_code === 'LLM_TRUNCATED_OUTPUT'));
});
