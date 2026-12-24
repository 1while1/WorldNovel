process.env.NOVEL_ALLOW_PRIVATE_BASE_URL = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { createApp } = require('../server/app');
const { listen, json } = require('./helpers/http');
const llm = require('../server/llm');
const llmCallLog = require('../server/llmCallLog');
const modelInfo = require('../server/modelInfo');
const modelProfiles = require('../server/modelProfiles');
const {
  detectModelCapabilities,
  buildModelOptions,
  ROLE_PROFILES,
  REASONING_WATCHDOG_MS,
} = require('../server/runtime/model-options');
const { createAgentFetch } = require('../server/agent/model');
const { estimateContextUsage, estimateTokens } = require('../server/contextBudget');
const contextAssembler = require('../server/context');
const {
  resolveHistoryBudget,
  trimHistoryTextToTokens,
} = require('../server/context/history-budget');
const characterAdvisor = require('../server/advisor/characterAdvisor');

async function startStubServer(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch (_) {
        body = raw;
      }
      calls.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, body, calls.length);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    calls,
    close: () => new Promise(resolve => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(resolve);
    }),
  };
}

async function initTempDb(t) {
  const loc = createTempLocation();
  t.after(() => cleanup(loc));
  await db.init({ filePath: loc.filePath });
  return loc;
}

function setSetting(key, value) {
  db.run(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, String(value)]
  );
}

// ---------------- 1. Migration 050 & Telemetry ----------------

test('Migration 050 is idempotent and llmCallLog records truncated, error_code, usageCause, and failure count', async t => {
  const loc = await initTempDb(t);
  db.close();
  await db.init({ filePath: loc.filePath });

  const miCols = db.all('PRAGMA table_info(model_info)').map(r => r.name);
  const lcCols = db.all('PRAGMA table_info(llm_calls)').map(r => r.name);
  assert.ok(miCols.includes('max_output_tokens'));
  assert.ok(lcCols.includes('truncated'));
  assert.ok(lcCols.includes('error_code'));

  assert.equal(llmCallLog.usageCause('conversation-compact'), 'compaction');
  assert.equal(llmCallLog.usageCause('chapter-extract'), 'extraction');
  assert.equal(llmCallLog.usageCause('consistency-audit'), 'verification');
  assert.equal(llmCallLog.usageCause('disclosure_gate'), 'verification');
  assert.equal(llmCallLog.usageCause('prose_fact_verify'), 'verification');
  assert.equal(llmCallLog.usageCause('simulation:turn'), 'simulation');
  assert.equal(llmCallLog.usageCause('storyline-plan'), 'simulation');
  assert.equal(llmCallLog.usageCause('prose_render'), 'simulation');

  llmCallLog.record({
    bookId: null,
    scope: 'consistency-check',
    model: 'test-model',
    baseUrl: 'https://example.test/v1',
    promptTokens: 100,
    completionTokens: 200,
    finishReason: 'length',
    status: 'error',
    error: 'truncated',
    errorCode: llm.TRUNCATED_OUTPUT_CODE,
    costUsd: 0.0123,
  });

  const row = db.get("SELECT * FROM llm_calls WHERE scope = 'consistency-check' ORDER BY id DESC LIMIT 1");
  assert.equal(row.truncated, 1);
  assert.equal(row.error_code, llm.TRUNCATED_OUTPUT_CODE);
  assert.equal(row.cost_usd, 0.0123);

  llmCallLog.resetLogFailureCount();
  const origRun = db.run;
  const origWarn = console.warn;
  let warned = false;
  db.run = () => {
    throw new Error('simulated sqlite write failure');
  };
  console.warn = () => {
    warned = true;
  };
  try {
    llmCallLog.record({ scope: 'fail-test', model: 'm', status: 'ok' });
    assert.equal(llmCallLog.getLogFailureCount(), 1);
    assert.equal(warned, true);
  } finally {
    db.run = origRun;
    console.warn = origWarn;
    llmCallLog.resetLogFailureCount();
  }
});

// ---------------- 2. Model Info max_output_tokens & Clamping ----------------

test('modelInfo caches max_output_tokens and outputTokenBudget clamps to cached limit', async t => {
  await initTempDb(t);

  assert.equal(modelInfo.pickMaxOutputTokens({ max_output_tokens: 8192 }), 8192);
  assert.equal(modelInfo.pickMaxOutputTokens({ max_completion_tokens: 6144 }), 6144);
  assert.equal(modelInfo.pickMaxOutputTokens({ top_provider: { max_completion_tokens: 4096 } }), 4096);
  assert.equal(modelInfo.pickMaxOutputTokens({ output_token_limit: 12000 }), 12000);
  assert.equal(modelInfo.pickMaxOutputTokens({}), null);

  const stub = await startStubServer((req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'capped-model-1',
              context_length: 128000,
              max_output_tokens: 6144,
            },
          ],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => stub.close());

  setSetting('base_url', stub.baseUrl);
  setSetting('api_key', 'test-key');
  setSetting('model', 'capped-model-1');
  setSetting('context_window', '128000');

  await modelInfo.refreshModelInfo(stub.baseUrl, 'test-key');
  assert.equal(modelInfo.getCachedMaxOutputTokens(db, stub.baseUrl, 'capped-model-1'), 6144);
  assert.equal(modelInfo.getCachedMaxOutputTokens('capped-model-1'), 6144);

  const clamped = llm.outputTokenBudget('capped-model-1');
  assert.equal(clamped, 6144);

  const opts = buildModelOptions({ model: 'capped-model-1', role: 'creative_prose', settings: {} });
  assert.equal(opts.maxOutputTokens, 6144);
});

// ---------------- 3. Model Capabilities, Role Profiles & createAgentFetch ----------------

test('detectModelCapabilities covers all 11 built-in models + modern reasoning families with wire-format separation', async t => {
  await initTempDb(t);
  const builtinModels = modelProfiles.loadProfiles().filter(p => p.builtin).flatMap(p => p.models);
  assert.equal(builtinModels.length, 11);
  for (const m of builtinModels) {
    const cap = detectModelCapabilities(m);
    assert.equal(cap.isReasoning, true, `built-in model ${m} should be reasoning`);
    assert.equal(cap.watchdogMs, REASONING_WATCHDOG_MS, `built-in model ${m} should get 540s watchdog`);
    assert.equal(cap.omitTemperature, false, `built-in model ${m} should not strip temperature`);
    assert.equal(cap.useMaxCompletionTokens, false, `built-in model ${m} should not rename max_tokens`);
  }

  for (const m of ['o1-preview', 'o3-mini', 'o4-mini', 'gpt-5', 'deepseek-r1', 'deepseek-reasoner', 'qwq-32b']) {
    const cap = detectModelCapabilities(m);
    assert.equal(cap.isReasoning, true, `${m} isReasoning`);
    assert.equal(cap.omitTemperature, true, `${m} omitTemperature`);
    assert.equal(cap.useMaxCompletionTokens, true, `${m} useMaxCompletionTokens`);
    assert.equal(cap.watchdogMs, REASONING_WATCHDOG_MS);
  }

  for (const m of ['gemini-2.5-pro', 'claude-3-7-sonnet', 'claude-4-opus', 'qwen3-235b']) {
    const cap = detectModelCapabilities(m);
    assert.equal(cap.isReasoning, true, `${m} isReasoning`);
    assert.equal(cap.omitTemperature, false, `${m} keeps temperature`);
    assert.equal(cap.useMaxCompletionTokens, false, `${m} keeps max_tokens`);
    assert.equal(cap.watchdogMs, REASONING_WATCHDOG_MS);
  }
  const thinkingCap = detectModelCapabilities('custom-thinking');
  assert.equal(thinkingCap.isReasoning, true);
  assert.equal(thinkingCap.watchdogMs, REASONING_WATCHDOG_MS);

  const standard = detectModelCapabilities('gpt-4o');
  assert.equal(standard.isReasoning, false);
  assert.equal(standard.watchdogMs, 180000);

  for (const role of Object.keys(ROLE_PROFILES)) {
    const opts = buildModelOptions({ model: 'deepseek-v4-flash', role, settings: {} });
    assert.deepEqual(Object.keys(opts).sort(), [
      'capabilities',
      'maxOutputTokens',
      'omitTemperature',
      'requestOverrides',
      'signal',
      'timeoutMs',
      'useMaxCompletionTokens',
      'watchdogMs',
    ]);
    assert.ok(opts.maxOutputTokens > 0, `role ${role} has positive maxOutputTokens`);
  }
});

test('createAgentFetch unifies thinking-mode toggle and preserves byte-identical passthrough when inactive', async () => {
  const seen = [];
  const wrappedOn = createAgentFetch({
    model: 'deepseek-v4-flash',
    settings: { disable_thinking_models: 'deepseek-v4-flash' },
    fetchImpl: async (_url, init) => {
      seen.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    sleep: async () => {},
  });
  await wrappedOn('https://example.test/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(seen[0].enable_thinking, false);

  const rawPayload = '{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}],"temperature":0.7}';
  let forwarded = null;
  const wrappedOff = createAgentFetch({
    model: 'gpt-4o',
    settings: {},
    fetchImpl: async (_url, init) => {
      forwarded = init.body;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    sleep: async () => {},
  });
  await wrappedOff('https://example.test/v1/chat/completions', { method: 'POST', body: rawPayload });
  assert.equal(forwarded, rawPayload);
});

// ---------------- 4. Gateway: Truncation Guard, Body Timeout, Story State Abort & Reasoning Subtraction ----------------

test('callLLMFull returns truncation metadata, escalates on rejectTruncated, and throws LLM_TRUNCATED_OUTPUT', async t => {
  await initTempDb(t);
  const stub = await startStubServer((req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    const chatAttempt = stub.calls.filter(c => c.url.endsWith('/chat/completions')).length;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (chatAttempt === 1) {
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'length',
              message: { content: '半截', reasoning_content: '思考过程' },
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 500,
            completion_tokens_details: { reasoning_tokens: 450 },
          },
        })
      );
      return;
    }
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: '完整回答' } }],
        usage: { prompt_tokens: 100, completion_tokens: 80 },
      })
    );
  });
  t.after(() => stub.close());

  setSetting('base_url', stub.baseUrl);
  setSetting('api_key', 'test-key');
  setSetting('model', 'gpt-4o');

  const recovered = await llm.callLLMFull([{ role: 'user', content: 'hi' }], {
    role: 'utility_json',
    rejectTruncated: true,
    meta: { scope: 'unit-recover' },
  });
  const chatCalls = stub.calls.filter(c => c.url.endsWith('/chat/completions'));
  assert.equal(recovered.content, '完整回答');
  assert.equal(recovered.truncated, false);
  assert.equal(chatCalls.length, 2);
  assert.ok(
    chatCalls[1].body.max_tokens > chatCalls[0].body.max_tokens,
    'retry should escalate max_tokens'
  );

  // Always-truncated stub -> must throw LLM_TRUNCATED_OUTPUT
  const alwaysTruncStub = await startStubServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: 'length', message: { content: '永远截断' } }],
        usage: { prompt_tokens: 50, completion_tokens: 100 },
      })
    );
  });
  t.after(() => alwaysTruncStub.close());
  setSetting('base_url', alwaysTruncStub.baseUrl);

  await assert.rejects(
    () =>
      llm.callLLMFull([{ role: 'user', content: 'hi' }], {
        role: 'utility_json',
        rejectTruncated: true,
        meta: { scope: 'unit-always-trunc' },
      }),
    err => err && err.code === llm.TRUNCATED_OUTPUT_CODE
  );
  const truncChatCalls = alwaysTruncStub.calls.filter(c => c.url.endsWith('/chat/completions'));
  assert.ok(truncChatCalls.length <= 2, 'bounded retry cap');
});

test('postChatJson aborts stalled body read with __timeout and __transport', async t => {
  const hungServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"choices":[');
    // intentionally never call res.end()
  });
  await new Promise(resolve => hungServer.listen(0, '127.0.0.1', resolve));
  const { port } = hungServer.address();
  t.after(() => new Promise(resolve => hungServer.close(resolve)));

  await assert.rejects(
    () =>
      llm.postChatJson({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'k',
        body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
        timeoutMs: 1000,
        bodyTimeoutMs: 120,
      }),
    err => err && err.__transport === true && err.__timeout === true
  );
});

test('updateStoryState aborts DB writes on truncated LLM output and preserves existing story_state', async t => {
  await initTempDb(t);
  const bookId = db.run("INSERT INTO books (title) VALUES ('截断保护测试')").lastInsertRowid;
  db.run(
    "INSERT INTO story_state (book_id, kind, content) VALUES (?, 'characters', '旧人物状态')",
    [bookId]
  );

  const truncStub = await startStubServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'length',
            message: { content: '【人物状态】残缺状态' },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 200 },
      })
    );
  });
  t.after(() => truncStub.close());
  setSetting('base_url', truncStub.baseUrl);
  setSetting('api_key', 'k');
  setSetting('model', 'gpt-4o');

  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  await assert.rejects(
    () => llm.updateStoryState(book, { title: '第一章', content: '正文内容' }, '章总结'),
    err => err && err.code === llm.TRUNCATED_OUTPUT_CODE
  );
  const after = db.get("SELECT content FROM story_state WHERE book_id = ? AND kind = 'characters'", [bookId]);
  assert.equal(after.content, '旧人物状态');
});

test('estimateContextUsage subtracts reasoningTokens from completionTokens', () => {
  const usage = estimateContextUsage(
    [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'reply' },
    ],
    { promptTokens: 5000, completionTokens: 2000, reasoningTokens: 1500 }
  );
  assert.equal(usage.tokens, 5500);
  assert.equal(usage.anchored, true);
});

// ---------------- 5. Context Assembler, Retrieval Interleaving, History Budget & Advisor ----------------

test('assembleDetailed protects outline/storyState floors at 2K/4K, breaks 10,144 ceiling at 64K, and keeps static prefix KV-stable', async t => {
  await initTempDb(t);
  const bookId = db.run(
    'INSERT INTO books (title, system_prompt, master_outline) VALUES (?, ?, ?)',
    [
      '预算测试书',
      '身份设定'.repeat(4000),
      '全书核心主线大纲内容：主角从北境出发历经三劫。'.repeat(20),
    ]
  ).lastInsertRowid;
  db.run(
    "INSERT INTO world_entries (book_id, title, content) VALUES (?, '灵气体系', ?)",
    [bookId, '世界观灵气体系与王朝地理设定。'.repeat(40)]
  );
  db.run(
    "INSERT INTO story_state (book_id, kind, content) VALUES (?, 'characters', ?)",
    [bookId, '主角当前重伤在北境客栈，持有半块玉佩。'.repeat(15)]
  );
  db.run(
    "INSERT INTO story_state (book_id, kind, content) VALUES (?, 'foreshadowing', ?)",
    [bookId, '伏笔：玉佩另一半在丞相府密室。'.repeat(15)]
  );
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);

  for (const budget of [2000, 4000]) {
    const res = await contextAssembler.assembleDetailed({
      book,
      chapterId: null,
      db,
      systemTokenBudget: budget,
    });
    const outlinePart = res.parts.find(p => p.name.includes('大纲'));
    const statePart = res.parts.find(p => p.name.includes('状态'));
    assert.ok(outlinePart && outlinePart.tokens > 0, `outline must be non-zero at ${budget}`);
    assert.ok(statePart && statePart.tokens > 0, `storyState must be non-zero at ${budget}`);
  }

  // 64K budget with rich providers breaks old 10,144 static ceiling
  const richBookId = db.run(
    'INSERT INTO books (title, system_prompt, master_outline) VALUES (?, ?, ?)',
    [
      '富上下文书',
      '写作规则与人设要求。'.repeat(1500),
      '详细总纲与卷纲剧情节点。'.repeat(1500),
    ]
  ).lastInsertRowid;
  db.run(
    "INSERT INTO world_entries (book_id, title, content) VALUES (?, '王朝百科', ?)",
    [richBookId, '庞大世界观设定与势力百科。'.repeat(2500)]
  );
  db.run(
    "INSERT INTO story_state (book_id, kind, content) VALUES (?, 'characters', ?)",
    [richBookId, '全员动态状态与伤势记录。'.repeat(1200)]
  );
  const richBook = db.get('SELECT * FROM books WHERE id = ?', [richBookId]);
  const big = await contextAssembler.assembleDetailed({
    book: richBook,
    chapterId: null,
    db,
    systemTokenBudget: 64000,
  });
  assert.ok(big.usedTokens > 10144, `expected > 10144 tokens at 64K, got ${big.usedTokens}`);
  assert.equal(big.usedTokens + big.remainingTokens, 64000);
  assert.equal(big.unusedTokens, big.remainingTokens);

  // Static-before-dynamic KV-cache stability: mutating story_state leaves static prefix identical
  const runA = await contextAssembler.assembleDetailed({
    book: richBook,
    chapterId: null,
    db,
    systemTokenBudget: 64000,
  });
  db.run(
    "UPDATE story_state SET content = ? WHERE book_id = ? AND kind = 'characters'",
    ['动态状态已彻底更新为最新一章战后局势。'.repeat(80), richBookId]
  );
  const runB = await contextAssembler.assembleDetailed({
    book: richBook,
    chapterId: null,
    db,
    systemTokenBudget: 64000,
  });
  const dynMarker = '动态状态已彻底更新';
  const storyStateTagA = runA.text.indexOf('全员动态状态与伤势记录');
  const storyStateTagB = runB.text.indexOf(dynMarker);
  assert.ok(storyStateTagA > 0 && storyStateTagB > 0);
  const staticBoundaryA = runA.text.lastIndexOf('<ctx ', storyStateTagA);
  const staticBoundaryB = runB.text.lastIndexOf('<ctx ', storyStateTagB);
  assert.ok(staticBoundaryA > 0 && staticBoundaryA === staticBoundaryB);
  assert.equal(runA.text.slice(0, staticBoundaryA), runB.text.slice(0, staticBoundaryB));
});

test('retrieval provider interleaves structured, chapter_final, and chapter_draft buckets so final/draft survive truncation', async () => {
  const searchEvidenceMod = require('../server/evidence/search');
  const origSearch = searchEvidenceMod.searchEvidence;
  const retrievalPath = require.resolve('../server/context/providers/retrieval');
  delete require.cache[retrievalPath];
  searchEvidenceMod.searchEvidence = async () => ({
    degraded: [],
    budgets: { structured: 2, final: 2, draft: 2 },
    hits: [
      { sourceType: 'event', anchor: 'ev:1', title: '结构化事件1', quote: '事件一详情'.repeat(40), relevance: 0.99, trustClass: 'canonical' },
      { sourceType: 'event', anchor: 'ev:2', title: '结构化事件2', quote: '事件二详情'.repeat(40), relevance: 0.98, trustClass: 'canonical' },
      { sourceType: 'chapter_final', anchor: 'ch:1', title: '定稿第一章', quote: '定稿关键剧情'.repeat(40), relevance: 0.95, trustClass: 'final_text' },
      { sourceType: 'chapter_final', anchor: 'ch:2', title: '定稿第二章', quote: '定稿次要剧情'.repeat(40), relevance: 0.94, trustClass: 'final_text' },
      { sourceType: 'chapter_draft', anchor: 'ch:3', title: '草稿第三章', quote: '草稿伏笔线索'.repeat(40), relevance: 0.90, trustClass: 'draft_text' },
      { sourceType: 'chapter_draft', anchor: 'ch:4', title: '草稿第四章', quote: '草稿次要线索'.repeat(40), relevance: 0.89, trustClass: 'draft_text' },
    ],
  });
  try {
    const retrievalProvider = require('../server/context/providers/retrieval');
    const ctx = { book: { id: 1 }, query: '测试检索', db: {} };
    const text = await retrievalProvider.build(ctx);
    const idxStruct1 = text.indexOf('结构化事件1');
    const idxFinal1 = text.indexOf('定稿第一章');
    const idxDraft1 = text.indexOf('草稿第三章');
    const idxStruct2 = text.indexOf('结构化事件2');
    assert.ok(idxStruct1 >= 0 && idxFinal1 > idxStruct1 && idxDraft1 > idxFinal1 && idxStruct2 > idxDraft1);
  } finally {
    searchEvidenceMod.searchEvidence = origSearch;
    delete require.cache[retrievalPath];
  }
});

test('history-budget scales smoothly across windows and trimHistoryTextToTokens is codepoint-safe and token-bounded', () => {
  const b16 = resolveHistoryBudget(16000, 0);
  const b32 = resolveHistoryBudget(32000, 0);
  const b64 = resolveHistoryBudget(64000, 0);
  const b128 = resolveHistoryBudget(128000, 10000);
  assert.ok(b16.messageLimit < b32.messageLimit);
  assert.ok(b32.messageLimit < b64.messageLimit);
  assert.ok(b64.messageLimit < b128.messageLimit);
  assert.ok(b128.recentFullCount > b64.recentFullCount);

  const emojiText = '林渊拔剑🗡️'.repeat(400);
  const trimmed = trimHistoryTextToTokens(emojiText, 120);
  assert.ok(trimmed.includes('[... 前文另有'));
  assert.ok(estimateTokens(trimmed) <= 120);
  // Ensure no broken surrogate pairs
  assert.equal(trimmed.includes('\uFFFD'), false);
});

test('characterAdvisor fits 50+ beliefs and 12K+ evidence cleanly within 8K and 16K windows with synced anchors', async t => {
  await initTempDb(t);
  let capturedPrompt = '';
  const stub = await startStubServer((req, res, body) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    capturedPrompt = body.messages.map(m => m.content).join('\n');
    const packedPayload = JSON.parse(body.messages[1].content);
    const validAnchor = packedPayload.anchors?.[0] || 'char:1:personality';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                in_character_reply: '此事尚有蹊跷，我先按兵不动。',
                out_of_character_rationale: '结合沈砚沉稳多疑的人设与现有信念。',
                uncertainty_note: '密信真伪未定。',
                citations: [validAnchor],
                suggestions: [
                  {
                    type: 'A',
                    title: '核查密信来源',
                    conclusion: '先派亲信暗查信使来历，暂不打草惊蛇',
                    inference: '符合沈砚沉稳多疑的性格',
                    anchors: [validAnchor],
                  },
                ],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 1000, completion_tokens: 120 },
      })
    );
  });
  t.after(() => stub.close());
  setSetting('base_url', stub.baseUrl);
  setSetting('api_key', 'k');
  setSetting('model', 'gpt-4o');

  const bookId = db.run("INSERT INTO books (title) VALUES ('参谋预算书')").lastInsertRowid;
  const charId = db.run(
    "INSERT INTO characters (book_id, name, role, personality, background) VALUES (?, '沈砚', '主角', '沉稳多疑', '北境出身')",
    [bookId]
  ).lastInsertRowid;
  db.run(
    "INSERT INTO characters (book_id, name, role) VALUES (?, '顾明', '对手')",
    [bookId]
  );

  for (let i = 0; i < 60; i++) {
    db.run(
      `INSERT INTO character_beliefs (book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim, confidence, created_at, updated_at)
       VALUES (?, ?, 'fact', ?, ?, 'known', ?, 0.9, datetime('now'), datetime('now'))`,
      [bookId, charId, `fact-${i + 1}`, `fact_key_${i + 1}`, `信念条目#${i + 1}：${'线索细节与推理脉络'.repeat(8)}`]
    );
  }
  for (let i = 0; i < 10; i++) {
    db.run(
      'INSERT INTO chapters (book_id, title, content, locked, sort_order) VALUES (?, ?, ?, 1, ?)',
      [bookId, `证据章${i + 1}`, `密信线索第${i + 1}段：${'大段前文证据正文内容'.repeat(120)}`, i + 1]
    );
  }

  for (const win of [8000, 16000]) {
    setSetting('context_window', String(win));
    const result = await characterAdvisor.consultCharacter(bookId, charId, {
      question: '面对密信该如何决断？',
    });
    assert.ok(result.session);
    assert.ok(
      estimateTokens(capturedPrompt) < win,
      `advisor prompt (${estimateTokens(capturedPrompt)} tokens) must fit within ${win} window`
    );
  }
});

// ---------------- 6. Utility Routes: settings/test & polish truncation safety ----------------

test('POST /api/settings/test uses role-based budget and POST /polish rejects truncated output without writing polish_history', async t => {
  await initTempDb(t);
  const app = createApp();
  const httpSrv = await listen(app);
  t.after(() => httpSrv.close());

  const okStub = await startStubServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: '在线' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      })
    );
  });
  t.after(() => okStub.close());
  setSetting('base_url', okStub.baseUrl);
  setSetting('api_key', 'k');
  setSetting('model', 'deepseek-v4-flash');

  const testRes = await json(httpSrv.baseUrl, 'POST', '/api/settings/test', {});
  assert.equal(testRes.status, 200);
  assert.equal(testRes.body.ok, true);
  const chatCalls = okStub.calls.filter(c => c.url.endsWith('/chat/completions'));
  assert.ok(chatCalls.length >= 1);
  assert.ok(chatCalls[0].body.max_tokens >= 1024, 'settings/test should use utility_json role budget instead of hardcoded 256');
  assert.equal(chatCalls[0].body.enable_thinking, false, 'utility_json role should disable thinking on toggleable reasoning models');

  const bookId = db.run("INSERT INTO books (title) VALUES ('润色截断书')").lastInsertRowid;
  const chId = db.run(
    "INSERT INTO chapters (book_id, title, content) VALUES (?, '第一章', '这是一段待润色的正常小说正文。')",
    [bookId]
  ).lastInsertRowid;

  const truncStub = await startStubServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: 'length', message: { content: '润色到一半' } }],
        usage: { prompt_tokens: 50, completion_tokens: 200 },
      })
    );
  });
  t.after(() => truncStub.close());
  setSetting('base_url', truncStub.baseUrl);

  const polishRes = await json(httpSrv.baseUrl, 'POST', `/api/books/${bookId}/chapters/${chId}/polish`, {
    scope: 'chapter',
  });
  assert.notEqual(polishRes.status, 200);
  const historyCount = db.get('SELECT COUNT(*) AS n FROM polish_history WHERE chapter_id = ?', [chId]).n;
  assert.equal(historyCount, 0, 'truncated polish result must not be persisted');
});
