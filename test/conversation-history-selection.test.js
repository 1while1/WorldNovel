const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const svc = require('../server/conversations/service');
const { buildChatMessages } = require('../server/llm');
const { HISTORY_MESSAGE_LIMIT, HISTORY_RECENT_FULL_COUNT, HISTORY_OLD_MAX_CHARS } = require('../server/context/history-budget');
const { createApp } = require('../server/app');
const { listen, json } = require('./helpers/http');
const { installFetchStub } = require('./helpers/llm-stub');
const { estimateTokens } = require('../server/contextBudget');
const { assembleWritingChatMessages } = require('../server/routes/chat');
const { toOpenAITools } = require('../server/tools/adapters/openai');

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

function measurePayloadUnified(messages, tools, maxTokens) {
  const list = Array.isArray(messages) ? messages : [];
  const systemTokens = estimateTokens((list[0] && list[0].content) || '');
  let chatHistoryTokens = 0;
  let toolMessageTokens = 0;
  for (const m of list.slice(1)) {
    const t = estimateTokens((m && m.content) || '');
    if (m && m.role === 'tool') toolMessageTokens += t;
    else chatHistoryTokens += t;
  }
  const schemaTokens = tools ? estimateTokens(JSON.stringify(tools)) : 0;
  const totalPromptTokens = systemTokens + chatHistoryTokens + toolMessageTokens + schemaTokens;
  return {
    systemTokens,
    chatHistoryTokens,
    toolMessageTokens,
    schemaTokens,
    totalPromptTokens,
    outputReserve: Number(maxTokens) || 0,
  };
}

function mockChatResponse(content, toolCalls = null) {
  const message = toolCalls
    ? { role: 'assistant', content: content || '', tool_calls: toolCalls }
    : { role: 'assistant', content };
  return {
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 512, completion_tokens: 64 },
    }),
  };
}

test('Issue #116：8K 紧窗口长中文历史下，预览、组装与模拟 transport 实际发送载荷在统一口径下零偏差', async t => {
  const { book, writing } = await setup(t);
  const stub = installFetchStub();
  t.after(() => stub.restore());
  const http = await listen(createApp());
  t.after(() => http.close());

  db.run(
    "INSERT INTO settings (key, value) VALUES ('context_window', '8000') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  );
  for (let i = 0; i < HISTORY_MESSAGE_LIMIT + 3; i++) {
    append(writing.id, i % 2 ? 'assistant' : 'user', 'ROW_' + i + ':' + '长'.repeat(HISTORY_OLD_MAX_CHARS * 4));
  }

  const lastUser = db.get('SELECT content FROM messages WHERE conversation_id = ? AND role = ? ORDER BY id DESC LIMIT 1', [writing.id, 'user']);

  // 阶段 1：预览（GET /:bookId/context-breakdown）
  const previewRes = await json(http.baseUrl, 'GET', `/api/books/${book.id}/context-breakdown?conversationId=${encodeURIComponent(writing.id)}`);
  assert.equal(previewRes.status, 200);
  const previewMetric = {
    systemTokens: previewRes.body.system.total,
    chatHistoryTokens: previewRes.body.history.chatTokens,
    toolMessageTokens: previewRes.body.history.toolTokens,
    schemaTokens: previewRes.body.schema,
    totalPromptTokens: previewRes.body.estimatedPrompt,
    outputReserve: previewRes.body.outputReserve,
  };

  // 阶段 2：组装（assembleWritingChatMessages）
  const assembled = await assembleWritingChatMessages(book, lastUser.content, null, HISTORY_MESSAGE_LIMIT, writing.id);
  const assembledMetric = measurePayloadUnified(
    assembled.messages,
    assembled.budget.activeSchemas,
    assembled.budget.maxOutputTokens
  );

  // 阶段 3：模拟 transport 捕获 POST /:bookId/chat 实际发往模型的首轮请求载荷
  stub.responders.push(() => mockChatResponse('8K 紧窗口正文回复。'));
  const chatRes = await json(http.baseUrl, 'POST', `/api/books/${book.id}/chat`, {
    content: lastUser.content,
    conversationId: writing.id,
  });
  assert.equal(chatRes.status, 200);
  assert.ok(stub.calls.length >= 1, '应捕获至少一次发往模型的请求载荷');
  const sentBody = stub.calls[0].body;
  const sentMetric = measurePayloadUnified(sentBody.messages, sentBody.tools, sentBody.max_tokens);

  // 统一口径下三阶段零偏差核对
  assert.deepEqual(previewMetric, assembledMetric, '预览与组装在系统/历史/工具/Schema/输出预留上必须完全一致');
  assert.deepEqual(assembledMetric, sentMetric, '组装与实际发送载荷在系统/历史/工具/Schema/输出预留上必须完全一致');
  assert.equal(previewMetric.totalPromptTokens - sentMetric.totalPromptTokens, 0, '预览与实际发送总提示词偏差应为 0');
  assert.ok(sentMetric.totalPromptTokens + sentMetric.outputReserve <= 8000,
    `8K 窗口下实际发送 prompt(${sentMetric.totalPromptTokens}) + max_tokens(${sentMetric.outputReserve}) 必须严格不超 8000`);
  assert.equal(assembled.budget.tiered, true, '8K 窗口应启用分层工具面');
  assert.ok(sentBody.tools.length < toOpenAITools('writing').length, '8K 窗口实际发送的 tools 应少于全量写作工具集');

  // 保留最近消息全文与裁剪断言，并显式度量旧版无上限 buildChatMessages 的差异（不硬编码失败数字）
  const sentHistoryOnly = sentBody.messages.slice(1, -1);
  assert.ok(sentHistoryOnly.length > 0, '8K 紧窗口下仍须保留最新历史轮次');
  assert.ok(sentHistoryOnly.some(m => m.content.includes(`ROW_${HISTORY_MESSAGE_LIMIT + 2}:`)), '最新一条历史消息必须保留');
  const legacyUnbounded = await buildChatMessages(book, lastUser.content, null, HISTORY_MESSAGE_LIMIT, writing.id);
  const legacyHistoryTokens = legacyUnbounded.messages.slice(1)
    .reduce((sum, m) => sum + estimateTokens(m.content || ''), 0);
  const historyTrimDelta = legacyHistoryTokens - sentMetric.chatHistoryTokens;
  assert.ok(historyTrimDelta > 0, `Wave 2A 预算裁剪应相对旧版无上限 buildChatMessages 压缩历史（delta=${historyTrimDelta}）`);
});

test('Issue #116：普通窗口（32K / 64K）下预览、组装与实际发送载荷保持一致并使用全量工具面', async t => {
  const fullWritingToolsCount = toOpenAITools('writing').length;
  for (const [win, expectedOutputReserve] of [[32768, 4096], [65536, 8192]]) {
    const { book, writing } = await setup(t);
    const stub = installFetchStub();
    t.after(() => stub.restore());
    const http = await listen(createApp());
    t.after(() => http.close());

    db.run(
      'INSERT INTO settings (key, value) VALUES (\'context_window\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [String(win)]
    );
    for (let i = 0; i < HISTORY_MESSAGE_LIMIT + 2; i++) {
      append(writing.id, i % 2 ? 'assistant' : 'user', `WIN${win}_ROW_${i}:` + '章'.repeat(HISTORY_OLD_MAX_CHARS * 2));
    }
    const lastUser = db.get('SELECT content FROM messages WHERE conversation_id = ? AND role = ? ORDER BY id DESC LIMIT 1', [writing.id, 'user']);

    const previewRes = await json(http.baseUrl, 'GET', `/api/books/${book.id}/context-breakdown?conversationId=${encodeURIComponent(writing.id)}`);
    assert.equal(previewRes.status, 200);
    const assembled = await assembleWritingChatMessages(book, lastUser.content, null, HISTORY_MESSAGE_LIMIT, writing.id);
    stub.responders.push(() => mockChatResponse(`窗口 ${win} 回复`));
    const chatRes = await json(http.baseUrl, 'POST', `/api/books/${book.id}/chat`, {
      content: lastUser.content,
      conversationId: writing.id,
    });
    assert.equal(chatRes.status, 200);

    const sentBody = stub.calls[0].body;
    const previewMetric = {
      systemTokens: previewRes.body.system.total,
      chatHistoryTokens: previewRes.body.history.chatTokens,
      toolMessageTokens: previewRes.body.history.toolTokens,
      schemaTokens: previewRes.body.schema,
      totalPromptTokens: previewRes.body.estimatedPrompt,
      outputReserve: previewRes.body.outputReserve,
    };
    const assembledMetric = measurePayloadUnified(assembled.messages, assembled.budget.activeSchemas, assembled.budget.maxOutputTokens);
    const sentMetric = measurePayloadUnified(sentBody.messages, sentBody.tools, sentBody.max_tokens);

    assert.deepEqual(previewMetric, assembledMetric, `${win} 窗口预览与组装应零偏差`);
    assert.deepEqual(assembledMetric, sentMetric, `${win} 窗口组装与实际发送应零偏差`);
    assert.equal(sentMetric.outputReserve, expectedOutputReserve, `${win} 窗口输出预留应为 ${expectedOutputReserve}`);
    assert.equal(assembled.budget.tiered, false, `${win} 窗口应保持全量工具面`);
    assert.equal(sentBody.tools.length, fullWritingToolsCount, `${win} 窗口实际发送 tools 应为全量写作工具集`);
    assert.ok(sentMetric.totalPromptTokens + sentMetric.outputReserve <= win, `${win} 窗口总载荷不应溢出`);

    // 验证最近全文窗口未被裁剪、较早超长消息保持裁剪断言
    const sentHistory = sentBody.messages.slice(1, -1);
    assert.ok(sentHistory.slice(-HISTORY_RECENT_FULL_COUNT).every(m => !m.content.includes('[... 前文另有')),
      `${win} 窗口最近全文窗口不应出现省略标记`);
  }
});

test('Issue #116：工具调用后置轮（role=tool）与持久化 tool_history 在预览与实际发送载荷中口径一致', async t => {
  const { book, writing } = await setup(t);
  const stub = installFetchStub();
  t.after(() => stub.restore());
  const http = await listen(createApp());
  t.after(() => http.close());

  db.run(
    "INSERT INTO settings (key, value) VALUES ('context_window', '8000') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  );
  const chId = db.run(
    'INSERT INTO chapters (book_id, title, content) VALUES (?, ?, ?)',
    [book.id, '第一章·雨夜', 'TOOL_CHAPTER_FACT_青锋断剑' + '雨声滴答'.repeat(120)]
  ).lastInsertRowid;

  // 第一轮模型触发只读工具 read_chapter，第二轮返回正文
  stub.responders.push(() => mockChatResponse('', [{
    id: 'call_read_1',
    type: 'function',
    function: { name: 'read_chapter', arguments: JSON.stringify({ chapterId: chId }) },
  }]));
  stub.responders.push(() => mockChatResponse('已核对第一章青锋断剑细节。'));

  const chatRes = await json(http.baseUrl, 'POST', `/api/books/${book.id}/chat`, {
    content: '请先读一下第一章确认武器细节再回复我',
    conversationId: writing.id,
  });
  assert.equal(chatRes.status, 200);
  assert.ok(stub.calls.length >= 2, '工具调用应触发至少两轮模型请求');

  // 核对第二轮（含 role='tool' 消息）的实际发送载荷
  const followUpBody = stub.calls[1].body;
  const toolMsgs = followUpBody.messages.filter(m => m.role === 'tool');
  assert.ok(toolMsgs.length >= 1, '工具后置轮实际发送载荷必须包含 role=tool 消息');
  assert.ok(toolMsgs.some(m => String(m.content || '').includes('TOOL_CHAPTER_FACT_青锋断剑')), 'tool 消息应携带真实读取结果');
  const followUpMetric = measurePayloadUnified(followUpBody.messages, followUpBody.tools, followUpBody.max_tokens);
  assert.ok(followUpMetric.toolMessageTokens > 0, '统一口径必须正确计入 tool 消息 token');
  assert.ok(followUpMetric.totalPromptTokens + followUpMetric.outputReserve <= 8000,
    `含 tool 消息的后置轮总载荷(${followUpMetric.totalPromptTokens} + ${followUpMetric.outputReserve})不得超过 8000`);

  // 工具事实落库后，下一轮预览与组装的 system（含 <tool_history>）及历史计数必须一致
  const nextPreview = await json(http.baseUrl, 'GET', `/api/books/${book.id}/context-breakdown?conversationId=${encodeURIComponent(writing.id)}`);
  assert.equal(nextPreview.status, 200);
  const lastUser = db.get('SELECT content FROM messages WHERE conversation_id = ? AND role = ? ORDER BY id DESC LIMIT 1', [writing.id, 'user']);
  const nextAssembled = await assembleWritingChatMessages(book, lastUser.content, null, HISTORY_MESSAGE_LIMIT, writing.id);
  assert.ok(nextAssembled.messages[0].content.includes('<tool_history>'), '持久化工具事实应进入下一轮 system');
  const nextAssembledMetric = measurePayloadUnified(
    nextAssembled.messages,
    nextAssembled.budget.activeSchemas,
    nextAssembled.budget.maxOutputTokens
  );
  assert.equal(nextPreview.body.system.total, nextAssembledMetric.systemTokens);
  assert.equal(nextPreview.body.history.chatTokens, nextAssembledMetric.chatHistoryTokens);
  assert.equal(nextPreview.body.schema, nextAssembledMetric.schemaTokens);
  assert.equal(nextPreview.body.outputReserve, nextAssembledMetric.outputReserve);
  assert.equal(nextPreview.body.estimatedPrompt, nextAssembledMetric.totalPromptTokens);
});
