const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { createApp } = require('../server/app');
const { listen, json } = require('./helpers/http');
const { loadSDK } = require('../server/agent/sdk');
const { schemaToZod } = require('../server/tools/adapters/ai-sdk');
const { buildTools } = require('../server/agent/tools');
const { executeTool } = require('../server/tools/executor');
const bookTools = require('../server/bookTools');
const actionStore = require('../server/actionStore');
const conversationSvc = require('../server/conversations/service');
const { compressConversation, restoreConversation } = require('../server/conversations/compression');
const { selectHistory } = require('../server/conversations/history-selection');
const { toModelHistory } = require('../server/agent/history-messages');
const { assembleAgentModelMessages } = require('../server/routes/agent');
const { wrapStallGuardedResponse, createAgentFetch } = require('../server/agent/model');
const llm = require('../server/llm');
const urlGuard = require('../server/urlGuard');
const { seedBook } = require('../server/migrations/001-character-hub');
const { resetFtsCache } = require('../server/evidence/ftsIndex');
const { resetGraphCache } = require('../server/evidence/graphRag');

async function setupDb(t) {
  const location = createTempLocation();
  t.after(() => {
    resetFtsCache();
    resetGraphCache();
    cleanup(location);
  });
  await db.init({ filePath: location.filePath });
  resetFtsCache();
  resetGraphCache();
  actionStore.clear();
  return location;
}

// ---------------------------------------------------------------------------
// 1. Freeform object tool arguments preserved in schemaToZod + registry.js
// ---------------------------------------------------------------------------
test('Bug 1: schemaToZod preserves freeform nested keys and JSON Schema allows additionalProperties; propose_relation_change & update_story_thread receive full payloads', async t => {
  await setupDb(t);
  const { z } = await loadSDK();
  const ai = await import('ai');

  const freeform = schemaToZod({ type: 'object' }, z);
  const payload = { from_character_id: 1, to_character_id: 2, nested: { trust: 80, tags: ['ally'] } };
  assert.deepEqual(freeform.parse(payload), payload);

  const freeformJsonSchema = await ai.asSchema(freeform).jsonSchema;
  assert.notEqual(freeformJsonSchema.additionalProperties, false);

  const strictEmpty = schemaToZod({ type: 'object', properties: {}, additionalProperties: false }, z);
  const strictJsonSchema = await ai.asSchema(strictEmpty).jsonSchema;
  assert.equal(strictJsonSchema.additionalProperties, false);

  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['自由对象测试书']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const charA = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [bookId, '甲', '主角']).lastInsertRowid;
  const charB = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [bookId, '乙', '配角']).lastInsertRowid;

  const tools = await buildTools({ bookId, mode: 'execute', sessionId: 'agent:bug1' });

  // propose_relation_change: summary + nested relation survive inputSchema validation and execution
  const relArgs = tools.propose_relation_change.inputSchema.parse({
    book_id: bookId,
    title: '建立同盟',
    summary: '两人在山谷立下誓约',
    relation: {
      from_character_id: charA,
      to_character_id: charB,
      type: 'ally',
      polarity: 'positive',
      intensity: 75,
      note: '共同抗敌',
    },
  });
  assert.equal(relArgs.summary, '两人在山谷立下誓约');
  assert.equal(relArgs.relation.from_character_id, charA);
  assert.equal(relArgs.relation.to_character_id, charB);
  assert.equal(relArgs.relation.note, '共同抗敌');

  const relJsonSchema = await ai.asSchema(tools.propose_relation_change.inputSchema).jsonSchema;
  assert.ok(relJsonSchema.properties.summary, 'propose_relation_change must expose optional summary');
  assert.notEqual(relJsonSchema.properties.relation.additionalProperties, false);

  const relRes = await tools.propose_relation_change.execute(relArgs);
  assert.equal(relRes.ok, true);
  assert.equal(relRes.data.status, 'confirmation_required');
  const relAction = actionStore.get(relRes.data.confirmation.id);
  assert.equal(relAction.args.summary, '两人在山谷立下誓约');
  assert.equal(relAction.args.relation.type, 'ally');

  // update_story_thread: nested patch keys survive inputSchema validation
  const threadArgs = tools.update_story_thread.inputSchema.parse({
    book_id: bookId,
    thread_id: 1,
    patch: { status: 'resolved', summary: '谜团已解开', importance: 'high' },
  });
  assert.deepEqual(threadArgs.patch, { status: 'resolved', summary: '谜团已解开', importance: 'high' });

  const threadJsonSchema = await ai.asSchema(tools.update_story_thread.inputSchema).jsonSchema;
  assert.notEqual(threadJsonSchema.properties.patch.additionalProperties, false);
});

// ---------------------------------------------------------------------------
// 2. Agent /confirm 409 guards & unsettled error masking
// ---------------------------------------------------------------------------
test('Bug 2: /confirm returns 409 for expired/executing actions and does not mask unsettled errors as HTTP 200 failed', async t => {
  await setupDb(t);
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['确认守卫测试书']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const http = await listen(createApp());
  t.after(async () => { await http.close(); });

  // 2a. expired action -> HTTP 409 CONFIRMATION_EXPIRED
  const expiredAction = actionStore.create(bookId, 'create_character', { name: '过期角色' }, {
    sessionId: 'agent:conv-exp',
    ttlMs: 1000,
  });
  db.run('UPDATE chat_actions SET expires_at = ? WHERE id = ?', [Date.now() - 5000, expiredAction.id]);
  const expRes = await json(http.baseUrl, 'POST', `/api/agent/actions/${expiredAction.id}/confirm`, {
    approve: true,
    conversation_id: 'conv-exp',
  });
  assert.equal(expRes.status, 409);
  assert.equal(expRes.body.error.code, 'CONFIRMATION_EXPIRED');

  // 2b. executing action -> HTTP 409 ACTION_EXECUTING
  const execAction = actionStore.create(bookId, 'create_character', { name: '执行中角色' }, {
    sessionId: 'agent:conv-exec',
  });
  db.run("UPDATE chat_actions SET status = 'executing' WHERE id = ?", [execAction.id]);
  const execRes = await json(http.baseUrl, 'POST', `/api/agent/actions/${execAction.id}/confirm`, {
    approve: true,
    conversation_id: 'conv-exec',
  });
  assert.equal(execRes.status, 409);
  assert.equal(execRes.body.error.code, 'ACTION_EXECUTING');

  // 2c. Pre-authorization throw (e.g. INVALID_ARGS before authorize) -> action stays pending, HTTP 400 (NOT 200 failed)
  const badArgsAction = actionStore.create(bookId, 'create_character', {}, {
    sessionId: 'agent:conv-bad-args',
  });
  const badRes = await json(http.baseUrl, 'POST', `/api/agent/actions/${badArgsAction.id}/confirm`, {
    approve: true,
    conversation_id: 'conv-bad-args',
  });
  assert.equal(badRes.status, 400);
  assert.equal(badRes.body.error.code, 'INVALID_ARGS');
  assert.equal(badRes.body.status, undefined);
  assert.equal(actionStore.get(badArgsAction.id).status, 'pending');

  // 2d. Settled execution failure (authorized then tool.execute throws) -> HTTP 200 { ok: false, status: 'failed' }
  const failExecAction = actionStore.create(bookId, 'update_volume', { volumeId: 999999, title: '不存在的卷' }, {
    sessionId: 'agent:conv-fail-settled',
  });
  const failRes = await json(http.baseUrl, 'POST', `/api/agent/actions/${failExecAction.id}/confirm`, {
    approve: true,
    conversation_id: 'conv-fail-settled',
  });
  assert.equal(failRes.status, 200);
  assert.equal(failRes.body.ok, false);
  assert.equal(failRes.body.status, 'failed');
  assert.equal(actionStore.get(failExecAction.id).status, 'failed');
});

// ---------------------------------------------------------------------------
// 3. Shared LLM gateway reasoning-model capability normalization
// ---------------------------------------------------------------------------
test('Bug 3: server/llm.js fetchChatCompletion and postChatJson normalize reasoning-model bodies', async t => {
  await setupDb(t);
  const sentBodies = [];
  const origAssertPublic = urlGuard.assertPublicBaseUrl;
  const origGuardedFetch = urlGuard.guardedFetch;
  t.after(() => {
    urlGuard.assertPublicBaseUrl = origAssertPublic;
    urlGuard.guardedFetch = origGuardedFetch;
  });
  urlGuard.assertPublicBaseUrl = () => {};
  urlGuard.guardedFetch = async (_url, init) => {
    sentBodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  // Reasoning model via postChatJson
  await llm.postChatJson({
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'k',
    body: { model: 'o3-mini', messages: [{ role: 'user', content: 'hi' }], temperature: 0.7, max_tokens: 1200 },
  });
  assert.equal(Object.hasOwn(sentBodies[0], 'temperature'), false);
  assert.equal(Object.hasOwn(sentBodies[0], 'max_tokens'), false);
  assert.equal(sentBodies[0].max_completion_tokens, 1200);

  // Reasoning model via fetchChatCompletion
  await llm.fetchChatCompletion({
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'k',
    body: { model: 'deepseek-reasoner', messages: [{ role: 'user', content: 'hi' }], temperature: 0.3, max_tokens: 800, stream: true },
  });
  assert.equal(Object.hasOwn(sentBodies[1], 'temperature'), false);
  assert.equal(Object.hasOwn(sentBodies[1], 'max_tokens'), false);
  assert.equal(sentBodies[1].max_completion_tokens, 800);

  // Non-reasoning model stays untouched
  await llm.postChatJson({
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'k',
    body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], temperature: 0.5, max_tokens: 500 },
  });
  assert.equal(sentBodies[2].temperature, 0.5);
  assert.equal(sentBodies[2].max_tokens, 500);
  assert.equal(Object.hasOwn(sentBodies[2], 'max_completion_tokens'), false);
});

// ---------------------------------------------------------------------------
// 4. Pre-aborted stream hang in wrapStallGuardedResponse
// ---------------------------------------------------------------------------
test('Bug 4: wrapStallGuardedResponse immediately errors instead of hanging when externalSignal is pre-aborted', async () => {
  const upstreamBody = new ReadableStream({
    start() { /* never enqueues */ },
  });
  const rawRes = new Response(upstreamBody, { status: 200 });
  const externalAc = new AbortController();
  const customReason = Object.assign(new Error('caller cancelled early'), { name: 'AbortError' });
  externalAc.abort(customReason);

  const attemptAc = new AbortController();
  const guarded = wrapStallGuardedResponse(rawRes, {
    stallTimeoutMs: 60000,
    attemptAc,
    externalSignal: externalAc.signal,
    onExternalAbort: () => {},
  });

  const reader = guarded.body.getReader();
  const outcome = await Promise.race([
    reader.read().then(
      () => ({ status: 'resolved' }),
      err => ({ status: 'rejected', err })
    ),
    new Promise(resolve => setTimeout(() => resolve({ status: 'timeout' }), 500)),
  ]);

  assert.equal(outcome.status, 'rejected', 'pre-aborted stream must reject immediately, not hang');
  assert.equal(outcome.err, customReason);
  assert.equal(outcome.err.__userAbort, true);
  assert.equal(attemptAc.signal.aborted, true);

  // Also verify via createAgentFetch when signal aborts during baseFetch resolution
  const ac2 = new AbortController();
  const agentFetch = createAgentFetch({
    model: 'gpt-4o',
    stallTimeoutMs: 60000,
    maxAttempts: 1,
    fetchImpl: async () => {
      ac2.abort(Object.assign(new Error('mid-flight abort'), { name: 'AbortError' }));
      return new Response(new ReadableStream({ start() {} }), { status: 200 });
    },
  });
  const res2 = await agentFetch('https://example.invalid/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'gpt-4o', messages: [] }),
    signal: ac2.signal,
  });
  const reader2 = res2.body.getReader();
  const outcome2 = await Promise.race([
    reader2.read().then(() => ({ status: 'resolved' }), err => ({ status: 'rejected', err })),
    new Promise(resolve => setTimeout(() => resolve({ status: 'timeout' }), 500)),
  ]);
  assert.equal(outcome2.status, 'rejected');
  assert.equal(outcome2.err.__userAbort, true);
});

// ---------------------------------------------------------------------------
// 5. Book/chapter scope isolation bypasses
// ---------------------------------------------------------------------------
test('Bug 5: executor rejects cross-book reads, /chat rejects mismatched book_id, and chapter ceiling blocks widening while allowing narrowing', async t => {
  await setupDb(t);
  const bookA = db.run('INSERT INTO books (title) VALUES (?)', ['甲书']).lastInsertRowid;
  const bookB = db.run('INSERT INTO books (title) VALUES (?)', ['乙书']).lastInsertRowid;
  db.transaction(() => {
    seedBook(db, bookA);
    seedBook(db, bookB);
  });
  const volA = db.run('INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 1)', [bookA, '第一卷']).lastInsertRowid;
  const ch1 = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, 1)',
    [bookA, volA, '第一章', '第一章秘密：青铜钥匙在古井里。']
  ).lastInsertRowid;
  const ch2 = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, 2)',
    [bookA, volA, '第二章', '第二章秘密：黑铁剑藏在钟楼。']
  ).lastInsertRowid;
  const ch3 = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, 3)',
    [bookA, volA, '第三章', '第三章剧透：最终幕后黑手是城主。']
  ).lastInsertRowid;

  // 5a. executor rejects cross-book READ tool when boundBookId !== argBookId
  await assert.rejects(
    executeTool(
      { profile: 'agent', sessionId: 'agent:scope-read', bookId: bookA, source: 'agent', actor: 'author' },
      'list_chapters',
      { book_id: bookB }
    ),
    err => err.code === 'BOOK_SCOPE_MISMATCH' && err.status === 403
  );

  // 5b. POST /api/agent/chat returns 400 BOOK_SCOPE_MISMATCH for book-scoped conversation with different book_id
  const http = await listen(createApp());
  t.after(async () => { await http.close(); });
  const convA = conversationSvc.createConversation({ kind: 'agent', scope: 'book', bookId: bookA, title: '甲书会话' });
  const chatRes = await json(http.baseUrl, 'POST', '/api/agent/chat', {
    conversation_id: convA.id,
    content: '帮我修改设定',
    mode: 'execute',
    book_id: bookB,
  });
  assert.equal(chatRes.status, 400);
  assert.equal(chatRes.body.error.code, 'BOOK_SCOPE_MISMATCH');

  // 5c. Chapter ceiling clamping (blocks widening past ch2, allows narrowing to ch1)
  // grep_chapters via bookTools.executeRead with options.chapterId = ch2
  const grepWiden = await bookTools.executeRead(bookA, 'grep_chapters', { keyword: '城主', chapterId: ch3 }, { chapterId: ch2 });
  assert.equal(Array.isArray(grepWiden), false, 'widening chapterId to ch3 must not leak ch3 content');

  const grepNarrow = await bookTools.executeRead(bookA, 'grep_chapters', { keyword: '黑铁剑', chapterId: ch1 }, { chapterId: ch2 });
  assert.equal(Array.isArray(grepNarrow), false, 'narrowing chapterId to ch1 must exclude ch2');

  const grepAllowed = await bookTools.executeRead(bookA, 'grep_chapters', { keyword: '青铜钥匙', chapterId: ch1 }, { chapterId: ch2 });
  assert.ok(Array.isArray(grepAllowed) && grepAllowed.length === 1 && grepAllowed[0].chapterId === ch1);

  // search_story via bookTools.executeRead with options.chapterId = ch2
  const storyWiden = await bookTools.executeRead(bookA, 'search_story', { query: '最终幕后黑手城主', chapterId: ch3 }, { chapterId: ch2 });
  assert.equal(JSON.stringify(storyWiden).includes('最终幕后黑手'), false, 'search_story must not leak ch3 when ceiling is ch2');

  // search_evidence via executeTool with context.chapterId = ch2
  const evidenceWiden = await executeTool(
    { profile: 'agent', sessionId: 'agent:ceiling', bookId: bookA, chapterId: ch2, source: 'agent', actor: 'author' },
    'search_evidence',
    { query: '最终幕后黑手城主', chapter_id: ch3 }
  );
  assert.equal(JSON.stringify(evidenceWiden).includes('最终幕后黑手'), false, 'search_evidence must not leak ch3 when ceiling is ch2');

  const evidenceNarrow = await executeTool(
    { profile: 'agent', sessionId: 'agent:ceiling', bookId: bookA, chapterId: ch2, source: 'agent', actor: 'author' },
    'search_evidence',
    { query: '黑铁剑', chapter_id: ch1 }
  );
  assert.equal(JSON.stringify(evidenceNarrow).includes('黑铁剑'), false, 'search_evidence must allow narrowing to ch1');
});

// ---------------------------------------------------------------------------
// 6. Invalid role sequences for strict providers
// ---------------------------------------------------------------------------
test('Bug 6: toModelHistory merges consecutive same-role messages and buildChatMessages folds leading system summaries into single system message', async t => {
  await setupDb(t);

  // 6a. toModelHistory merges consecutive user + user and assistant + assistant
  const merged = toModelHistory([
    { role: 'user', content: '孤立第一问' },
    { role: 'user', content: '孤立第二问' },
    { role: 'assistant', content: '回复一' },
    { role: 'assistant', content: '回复二' },
    { role: 'user', content: '追问' },
  ]);
  assert.deepEqual(merged, [
    { role: 'user', content: '孤立第一问\n\n孤立第二问' },
    { role: 'assistant', content: '回复一\n\n回复二' },
    { role: 'user', content: '追问' },
  ]);

  // Budgeted path also merges consecutive same-role messages
  const budgeted = toModelHistory([
    { role: 'user', content: '第一句' },
    { role: 'user', content: '第二句' },
  ], { maxTokens: 500 });
  assert.deepEqual(budgeted, [{ role: 'user', content: '第一句\n\n第二句' }]);

  // assembleAgentModelMessages also merges trailing orphan user with newContent
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['角色序列测试书']).lastInsertRowid;
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const agentConv = conversationSvc.createConversation({ kind: 'agent', scope: 'book', bookId });
  conversationSvc.appendMessage({ conversationId: agentConv.id, role: 'user', content: '上次失败留下的提问', source: 'agent' });
  const agentCtx = conversationSvc.getConversationContext({ conversationId: agentConv.id });
  const assembledAgent = await assembleAgentModelMessages(agentCtx, '本次重试提问', { mode: 'discuss', bookId });
  for (let i = 1; i < assembledAgent.messages.length; i++) {
    assert.notEqual(assembledAgent.messages[i].role, assembledAgent.messages[i - 1].role, 'must not emit consecutive same-role messages');
  }
  assert.equal(assembledAgent.messages.at(-1).content, '上次失败留下的提问\n\n本次重试提问');

  // 6b. buildChatMessages folds leading system summary into index-0 system message
  const writingConv = conversationSvc.createConversation({ kind: 'writing', scope: 'book', bookId });
  db.run(
    'INSERT INTO conversation_summaries (conversation_id, content, covered_message_ids, status) VALUES (?, ?, ?, ?)',
    [writingConv.id, 'SUMMARY_FOLD_SENTINEL_777', '[]', 'active']
  );
  conversationSvc.appendMessage({ conversationId: writingConv.id, role: 'user', content: '上一句' });
  conversationSvc.appendMessage({ conversationId: writingConv.id, role: 'assistant', content: '上一答' });
  const built = await llm.buildChatMessages(book, '继续写', null, 12, writingConv.id);
  const systemMsgs = built.messages.filter(m => m.role === 'system');
  assert.equal(systemMsgs.length, 1, 'buildChatMessages must emit exactly one leading system message');
  assert.equal(built.messages[0].role, 'system');
  assert.ok(built.messages[0].content.includes('SUMMARY_FOLD_SENTINEL_777'));
});

// ---------------------------------------------------------------------------
// 7. Conversation compression re-ingesting compressed = 2 archive rows
// ---------------------------------------------------------------------------
test('Bug 7: repeated compressConversation never re-selects compressed=2 archive rows and selectHistory bookId fallback excludes them', async t => {
  await setupDb(t);
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['压缩归档隔离测试书']).lastInsertRowid;
  const conv = conversationSvc.createConversation({ kind: 'writing', scope: 'book', bookId });

  for (let i = 1; i <= 4; i++) {
    conversationSvc.appendMessage({
      conversationId: conv.id,
      role: i % 2 ? 'user' : 'assistant',
      content: `第一批消息_${i}：` + '剧情内容'.repeat(30),
    });
  }

  const origAssertPublic = urlGuard.assertPublicBaseUrl;
  const origGuardedFetch = urlGuard.guardedFetch;
  t.after(() => {
    urlGuard.assertPublicBaseUrl = origAssertPublic;
    urlGuard.guardedFetch = origGuardedFetch;
  });
  let round = 0;
  urlGuard.assertPublicBaseUrl = () => {};
  urlGuard.guardedFetch = async () => {
    round++;
    return new Response(JSON.stringify({
      choices: [{ message: { content: `【已确认的资料与设定】第${round}次归档摘要` }, finish_reason: 'stop' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  // First compression -> creates a compressed=2 archive row
  const r1 = await compressConversation({ conversationId: conv.id, targetTokens: 20 });
  assert.ok(r1.coveredMessageIds.length >= 2);
  const archive1 = db.all('SELECT id, compressed FROM messages WHERE conversation_id = ? AND compressed = 2', [conv.id]);
  assert.equal(archive1.length, 1);

  // Append more messages and compress a second time
  for (let i = 1; i <= 4; i++) {
    conversationSvc.appendMessage({
      conversationId: conv.id,
      role: i % 2 ? 'user' : 'assistant',
      content: `第二批消息_${i}：` + '新剧情'.repeat(30),
    });
  }
  const r2 = await compressConversation({ conversationId: conv.id, targetTokens: 20 });
  assert.equal(r2.coveredMessageIds.includes(archive1[0].id), false, 'second compression must never cover compressed=2 archive row');

  // Verify archive1 is still compressed=2 (never flipped to compressed=1)
  const archive1After = db.get('SELECT compressed FROM messages WHERE id = ?', [archive1[0].id]);
  assert.equal(archive1After.compressed, 2);

  // Verify selectHistory bookId fallback excludes compressed=2 archive rows
  const fallbackRows = selectHistory({ bookId, limit: 50 });
  assert.equal(fallbackRows.some(m => String(m.content || '').includes('【上下文压缩存档】')), false);

  // Restore conversation: archive rows must be deleted, never resurrected as compressed=0
  restoreConversation(conv.id);
  const activeAfterRestore = db.all('SELECT content, compressed FROM messages WHERE conversation_id = ? ORDER BY id ASC', [conv.id]);
  assert.equal(activeAfterRestore.some(m => m.content.includes('【上下文压缩存档】')), false, 'restoreConversation must not resurrect archive rows');
  assert.equal(activeAfterRestore.every(m => m.compressed === 0), true);
});
