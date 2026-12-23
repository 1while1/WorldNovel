// CWE-79 防护单测：finish_reason 清洗（sanitizeFinishReason / callLLMFull / readChatSSEStream / llmCallLog.record）
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  callLLMFull,
  readChatSSEStream,
  sanitizeFinishReason,
  FINISH_REASON_MAX_LEN,
  EMPTY_OUTPUT_CODE,
} = require('../server/llm');
const llmCallLog = require('../server/llmCallLog');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');

const enc = (s) => new TextEncoder().encode(s);

function sseRes(chunks) {
  const body = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc(c));
      controller.close();
    },
  });
  return { ok: true, status: 200, body };
}

test('sanitizeFinishReason：合法值原样保留，危险字符剔除，超长截断，非字符串兜底空串', () => {
  for (const valid of ['stop', 'length', 'tool_calls', 'content_filter', 'end_turn', 'stop-sequence', 'premature']) {
    assert.equal(sanitizeFinishReason(valid), valid);
  }
  for (const bad of [null, undefined, '', 123, true, {}, [], '<<<>>>', '   ']) {
    assert.equal(sanitizeFinishReason(bad), '');
  }
  const xss = '<img src=x onerror="alert(1)">';
  const cleaned = sanitizeFinishReason(xss);
  assert.match(cleaned, /^[a-zA-Z0-9_-]*$/);
  assert.ok(!cleaned.includes('<') && !cleaned.includes('>') && !cleaned.includes('"'));

  const longVal = 'a'.repeat(FINISH_REASON_MAX_LEN + 50);
  assert.equal(sanitizeFinishReason(longVal).length, FINISH_REASON_MAX_LEN);
});

test('llmCallLog.record：落库前清洗 finishReason（含非字符串与 XSS 载荷）', async () => {
  const loc = createTempLocation();
  await db.init({ filePath: loc.filePath });
  try {
    llmCallLog.record({
      bookId: 77001,
      scope: 'chat-stream',
      model: 'test-model',
      baseUrl: 'https://llm-test.local',
      finishReason: 'stop<script>alert(1)</script>',
      status: 'ok',
    });
    llmCallLog.record({
      bookId: 77001,
      scope: 'chat-stream',
      model: 'test-model',
      baseUrl: 'https://llm-test.local',
      finishReason: { unexpected: true },
      status: 'ok',
    });
    const rows = llmCallLog.list(77001, 10);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].finish_reason, '');
    assert.equal(rows[1].finish_reason, 'stopscriptalert1script');
    assert.match(rows[1].finish_reason, /^[a-zA-Z0-9_-]*$/);
  } finally {
    cleanup(loc);
  }
});

test('readChatSSEStream：流式 finish_reason 在解析期即清洗', async () => {
  const res = sseRes([
    `data: ${JSON.stringify({ choices: [{ delta: { content: '你好' }, finish_reason: 'stop<img src=x>' }] })}\n\n`,
    'data: [DONE]\n\n',
  ]);
  const out = await readChatSSEStream(res, () => {});
  assert.equal(out.finishReason, 'stopimgsrcx');
  assert.match(out.finishReason, /^[a-zA-Z0-9_-]+$/);
});

test('callLLMFull：正常响应与空输出错误路径均在持久化前清洗 finish_reason', async () => {
  const loc = createTempLocation();
  await db.init({ filePath: loc.filePath });
  const origFetch = global.fetch;
  try {
    db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('llm_api_key', 'sk-test-sanitize')");
    db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('llm_base_url', 'https://llm-test.local/v1')");
    db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('llm_model', 'test-model')");

    // 1. 正常响应携带恶意 finish_reason
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '正文内容' }, finish_reason: '<img src=x onerror=alert(1)>' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    });
    const res = await callLLMFull([{ role: 'user', content: 'hi' }], { meta: { bookId: 77002, scope: 'llm' } });
    assert.equal(res.content, '正文内容');

    // 2. 空输出错误路径携带恶意 finish_reason
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '   ' }, finish_reason: 'length"><script>alert(2)</script>' }],
        usage: { prompt_tokens: 12, completion_tokens: 0 },
      }),
    });
    await assert.rejects(
      () => callLLMFull([{ role: 'user', content: 'hi' }], { meta: { bookId: 77002, scope: 'llm' } }),
      (err) => {
        assert.equal(err.code, EMPTY_OUTPUT_CODE);
        assert.match(err.evidence.finishReason, /^[a-zA-Z0-9_-]*$/);
        assert.ok(!err.evidence.finishReason.includes('<'));
        return true;
      }
    );

    const rows = llmCallLog.list(77002, 10);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.match(row.finish_reason, /^[a-zA-Z0-9_-]*$/);
      assert.ok(!row.finish_reason.includes('<') && !row.finish_reason.includes('>'));
      assert.ok(row.finish_reason.length <= FINISH_REASON_MAX_LEN);
    }
  } finally {
    global.fetch = origFetch;
    cleanup(loc);
  }
});
