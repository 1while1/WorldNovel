const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const { listen, json } = require('./helpers/http');
const { installFetchStub } = require('./helpers/llm-stub');
const { loadSDK } = require('../server/agent/sdk');
const { buildTools } = require('../server/agent/tools');
const { schemaToZod, toAISDKTools } = require('../server/tools/adapters/ai-sdk');
const { executeTool } = require('../server/tools/executor');
const { parsePositiveInt } = require('../server/routes/agent');
const actionStore = require('../server/actionStore');
const runSvc = require('../server/runtime/run-service');
const handoffs = require('../server/conversations/handoffs');
const conversationSvc = require('../server/conversations/service');

function seedConversation(bookId, kind, scope, title) {
  const id = crypto.randomUUID();
  db.run(
    `INSERT INTO conversations (id, kind, scope, book_id, title, status, context_policy_json)
     VALUES (?, ?, ?, ?, ?, 'active', '{}')`,
    [id, kind, scope, scope === 'book' ? bookId : null, title]
  );
  return id;
}

function toolCallSse(name, args) {
  const frames = [
    {
      choices: [{
        delta: {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: 'call-scope-1',
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          }],
        },
      }],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ];
  return new Response(
    `${frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('')}data: [DONE]\n\n`,
    { headers: { 'Content-Type': 'text/event-stream' } }
  );
}

function textSse(text) {
  const frames = [
    { choices: [{ delta: { role: 'assistant', content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ];
  return new Response(
    `${frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('')}data: [DONE]\n\n`,
    { headers: { 'Content-Type': 'text/event-stream' } }
  );
}

async function setupTwoBooks(t) {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  actionStore.clear();
  const bookA = db.run('INSERT INTO books (title) VALUES (?)', ['测试书甲']).lastInsertRowid;
  const bookB = db.run('INSERT INTO books (title) VALUES (?)', ['测试书乙']).lastInsertRowid;
  db.transaction(() => {
    seedBook(db, bookA);
    seedBook(db, bookB);
  });
  return { bookA, bookB };
}

test('buildTools forwards context.bookId to global tools in discuss mode', async t => {
  const { bookA, bookB } = await setupTwoBooks(t);
  const convA1 = seedConversation(bookA, 'agent', 'book', '甲书会话一');
  const convA2 = seedConversation(bookA, 'agent', 'book', '甲书会话二');
  const convB = seedConversation(bookB, 'agent', 'book', '乙书会话');
  const noteA1 = handoffs.createPlanningNote({ conversationId: convA1, title: '甲一', text: '甲书笔记一' });
  const noteA2 = handoffs.createPlanningNote({ conversationId: convA2, title: '甲二', text: '甲书笔记二' });
  const noteB = handoffs.createPlanningNote({ conversationId: convB, title: '乙一', text: '乙书笔记一' });

  db.run('INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, ?, ?, ?)', [bookA, '甲第一章', '甲正文', 1]);
  db.run('INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, ?, ?, ?)', [bookB, '乙第一章', '乙正文', 1]);

  const tools = await buildTools({ bookId: bookA, conversationId: convA1, mode: 'discuss' });

  const notesOut = await tools.list_planning_notes.execute({});
  assert.equal(notesOut.ok, true);
  assert.deepEqual(notesOut.data.scope, { kind: 'book', bookId: bookA });
  assert.deepEqual(
    notesOut.data.notes.map(n => n.id).sort(),
    [noteA1.id, noteA2.id].sort()
  );
  assert.equal(notesOut.data.notes.some(n => n.id === noteB.id), false);

  const resOut = await tools.list_resources.execute({ type: 'chapter' });
  assert.equal(resOut.ok, true);
  assert.equal(resOut.data.items.length, 1);
  assert.equal(resOut.data.items[0].title, '甲第一章');
});

test('execute mode rejects cross-book write targeting an unlocked book_id', async t => {
  const { bookA, bookB } = await setupTwoBooks(t);
  const tools = await buildTools({ bookId: bookA, mode: 'execute', sessionId: 'agent:locked' });

  const mismatch = await tools.create_character.execute({ book_id: bookB, name: '跨书人物' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'BOOK_SCOPE_MISMATCH');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM characters WHERE book_id = ?', [bookA]).n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM characters WHERE book_id = ?', [bookB]).n, 0);

  await assert.rejects(
    executeTool(
      { profile: 'agent', sessionId: 'agent:locked', bookId: bookA, source: 'agent', actor: 'author' },
      'create_character',
      { book_id: bookB, name: '跨书直调' }
    ),
    err => err.code === 'BOOK_SCOPE_MISMATCH' && err.status === 403
  );

  const allowed = await tools.create_character.execute({ book_id: bookA, name: '本书人物' });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.data.status, 'confirmation_required');
  assert.equal(actionStore.get(allowed.data.confirmation.id).bookId, bookA);
});

test('schemaToZod strips unknown keys, coerces stringified primitives, enforces number bounds, and validates union types', async () => {
  const { z } = await loadSDK();

  const limitSchema = schemaToZod({
    type: 'object',
    additionalProperties: false,
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: 50 },
      ratio: { type: 'number', minimum: 0, maximum: 1 },
      includeDrafts: { type: 'boolean' },
      book_id: { type: 'integer', minimum: 1 },
    },
    required: ['limit', 'book_id'],
  }, z);

  // Coerces stringified integer/number/boolean, normalizes camelCase -> snake_case, and strips extra keys
  const parsed = limitSchema.parse({
    limit: '10',
    ratio: '0.75',
    includeDrafts: 'true',
    bookId: '42',
    extra: true,
  });
  assert.deepEqual(parsed, {
    limit: 10,
    ratio: 0.75,
    includeDrafts: true,
    book_id: 42,
  });

  // Coerces "false" case-insensitively
  const parsedFalse = limitSchema.parse({ limit: 5, book_id: 1, includeDrafts: ' FALSE ' });
  assert.equal(parsedFalse.includeDrafts, false);

  // Rejects non-numeric / empty / out-of-range strings and numbers
  assert.equal(limitSchema.safeParse({ limit: 'abc', book_id: 1 }).success, false);
  assert.equal(limitSchema.safeParse({ limit: '', book_id: 1 }).success, false);
  assert.equal(limitSchema.safeParse({ limit: '   ', book_id: 1 }).success, false);
  assert.equal(limitSchema.safeParse({ limit: '3.14', book_id: 1 }).success, false);
  assert.equal(limitSchema.safeParse({ limit: 0, book_id: 1 }).success, false);
  assert.equal(limitSchema.safeParse({ limit: 51, book_id: 1 }).success, false);
  assert.equal(limitSchema.safeParse({ limit: 10, book_id: 1, ratio: 1.5 }).success, false);
  assert.equal(limitSchema.safeParse({ limit: 10, book_id: 1, ratio: -0.1 }).success, false);
  assert.equal(limitSchema.safeParse({ limit: 10, book_id: 1, ratio: 'abc' }).success, false);
  assert.equal(limitSchema.safeParse({ limit: 10, book_id: 1, includeDrafts: 'yes' }).success, false);

  // Union type: RESOURCE_ID_PROP = { type: ['string', 'integer'] }
  const resourceIdSchema = schemaToZod({ type: ['string', 'integer'] }, z);
  assert.equal(resourceIdSchema.parse('run-uuid-1'), 'run-uuid-1');
  assert.equal(resourceIdSchema.parse(42), 42);
  assert.equal(resourceIdSchema.parse('42'), '42');
  assert.equal(resourceIdSchema.safeParse(true).success, false);
  assert.equal(resourceIdSchema.safeParse({}).success, false);
  assert.equal(resourceIdSchema.safeParse([]).success, false);
  assert.equal(resourceIdSchema.safeParse(null).success, false);
  assert.equal(resourceIdSchema.safeParse(3.14).success, false);
});

test('all registered agent and agent-discuss tools serialize cleanly with AI SDK v6', async () => {
  const { asSchema } = await import('ai');
  for (const profile of ['agent', 'agent-discuss']) {
    const tools = await toAISDKTools(profile, { sessionId: 'agent:schema-check' });
    const names = Object.keys(tools);
    assert.ok(names.length > 0);
    for (const name of names) {
      const jsonSchema = await asSchema(tools[name].inputSchema).jsonSchema;
      assert.equal(jsonSchema.type, 'object', `${profile}:${name} should serialize to an object schema`);
    }
  }
});

test('parsePositiveInt rejects null, empty, zero, negative, float, and non-numeric values', () => {
  assert.equal(parsePositiveInt(42), 42);
  assert.equal(parsePositiveInt('42'), 42);
  assert.equal(parsePositiveInt(' 7 '), 7);

  for (const bad of [null, undefined, '', '   ', 0, '0', -1, '-5', 1.5, '1.5', true, false, {}, [], [1], 'abc', Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(parsePositiveInt(bad), null, `expected null for ${String(bad)}`);
  }
});

test('Agent /chat global session keeps bookId null and never acquires book:write:0; execute rejects invalid book_id', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const stub = installFetchStub();
  t.after(() => stub.restore());
  const http = await listen(createApp());
  t.after(async () => { await http.close(); });

  const conv = conversationSvc.createConversation({ kind: 'agent', scope: 'global', title: '全局会话' });

  // Hold book:write:0 to prove global session never tries to acquire book:write:0
  assert.equal(runSvc.acquireScopes([runSvc.bookWriteScope(0)], 'test:sentinel-0').ok, true);
  t.after(() => runSvc.releaseScopes([runSvc.bookWriteScope(0)], 'test:sentinel-0'));

  // execute mode with null / "" / 0 / "abc" book_id must return 400 BOOK_REQUIRED
  for (const badBookId of [null, '', 0, '0', -1, 'abc']) {
    const r = await json(http.baseUrl, 'POST', '/api/agent/chat', {
      conversation_id: conv.id,
      content: '执行修改',
      mode: 'execute',
      book_id: badBookId,
    });
    assert.equal(r.status, 400, `expected 400 for book_id=${JSON.stringify(badBookId)}`);
    assert.equal(r.body.error.code, 'BOOK_REQUIRED');
  }

  // discuss mode with no book_id succeeds and persists book_id = null on agent_runs
  stub.responders.push(() => textSse('全局讨论正常。'));
  const res = await fetch(`${http.baseUrl}/api/agent/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversation_id: conv.id, content: '列出所有书', book_id: null }),
  });
  assert.equal(res.status, 200);
  await res.text();
  const runRow = db.get('SELECT book_id, status FROM agent_runs WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1', [conv.id]);
  assert.equal(runRow.book_id, null);
});

test('Agent /chat book-scoped session forwards bound bookId to list_planning_notes', async t => {
  const { bookA, bookB } = await setupTwoBooks(t);
  const stub = installFetchStub();
  t.after(() => stub.restore());
  const http = await listen(createApp());
  t.after(async () => { await http.close(); });

  const convA1 = seedConversation(bookA, 'agent', 'book', '甲书讨论一');
  const convA2 = seedConversation(bookA, 'agent', 'book', '甲书讨论二');
  const convB = seedConversation(bookB, 'agent', 'book', '乙书讨论');
  handoffs.createPlanningNote({ conversationId: convA2, title: '同书他会话', text: 'BOOK_SCOPE_SENTINEL_A' });
  handoffs.createPlanningNote({ conversationId: convB, title: '别书笔记', text: 'BOOK_SCOPE_SENTINEL_B' });

  stub.responders.push(() => toolCallSse('list_planning_notes', {}));
  stub.responders.push(() => textSse('已查看本书规划笔记。'));

  const res = await fetch(`${http.baseUrl}/api/agent/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversation_id: convA1, content: '查看本书规划笔记' }),
  });
  assert.equal(res.status, 200);
  await res.text();

  assert.equal(stub.calls.length, 2);
  const secondReq = JSON.stringify(stub.calls[1].body);
  assert.ok(secondReq.includes('BOOK_SCOPE_SENTINEL_A'), 'book-scoped session should resolve bound book notes by default');
  assert.equal(secondReq.includes('BOOK_SCOPE_SENTINEL_B'), false, 'notes from another book must not leak');
});

test('Agent confirm route does not acquire book:write:0 when action.bookId is null', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  actionStore.clear();
  const http = await listen(createApp());
  t.after(async () => { await http.close(); });

  // Hold book:write:0; if confirm route coerced null -> 0 it would return 409 BOOK_BUSY
  assert.equal(runSvc.acquireScopes([runSvc.bookWriteScope(0)], 'test:confirm-lock-0').ok, true);
  t.after(() => runSvc.releaseScopes([runSvc.bookWriteScope(0)], 'test:confirm-lock-0'));

  const pending = actionStore.create(null, 'create_character', { name: '无书动作' }, { sessionId: 'agent:null-book' });
  const r = await json(http.baseUrl, 'POST', `/api/agent/actions/${pending.id}/confirm`, { approve: true });
  // Should proceed to executeTool (not 409 BOOK_BUSY) and return real 404 BOOK_NOT_FOUND without masking unsettled action as HTTP 200 failed
  assert.equal(r.status, 404);
  assert.equal(r.body.error.code, 'BOOK_NOT_FOUND');
  assert.equal(actionStore.get(pending.id).status, 'pending');
});
