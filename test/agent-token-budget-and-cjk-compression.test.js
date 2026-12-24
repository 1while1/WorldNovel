const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { createApp } = require('../server/app');
const { listen } = require('./helpers/http');
const { installFetchStub } = require('./helpers/llm-stub');
const conversationSvc = require('../server/conversations/service');
const { estimateTokens, estimateMessagesTokens } = require('../server/contextBudget');
const { toModelHistory, extractHistorySummaries } = require('../server/agent/history-messages');
const {
  allocateAgentTokenBudget,
  estimateToolSchemaTokens,
  REQUIRED_READ_RESERVE_TOKENS,
} = require('../server/agent/token-budget');
const compression = require('../server/conversations/compression');
const agentRoute = require('../server/routes/agent');
const { toOpenAITools } = require('../server/tools/adapters/openai');

function textSse(text) {
  const chunks = [
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ];
  return new Response(chunks.join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

function summaryJson(text) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 40 },
    }),
  };
}

async function drain(resp) {
  const reader = resp.body.getReader();
  let out = '';
  const dec = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out;
}

async function httpCtx(t, title = '预算测试书') {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const bookId = db.run(
    'INSERT INTO books (title, intro, system_prompt, master_outline) VALUES (?, ?, ?, ?)',
    [
      title,
      '简介与世界观设定：'.repeat(1200),
      '本书写作系统提示与风格准则：'.repeat(1200),
      '全书总纲剧情脉络：'.repeat(1800),
    ]
  ).lastInsertRowid;
  const chapterId = db.run(
    'INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, ?, ?, 1)',
    [bookId, '第一章·风起', '山雨欲来风满楼，林渊推开石门走向长街。'.repeat(220)]
  ).lastInsertRowid;
  const stub = installFetchStub();
  t.after(() => stub.restore());
  const http = await listen(createApp());
  t.after(async () => {
    await http.close();
    cleanup(location);
  });
  return { bookId, chapterId, http, stub };
}

function setContextWindow(win) {
  db.run(
    "INSERT INTO settings (key, value) VALUES ('context_window', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [String(win)]
  );
}

function setCompressionRatio(ratio) {
  db.run(
    "INSERT INTO settings (key, value) VALUES ('compression_ratio', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [String(ratio)]
  );
}

test('unified Agent token budget keeps 32K and 64K requests within window for execute (69 tools) and discuss (41 tools)', async t => {
  const { bookId, http, stub } = await httpCtx(t, '32K与64K预算验证');
  const conv = conversationSvc.createConversation({ kind: 'agent', scope: 'book', bookId, title: '长中文对话' });

  // Seed 24 long Chinese turns (~18,000+ CJK tokens) + tool facts + active summary
  for (let i = 1; i <= 12; i++) {
    conversationSvc.appendMessage({
      conversationId: conv.id,
      role: 'user',
      content: `第${i}轮讨论：${'请分析主角在京城暗线的伏笔与人物关系变化。'.repeat(45)}`,
      source: 'agent',
    });
    conversationSvc.appendMessage({
      conversationId: conv.id,
      role: 'assistant',
      content: `第${i}轮回复：${'已核对总纲与前文，建议保留暗线并强化配角动机。'.repeat(45)}`,
      source: 'agent',
      tools: i === 12 ? [{ name: 'read_chapter', status: 'success', result: 'TOOL_FACT_BOUND_CHECK' }] : undefined,
    });
  }
  db.run(
    'INSERT INTO conversation_summaries (conversation_id, content, covered_message_ids) VALUES (?, ?, ?)',
    [conv.id, 'ARCHIVE_SUMMARY_MARKER_32K：已确认主角身份与前情脉络。', '[]']
  );

  // Verify tool profile counts are preserved (41 discuss, 69 execute — includes verify_chapter_consistency)
  assert.equal(toOpenAITools('agent-discuss').length, 41, 'agent-discuss must preserve all 41 read-only tools');
  assert.equal(toOpenAITools('agent').length, 69, 'agent execute must preserve all 69 tools');

  for (const win of [32768, 65536]) {
    setContextWindow(win);
    for (const mode of ['execute', 'discuss']) {
      const callIdx = stub.calls.length;
      stub.responders.push(() => textSse(`ok-${win}-${mode}`));
      const resp = await fetch(`${http.baseUrl}/api/agent/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: conv.id,
          mode,
          ...(mode === 'execute' ? { book_id: bookId } : {}),
          content: `请基于当前资料给出第${win}-${mode}轮修改建议`,
          request_id: `req-budget-${win}-${mode}`,
        }),
      });
      assert.equal(resp.status, 200, `${win}/${mode} must succeed`);
      await drain(resp);

      const outbound = stub.calls[callIdx].body;
      const messages = outbound.messages || [];
      const maxOutputTokens = outbound.max_tokens || outbound.max_completion_tokens || 4096;
      const schemaTokens = estimateToolSchemaTokens(mode);
      const messageTokens = estimateMessagesTokens(messages);
      const totalEstimated = schemaTokens + messageTokens + maxOutputTokens;

      assert.ok(
        totalEstimated <= win,
        `${win}/${mode} total estimated (${totalEstimated} = schemas ${schemaTokens} + msgs ${messageTokens} + maxOut ${maxOutputTokens}) must not exceed ${win}`
      );
      assert.equal(messages[0].role, 'system', 'single leading system message');
      assert.equal(messages.slice(1).some(m => m.role === 'system'), false, 'no mid/trailing system messages');
      assert.ok(messages[0].content.includes('ARCHIVE_SUMMARY_MARKER_32K'), 'summary archive row must be preserved in leading system');
      if (messages.length > 2) {
        assert.equal(messages[1].role, 'user', 'trimmed history must start on a user turn');
      }
    }
  }
});

test('explicit chapter re-read reserves performRequiredReads space and stays within 32K window', async t => {
  const { bookId, chapterId, http, stub } = await httpCtx(t, '重读预留验证');
  setContextWindow(32768);
  const conv = conversationSvc.createConversation({ kind: 'agent', scope: 'book', bookId, title: '重读对话' });

  for (let i = 1; i <= 10; i++) {
    conversationSvc.appendMessage({
      conversationId: conv.id,
      role: 'user',
      content: `历史提问${i}：${'讨论章节节奏与人物对白。'.repeat(50)}`,
      source: 'agent',
    });
    conversationSvc.appendMessage({
      conversationId: conv.id,
      role: 'assistant',
      content: `历史回答${i}：${'结合设定给出的分析建议。'.repeat(50)}`,
      source: 'agent',
    });
  }

  const callIdx = stub.calls.length;
  stub.responders.push(() => textSse('已完成第一章核对。'));
  const resp = await fetch(`${http.baseUrl}/api/agent/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversation_id: conv.id,
      mode: 'execute',
      book_id: bookId,
      chapterId,
      content: '请重新实际读取第1章正文并核对细节。',
      request_id: 'req-reread-32k',
    }),
  });
  assert.equal(resp.status, 200);
  await drain(resp);

  const outbound = stub.calls[callIdx].body;
  const messages = outbound.messages || [];
  const maxOutputTokens = outbound.max_tokens || outbound.max_completion_tokens || 4096;
  const totalEstimated = estimateToolSchemaTokens('execute') + estimateMessagesTokens(messages) + maxOutputTokens;

  assert.ok(messages[0].content.includes('【本轮实际读取·系统核验】'), 'performRequiredReads evidence must be injected');
  assert.ok(
    totalEstimated <= 32768,
    `32K execute with performRequiredReads (${totalEstimated}) must not exceed 32768`
  );
});

test('toModelHistory enforces maxTokens cap, preserves latest turns and summary archive extraction', () => {
  const rows = [
    { role: 'system', source: 'system', content: '【上下文压缩存档】\n关键存档内容' },
    { role: 'user', source: 'agent', content: '最早第1轮：' + '旧剧情'.repeat(80) },
    { role: 'assistant', source: 'agent', content: '最早第1轮回复：' + '旧分析'.repeat(80) },
    { role: 'user', source: 'agent', content: '中间第2轮：' + '中剧情'.repeat(80) },
    { role: 'assistant', source: 'agent', content: '中间第2轮回复：' + '中分析'.repeat(80) },
    { role: 'user', source: 'agent', content: '最新第3轮提问' },
    { role: 'assistant', source: 'agent', content: '最新第3轮回复' },
  ];

  const summaries = extractHistorySummaries(rows);
  assert.equal(summaries.length, 1);
  assert.ok(summaries[0].includes('关键存档内容'));

  const capped = toModelHistory(rows, { maxTokens: 120 });
  assert.ok(estimateMessagesTokens(capped) <= 120, 'capped history tokens must not exceed maxTokens');
  assert.equal(capped[0].role, 'user', 'capped history must begin with user role');
  assert.ok(capped.some(m => m.content === '最新第3轮提问'), 'latest user turn preserved');
  assert.ok(capped.some(m => m.content === '最新第3轮回复'), 'latest assistant turn preserved');
  assert.equal(capped.some(m => m.content.includes('最早第1轮')), false, 'oldest turns dropped first');

  // Verify allocator respects NOVEL_AGENT_SNAPSHOT_TOKEN_BUDGET as an optional upper cap
  const uncapped = allocateAgentTokenBudget({
    mode: 'execute',
    contextWindow: 32768,
    hasBookSnapshot: true,
    snapshotCapEnv: null,
  });
  const envCapped = allocateAgentTokenBudget({
    mode: 'execute',
    contextWindow: 32768,
    hasBookSnapshot: true,
    snapshotCapEnv: 1500,
  });
  assert.equal(envCapped.snapshotBudget, 1500);
  assert.ok(envCapped.historyBudget > uncapped.historyBudget, 'unused snapshot cap flows to history budget');
  assert.ok(REQUIRED_READ_RESERVE_TOKENS >= 2800);
});

test('CJK keepBoundary retains ~targetTokens of Chinese text and compresses cleanly without 400 NOTHING_TO_COMPRESS', async t => {
  const { bookId, stub } = await httpCtx(t, '中文压缩精度');
  const conv = conversationSvc.createConversation({ kind: 'agent', scope: 'book', bookId, title: '中文压缩' });

  // Each message is 400 Chinese chars => ~280 CJK tokens (vs 100 under old chars/4 estimateText)
  for (let i = 1; i <= 6; i++) {
    conversationSvc.appendMessage({
      conversationId: conv.id,
      role: i % 2 ? 'user' : 'assistant',
      content: `第${i}轮` + '汉'.repeat(397),
      source: 'agent',
    });
  }

  const active = db.all(
    'SELECT id, role, content FROM messages WHERE conversation_id = ? AND COALESCE(compressed,0) != 1 ORDER BY id ASC',
    [conv.id]
  );
  // Target 600 tokens: under CJK estimateTokens (~280/msg), only 2 messages fit (~560 <= 600);
  // under old chars/4 (~100/msg), all 6 would have been retained causing 400 NOTHING_TO_COMPRESS!
  const kept = compression.keepBoundary(active, 600);
  assert.equal(kept, 2, 'CJK keepBoundary should keep 2 messages (~560 tokens) for targetTokens=600');

  stub.responders.push(() => summaryJson('【已确认的资料与设定】ok\n【已执行的动作与结果】无\n【未决问题】无\n【作者尚未采纳的设想】无'));
  const result = await compression.compressConversation({
    conversationId: conv.id,
    targetTokens: 600,
  });
  assert.equal(result.coveredMessageIds.length, 4, '4 older Chinese messages should be compressed cleanly');
  // usageEstimate must use CJK-aware estimateTokens (much larger than chars/4 for Chinese)
  const expectedMinTokens = Math.floor(4 * 400 * 0.65);
  assert.ok(
    result.usageEstimate >= expectedMinTokens,
    `usageEstimate (${result.usageEstimate}) should reflect CJK token count (>= ${expectedMinTokens})`
  );
});

test('non-blocking post-run auto-compaction runs asynchronously after clean finished run and skips non-finished/busy runs', async t => {
  const { http, stub } = await httpCtx(t, '异步自动压缩');
  setContextWindow(32768);
  setCompressionRatio(0.5);

  const conv = conversationSvc.createConversation({ kind: 'agent', scope: 'global', title: '自动压缩会话' });
  // Seed enough Chinese history to exceed 0.5 * historyBudget (~11K tokens on 32K global discuss)
  for (let i = 1; i <= 16; i++) {
    conversationSvc.appendMessage({
      conversationId: conv.id,
      role: i % 2 ? 'user' : 'assistant',
      content: `历史第${i}条：` + '主角在古城探查线索并整理伏笔。'.repeat(100),
      source: 'agent',
    });
  }

  // Verify guards skip awaiting_confirmation, paused, failed, and concurrent active runs
  assert.equal(
    agentRoute.maybeScheduleAgentAutoCompact({ conversationId: conv.id, runId: 'r1', historyBudget: 2000, status: 'awaiting_confirmation' }),
    null
  );
  assert.equal(
    agentRoute.maybeScheduleAgentAutoCompact({ conversationId: conv.id, runId: 'r1', historyBudget: 2000, status: 'paused' }),
    null
  );
  assert.equal(
    agentRoute.maybeScheduleAgentAutoCompact({ conversationId: conv.id, runId: 'r1', historyBudget: 2000, status: 'failed' }),
    null
  );
  // Concurrent active run guard
  db.run(
    `INSERT INTO agent_runs (id, request_id, session_key, conversation_id, entry, mode, status, created_at)
     VALUES ('run-concurrent', 'rq-c', 'agent:c', ?, 'agent', 'discuss', 'running', ?)`,
    [conv.id, new Date().toISOString()]
  );
  assert.equal(
    agentRoute.maybeScheduleAgentAutoCompact({ conversationId: conv.id, runId: 'r-other', historyBudget: 2000, status: 'finished' }),
    null
  );
  db.run("UPDATE agent_runs SET status = 'finished' WHERE id = 'run-concurrent'");

  // End-to-end non-blocking stream test: block summary LLM on a deferred promise to prove HTTP stream finishes BEFORE compaction completes
  let releaseSummary;
  const summaryGate = new Promise(resolve => { releaseSummary = resolve; });
  let summaryStarted = false;

  stub.responders.push(() => textSse('本轮讨论已完成。'));
  stub.responders.push(async () => {
    summaryStarted = true;
    await summaryGate;
    return summaryJson('【已确认的资料与设定】自动压缩存档\n【已执行的动作与结果】无\n【未决问题】无\n【作者尚未采纳的设想】无');
  });

  const resp = await fetch(`${http.baseUrl}/api/agent/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversation_id: conv.id,
      mode: 'discuss',
      content: '请总结一下目前进度。',
      request_id: 'req-auto-compact-1',
    }),
  });
  assert.equal(resp.status, 200);
  const sseText = await drain(resp);
  assert.ok(sseText.includes('本轮讨论已完成'), 'HTTP stream completes immediately without blocking on auto-compaction');

  // Wait briefly for setImmediate to kick off summary LLM call, then release it
  for (let i = 0; i < 40 && !summaryStarted; i++) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(summaryStarted, true, 'background auto-compaction should start asynchronously after run finishes');
  releaseSummary();

  // Wait for background compaction DB commit
  let summaryCount = 0;
  for (let i = 0; i < 60; i++) {
    summaryCount = db.get("SELECT COUNT(*) AS n FROM conversation_summaries WHERE conversation_id = ? AND status = 'active'", [conv.id]).n;
    if (summaryCount > 0) break;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(summaryCount, 1, 'auto-compaction should archive older messages asynchronously');
  const archivedCount = db.get('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND compressed = 1', [conv.id]).n;
  assert.ok(archivedCount >= 2, 'older messages should be marked compressed=1');

  // Verify auto-compaction failure logs error without throwing/breaking caller
  const convErr = conversationSvc.createConversation({ kind: 'agent', scope: 'global', title: '压缩失败容错' });
  for (let i = 1; i <= 6; i++) {
    conversationSvc.appendMessage({
      conversationId: convErr.id,
      role: i % 2 ? 'user' : 'assistant',
      content: `容错第${i}条：` + '内容填充。'.repeat(100),
      source: 'agent',
    });
  }
  stub.responders.push(() => new Response('summary upstream down', { status: 500 }));
  const scheduled = agentRoute.maybeScheduleAgentAutoCompact({
    conversationId: convErr.id,
    runId: 'run-err-test',
    historyBudget: 500,
    status: 'finished',
  });
  assert.ok(scheduled, 'auto-compaction should be scheduled');
  const resVal = await scheduled;
  assert.equal(resVal, null, 'compaction error should be caught and logged without rejecting');
});
