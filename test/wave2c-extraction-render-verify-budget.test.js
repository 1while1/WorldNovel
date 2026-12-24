const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { installFetchStub } = require('./helpers/llm-stub');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const ledger = require('../server/domain/storyLedger');
const orchestrator = require('../server/simulation/orchestrator');
const budgetedAiRunner = require('../server/simulation/budgetedAiRunner');
const proseRenderer = require('../server/simulation/proseRenderer');
const proseFactVerifier = require('../server/simulation/proseFactVerifier');
const storylinePlanner = require('../server/simulation/storylinePlanner');
const {
  extractChapterProposals,
  chunkNumberedChapterContent,
  loadBookExtractionContext,
} = require('../server/domain/chapterSummaryProposals');
const {
  runTier2Verification,
  decomposeAtomicClaims,
  collectCanonicalLedgerEntries,
  selectBalancedEvidence,
  chunkFullText,
  ONTOLOGY_CATEGORIES,
} = require('../server/domain/consistencyVerifier');
const { estimateTokens } = require('../server/contextBudget');

async function createIsolatedDb(t) {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => {
    orchestrator.clearSessions();
    cleanup(location);
  });
  return location;
}

function makeChatResponse(content, { finishReason = 'stop', promptTokens = 120, completionTokens = 60, reasoningTokens = 0 } = {}) {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-wave2c',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'gpt-4o-mini',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: finishReason,
        },
      ],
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

function seedSettings(overrides = {}) {
  const defaults = {
    api_base_url: 'http://stub.local/v1',
    api_key: 'sk-wave2c-test',
    model_name: 'gpt-4o-mini',
    context_window: '16384',
    disable_thinking_models: 'deepseek-reasoner,kimi-k2',
    ...overrides,
  };
  for (const [k, v] of Object.entries(defaults)) {
    db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [k, String(v)]);
  }
}

async function seedSimulationWithTurns(bookId, { turnCount = 3, longAction = false } = {}) {
  const hero = characters.createCharacter(bookId, { name: '林栖舟', role: '主角' }).character;
  const ally = characters.createCharacter(bookId, { name: '沈青羽', role: '同伴' }).character;

  const mockRunner = async (_messages, spec) => {
    if (spec.role === 'game_master' && spec.targetCharacterId) {
      return { finalContent: '码头浓雾弥漫，潮声拍岸。', modelName: 'test-gm', outcome: { status: 'completed' } };
    }
    if (spec.role === 'character') {
      const filler = longAction ? '他在雾中仔细排查每一艘停泊货船的编号与缆绳痕迹。'.repeat(60) : '';
      return {
        finalContent: JSON.stringify({
          inner_monologue: `机密内心独白_${spec.turnIndex || 1}`,
          public_action: `${spec.characterName || '林栖舟'}在北港码头检查账册并传递暗号。${filler}`,
        }),
        modelName: 'test-char',
        outcome: { status: 'completed' },
      };
    }
    return {
      finalContent: `第${spec.turnIndex || 1}回合完成，两人确认暗桩位置。\n{"action_outcomes":[{"character_id":${hero.id},"status":"succeeded"}]}`,
      modelName: 'test-gm',
      outcome: { status: 'completed' },
    };
  };

  const sim = await orchestrator.runSimulation({
    bookId,
    premise: '北港雾夜调查走私账册',
    characterIds: [hero.id, ally.id],
    turns: turnCount,
    offscreenEnabled: false,
    headlessRunner: mockRunner,
  });

  return { sim, hero, ally };
}

test('budgetedAiRunner enforces maxRetries: 0, forwards abortSignal & providerOptions, and logs success & error to llm_calls', async t => {
  await createIsolatedDb(t);
  seedSettings({ model_name: 'deepseek-reasoner', disable_thinking_models: 'deepseek-reasoner' });

  const capturedCalls = [];
  const abortController = new AbortController();

  const res = await budgetedAiRunner.runBudgetedGenerateText({
    role: 'verification',
    scope: 'prose_fact_verify',
    simulationId: 'sim_test_1',
    bookId: 1,
    system: '你是校验助手',
    prompt: '请检查事实',
    abortSignal: abortController.signal,
    modelClient: { id: 'fake-model' },
    generateTextImpl: async opts => {
      capturedCalls.push(opts);
      return {
        text: '{"items":[]}',
        finishReason: 'length',
        usage: { inputTokens: 210, outputTokens: 95, reasoningTokens: 12 },
      };
    },
  });

  assert.equal(capturedCalls.length, 1);
  assert.equal(capturedCalls[0].maxRetries, 0);
  assert.equal(capturedCalls[0].abortSignal, abortController.signal);
  assert.ok(capturedCalls[0].maxOutputTokens >= 1024);
  assert.ok(capturedCalls[0].providerOptions?.[budgetedAiRunner.PROVIDER_NAME], 'providerOptions must be attached');
  assert.deepEqual(capturedCalls[0].providerOptions[budgetedAiRunner.PROVIDER_NAME].thinking, { type: 'disabled' });

  assert.equal(res.finishReason, 'length');
  assert.equal(res.truncated, true);
  assert.equal(res.usage.promptTokens, 210);
  assert.equal(res.usage.completionTokens, 95);
  assert.equal(res.reasoningTokens, 12);

  const successRow = db.get("SELECT * FROM llm_calls WHERE scope = 'prose_fact_verify' ORDER BY id DESC LIMIT 1");
  assert.ok(successRow, 'success call must be recorded in llm_calls');
  assert.equal(successRow.finish_reason, 'length');
  assert.equal(successRow.truncated, 1);
  assert.equal(successRow.simulation_id, 'sim_test_1');
  assert.equal(successRow.prompt_tokens, 210);
  assert.equal(successRow.completion_tokens, 95);

  // Error path must also record to llm_calls with error_code
  await assert.rejects(
    () =>
      budgetedAiRunner.runBudgetedGenerateText({
        role: 'utility_json',
        scope: 'storyline_plan',
        simulationId: 'sim_test_err',
        system: '系统',
        prompt: '提示',
        modelClient: { id: 'fake-model' },
        generateTextImpl: async () => {
          const err = new Error('upstream timeout');
          err.code = 'UPSTREAM_TIMEOUT';
          throw err;
        },
      }),
    /upstream timeout/
  );

  const errRow = db.get("SELECT * FROM llm_calls WHERE scope = 'storyline_plan' ORDER BY id DESC LIMIT 1");
  assert.ok(errRow, 'error call must be recorded in llm_calls');
  assert.equal(errRow.error_code, 'UPSTREAM_TIMEOUT');
  assert.equal(errRow.simulation_id, 'sim_test_err');
});

test('proseRenderer parseRendererOutput rejects raw broken JSON and renderSimulationProse continues cleanly on finishReason === length', async t => {
  await createIsolatedDb(t);
  seedSettings();
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('渲染测试书')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const { sim } = await seedSimulationWithTurns(bookId, { turnCount: 2 });

  // 1. parseRendererOutput must NEVER return broken raw JSON as prose
  const brokenJson1 = '{"prose":"林栖舟推开木门，雾气涌入屋内，他盯着桌上的账册';
  const parsed1 = proseRenderer.parseRendererOutput(brokenJson1);
  assert.equal(parsed1.prose, '');
  assert.equal(parsed1.rejectedRawJson, true);

  const brokenJson2 = '```json\n{"prose": "未闭合的正文", "sceneMetadata": {"pov": "林栖舟"';
  const parsed2 = proseRenderer.parseRendererOutput(brokenJson2);
  assert.equal(parsed2.prose, '');
  assert.equal(parsed2.rejectedRawJson, true);

  const validPlainMarkdown = '北港的雾在子时最浓。\n\n林栖舟推开木门，桌上摊开着半本潮湿的账册。';
  const parsedPlain = proseRenderer.parseRendererOutput(validPlainMarkdown);
  assert.equal(parsedPlain.prose, validPlainMarkdown);
  assert.equal(parsedPlain.rejectedRawJson, false);

  // 2. renderSimulationProse with decoupled Markdown + continuation on finishReason === 'length' + separate metadata pass
  const stub = installFetchStub();
  t.after(() => stub.restore());
  // Call 1: initial prose truncated by length
  stub.responders.push(() => makeChatResponse('雾色压低了北港的屋檐。林栖舟停在栈桥尽头，听见潮水拍打船板。', { finishReason: 'length' }));
  // Call 2: continuation completes cleanly
  stub.responders.push(() => makeChatResponse('他抬起提灯，照见箱底露出的暗红火漆印，转身向沈青羽递出暗号。', { finishReason: 'stop' }));
  // Call 3: separate small structured sceneMetadata pass
  stub.responders.push(() =>
    makeChatResponse(
      JSON.stringify({
        title: '雾夜北港栈桥',
        abstract_act: '林栖舟在栈桥发现暗红火漆印并向沈青羽递出暗号',
        pov_character_id: null,
        location_label: '北港栈桥',
        story_time_label: '子时雾夜',
      }),
      { finishReason: 'stop' }
    )
  );

  const simId = sim.id;
  const render = await proseRenderer.renderSimulationProse(simId, {
    bookId,
    turnRange: { from: 1, to: 2 },
    styleEnabled: false,
  });

  assert.equal(stub.calls.length, 3, 'initial prose + 1 continuation + 1 metadata pass');
  assert.ok(render.renderedProse.includes('雾色压低了北港的屋檐'), 'initial segment retained');
  assert.ok(render.renderedProse.includes('照见箱底露出的暗红火漆印'), 'continuation segment stitched');
  assert.equal(proseRenderer.looksLikeRawJsonPayload(render.renderedProse), false);
  assert.equal(render.sceneMetadata.title, '雾夜北港栈桥');
  assert.equal(render.sceneMetadata.location_label, '北港栈桥');
  assert.equal(render.diagnostics.continuationsUsed, 1);
  assert.equal(render.diagnostics.truncated, false);

  const loggedScopes = db
    .all("SELECT scope, finish_reason, truncated FROM llm_calls WHERE simulation_id = ? AND scope LIKE 'prose_render%' ORDER BY id ASC", [simId])
    .map(r => `${r.scope}:${r.finish_reason}:${r.truncated}`);
  assert.deepEqual(loggedScopes, [
    'prose_render:length:1',
    'prose_render_continue:stop:0',
    'prose_render_metadata:stop:0',
  ]);
});

test('proseFactVerifier and storylinePlanner project compact bounded inputs, enforce budgetedAiRunner, and expose diagnostic metadata', async t => {
  await createIsolatedDb(t);
  seedSettings({
    model_name: 'deepseek-reasoner',
    disable_thinking_models: 'deepseek-reasoner',
    context_window: '8192',
  });
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('校验与故事线测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const { sim, hero } = await seedSimulationWithTurns(bookId, { turnCount: 5, longAction: true });

  // Render a prose draft via custom proseRunner so we can test verifySimulationRenderProse
  const simId = sim.id;
  const render = await proseRenderer.renderSimulationProse(simId, {
    bookId,
    turnRange: { from: 1, to: 5 },
    povCharacterId: hero.id,
    styleEnabled: false,
    proseRunner: async () => ({
      text: '林栖舟在北港码头检查账册并传递暗号。沈青羽随后确认了暗桩位置。',
      modelName: 'mock-render',
    }),
  });

  // 1. Verify compact projector bounds large inputs strictly within budget
  const hugeTurns = Array.from({ length: 12 }, (_, idx) => ({
    turnIndex: idx + 1,
    gmObservation: '浓雾笼罩港口。'.repeat(200),
    actions: [{ characterId: hero.id, characterName: hero.name, publicAction: '行动记录。'.repeat(300), innerMonologue: '内心独白。'.repeat(100) }],
    resolution: '回合裁决结果。'.repeat(200),
  }));
  const projectedVerify = proseFactVerifier.projectVerificationPayload({
    proseContent: '正文段落。'.repeat(500),
    selectedTurns: hugeTurns,
    stateRows: [],
    scratchpadProposals: [],
    pov: hero.name,
    povCharacterId: hero.id,
    tokenBudget: 1200,
  });
  assert.ok(projectedVerify.estimatedTokens <= 1400, `projected verify tokens (${projectedVerify.estimatedTokens}) must stay bounded`);
  assert.ok(projectedVerify.payload.proseContent.length > 0);
  assert.equal(projectedVerify.inputTruncated, true);

  const projectedStory = storylinePlanner.projectStorylinePayload({
    premise: '北港雾夜调查',
    selectedTurns: hugeTurns,
    stateRows: [],
    compressedTurns: [],
    openThreads: [],
    tokenBudget: 1200,
  });
  assert.ok(projectedStory.estimatedTokens <= 1400, `projected storyline tokens (${projectedStory.estimatedTokens}) must stay bounded`);
  assert.equal(projectedStory.inputTruncated, true);

  // 2. proseFactVerifier with useLlm: true routes through budgetedAiRunner, applies disable_thinking_models, logs to llm_calls, and exposes diagnostic metadata on truncation
  const stub = installFetchStub();
  t.after(() => stub.restore());
  stub.responders.push(() => makeChatResponse('{"items":[{"category":"state_conflict"', { finishReason: 'length' }));

  const verification = await proseFactVerifier.verifySimulationRenderProse(bookId, simId, render.id, {
    useLlm: true,
  });

  assert.equal(stub.calls.length, 1);
  assert.deepEqual(stub.calls[0].body.thinking, { type: 'disabled' }, 'disable_thinking_models must be applied');
  assert.ok(estimateTokens(JSON.stringify(stub.calls[0].body.messages)) <= 8192, 'fact verifier prompt must fit context window');
  assert.equal(verification.truncated, true);
  assert.equal(verification.heuristicFallback, true);
  assert.equal(verification.fallbackReason, 'llm_output_truncated');
  assert.ok(verification.diagnostics && verification.diagnostics.finishReason === 'length');

  const verifyLog = db.get("SELECT * FROM llm_calls WHERE scope = 'prose_fact_verify' ORDER BY id DESC LIMIT 1");
  assert.ok(verifyLog, 'prose_fact_verify must be logged to llm_calls');
  assert.equal(verifyLog.finish_reason, 'length');
  assert.equal(verifyLog.truncated, 1);

  // 3. storylinePlanner with useLlm: true routes through budgetedAiRunner, logs to llm_calls, and exposes diagnostic metadata on invalid JSON fallback
  stub.responders.push(() => makeChatResponse('{"candidates":[{"title":"未闭合', { finishReason: 'length' }));

  const storyline = await storylinePlanner.planSimulationStoryline(simId, {
    bookId,
    turnRange: { from: 1, to: 5 },
    useLlm: true,
  });

  assert.equal(stub.calls.length, 2);
  assert.deepEqual(stub.calls[1].body.thinking, { type: 'disabled' });
  assert.ok(estimateTokens(JSON.stringify(stub.calls[1].body.messages)) <= 8192, 'storyline planner prompt must fit context window');
  assert.equal(storyline.truncated, true);
  assert.equal(storyline.heuristicFallback, true);
  assert.equal(storyline.fallbackReason, 'llm_output_truncated');
  assert.ok(Array.isArray(storyline.candidates) && storyline.candidates.length >= 2, 'heuristic candidates still returned cleanly');

  const planLog = db.get("SELECT * FROM llm_calls WHERE scope = 'storyline_plan' ORDER BY id DESC LIMIT 1");
  assert.ok(planLog, 'storyline_plan must be logged to llm_calls');
  assert.equal(planLog.finish_reason, 'length');
  assert.equal(planLog.truncated, 1);
});

test('chapterSummaryProposals chunks chapters beyond 12,000 chars with preserved [pN] indices and ranks entities (>100) & threads (>50) by chapter relevance', async t => {
  await createIsolatedDb(t);
  seedSettings({ context_window: '16384' });
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('长章抽取测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const hero = characters.createCharacter(bookId, { name: '林青', role: '主角' }).character;

  // Seed > 110 world entities and > 60 open threads so the target items have IDs > 100 and > 50
  const now = new Date().toISOString();
  for (let i = 1; i <= 112; i++) {
    const name = i === 112 ? '玄铁罗盘' : `无关器物_${i}`;
    db.run(
      'INSERT INTO world_entities (book_id, name, entity_type, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [bookId, name, 'item', `描述_${i}`, now, now]
    );
  }
  const lateEntity = db.get("SELECT id, name FROM world_entities WHERE book_id = ? AND name = '玄铁罗盘'", [bookId]);
  assert.ok(lateEntity && lateEntity.id > 100, `expected late entity id > 100, got ${lateEntity?.id}`);

  for (let i = 1; i <= 62; i++) {
    const title = i === 62 ? '失落的玄铁罗盘秘图' : `旧伏笔_${i}`;
    db.run(
      "INSERT INTO story_threads (book_id, type, title, status, importance, summary, created_at, updated_at) VALUES (?, 'mystery', ?, 'open', 'normal', ?, ?, ?)",
      [bookId, title, `伏笔内容_${i}`, now, now]
    );
  }
  const lateThread = db.get("SELECT id, title FROM story_threads WHERE book_id = ? AND title = '失落的玄铁罗盘秘图'", [bookId]);
  assert.ok(lateThread && lateThread.id > 50, `expected late thread id > 50, got ${lateThread?.id}`);

  // Build a chapter > 15,000 chars where the decisive event happens at the very end (paragraph > 40)
  const paragraphs = [];
  for (let i = 0; i < 45; i++) {
    paragraphs.push(`第${i}段：青岚港雨声不止，林青沿着石阶缓缓巡视仓库与码头，排查每一处潮湿的封条与旧木箱，确认巡夜人的换班时间与灯火信号。`.repeat(6));
  }
  const finalIdx = paragraphs.length;
  paragraphs.push('终段真相：林青在密室石台找到了玄铁罗盘，并揭开了失落的玄铁罗盘秘图的真正去向。');
  const longChapterContent = paragraphs.join('\n\n');
  assert.ok(longChapterContent.length > 15000, `expected > 15000 chars, got ${longChapterContent.length}`);

  // 1. Chunking must preserve [pN] indices all the way to finalIdx
  const chunks = chunkNumberedChapterContent(longChapterContent, { maxTokens: 2500 });
  assert.ok(chunks.length >= 2, `expected >= 2 chunks, got ${chunks.length}`);
  const lastChunk = chunks[chunks.length - 1];
  assert.ok(lastChunk.text.includes(`[p${finalIdx}]`), `last chunk must preserve [p${finalIdx}]`);
  assert.equal(lastChunk.endParagraph, finalIdx);

  // 2. Relevance-ranked ontology catalog must include ID > 100 entity and ID > 50 thread while bounding total prompt catalog size
  const ctx = loadBookExtractionContext(db, bookId, 1, longChapterContent);
  assert.ok(ctx.worldEntities.some(e => e.id === lateEntity.id), 'mentioned entity with id > 100 must be ranked into catalog');
  assert.ok(ctx.openThreads.some(th => th.id === lateThread.id), 'mentioned thread with id > 50 must be ranked into catalog');
  assert.ok(ctx.worldEntities.length < 112, 'world entity catalog must be bounded rather than unbounded');
  assert.ok(ctx.openThreads.length < 62, 'open thread catalog must be bounded rather than unbounded');

  // 3. Full extractChapterProposals across chunks merges and extracts the tail paragraph past 12,000 chars,
  //    and retries when Stage 1 reports finishReason === 'length'
  const book = { id: bookId, title: '长章抽取测试' };
  const chId = Number(
    db.run(
      'INSERT INTO chapters (book_id, title, content, sort_order, updated_at) VALUES (?, ?, ?, 1, ?)',
      [bookId, '雾夜密室', longChapterContent, now]
    ).lastInsertRowid
  );
  const chapter = { id: chId, chapter_number: 1, title: '雾夜密室', content: longChapterContent };
  let stage1Calls = 0;
  let truncatedOnce = false;

  const result = await extractChapterProposals(
    book,
    chapter,
    '林青在密室找到玄铁罗盘。',
    async (messages, opts) => {
      const stage = opts?.stage || (opts?.meta?.scope === 'chapter-extract-stage2' ? 2 : 1);
      if (stage === 1) {
        stage1Calls += 1;
        const userText = messages[1]?.content || '';
        if (userText.includes(`[p${finalIdx}]`)) {
          if (!truncatedOnce) {
            truncatedOnce = true;
            return {
              content: '{"proposals":[{"title":"找到玄铁罗盘"',
              finishReason: 'length',
              truncated: true,
            };
          }
          return {
            content: JSON.stringify({
              proposals: [
                {
                  title: '林青找到玄铁罗盘',
                  summary: '林青在密室石台找到了玄铁罗盘',
                  paragraph_index: finalIdx,
                  source_quote: '林青在密室石台找到了玄铁罗盘',
                  changes: [
                    {
                      change_kind: 'world_entity_state',
                      subject_ref: String(lateEntity.id),
                      field_key: 'holder',
                      old_value: null,
                      new_value: `char:${hero.id}`,
                    },
                  ],
                },
              ],
            }),
            finishReason: 'stop',
            truncated: false,
          };
        }
        return { content: JSON.stringify({ proposals: [] }), finishReason: 'stop', truncated: false };
      }
      return { content: JSON.stringify({ mental_changes: [] }), finishReason: 'stop', truncated: false };
    },
    { enableStage2: false, chunkMaxTokens: 2500 }
  );

  assert.equal(result.warning, null);
  assert.ok(truncatedOnce, 'tail chunk must have triggered finishReason === length retry');
  assert.ok(stage1Calls >= chunks.length + 1, 'must call Stage 1 per chunk plus retry');
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].paragraph_index, finalIdx);
  assert.equal(result.proposals[0].changes[0].subject_ref, String(lateEntity.id));
});

test('consistencyVerifier preserves all 6 ontology categories via scoped quotas, retries truncated JSON, throws structured errors, and distributes claims across chunks', async t => {
  await createIsolatedDb(t);
  seedSettings({ context_window: '16384' });
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('一致性配额测试')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));

  // 1. Seed > 50 character states + relations PLUS all 4 trailing ontology categories
  const chars = [];
  for (let i = 0; i < 32; i++) {
    chars.push(characters.createCharacter(bookId, { name: i === 0 ? '林栖舟' : `路人甲_${i}`, role: '配角' }).character);
  }
  const stateChanges = chars.map(c => ({
    change_kind: 'character_state',
    subject_ref: c.id,
    field_key: 'location',
    new_value: '青岚港',
  }));
  const now = new Date().toISOString();
  const entityRes = db.run(
    "INSERT INTO world_entities (book_id, name, entity_type, summary, created_at, updated_at) VALUES (?, '青铜钥匙', 'item', '唯一古物', ?, ?)",
    [bookId, now, now]
  );
  const entityId = Number(entityRes.lastInsertRowid);
  const threadRes = db.run(
    "INSERT INTO story_threads (book_id, type, title, status, importance, summary, created_at, updated_at) VALUES (?, 'mystery', '林栖舟身世之谜', 'open', 'high', '关键悬念', ?, ?)",
    [bookId, now, now]
  );
  const threadId = Number(threadRes.lastInsertRowid);
  assert.ok(threadId > 0);

  const committed = ledger.commitEvent(bookId, {
    title: '初始世界状态',
    witnesses: [{ character_id: chars[0].id, witness_role: 'direct', visibility: 'public' }],
    changes: [
      ...stateChanges,
      { change_kind: 'world_entity_state', subject_ref: entityId, field_key: 'quantity', new_value: '1' },
    ],
  });
  const seedEventId = committed.event?.id || committed.id;
  const relTypeRow = db.get('SELECT id FROM relation_type_definitions WHERE book_id = ? LIMIT 1', [bookId]);
  assert.ok(relTypeRow, 'seedBook must seed relation_type_definitions');
  const relTypeId = relTypeRow.id;
  for (let i = 1; i <= 25; i++) {
    db.run(
      `INSERT INTO character_relations (
         public_id, book_id, endpoint_a, endpoint_b, relation_type_id, direction, strength, polarity, lifecycle, secrecy, note, source_event_id, last_event_id, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'both', 3, 'positive', 'active', 'public', '码头旧识', ?, ?, ?)`,
      [`rel_wave2c_${i}`, bookId, chars[0].id, chars[i].id, relTypeId, seedEventId, seedEventId, now]
    );
  }
  db.run(
    `INSERT INTO character_beliefs (
       book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim, confidence, is_current, created_at, updated_at
     ) VALUES (?, ?, 'world_entity_state', ?, '青铜钥匙去向', 'suspected', '林栖舟怀疑青铜钥匙被调包', 0.9, 1, ?, ?)`,
    [bookId, chars[0].id, String(entityId), now, now]
  );

  const ledgerEntries = collectCanonicalLedgerEntries(bookId);
  assert.ok(ledgerEntries.length >= 55, `expected >= 55 ledger rows (states+relations > 50), got ${ledgerEntries.length}`);
  for (const e of ledgerEntries) {
    assert.ok(ONTOLOGY_CATEGORIES.includes(e.category), `missing valid category on ${e.anchor}`);
    assert.ok(Array.isArray(e.entityNames), 'entityNames must be an array');
  }

  const retrievedHits = Array.from({ length: 35 }, (_, i) => ({
    anchor: `ch:1#p${i}`,
    kind: 'retrieved_chapter',
    text: `[ch:1#p${i}] 检索片段 ${i}`,
  }));

  const balanced = selectBalancedEvidence(ledgerEntries, retrievedHits, {
    claims: [{ claim: '林栖舟拿着青铜钥匙调查身世之谜', subject: '林栖舟', category: 'entity_state' }],
  });

  const selectedLedger = balanced.filter(e => e.kind !== 'retrieved_chapter');
  const selectedRetrieved = balanced.filter(e => e.kind === 'retrieved_chapter');
  assert.equal(selectedRetrieved.length, 30, 'EVIDENCE_RETRIEVED_QUOTA must stay reserved at 30');
  assert.equal(selectedLedger.length, 50, 'ledger quota must fill remaining 50 slots');

  const presentCategories = new Set(selectedLedger.map(e => e.category));
  for (const cat of ONTOLOGY_CATEGORIES) {
    assert.ok(presentCategories.has(cat), `category ${cat} must survive when states+relations > 50`);
  }

  // 2. Truncated JSON triggers retry once; if retry succeeds, verification completes cleanly
  const retryCalls = [];
  const passAfterRetry = await runTier2Verification(bookId, {
    content: '林栖舟在青岚港检查青铜钥匙。',
    llmCall: async (_messages, opts) => {
      retryCalls.push({ scope: opts.meta?.scope, maxTokens: opts.maxTokens });
      if (opts.meta?.scope === 'consistency-decompose') {
        if (retryCalls.filter(c => c.scope === 'consistency-decompose').length === 1) {
          return { content: '{"claims":[{"claim":"未闭合', finishReason: 'length' };
        }
        return {
          content: JSON.stringify({
            claims: [{ claim: '林栖舟在青岚港检查青铜钥匙', quote: '林栖舟在青岚港检查青铜钥匙', subject: '林栖舟', category: 'location' }],
          }),
          finishReason: 'stop',
        };
      }
      if (retryCalls.filter(c => c.scope === 'consistency-verify').length === 1) {
        return { content: '{"findings":[{"severity":"error"', finishReason: 'length' };
      }
      return { content: JSON.stringify({ findings: [] }), finishReason: 'stop' };
    },
  });
  assert.equal(passAfterRetry.claims_checked, 1);
  assert.equal(passAfterRetry.findings.length, 0);
  assert.equal(retryCalls.filter(c => c.scope === 'consistency-decompose').length, 2);
  assert.equal(retryCalls.filter(c => c.scope === 'consistency-verify').length, 2);

  // 3. Unrecoverable truncation throws CONSISTENCY_LLM_TRUNCATED instead of silent [] pass
  await assert.rejects(
    () =>
      runTier2Verification(bookId, {
        content: '林栖舟在青岚港检查青铜钥匙。',
        llmCall: async () => ({ content: '{"claims":[{"claim":"永远截断', finishReason: 'length' }),
      }),
    err => err && err.code === 'CONSISTENCY_LLM_TRUNCATED'
  );

  // 4. Unrecoverable non-truncated invalid JSON throws CONSISTENCY_JSON_PARSE_FAILED
  await assert.rejects(
    () =>
      runTier2Verification(bookId, {
        content: '林栖舟在青岚港检查青铜钥匙。',
        llmCall: async () => '这不是任何合法的 JSON 输出',
      }),
    err => err && err.code === 'CONSISTENCY_JSON_PARSE_FAILED'
  );

  // 5. Non-retryable upstream error must NOT be retried
  let upstreamAttempts = 0;
  await assert.rejects(
    () =>
      runTier2Verification(bookId, {
        content: '林栖舟在青岚港检查青铜钥匙。',
        llmCall: async () => {
          upstreamAttempts += 1;
          const err = new Error('upstream 500');
          err.code = 'UPSTREAM_ERROR';
          throw err;
        },
      }),
    err => err && err.code === 'UPSTREAM_ERROR'
  );
  assert.equal(upstreamAttempts, 1, 'non-retryable UPSTREAM_ERROR must not be retried');

  // 6. Dynamic chunking & proportional maxClaims distribution across all chunks
  const multiChunkText = Array.from({ length: 30 }, (_, i) => `段落${i}：林栖舟在青岚港记录第${i}条线索与证词。`.repeat(12)).join('\n\n');
  const dynamicChunks = chunkFullText(multiChunkText, { maxTokens: 1200 });
  assert.ok(dynamicChunks.length >= 3, `expected >= 3 chunks, got ${dynamicChunks.length}`);

  const visitedChunks = [];
  const distributedClaims = await decomposeAtomicClaims(bookId, {
    content: multiChunkText,
    maxClaims: 12,
    chunkMaxTokens: 1200,
    llmCall: async messages => {
      const userMsg = messages[1]?.content || '';
      const match = userMsg.match(/（第 (\d+)\/(\d+) 段/);
      const chunkNum = match ? Number(match[1]) : 0;
      visitedChunks.push(chunkNum);
      return JSON.stringify({
        claims: [
          { claim: `片段${chunkNum}断言A`, quote: `段落${chunkNum}`, subject: '林栖舟', category: 'event' },
          { claim: `片段${chunkNum}断言B`, quote: `段落${chunkNum}`, subject: '林栖舟', category: 'event' },
        ],
      });
    },
  });

  assert.equal(visitedChunks.length, dynamicChunks.length, 'must visit every chunk rather than stopping after chunk 1');
  assert.ok(distributedClaims.some(c => c.claim.includes(`片段${dynamicChunks.length}`)), 'tail chunk claims must be included');
});
