// Capability-aware model options, shared transport fetch guard, and Agent call logging tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { installFetchStub } = require('./helpers/llm-stub');
const {
  buildModelOptions,
  detectModelCapabilities,
  applyModelCapabilitiesToBody,
  REASONING_WATCHDOG_MS,
} = require('../server/runtime/model-options');
const { createAgentFetch, PROVIDER_NAME } = require('../server/agent/model');
const { runAgent } = require('../server/agent/agent');
const runPolicy = require('../server/chat/run-policy');
const llm = require('../server/llm');
const llmCallLog = require('../server/llmCallLog');

const enc = (s) => new Uint8Array(new TextEncoder().encode(s));

function setSetting(key, value) {
  db.run(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, value],
  );
}

function makeFakeRes() {
  const chunks = [];
  return {
    chunks,
    headers: {},
    headersSent: false,
    writableEnded: false,
    writableFinished: false,
    statusCode: 200,
    setHeader(k, v) { this.headers[k] = v; },
    writeHead(code) { this.statusCode = code; this.headersSent = true; },
    flushHeaders() { this.headersSent = true; },
    once() {},
    removeListener() {},
    on() {},
    off() {},
    write(chunk) {
      this.headersSent = true;
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    },
    end() {
      this.writableEnded = true;
      this.writableFinished = true;
    },
  };
}

function makeSseResponse(frames) {
  const body = new ReadableStream({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(enc(`data: ${JSON.stringify(frame)}\n\n`));
      }
      controller.enqueue(enc('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    body,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
  };
}

// ---------------- 1. Model capability detection & buildModelOptions ----------------

test('buildModelOptions flags reasoning models to omit temperature, use max_completion_tokens, and scale watchdogMs > 180s', () => {
  const reasoningModels = [
    'o1', 'o1-mini', 'o1-preview', 'o3', 'o3-mini', 'o4-mini',
    'gpt-5', 'gpt-5-mini', 'gpt-5-pro',
    'deepseek-reasoner', 'deepseek-r1', 'deepseek-r1-0528',
    'openai/o3', 'openai/o4-mini', 'deepseek/deepseek-reasoner',
    'qwq-32b',
  ];
  for (const model of reasoningModels) {
    const opts = buildModelOptions({ model, settings: {}, operation: 'agent' });
    assert.equal(opts.omitTemperature, true, `${model} should omit temperature`);
    assert.equal(opts.useMaxCompletionTokens, true, `${model} should use max_completion_tokens`);
    assert.equal(opts.capabilities.isReasoning, true, `${model} should be marked isReasoning`);
    assert.ok(
      opts.watchdogMs > runPolicy.DEFAULT_MAX_DURATION_MS,
      `${model} watchdogMs (${opts.watchdogMs}) should exceed 180s`,
    );
    assert.ok(
      opts.watchdogMs >= llm.STREAM_FIRST_BYTE_TIMEOUT_MS,
      `${model} watchdogMs (${opts.watchdogMs}) should be >= STREAM_FIRST_BYTE_TIMEOUT_MS`,
    );
    assert.equal(opts.watchdogMs, REASONING_WATCHDOG_MS);
  }
});

test('buildModelOptions leaves standard models with default temperature, max_tokens, and 180s watchdog', () => {
  const standardModels = [
    'audit-model', 'gpt-4o', 'gpt-4.1',
    'deepseek-chat', 'claude-3-5-sonnet',
  ];
  for (const model of standardModels) {
    const opts = buildModelOptions({ model, settings: {}, operation: 'agent' });
    assert.equal(opts.omitTemperature, false, `${model} should keep temperature`);
    assert.equal(opts.useMaxCompletionTokens, false, `${model} should keep max_tokens`);
    assert.equal(opts.capabilities.isReasoning, false, `${model} should not be marked isReasoning`);
    assert.equal(opts.watchdogMs, runPolicy.DEFAULT_MAX_DURATION_MS);
    assert.equal(opts.timeoutMs, runPolicy.DEFAULT_MAX_DURATION_MS);
  }
});

test('buildModelOptions classifies built-in thinking models as reasoning with 540s watchdog without wire-format rewrites', () => {
  for (const model of ['agnes-2.5-flash', 'deepseek-v4-flash']) {
    const opts = buildModelOptions({ model, settings: {}, operation: 'agent' });
    assert.equal(opts.omitTemperature, false, `${model} should keep temperature`);
    assert.equal(opts.useMaxCompletionTokens, false, `${model} should keep max_tokens`);
    assert.equal(opts.capabilities.isReasoning, true, `${model} should be marked isReasoning`);
    assert.equal(opts.watchdogMs, REASONING_WATCHDOG_MS);
  }
});

// ---------------- 2. Fetch wrapper JSON body rewriting ----------------

test('createAgentFetch strips temperature and renames max_tokens to max_completion_tokens for reasoning models', async () => {
  const seen = [];
  const wrapped = createAgentFetch({
    model: 'o3',
    fetchImpl: async (_url, init) => {
      seen.push(init.body);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    sleep: async () => {},
  });

  const payload = JSON.stringify({
    model: 'o3',
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0.7,
    max_tokens: 4096,
    stream: true,
    stream_options: { include_usage: true },
  });
  await wrapped('https://example.test/v1/chat/completions', { method: 'POST', body: payload });

  assert.equal(seen.length, 1);
  const sent = JSON.parse(seen[0]);
  assert.equal(Object.hasOwn(sent, 'temperature'), false, 'temperature must be stripped');
  assert.equal(Object.hasOwn(sent, 'max_tokens'), false, 'max_tokens must be removed');
  assert.equal(sent.max_completion_tokens, 4096, 'max_completion_tokens must inherit max_tokens');
  assert.deepEqual(sent.stream_options, { include_usage: true });
});

test('createAgentFetch keeps standard model JSON body byte-identical', async () => {
  const seen = [];
  const wrapped = createAgentFetch({
    model: 'agnes-2.5-flash',
    fetchImpl: async (_url, init) => {
      seen.push(init.body);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    sleep: async () => {},
  });

  // Intentionally include custom key ordering and spacing to assert byte compatibility
  const rawBody = '{ "temperature": 0.7,  "max_tokens": 4096, "model": "agnes-2.5-flash" }';
  await wrapped('https://example.test/v1/chat/completions', { method: 'POST', body: rawBody });

  assert.equal(seen.length, 1);
  assert.equal(seen[0], rawBody, 'standard model JSON body must remain byte-identical');
  assert.equal(applyModelCapabilitiesToBody(rawBody, detectModelCapabilities('agnes-2.5-flash')), rawBody);
});

// ---------------- 3. Fetch wrapper retries, fail-fast, timeouts, and stream stall ----------------

test('createAgentFetch retries HTTP 502 and 429 up to 5 total attempts', async () => {
  // 4x 502 then 1x 200 -> succeeds on 5th attempt
  let attempts502 = 0;
  const fetch502 = createAgentFetch({
    model: 'agnes-2.5-flash',
    sleep: async () => {},
    fetchImpl: async () => {
      attempts502++;
      if (attempts502 < 5) return new Response('Bad Gateway', { status: 502 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  const res502 = await fetch502('https://example.test/v1/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(res502.status, 200);
  assert.equal(attempts502, 5);

  // 5x 429 (transient, retry-after <= 60s) -> fails after exactly 5 attempts
  let attempts429 = 0;
  const fetch429 = createAgentFetch({
    model: 'agnes-2.5-flash',
    sleep: async () => {},
    fetchImpl: async () => {
      attempts429++;
      return new Response('rate limit reached, slow down', {
        status: 429,
        headers: { 'retry-after': '1' },
      });
    },
  });
  await assert.rejects(
    () => fetch429('https://example.test/v1/chat/completions', { method: 'POST', body: '{}' }),
    (err) => err.status === 429,
  );
  assert.equal(attempts429, llm.RETRY_MAX_ATTEMPTS);
  assert.equal(attempts429, 5);
});

test('createAgentFetch fails fast on attempt 1 for quota/billing messages and retry-after > 60s', async () => {
  for (const quotaMsg of ['insufficient_quota: check billing', '账户余额不足，请充值']) {
    let attempts = 0;
    const wrapped = createAgentFetch({
      model: 'o3',
      sleep: async () => {},
      fetchImpl: async () => {
        attempts++;
        return new Response(quotaMsg, { status: 429 });
      },
    });
    await assert.rejects(
      () => wrapped('https://example.test/v1/chat/completions', { method: 'POST', body: '{}' }),
      (err) => err.status === 429 && err.__nonRetryableLimit === true,
    );
    assert.equal(attempts, 1, `quota error "${quotaMsg}" must fail on first attempt`);
  }

  // retry-after > 60s (seconds header)
  let attemptsHeaderSec = 0;
  const wrappedSec = createAgentFetch({
    model: 'o3',
    sleep: async () => {},
    fetchImpl: async () => {
      attemptsHeaderSec++;
      return new Response('too many requests', { status: 429, headers: { 'retry-after': '120' } });
    },
  });
  await assert.rejects(
    () => wrappedSec('https://example.test/v1/chat/completions', { method: 'POST', body: '{}' }),
    (err) => err.status === 429 && err.__retryDeferredByServer === 120000,
  );
  assert.equal(attemptsHeaderSec, 1, 'retry-after > 60s must fail on first attempt');

  // retry-after-ms > 60s
  let attemptsHeaderMs = 0;
  const wrappedMs = createAgentFetch({
    model: 'o3',
    sleep: async () => {},
    fetchImpl: async () => {
      attemptsHeaderMs++;
      return new Response('too many requests', { status: 429, headers: { 'retry-after-ms': '65000' } });
    },
  });
  await assert.rejects(
    () => wrappedMs('https://example.test/v1/chat/completions', { method: 'POST', body: '{}' }),
    (err) => err.status === 429 && err.__retryDeferredByServer === 65000,
  );
  assert.equal(attemptsHeaderMs, 1, 'retry-after-ms > 60000 must fail on first attempt');
});

test('createAgentFetch never retries auth errors, user aborts, or watchdog timeouts, and never leaks secrets', async () => {
  let attempts401 = 0;
  const wrapped401 = createAgentFetch({
    model: 'o3',
    sleep: async () => {},
    fetchImpl: async () => {
      attempts401++;
      return new Response('Invalid API key sk-secret-should-not-leak', { status: 401 });
    },
  });
  await assert.rejects(
    () => wrapped401('https://example.test/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer sk-secret-should-not-leak' },
      body: '{}',
    }),
    (err) => err.status === 401 && !err.message.includes('sk-secret-should-not-leak'),
  );
  assert.equal(attempts401, 1);

  // User abort
  const ac = new AbortController();
  ac.abort(Object.assign(new Error('user cancelled'), { name: 'AbortError' }));
  let attemptsAbort = 0;
  const wrappedAbort = createAgentFetch({
    model: 'o3',
    sleep: async () => {},
    fetchImpl: async () => {
      attemptsAbort++;
      return new Response('ok', { status: 200 });
    },
  });
  await assert.rejects(
    () => wrappedAbort('https://example.test/v1/chat/completions', { method: 'POST', body: '{}', signal: ac.signal }),
  );
  assert.equal(attemptsAbort, 0);

  // Watchdog timeout error is non-retryable
  const wdErr = Object.assign(new Error('watchdog_timeout'), { code: 'WATCHDOG_TIMEOUT', __watchdog: true });
  assert.equal(llm.isRetryableError(wdErr), false);
});

test('createAgentFetch aborts stalled streaming response body after stallTimeoutMs', async () => {
  let innerSignalAborted = false;
  let streamController = null;
  const wrapped = createAgentFetch({
    model: 'o3',
    stallTimeoutMs: 80,
    firstByteTimeoutMs: 5000,
    sleep: async () => {},
    fetchImpl: async (_url, init) => {
      init.signal.addEventListener('abort', () => { innerSignalAborted = true; });
      const body = new ReadableStream({
        start(controller) {
          streamController = controller;
          controller.enqueue(enc('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
          // Hang without closing or sending more chunks
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  const res = await wrapped('https://example.test/v1/chat/completions', { method: 'POST', body: '{}' });
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await assert.rejects(
    () => reader.read(),
    (err) => err.code === 'STREAM_STALL_TIMEOUT' && /stream stalled/i.test(err.message),
  );
  assert.equal(innerSignalAborted, true, 'underlying request signal must be aborted on stream stall');
  try { streamController.close(); } catch { /* already cancelled */ }
});

test('createAgentFetch enforces firstByteTimeoutMs before response headers arrive', async () => {
  let attempts = 0;
  const wrapped = createAgentFetch({
    model: 'o3',
    maxAttempts: 2,
    firstByteTimeoutMs: 50,
    stallTimeoutMs: 5000,
    sleep: async () => {},
    fetchImpl: async (_url, init) => {
      attempts++;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
      });
    },
  });

  await assert.rejects(
    () => wrapped('https://example.test/v1/chat/completions', { method: 'POST', body: '{}' }),
    (err) => err.__timeout === true,
  );
  assert.equal(attempts, 2);
});

// ---------------- 4. Source contracts & runAgent end-to-end integration ----------------

test('source contracts: agent.js sets maxRetries: 0, model.js enables includeUsage: true and keeps PROVIDER_NAME', () => {
  const agentSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'agent', 'agent.js'), 'utf8');
  const modelSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'agent', 'model.js'), 'utf8');
  assert.match(agentSrc, /maxRetries\s*:\s*0/, 'streamText must set maxRetries: 0');
  assert.match(modelSrc, /includeUsage\s*:\s*true/, 'createOpenAICompatible must enable includeUsage: true');
  assert.equal(PROVIDER_NAME, 'novel-agent');
});

test('llmCallLog.usageCause classifies agent scopes under assistant', () => {
  assert.equal(llmCallLog.usageCause('agent'), 'assistant');
  assert.equal(llmCallLog.usageCause('agent-resume'), 'assistant');
});

test('runAgent with reasoning model omits temperature, maps max_completion_tokens, enables include_usage, and logs usage to llm_calls', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  setSetting('base_url', 'https://llm-test.local/v1');
  setSetting('api_key', 'sk-test-reasoning-key');
  setSetting('model', 'o3');

  const bookId = db.run("INSERT INTO books (title) VALUES ('推理测试书')").lastInsertRowid;
  const stub = installFetchStub();
  t.after(() => stub.restore());

  stub.responders.push(() => makeSseResponse([
    { choices: [{ delta: { role: 'assistant', content: '分析完成。' } }] },
    {
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 45,
        completion_tokens_details: { reasoning_tokens: 30 },
        prompt_tokens_details: { cached_tokens: 20 },
      },
    },
  ]));

  const fakeRes = makeFakeRes();
  const outcome = await runAgent([{ role: 'user', content: '帮我检查设定' }], fakeRes, {
    sessionId: 'agent:reasoning-ok',
    conversationId: 'conv-reasoning-ok',
    bookId,
    actor: 'author',
  });

  assert.equal(outcome.status, 'finished');
  assert.equal(stub.calls.length, 1);

  const wireBody = stub.calls[0].body;
  assert.equal(Object.hasOwn(wireBody, 'temperature'), false, 'reasoning model wire body must omit temperature');
  assert.equal(Object.hasOwn(wireBody, 'max_tokens'), false, 'reasoning model wire body must not send max_tokens');
  assert.ok(wireBody.max_completion_tokens >= 4096, 'reasoning model wire body must send max_completion_tokens');
  assert.deepEqual(wireBody.stream_options, { include_usage: true }, 'includeUsage must send stream_options.include_usage');

  const rows = llmCallLog.list(bookId, 10);
  assert.equal(rows.length, 1, 'runAgent must record exactly one llm_calls row');
  const row = rows[0];
  assert.equal(row.scope, 'agent');
  assert.equal(row.cause, 'assistant');
  assert.equal(row.model, 'o3');
  assert.equal(row.status, 'ok');
  assert.equal(row.finish_reason, 'stop');
  assert.equal(row.prompt_tokens, 120);
  assert.equal(row.completion_tokens, 45);
  assert.equal(row.reasoning_tokens, 30);
  assert.equal(row.cache_hit_tokens, 20);
  assert.ok(row.duration_ms >= 0);

  const byConv = llmCallLog.lastWithUsageForConversation('conv-reasoning-ok');
  assert.ok(byConv, 'lastWithUsageForConversation should find agent usage row');
  assert.equal(byConv.prompt_tokens, 120);
  assert.equal(byConv.cause, 'assistant');
});

test('runAgent records error row in llm_calls on upstream failure and fails fast without AI SDK nested retries', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  setSetting('base_url', 'https://llm-test.local/v1');
  setSetting('api_key', 'sk-test-secret-do-not-log');
  setSetting('model', 'gpt-5');

  const bookId = db.run("INSERT INTO books (title) VALUES ('失败记账书')").lastInsertRowid;
  const stub = installFetchStub();
  t.after(() => stub.restore());

  stub.responders.push(() => new Response('quota exceeded: insufficient_quota sk-test-secret-do-not-log', { status: 429 }));

  const fakeRes = makeFakeRes();
  const outcome = await runAgent([{ role: 'user', content: '触发配额失败' }], fakeRes, {
    sessionId: 'agent:quota-fail',
    conversationId: 'conv-quota-fail',
    bookId,
    actor: 'author',
  });

  assert.equal(stub.calls.length, 1, 'quota failure must fail on first attempt with no AI SDK retry');
  assert.equal(outcome.status, 'failed');

  const rows = llmCallLog.list(bookId, 10);
  assert.equal(rows.length, 1, 'runAgent must record an llm_calls row on failure');
  const row = rows[0];
  assert.equal(row.scope, 'agent');
  assert.equal(row.cause, 'assistant');
  assert.equal(row.model, 'gpt-5');
  assert.equal(row.status, 'error');
  assert.ok(row.error.includes('429'), 'error message should record status code');
  assert.equal(row.error.includes('sk-test-secret-do-not-log'), false, 'API key must never be logged');
});
