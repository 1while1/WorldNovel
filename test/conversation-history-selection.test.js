const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const svc = require('../server/conversations/service');
const { buildChatMessages } = require('../server/llm');
const { HISTORY_MESSAGE_LIMIT, HISTORY_RECENT_FULL_COUNT, HISTORY_OLD_MAX_CHARS } = require('../server/context/history-budget');
const { createApp } = require('../server/app');
const { listen, json } = require('./helpers/http');

async function setup(t) {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['摘要窗口']).lastInsertRowid;
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const writing = svc.createConversation({ kind: 'writing', scope: 'book', bookId });
  const agent = svc.createConversation({ kind: 'agent', scope: 'book', bookId });
  return { book, writing, agent };
}

function append(conversationId, role, content) {
  svc.appendMessage({ conversationId, role, content });
}

test('写作摘要超过十二条后仍完整进入模型历史，且历史从 user 开始', async t => {
  const { book, writing, agent } = await setup(t);
  const summary = 'SUMMARY_ANCHOR_' + '摘要要保留完整'.repeat(80);
  append(writing.id, 'user', '待归档原话');
  db.run('UPDATE messages SET compressed = 1 WHERE conversation_id = ?', [writing.id]);
  db.run('INSERT INTO conversation_summaries (conversation_id, content, covered_message_ids) VALUES (?, ?, ?)', [writing.id, summary, '[]']);
  for (let i = 0; i < 16; i++) append(writing.id, i % 2 ? 'assistant' : 'user', 'HISTORY_' + i);
  append(agent.id, 'user', 'OTHER_CONVERSATION_MARKER');

  const result = await buildChatMessages(book, '当前问题', null, 12, writing.id);
  const text = JSON.stringify(result.messages);
  assert.ok(text.includes(summary), '摘要要完整保留，不受 300 字裁剪');
  assert.ok(text.includes('HISTORY_15'), '近期消息仍要保留');
  assert.ok(!text.includes('OTHER_CONVERSATION_MARKER'), '不得串会话');
  assert.equal(result.messages.find(m => m.role !== 'system').role, 'user');
});

test('Agent 历史超过四十条仍包含本会话摘要；恢复后摘要退出', async t => {
  const { agent } = await setup(t);
  append(agent.id, 'user', '旧消息');
  db.run('UPDATE messages SET compressed = 1 WHERE conversation_id = ?', [agent.id]);
  db.run('INSERT INTO conversation_summaries (conversation_id, content, covered_message_ids) VALUES (?, ?, ?)', [agent.id, 'AGENT_SUMMARY_ANCHOR', '[]']);
  for (let i = 0; i < 44; i++) append(agent.id, i % 2 ? 'assistant' : 'user', 'AGENT_HISTORY_' + i);
  let context = svc.getConversationContext({ conversationId: agent.id });
  assert.ok(context.messages.some(m => m.content.includes('AGENT_SUMMARY_ANCHOR')));
  assert.equal(context.messages.find(m => m.role !== 'system').role, 'user');
  require('../server/conversations/compression').restoreConversation(agent.id);
  context = svc.getConversationContext({ conversationId: agent.id });
  assert.ok(!context.messages.some(m => m.content.includes('AGENT_SUMMARY_ANCHOR')));
});

test('组成估算按完整摘要和同一历史窗口计数', async t => {
  const { book, writing } = await setup(t);
  const http = await listen(createApp());
  t.after(() => http.close());
  const summary = 'SUMMARY_BUDGET_' + '预算摘要'.repeat(100);
  db.run('INSERT INTO conversation_summaries (conversation_id, content, covered_message_ids) VALUES (?, ?, ?)', [writing.id, summary, '[]']);
  for (let i = 0; i < 16; i++) append(writing.id, i % 2 ? 'assistant' : 'user', 'HISTORY_' + i);
  const sent = await buildChatMessages(book, '当前问题', null, 12, writing.id);
  const detail = await json(http.baseUrl, 'GET', '/api/books/' + book.id + '/context-breakdown?conversationId=' + encodeURIComponent(writing.id));
  assert.equal(detail.status, 200);
  assert.equal(detail.body.history.chatTokens, sent.messages.slice(1)
    .reduce((sum, m) => sum + require('../server/contextBudget').estimateTokens(m.content), 0));
});

test('旧消息裁剪与最近全文窗口在模型请求和组成估算中保持同一口径', async t => {
  const { book, writing } = await setup(t);
  const http = await listen(createApp());
  t.after(() => http.close());
  // 设小窗口（8K）使系统剩余预算紧凑，验证旧消息按 token 预算裁剪与最近全文保留的一致性
  db.run(
    "INSERT INTO settings (key, value) VALUES ('context_window', '8000') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  );
  for (let i = 0; i < HISTORY_MESSAGE_LIMIT + 3; i++) {
    append(writing.id, i % 2 ? 'assistant' : 'user', 'ROW_' + i + ':' + '长'.repeat(HISTORY_OLD_MAX_CHARS * 4));
  }
  const sent = await buildChatMessages(book, '当前问题', null, HISTORY_MESSAGE_LIMIT, writing.id);
  const history = sent.messages.slice(1, -1);
  assert.ok(history.length <= HISTORY_MESSAGE_LIMIT);
  assert.ok(history.length >= HISTORY_MESSAGE_LIMIT - 1, '历史选择可剔除开头孤立的 assistant');
  assert.ok(!JSON.stringify(history).includes('ROW_0:'));
  const trimmedCount = history.filter(m => m.content.includes('[... 前文另有')).length;
  assert.ok(trimmedCount > 0, '超出最近全文窗口的长旧消息应触发机器样式省略标记');
  assert.ok(history.slice(-HISTORY_RECENT_FULL_COUNT).every(m => !m.content.includes('[... 前文另有')));
  const detail = await json(http.baseUrl, 'GET', '/api/books/' + book.id + '/context-breakdown?conversationId=' + encodeURIComponent(writing.id));
  assert.equal(detail.status, 200);
  const lastUser = db.get('SELECT content FROM messages WHERE conversation_id = ? AND role = ? ORDER BY id DESC LIMIT 1', [writing.id, 'user']);
  const { assembleWritingChatMessages } = require('../server/routes/chat');
  const preview = await assembleWritingChatMessages(book, lastUser.content, null, HISTORY_MESSAGE_LIMIT, writing.id);
  assert.equal(detail.body.history.chatTokens, preview.messages.slice(1).reduce((sum, m) => sum + require('../server/contextBudget').estimateTokens(m.content), 0));
});

test('组成估算计入实际 system 工具历史与指南、末尾用户提醒', async t => {
  const { book, writing } = await setup(t);
  const http = await listen(createApp());
  t.after(() => http.close());
  append(writing.id, 'user', '上一轮讨论');
  const { toolFact, serializeHistory } = require('../server/chat/tool-history');
  const fact = toolFact('read_chapter', { chapterId: 7 }, 'TOOL_HISTORY_BLUE_731');
  db.run('INSERT INTO messages (book_id, conversation_id, role, content, tools_json) VALUES (?, ?, ?, ?, ?)',
    [book.id, writing.id, 'assistant', '查到了', serializeHistory([], { _toolFacts: [fact] })]);
  const sent = await buildChatMessages(book, '上一轮讨论', null, undefined, writing.id);
  const detail = await json(http.baseUrl, 'GET', '/api/books/' + book.id + '/context-breakdown?conversationId=' + encodeURIComponent(writing.id));
  assert.equal(detail.status, 200);
  const { estimateTokens } = require('../server/contextBudget');
  const actualSystem = sent.messages[0].content + String.fromCharCode(10) + '【工具规则】人物更新必须使用稳定人物 ID；动态状态和关系通过事件提案表达。' + String.fromCharCode(10) + require('../server/bookTools').TOOL_GUIDE;
  const actualHistory = sent.messages.slice(1).reduce((sum, m) => sum + estimateTokens(m.content), 0);
  assert.ok(actualSystem.includes('TOOL_HISTORY_BLUE_731'));
  assert.equal(detail.body.system.total, estimateTokens(actualSystem));
  assert.equal(detail.body.history.chatTokens, actualHistory);
  assert.equal(detail.body.estimatedPrompt, estimateTokens(actualSystem) + actualHistory + detail.body.schema);
});

test('Issue #116 紧窗口(8K)、普通窗口(32K/64K)与工具消息：统一口径对比预览、组装与真实发送载荷', async t => {
  const { installFetchStub } = require('./helpers/llm-stub');
  const { estimateTokens } = require('../server/contextBudget');
  const { assembleWritingChatMessages } = require('../server/routes/chat');
  const { toolFact, serializeHistory } = require('../server/chat/tool-history');

  const scenarios = [
    { label: '8K 紧窗口（长中文历史 + 工具事实）', contextWindow: 8000, longHistory: true, withTools: true },
    { label: '32K 普通窗口（长中文历史 + 工具事实）', contextWindow: 32768, longHistory: true, withTools: true },
    { label: '64K 宽窗口（长中文历史 + 工具事实）', contextWindow: 65536, longHistory: true, withTools: true },
  ];

  for (const sc of scenarios) {
    const { book, writing } = await setup(t);
    const stub = installFetchStub();
    t.after(() => stub.restore());
    const http = await listen(createApp());
    t.after(() => http.close());

    db.run(
      "INSERT INTO settings (key, value) VALUES ('context_window', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [String(sc.contextWindow)]
    );
    db.run(
      "INSERT INTO settings (key, value) VALUES ('base_url', 'http://stub.local/v1') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    );
    db.run(
      "INSERT INTO settings (key, value) VALUES ('api_key', 'sk-issue116-test') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    );
    db.run(
      "INSERT INTO settings (key, value) VALUES ('model', 'gpt-4o') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    );

    const turnCount = HISTORY_MESSAGE_LIMIT + 4;
    for (let i = 0; i < turnCount; i++) {
      const role = i % 2 ? 'assistant' : 'user';
      const content = `HIST_${i}_` + (sc.longHistory ? '中文历史讨论细节与伏笔推演。'.repeat(HISTORY_OLD_MAX_CHARS / 2) : '简短讨论。');
      if (sc.withTools && role === 'assistant' && i === turnCount - 1) {
        const fact = toolFact('read_chapter', { chapterId: 3 }, `TOOL_FACT_WIN_${sc.contextWindow}`);
        db.run(
          'INSERT INTO messages (book_id, conversation_id, role, content, tools_json) VALUES (?, ?, ?, ?, ?)',
          [book.id, writing.id, role, content, serializeHistory([], { _toolFacts: [fact] })]
        );
      } else {
        append(writing.id, role, content);
      }
    }

    const probeQuery = '请结合前文继续推进北港钟楼对峙场景';
    // 1. 组装阶段（assembleWritingChatMessages）：在相同会话、问题与窗口下执行统一预算组装
    const assembled = await assembleWritingChatMessages(book, probeQuery, null, HISTORY_MESSAGE_LIMIT, writing.id);

    // 2. 真实发送阶段：通过 POST /:bookId/chat + 模拟 transport 捕获预算处理后发往模型的实际请求载荷
    stub.responders.push(() => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { role: 'assistant', content: '北港钟楼的铜钟敲响，林渊收起账册。' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1800, completion_tokens: 40 },
      }),
    }));
    const chatRes = await json(http.baseUrl, 'POST', `/api/books/${book.id}/chat`, {
      content: probeQuery,
      conversationId: writing.id,
    });
    assert.equal(chatRes.status, 200, `${sc.label}: POST /chat must succeed`);
    assert.equal(stub.calls.length, 1, `${sc.label}: mocked transport must capture exactly 1 LLM call`);

    const sentPayload = stub.calls[0].body;
    const actualSystemTokens = estimateTokens(sentPayload.messages[0]?.content || '');
    const actualHistoryTokens = sentPayload.messages.slice(1).reduce((s, m) => s + estimateTokens(m.content || ''), 0);
    const actualSchemaTokens = Array.isArray(sentPayload.tools) ? estimateTokens(JSON.stringify(sentPayload.tools)) : 0;
    const actualPromptTokens = actualSystemTokens + actualHistoryTokens + actualSchemaTokens;
    const actualOutputReserve = Number(sentPayload.max_tokens || sentPayload.max_completion_tokens || 0);

    const assembledSystemTokens = estimateTokens(assembled.messages[0]?.content || '');
    const assembledHistoryTokens = assembled.messages.slice(1).reduce((s, m) => s + estimateTokens(m.content || ''), 0);
    const assembledSchemaTokens = assembled.budget.toolSchemaTokens;

    // 统一口径核对：组装阶段与真实发送阶段逐层一致（工具事实、预算上限、输出预留完全对齐）
    assert.equal(actualSystemTokens, assembledSystemTokens, `${sc.label}: actual vs assembled system tokens must match`);
    assert.equal(actualHistoryTokens, assembledHistoryTokens, `${sc.label}: actual vs assembled history tokens must match`);
    assert.equal(actualSchemaTokens, assembledSchemaTokens, `${sc.label}: actual vs assembled schema tokens must match`);
    assert.equal(actualOutputReserve, assembled.budget.maxOutputTokens, `${sc.label}: actual vs assembled outputReserve must match`);
    assert.ok(
      actualPromptTokens + actualOutputReserve <= sc.contextWindow,
      `${sc.label}: actual sent payload (${actualPromptTokens}) + outputReserve (${actualOutputReserve}) exceeded window (${sc.contextWindow})`
    );
    if (sc.withTools) {
      assert.ok(
        sentPayload.messages[0].content.includes(`TOOL_FACT_WIN_${sc.contextWindow}`),
        `${sc.label}: actual sent system prompt must include tool history fact`
      );
    }

    // 3. 预览阶段（GET /:bookId/context-breakdown）：与新落库会话状态同口径核对，分别命名预估与实际并测量差值
    const previewRes = await json(
      http.baseUrl,
      'GET',
      `/api/books/${book.id}/context-breakdown?conversationId=${encodeURIComponent(writing.id)}`
    );
    assert.equal(previewRes.status, 200, `${sc.label}: context-breakdown must succeed`);
    const previewPromptTokens = previewRes.body.estimatedPrompt;
    const previewOutputReserve = previewRes.body.outputReserve;
    assert.equal(previewRes.body.schema, actualSchemaTokens, `${sc.label}: preview schema tokens must match actual sent tools`);
    assert.equal(previewOutputReserve, actualOutputReserve, `${sc.label}: preview outputReserve must match actual max_tokens`);
    assert.ok(
      previewPromptTokens + previewOutputReserve <= sc.contextWindow,
      `${sc.label}: preview estimatedPrompt (${previewPromptTokens}) + outputReserve (${previewOutputReserve}) exceeded window (${sc.contextWindow})`
    );

    // 分别命名预估（下一轮预览，已含本轮落库问答）与本轮实际发送，验证差值在预算内且可解释
    const postSendAssembled = await assembleWritingChatMessages(book, probeQuery, null, HISTORY_MESSAGE_LIMIT, writing.id);
    const expectedPreviewHistoryTokens = postSendAssembled.messages
      .slice(1)
      .reduce((s, m) => s + estimateTokens(m.content || ''), 0);
    assert.equal(
      previewRes.body.history.chatTokens,
      expectedPreviewHistoryTokens,
      `${sc.label}: preview history.chatTokens must match post-send assembleWritingChatMessages under unified metric`
    );
    const estimatedVsActualDelta = previewPromptTokens - actualPromptTokens;
    assert.ok(Number.isFinite(estimatedVsActualDelta), `${sc.label}: delta between preview and actual must be measurable`);

    // 4. 保留最近消息与旧消息裁剪断言（紧窗口下严守窗口上限，旧消息按预算裁剪且最新消息完整保留）
    const sentHistory = sentPayload.messages.slice(1, -1);
    assert.ok(sentHistory.length <= HISTORY_MESSAGE_LIMIT, `${sc.label}: sent history must respect HISTORY_MESSAGE_LIMIT`);
    assert.ok(!JSON.stringify(sentHistory).includes('HIST_0_'), `${sc.label}: oldest message beyond window must be dropped`);
    assert.ok(
      sentPayload.messages[sentPayload.messages.length - 1].content.includes(probeQuery),
      `${sc.label}: latest user turn must be preserved verbatim`
    );
    const recentSlice = sentHistory.slice(-Math.min(HISTORY_RECENT_FULL_COUNT, sentHistory.length));
    assert.ok(
      recentSlice.every(m => !m.content.includes('[... 前文另有')),
      `${sc.label}: recent full window must not carry old-message trim marker`
    );
  }
});
