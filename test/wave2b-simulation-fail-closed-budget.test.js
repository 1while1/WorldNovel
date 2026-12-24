const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const sim = require('../server/simulation/orchestrator');
const disclosureGate = require('../server/domain/disclosureGate');
const simulationControl = require('../server/domain/simulationControl');
const { estimateTokens, resolveContextWindow } = require('../server/llm');

async function useTempDb() {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  return { location, cleanup };
}

function seedSimpleBook(title = 'Wave2B测试书') {
  const bookId = Number(db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const chapterId = Number(
    db.run(
      'INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, ?, ?, ?)',
      [bookId, '第一章', '夜雨连绵，古宅灯火微明。', 1]
    ).lastInsertRowid
  );
  const aliceRes = characters.createCharacter(bookId, {
    name: '林雾',
    role: '主角',
    personality: '冷静克制',
  });
  const bobRes = characters.createCharacter(bookId, {
    name: '沈舟',
    role: '搭档',
    personality: '敏锐直率',
  });
  const alice = aliceRes.character || aliceRes;
  const bob = bobRes.character || bobRes;
  return { bookId, chapterId, alice, bob };
}

test('Wave 2B.1: parseCharacterDualChannelOutput fails closed without leaking inner_monologue or raw JSON', () => {
  const SECRET = '绝密内心独白_SECRET_991';
  const truncatedRaw = `{"inner_monologue":"${SECRET}","public_action":"我正准备`;
  const parsedTrunc = sim.parseCharacterDualChannelOutput(truncatedRaw, null, { finishReason: 'length' });
  assert.equal(parsedTrunc.structured, false);
  assert.equal(parsedTrunc.truncated, true);
  assert.equal(parsedTrunc.publicAction, '');
  assert.equal(parsedTrunc.innerMonologue, '');
  assert.ok(!parsedTrunc.publicAction.includes(SECRET));

  const malformedRaw = `{"inner_monologue":"${SECRET}", "public_action": 12345`;
  const parsedMalformed = sim.parseCharacterDualChannelOutput(malformedRaw, null);
  assert.equal(parsedMalformed.structured, false);
  assert.equal(parsedMalformed.publicAction, '');
  assert.equal(parsedMalformed.innerMonologue, '');

  const missingAction = JSON.stringify({ inner_monologue: SECRET });
  const parsedMissing = sim.parseCharacterDualChannelOutput(missingAction, null);
  assert.equal(parsedMissing.structured, false);
  assert.equal(parsedMissing.publicAction, '');
  assert.equal(parsedMissing.innerMonologue, '');

  const valid = sim.parseCharacterDualChannelOutput(
    JSON.stringify({
      inner_monologue: SECRET,
      public_action: '我轻轻合上卷宗，望向门外雨幕。',
    }),
    null,
    { finishReason: 'stop' }
  );
  assert.equal(valid.structured, true);
  assert.equal(valid.truncated, false);
  assert.equal(valid.innerMonologue, SECRET);
  assert.equal(valid.publicAction, '我轻轻合上卷宗，望向门外雨幕。');
});

test('Wave 2B.1b: character parse retry bumps maxOutputTokens, caps retry messages to 1 redacted pair, and falls back to REDACTED_ACTION_TEXT', async (t) => {
  const { location, cleanup } = await useTempDb();
  t.after(() => {
    sim.clearSessions();
    cleanup(location);
  });

  const { bookId, chapterId, alice, bob } = seedSimpleBook('角色重试与脱敏测试');
  const LEAK_SECRET = '绝对不能泄露的内心秘密_LEAK_777';
  const aliceAttempts = [];
  const bobAttempts = [];

  const res = await sim.runSimulation({
    bookId,
    characterIds: [alice.id, bob.id],
    premise: '两人在旧书房核对线索。',
    turns: 1,
    chapterId,
    headlessRunner: async (messages, opts) => {
      if (opts.role === 'game_master' && opts.targetCharacterId) {
        return { finalContent: '书房灯光昏黄，桌案上摆着封漆残片。', modelName: 'gm-mock', finishReason: 'stop' };
      }
      if (opts.role === 'character' && opts.viewerCharacterId === alice.id) {
        aliceAttempts.push({
          maxOutputTokens: opts.maxOutputTokens,
          messageCount: messages.length,
          serialized: JSON.stringify(messages),
        });
        if (aliceAttempts.length <= 2) {
          // Attempts 1 & 2: truncated / malformed JSON containing sensitive inner_monologue
          return {
            finalContent: `{"inner_monologue":"${LEAK_SECRET}","public_action":"半截输出`,
            finishReason: aliceAttempts.length === 1 ? 'length' : 'stop',
            truncated: aliceAttempts.length === 1,
            modelName: 'actor-mock',
          };
        }
        // Attempt 3 (2nd retry): valid dual-channel JSON
        return {
          finalContent: JSON.stringify({
            inner_monologue: '终于稳住心神。',
            public_action: '我拿起放大镜细看火漆印纹。',
          }),
          finishReason: 'stop',
          modelName: 'actor-mock',
        };
      }
      if (opts.role === 'character' && opts.viewerCharacterId === bob.id) {
        bobAttempts.push({
          maxOutputTokens: opts.maxOutputTokens,
          messageCount: messages.length,
          serialized: JSON.stringify(messages),
        });
        // Exhaust all retries (initial + MAX_CHAR_PARSE_RETRIES = 3 attempts) with malformed JSON
        return {
          finalContent: `{"inner_monologue":"${LEAK_SECRET}","public_action":`,
          finishReason: 'length',
          truncated: true,
          modelName: 'actor-mock',
        };
      }
      // GM resolution
      return {
        finalContent: `${JSON.stringify({
          action_outcomes: [
            { character_id: alice.id, status: 'succeeded' },
            { character_id: bob.id, status: 'partial' },
          ],
        })}\n林雾辨认出火漆徽记，沈舟在一旁保持沉默。`,
        finishReason: 'stop',
        modelName: 'gm-mock',
      };
    },
  });

  assert.equal(res.status, 'finished');
  assert.equal(aliceAttempts.length, 3, 'Alice should succeed on 2nd retry (3rd attempt)');
  assert.equal(bobAttempts.length, sim.MAX_CHAR_PARSE_RETRIES + 1, 'Bob should stop after MAX_CHAR_PARSE_RETRIES retries');

  // Verify maxOutputTokens bumped across retries
  assert.ok(aliceAttempts[1].maxOutputTokens >= aliceAttempts[0].maxOutputTokens);
  assert.ok(aliceAttempts[2].maxOutputTokens >= aliceAttempts[1].maxOutputTokens);

  // Verify retry message accumulation is capped at 1 base + 1 compact redacted retry pair (<= 3 messages)
  for (const attempt of [...aliceAttempts, ...bobAttempts]) {
    assert.ok(attempt.messageCount <= 3, `Expected <= 3 messages, got ${attempt.messageCount}`);
    assert.ok(!attempt.serialized.includes(LEAK_SECRET), 'Retry messages must never leak inner_monologue or rawContent');
    assert.ok(!attempt.serialized.includes('半截输出'), 'Retry messages must never echo raw partial JSON');
  }

  // Verify Bob fell back to safe REDACTED_ACTION_TEXT wait action without leaking inner_monologue
  const turn1 = res.transcript[0];
  const bobEntry = turn1.actions.find(a => Number(a.characterId) === bob.id);
  assert.ok(bobEntry, 'Bob action entry must exist');
  assert.equal(bobEntry.action, sim.REDACTED_ACTION_TEXT);
  assert.equal(bobEntry.actionType, 'wait');
  assert.ok(!JSON.stringify(res.transcript).includes(LEAK_SECRET), 'Transcript must never leak failed inner_monologue');
});

test('Wave 2B.2: GM resolve and Critic parsers + compact JSON-only repair + fail-closed recovery', async (t) => {
  // Unit assertions for explicit { structured, truncated }
  const unstructuredGm = sim.parseGmActionOutcomes('纯粹的叙事正文，没有任何 JSON。', [{ id: 1 }]);
  assert.equal(unstructuredGm.structured, false);
  assert.equal(unstructuredGm.truncated, false);
  assert.deepEqual(unstructuredGm.outcomes, []);

  const truncGm = sim.parseGmActionOutcomes(
    '{"action_outcomes":[{"character_id":1,"status":"succeeded"}]}',
    [{ id: 1 }],
    { finishReason: 'length' }
  );
  assert.equal(truncGm.structured, false);
  assert.equal(truncGm.truncated, true);

  const unstructuredBeat = sim.parseBeatVerdict('没有任何节拍 JSON');
  assert.equal(unstructuredBeat.structured, false);
  assert.equal(unstructuredBeat.truncated, false);

  const unstructuredCritic = sim.parseCriticVerdict('看起来不错，继续吧');
  assert.equal(unstructuredCritic.structured, false);
  assert.equal(unstructuredCritic.action, 'pause_for_author');

  const truncCritic = sim.parseCriticVerdict('{"action":"approve"}', { finishReason: 'length' });
  assert.equal(truncCritic.structured, false);
  assert.equal(truncCritic.truncated, true);
  assert.equal(truncCritic.action, 'pause_for_author');

  const { location, cleanup } = await useTempDb();
  t.after(() => {
    sim.clearSessions();
    cleanup(location);
  });

  const { bookId, chapterId, alice } = seedSimpleBook('GM与Critic修复及FailClosed测试');

  // Case A: GM resolve returns unstructured text -> repair succeeds -> Critic returns garbage + repair fails -> pause_for_author
  let gmResolvePromptSeen = '';
  let gmRepairCalls = 0;
  let criticCalls = 0;
  let criticRepairCalls = 0;

  const criticFailSim = await sim.runSimulation({
    bookId,
    characterIds: [alice.id],
    premise: '林雾独自推演案卷。',
    turns: 1,
    chapterId,
    includeCritic: true,
    headlessRunner: async (messages, opts) => {
      const promptText = messages.map(m => m.content).join('\n');
      if (opts.role === 'game_master' && opts.targetCharacterId) {
        return { finalContent: '案卷散落一桌。', modelName: 'gm-mock', finishReason: 'stop' };
      }
      if (opts.role === 'character') {
        return {
          finalContent: JSON.stringify({ inner_monologue: '检查日期。', public_action: '我翻开案卷扉页核对日期。' }),
          modelName: 'actor-mock',
          finishReason: 'stop',
        };
      }
      if (opts.role === 'game_master') {
        if (promptText.includes('【结构化裁决修复】')) {
          gmRepairCalls += 1;
          assert.equal(opts.maxSteps, 1, 'GM repair call must be single-step JSON-only');
          assert.ok(opts.maxOutputTokens >= 1024, 'GM repair call must reserve >= 1024 output tokens');
          return {
            finalContent: JSON.stringify({
              action_outcomes: [{ character_id: alice.id, status: 'succeeded', blocker_reason: '', world_constraint: '' }],
            }),
            modelName: 'gm-mock',
            finishReason: 'stop',
          };
        }
        gmResolvePromptSeen = promptText;
        // Return unstructured prose without JSON header
        return { finalContent: '林雾核对了案卷日期，发现时间对不上。', modelName: 'gm-mock', finishReason: 'stop' };
      }
      if (opts.role === 'critic') {
        if (promptText.includes('【评论员裁决修复】')) {
          criticRepairCalls += 1;
          return { finalContent: '仍然不是合法 JSON', modelName: 'critic-mock', finishReason: 'length', truncated: true };
        }
        criticCalls += 1;
        return { finalContent: '这段不错，但没输出 JSON', modelName: 'critic-mock', finishReason: 'stop' };
      }
      return { finalContent: '', modelName: 'mock' };
    },
  });

  assert.ok(
    gmResolvePromptSeen.includes('必须先在回复最开头输出一行严格结构化 JSON 裁决头'),
    'gm_resolve prompt must instruct header-first JSON before prose'
  );
  assert.equal(gmRepairCalls, 1, 'Unstructured gm_resolve must trigger exactly 1 compact repair call');
  assert.equal(criticCalls, 1);
  assert.equal(criticRepairCalls, 1, 'Unstructured critic must trigger 1 compact repair call');
  assert.equal(criticFailSim.status, 'paused', 'Persistent critic parse failure must fail closed to pause_for_author');

  // Case B: GM resolve AND its repair both fail -> retries turn up to maxTurnRetries then pauses fail-closed
  let gmResolveAttempts = 0;
  let gmRepairAttempts = 0;
  const gmFailSim = await sim.runSimulation({
    bookId,
    characterIds: [alice.id],
    premise: '测试主持人持续无结构化输出。',
    turns: 1,
    chapterId,
    maxTurnRetries: 1,
    headlessRunner: async (messages, opts) => {
      const promptText = messages.map(m => m.content).join('\n');
      if (opts.role === 'game_master' && opts.targetCharacterId) {
        return { finalContent: '室内安静。', modelName: 'gm-mock', finishReason: 'stop' };
      }
      if (opts.role === 'character') {
        return {
          finalContent: JSON.stringify({ inner_monologue: '观察四周。', public_action: '我环顾四周。' }),
          modelName: 'actor-mock',
          finishReason: 'stop',
        };
      }
      if (opts.role === 'game_master') {
        if (promptText.includes('【结构化裁决修复】')) {
          gmRepairAttempts += 1;
          return { finalContent: '依然无法输出 JSON', modelName: 'gm-mock', finishReason: 'length', truncated: true };
        }
        gmResolveAttempts += 1;
        return { finalContent: '只有一段普通叙述，缺少结构化头。', modelName: 'gm-mock', finishReason: 'stop' };
      }
      return { finalContent: '', modelName: 'mock' };
    },
  });

  assert.equal(gmResolveAttempts, 2, 'GM resolve should run initial attempt + 1 turn retry');
  assert.equal(gmRepairAttempts, 2, 'Each failed GM resolve attempt should attempt 1 compact repair');
  assert.equal(gmFailSim.status, 'paused', 'Exhausted GM resolve structure failures must pause fail-closed');
  assert.equal(gmFailSim.pauseReason, 'gm_resolution_unstructured');
});

test('Wave 2B.3: disclosureGate runLlmSemanticCheck uses verification budget >= 2048, bounds inputs, retries at >= 4096, and fails closed', async (t) => {
  const { location, cleanup } = await useTempDb();
  t.after(() => cleanup(location));

  // 1. Verify CJK-aware input bounding against resolveContextWindow()
  const hugeResponse = '机密案卷线索与人物对话记录。'.repeat(12000);
  const hugeSecrets = Array.from({ length: 80 }, (_, idx) => ({
    factId: `secret:${idx}`,
    violationType: 'first_order_leak',
    summary: `第${idx}条高度机密情报：${'不可外泄的细节。'.repeat(200)}`,
  }));
  const boundedDefault = disclosureGate.boundDisclosurePayload(hugeResponse, hugeSecrets, {}, { model: 'gpt-4o-mini' });
  const ctxWindow = resolveContextWindow('gpt-4o-mini');
  assert.equal(boundedDefault.contextWindow, ctxWindow);
  assert.ok(
    boundedDefault.estimatedTokens <= boundedDefault.inputBudget,
    'Bounded disclosure payload must fit within resolved model input budget'
  );
  const boundedSmall = disclosureGate.boundDisclosurePayload(hugeResponse, hugeSecrets, {}, { contextWindow: 8192 });
  assert.ok(boundedSmall.payload.response.length < hugeResponse.length, 'Oversized responseText must be trimmed for smaller contextWindow');
  assert.ok(boundedSmall.payload.gated_secrets.length < hugeSecrets.length, 'Oversized gatedSecrets must be bounded for smaller contextWindow');
  assert.ok(
    estimateTokens(JSON.stringify(boundedSmall.payload)) < 8192,
    'Bounded disclosure payload must fit within 8192 context window'
  );

  // 2. Verify initial call uses >= 2048 tokens, retries once at >= 4096 on LLM_EMPTY_OUTPUT, and succeeds on valid retry JSON
  const { bookId } = seedSimpleBook('披露门禁语义校验测试');
  const retryCalls = [];
  const recovered = await disclosureGate.runLlmSemanticCheck(
    bookId,
    '林雾平静地倒了一杯茶，没有提及任何密信。',
    [{ factId: 'secret:1', violationType: 'first_order_leak', summary: '青鸾七号暗号' }],
    {
      model: 'deepseek-reasoner',
      _callLLMFull: async (_messages, callOpts) => {
        retryCalls.push(callOpts);
        if (retryCalls.length === 1) {
          const err = new Error('empty output');
          err.code = 'LLM_EMPTY_OUTPUT';
          throw err;
        }
        return {
          content: JSON.stringify({ leaked: false, leaked_fact_ids: [], reason: '未提及受控事实' }),
          finishReason: 'stop',
          truncated: false,
        };
      },
    }
  );
  assert.equal(retryCalls.length, 2);
  assert.ok(retryCalls[0].maxTokens >= 2048, `Initial verification budget must be >= 2048, got ${retryCalls[0].maxTokens}`);
  assert.ok(retryCalls[1].maxTokens >= 4096, `Retry verification budget must be >= 4096, got ${retryCalls[1].maxTokens}`);
  assert.equal(recovered.passed, true);
  assert.equal(recovered.blocked, false);

  // 3. Verify persistent failure (truncation / malformed JSON on both attempts) fails closed
  const failCalls = [];
  const failedClosed = await disclosureGate.runLlmSemanticCheck(
    bookId,
    '林雾若有所思地看着窗外。',
    [{ factId: 'secret:2', violationType: 'first_order_leak', summary: '幕后黑手身份' }],
    {
      model: 'deepseek-reasoner',
      _callLLMFull: async (_messages, callOpts) => {
        failCalls.push(callOpts);
        return {
          content: '{"leaked": false, "leaked_fact_ids": [',
          finishReason: 'length',
          truncated: true,
        };
      },
    }
  );
  assert.equal(failCalls.length, 2);
  assert.ok(failCalls[0].maxTokens >= 2048);
  assert.ok(failCalls[1].maxTokens >= 4096);
  assert.equal(failedClosed.passed, false, 'Persistent parse/truncation failure must fail closed');
  assert.equal(failedClosed.blocked, true);
  assert.equal(failedClosed.parseError, true);
});

test('Wave 2B.4: charAttendedHistory stays bounded across 20+ turns with 6 recent verbatim turns + episodic summary', async (t) => {
  const { location, cleanup } = await useTempDb();
  t.after(() => {
    sim.clearSessions();
    cleanup(location);
  });

  // Unit test buildBoundedCharacterHistory directly over 25 turns
  const history25 = Array.from({ length: 25 }, (_, i) => `【第 ${i + 1} 回合】${'书房内雨声淅沥，众人围绕密函展开试探与推演。'.repeat(25)}`);
  const bounded = sim.buildBoundedCharacterHistory(history25, { model: 'gpt-4o-mini' });
  assert.equal(bounded.summarizedCount, 25 - sim.CHAR_HISTORY_RECENT_TURNS);
  assert.equal(bounded.recentCount, sim.CHAR_HISTORY_RECENT_TURNS);
  assert.ok(bounded.text.includes('早期经历压缩摘要'), 'Should include compact episodic summary for older turns');
  assert.ok(bounded.text.includes('【第 25 回合】'), 'Should retain latest turn verbatim');
  assert.ok(bounded.text.includes('【第 20 回合】'), 'Should retain 6th-latest turn verbatim');
  assert.ok(!bounded.text.includes(history25[18]), 'Older turns must not appear verbatim in recent window');
  assert.ok(bounded.estimatedTokens < resolveContextWindow('gpt-4o-mini') * 0.25, 'Bounded history must stay within context budget');

  // Integration test: 20-turn simulation verifying per-character attended history stays bounded
  const { bookId, chapterId, alice } = seedSimpleBook('长程20回合历史有界测试');
  const obsPromptTokensByTurn = [];
  let lastTurnObsPrompt = '';

  const longSim = await sim.runSimulation({
    bookId,
    characterIds: [alice.id],
    premise: '二十回合连续推演测试。',
    turns: 20,
    chapterId,
    headlessRunner: async (messages, opts) => {
      if (opts.role === 'game_master' && opts.targetCharacterId) {
        const prompt = messages.map(m => m.content).join('\n');
        obsPromptTokensByTurn.push({ turn: opts.turn, tokens: estimateTokens(prompt) });
        if (opts.turn === 20) lastTurnObsPrompt = prompt;
        return {
          finalContent: `第${opts.turn}回合现场观察：${'古宅走廊回荡脚步声，灯影摇曳不定。'.repeat(6)}`,
          modelName: 'gm-mock',
          finishReason: 'stop',
        };
      }
      if (opts.role === 'character') {
        return {
          finalContent: JSON.stringify({
            inner_monologue: `第${opts.turn}回合内心判断。`,
            public_action: `第${opts.turn}回合，我记录下新的走廊线索。`,
          }),
          modelName: 'actor-mock',
          finishReason: 'stop',
        };
      }
      return {
        finalContent: `${JSON.stringify({
          action_outcomes: [{ character_id: alice.id, status: 'succeeded' }],
        })}\n第${opts.turn}回合公开裁决：${'线索逐步拼合，局势暗流涌动。'.repeat(6)}`,
        modelName: 'gm-mock',
        finishReason: 'stop',
      };
    },
  });

  assert.equal(longSim.status, 'finished');
  assert.equal(obsPromptTokensByTurn.length, 20);
  const t10 = obsPromptTokensByTurn.find(x => x.turn === 10).tokens;
  const t20 = obsPromptTokensByTurn.find(x => x.turn === 20).tokens;
  assert.ok(t20 < t10 * 1.45, `Turn 20 observation prompt tokens (${t20}) should stay bounded near Turn 10 (${t10})`);
  assert.ok(lastTurnObsPrompt.includes('早期经历压缩摘要'), 'Turn 20 observation prompt must include episodic summary');
  assert.ok(lastTurnObsPrompt.includes('第 19 回合：'), 'Turn 20 observation prompt must keep recent turns verbatim');
});

test('Wave 2B.5: pre-call token budget check pauses before dispatching runner when estimated prompt + reserve exceeds maxTokens', async (t) => {
  const { location, cleanup } = await useTempDb();
  t.after(() => {
    sim.clearSessions();
    cleanup(location);
  });

  const { bookId, chapterId, alice } = seedSimpleBook('预算前置拦截测试');

  // Direct unit check on simulationControl.checkAndConsumeBudget dryRun + reservedTokens
  const sessionId = 'sim_precheck_unit';
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO simulation_sessions
     (id, book_id, premise, characters_json, turns, current_turn, status, max_tokens, used_tokens, created_at, updated_at)
     VALUES (?, ?, ?, '[]', 1, 0, 'running', 500, 100, ?, ?)`,
    [sessionId, bookId, 'precheck', now, now]
  );
  const precheckFail = simulationControl.checkAndConsumeBudget(db, sessionId, {
    reservedTokens: 450,
    dryRun: true,
  });
  assert.equal(precheckFail.allowed, false);
  assert.ok(precheckFail.exceeded.includes('max_tokens'));
  // dryRun must NOT mutate used_tokens
  const rowAfterDryRun = db.get('SELECT used_tokens, used_llm_calls FROM simulation_sessions WHERE id = ?', [sessionId]);
  assert.equal(Number(rowAfterDryRun.used_tokens), 100);
  assert.equal(Number(rowAfterDryRun.used_llm_calls), 0);

  // Integration test: tight maxTokens (200) < prompt + reserved output tokens -> 0 runner calls dispatched!
  let runnerCalls = 0;
  const budgetSim = await sim.runSimulation({
    bookId,
    characterIds: [alice.id],
    premise: '这是一段很长的推演前提，用来验证前置预算检查在调用模型之前就拦截并暂停。',
    turns: 1,
    chapterId,
    maxTokens: 200,
    headlessRunner: async () => {
      runnerCalls += 1;
      return { finalContent: '不应被调用', modelName: 'mock', finishReason: 'stop' };
    },
  });

  assert.equal(runnerCalls, 0, 'Runner must NOT be dispatched when pre-call projected tokens exceed maxTokens');
  assert.equal(budgetSim.status, 'paused');
  assert.equal(budgetSim.pauseReason, 'budget_exhausted');
});

test('Wave 2B.6: simulation LLM calls persist real finish_reason, truncated, error_code, output_reserve, reasoning_tokens, simulation_id, cost_usd, and scope via llmCallLog', async (t) => {
  const { location, cleanup } = await useTempDb();
  t.after(() => {
    sim.clearSessions();
    cleanup(location);
  });

  const { bookId, chapterId, alice } = seedSimpleBook('统一遥测落库测试');

  const res = await sim.runSimulation({
    bookId,
    characterIds: [alice.id],
    premise: '验证统一 llmCallLog 遥测落库字段。',
    turns: 1,
    chapterId,
    headlessRunner: async (_messages, opts) => {
      if (opts.role === 'game_master' && opts.targetCharacterId) {
        return {
          finalContent: '雨夜寂静无声。',
          modelName: 'deepseek-reasoner',
          finishReason: 'stop',
          truncated: false,
          usage: {
            inputTokens: 120,
            outputTokens: 60,
            totalTokens: 220,
            reasoningTokens: 40,
          },
          costUsd: 0.0012,
        };
      }
      if (opts.role === 'character') {
        return {
          finalContent: JSON.stringify({
            inner_monologue: '先观察再行动。',
            public_action: '我推开半扇木窗向外张望。',
          }),
          modelName: 'deepseek-reasoner',
          finishReason: 'stop',
          truncated: false,
          usage: {
            inputTokens: 300,
            outputTokens: 110,
            totalTokens: 490,
            reasoningTokens: 80,
          },
          costUsd: 0.0025,
        };
      }
      return {
        finalContent: `${JSON.stringify({
          action_outcomes: [{ character_id: alice.id, status: 'succeeded' }],
        })}\n林雾看到院中无人。`,
        modelName: 'deepseek-reasoner',
        finishReason: 'stop',
        truncated: false,
        usage: {
          inputTokens: 250,
          outputTokens: 90,
          totalTokens: 390,
          reasoningTokens: 50,
        },
        costUsd: 0.0018,
      };
    },
  });

  assert.equal(res.status, 'finished');

  // Also test direct recordSimulationLlmCall with truncated + errorCode
  sim.recordSimulationLlmCall({
    bookId,
    simId: res.id,
    role: 'gm_resolve',
    modelName: 'deepseek-reasoner',
    finishReason: 'length',
    truncated: true,
    errorCode: 'LLM_EMPTY_OUTPUT',
    outputReserve: 4096,
    promptTokens: 500,
    completionTokens: 1200,
    reasoningTokens: 1200,
    costUsd: 0.0042,
    durationMs: 320,
    status: 'error',
  });

  const rows = db.all('SELECT * FROM llm_calls WHERE simulation_id = ? ORDER BY id ASC', [res.id]);
  assert.ok(rows.length >= 4, `Expected at least 4 llm_calls rows for simulation, got ${rows.length}`);

  for (const row of rows) {
    assert.ok(String(row.scope).startsWith('simulation:'), `Expected simulation:* scope, got ${row.scope}`);
    assert.equal(row.simulation_id, res.id);
    assert.ok(Number(row.output_reserve) > 0, `Expected positive output_reserve, got ${row.output_reserve}`);
  }

  const charRow = rows.find(r => String(r.scope) === 'simulation:character');
  assert.ok(charRow, 'Should record character action call');
  assert.equal(charRow.finish_reason, 'stop');
  assert.equal(Number(charRow.truncated), 0);
  assert.equal(Number(charRow.reasoning_tokens), 80);
  assert.ok(Math.abs(Number(charRow.cost_usd) - 0.0025) < 1e-6);

  const errRow = rows.find(r => r.error_code === 'LLM_EMPTY_OUTPUT');
  assert.ok(errRow, 'Should record truncated/error call with real telemetry fields');
  assert.equal(errRow.finish_reason, 'length');
  assert.equal(Number(errRow.truncated), 1);
  assert.equal(Number(errRow.output_reserve), 4096);
  assert.equal(Number(errRow.reasoning_tokens), 1200);
  assert.ok(Math.abs(Number(errRow.cost_usd) - 0.0042) < 1e-6);
});
