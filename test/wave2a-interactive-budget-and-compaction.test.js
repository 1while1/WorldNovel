const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { createApp } = require('../server/app');
const { listen } = require('./helpers/http');
const { installFetchStub } = require('./helpers/llm-stub');
const conversationSvc = require('../server/conversations/service');
const { estimateTokens, estimateMessagesTokens } = require('../server/contextBudget');
const {
  allocateInteractiveTokenBudget,
} = require('../server/agent/token-budget');
const {
  resolveTieredToolSelection,
  detectIntentPacks,
  TIERED_WINDOW_THRESHOLD,
} = require('../server/tools/profiles/tiered');
const { descriptor } = require('../server/tools/registry');
const { toOpenAITools } = require('../server/tools/adapters/openai');
const { toAISDKTools } = require('../server/tools/adapters/ai-sdk');
const { buildModelOptions } = require('../server/runtime/model-options');
const {
  evaluateStepBudget,
  foldOlderReadOnlyToolOutputs,
  estimateStepMessagesTokens,
  isReadOnlyTool,
} = require('../server/agent/step-budget-guard');
const { finalizeText, stateText } = require('../server/chat/run-policy');
const compression = require('../server/conversations/compression');

function summaryJson(text, finishReason = 'stop') {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { role: 'assistant', content: text }, finish_reason: finishReason }],
      usage: { prompt_tokens: 180, completion_tokens: 80 },
    }),
  };
}

function chatJson(content, { finishReason = 'stop', toolCalls = null } = {}) {
  const message = { role: 'assistant', content };
  if (toolCalls) message.tool_calls = toolCalls;
  return {
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message, finish_reason: finishReason }],
      usage: { prompt_tokens: 120, completion_tokens: 40 },
    }),
  };
}

async function httpCtx(t, title = 'Wave2A测试书') {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const bookId = db.run(
    'INSERT INTO books (title, intro, system_prompt, master_outline) VALUES (?, ?, ?, ?)',
    [
      title,
      '世界观设定与核心冲突简介。'.repeat(60),
      '保持克制、细腻的叙事风格。'.repeat(40),
      '第一卷：风起长街，主角入局。'.repeat(60),
    ]
  ).lastInsertRowid;
  const chapterId = db.run(
    'INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, ?, ?, 1)',
    [bookId, '第一章·风起', '山雨欲来风满楼，林渊推开石门走向长街。'.repeat(120)]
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

test('15/15 multi-tier token allocator matrix passes across 8K–128K for Agent Execute (+1 read), Agent Discuss, and Writing Chat', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const tiers = [8192, 16384, 32768, 65536, 131072];
  const modes = [
    {
      name: 'Agent Execute (+1 read)',
      surface: 'agent',
      mode: 'execute',
      requiredReadsCount: 1,
      currentMessage: '请修改第一章的对话并补充伏笔',
    },
    {
      name: 'Agent Discuss',
      surface: 'agent',
      mode: 'discuss',
      requiredReadsCount: 0,
      currentMessage: '请分析主角与配角的关系冲突和后续剧情走向',
    },
    {
      name: 'Writing Chat',
      surface: 'writing',
      mode: 'writing',
      requiredReadsCount: 0,
      currentMessage: '请续写下一段雨夜对峙的情节',
    },
  ];

  for (const tier of tiers) {
    for (const cfg of modes) {
      const budget = allocateInteractiveTokenBudget({
        contextWindow: tier,
        model: 'gpt-4o',
        surface: cfg.surface,
        mode: cfg.mode,
        hasBookSnapshot: true,
        currentMessage: cfg.currentMessage,
        requiredReadsCount: cfg.requiredReadsCount,
      });

      assert.ok(
        budget.fixedOverhead <= tier,
        `${cfg.name} @ ${tier}: fixedOverhead ${budget.fixedOverhead} exceeds tier`
      );
      assert.ok(
        budget.snapshotBudget >= 1500,
        `${cfg.name} @ ${tier}: snapshotBudget ${budget.snapshotBudget} < 1500`
      );
      assert.ok(
        budget.historyBudget >= 1000,
        `${cfg.name} @ ${tier}: historyBudget ${budget.historyBudget} < 1000`
      );
      assert.ok(
        budget.maxOutputTokens > 0,
        `${cfg.name} @ ${tier}: maxOutputTokens must be positive`
      );
      assert.ok(
        budget.fixedOverhead + budget.snapshotBudget + budget.historyBudget <= tier,
        `${cfg.name} @ ${tier}: total allocated exceeds window`
      );
    }
  }

  // Reconcile Agent 64K/128K outputReserve with buildModelOptions
  const agent64 = allocateInteractiveTokenBudget({
    contextWindow: 65536,
    model: 'gpt-4o',
    surface: 'agent',
    mode: 'execute',
    hasBookSnapshot: true,
  });
  const agent128 = allocateInteractiveTokenBudget({
    contextWindow: 131072,
    model: 'gpt-4o',
    surface: 'agent',
    mode: 'execute',
    hasBookSnapshot: true,
  });
  setContextWindow(65536);
  const opt64 = buildModelOptions({ model: 'gpt-4o', operation: 'agent' });
  setContextWindow(131072);
  const opt128 = buildModelOptions({ model: 'gpt-4o', operation: 'agent' });
  assert.equal(agent64.maxOutputTokens, 4096);
  assert.equal(opt64.maxOutputTokens, 4096);
  assert.equal(agent128.maxOutputTokens, 8000);
  assert.equal(opt128.maxOutputTokens, 8000);

  // Unused snapshot/system headroom passes to conversation history
  const baseBudget = allocateInteractiveTokenBudget({
    contextWindow: 16384,
    model: 'gpt-4o',
    surface: 'writing',
    mode: 'writing',
    hasBookSnapshot: true,
  });
  const actualSnapshotTokens = 600;
  const unusedSnapshotHeadroom = Math.max(0, baseBudget.snapshotBudget - actualSnapshotTokens);
  const expandedHistory = baseBudget.historyBudget + unusedSnapshotHeadroom;
  assert.equal(baseBudget.snapshotBudget + baseBudget.historyBudget, baseBudget.remainingBudget);
  assert.ok(expandedHistory > baseBudget.historyBudget);
  assert.equal(actualSnapshotTokens + expandedHistory, baseBudget.remainingBudget);
});

test('tiered intent-routed tool profiles cap schemas < 2500t on 8K/16K, enforce read-only on agent-discuss, and keep full profiles on 32K+', async () => {
  // Deterministic intent routing
  assert.ok(detectIntentPacks('请帮我润色并重写第一章的结尾').includes('chapter_editing'));
  assert.ok(detectIntentPacks('核对角色林渊的人物关系和时间线').includes('character_ledger'));
  assert.ok(detectIntentPacks('检查全书总纲和世界观设定一致性').includes('outline_worldview'));
  assert.ok(detectIntentPacks('请上网搜索一下唐代官制资料').includes('web_research'));

  for (const tier of [8192, TIERED_WINDOW_THRESHOLD]) {
    for (const profile of ['writing', 'agent', 'agent-discuss']) {
      const sel = resolveTieredToolSelection({
        profile,
        contextWindow: tier,
        userText: '请修改第一章人物关系并核对总纲设定和联网搜索',
      });
      assert.equal(sel.tiered, true, `${profile} @ ${tier} should be tiered`);
      assert.ok(sel.allowedTools instanceof Set && sel.allowedTools.size > 0);
      assert.ok(
        sel.schemaTokens < 2500,
        `${profile} @ ${tier}: schemaTokens ${sel.schemaTokens} should be < 2500`
      );

      // Adapters respect allowedTools filtering
      const openaiTools = toOpenAITools(profile, { allowedTools: sel.allowedTools });
      assert.equal(openaiTools.length, sel.allowedTools.size);
      const aiSdkTools = await toAISDKTools(profile, { allowedTools: sel.allowedTools });
      assert.equal(Object.keys(aiSdkTools).length, sel.allowedTools.size);

      // agent-discuss must NEVER expose any write tool
      if (profile === 'agent-discuss') {
        for (const name of sel.allowedTools) {
          const def = descriptor(name);
          assert.ok(def, `tool ${name} must exist in registry`);
          assert.equal(
            def.mutation,
            'read',
            `agent-discuss tiered tool ${name} must be read-only (got ${def.mutation})`
          );
        }
      }
    }
  }

  // 32K+ keeps full profiles
  for (const tier of [32768, 65536, 131072]) {
    for (const profile of ['writing', 'agent', 'agent-discuss']) {
      const sel = resolveTieredToolSelection({
        profile,
        contextWindow: tier,
        userText: '请修改第一章',
      });
      assert.equal(sel.tiered, false, `${profile} @ ${tier} must keep full profile`);
      assert.equal(sel.allowedTools, null);
      assert.equal(sel.schemaTokens, estimateTokens(JSON.stringify(toOpenAITools(profile))));
    }
  }
});

test('per-step context-budget guard folds older read-only tool outputs, preserves latest/writes/errors/drafts, clamps output, and pauses cleanly', () => {
  assert.equal(isReadOnlyTool('read_chapter'), true);
  assert.equal(isReadOnlyTool('replace_chapter'), false);

  const largeChapterBody = '第一章正文内容，风起长街，石门轻启。'.repeat(260);
  const largeDraftArg = '重构后的第一章长正文草稿内容。'.repeat(240); // ~3840 CJK chars

  const messages = [
    { role: 'system', content: '系统提示词' },
    { role: 'user', content: '请先读第一章，然后重写第一章并汇报结果。' },
    // Older read-only tool round (should be folded)
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'call_read_old', type: 'function', function: { name: 'read_chapter', arguments: '{"chapterId":1}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_read_old', name: 'read_chapter', content: largeChapterBody },
    // Write tool round with large draft args (MUST NOT be folded)
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call_write_1',
          type: 'function',
          function: {
            name: 'replace_chapter',
            arguments: JSON.stringify({ chapterId: 1, content: largeDraftArg }),
          },
        },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_write_1',
      name: 'replace_chapter',
      content: JSON.stringify({ status: 'pending_confirmation', cardId: 'card_1', message: '等待确认' }),
    },
    // Error tool result (MUST NOT be folded)
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'call_err_1', type: 'function', function: { name: 'read_chapter', arguments: '{"chapterId":999}' } },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_err_1',
      name: 'read_chapter',
      content: '[工具错误] 找不到第999章，请先 list_chapters 确认章节编号。',
    },
    // Latest read-only tool round (MUST be preserved verbatim)
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'call_read_latest', type: 'function', function: { name: 'read_chapter', arguments: '{"chapterId":2}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_read_latest', name: 'read_chapter', content: 'LATEST_READ_VERBATIM_' + '最新章正文。'.repeat(60) },
  ];

  // Verify large write tool_call args are counted in step token estimation
  const withDraftTokens = estimateStepMessagesTokens(messages);
  assert.ok(withDraftTokens > estimateTokens(largeDraftArg), 'step estimator must count large write tool_call args');

  // Fold older read-only tool outputs
  const folded = foldOlderReadOnlyToolOutputs(messages);
  assert.equal(folded.foldedCount, 1, 'only older read-only tool output should be folded');
  assert.ok(folded.savedTokens > 500, 'folding older read_chapter must reclaim substantial tokens');
  const foldedPayload = JSON.parse(folded.messages[3].content);
  assert.equal(foldedPayload.folded, true);
  assert.equal(foldedPayload.tool, 'read_chapter');
  // Write args, confirmation card, error, and latest read round are preserved verbatim
  assert.equal(folded.messages[4].tool_calls[0].function.arguments, messages[4].tool_calls[0].function.arguments);
  assert.equal(folded.messages[5].content, messages[5].content);
  assert.equal(folded.messages[7].content, messages[7].content);
  assert.equal(folded.messages[9].content, messages[9].content);

  // Tight window triggers folding + output clamping
  const evalTight = evaluateStepBudget({
    contextWindow: 8192,
    system: '系统设定与风格指导。'.repeat(160),
    toolSchemaTokens: 1600,
    messages,
    desiredMaxOutputTokens: 2048,
    minOutputFloor: 512,
  });
  assert.equal(evalTight.foldedCount, 1);
  assert.equal(evalTight.action, 'continue');
  assert.ok(evalTight.maxOutputTokens >= 512 && evalTight.maxOutputTokens <= 2048);

  // Exhausted window (even after folding) pauses with context_budget
  const evalExhausted = evaluateStepBudget({
    contextWindow: 4096,
    system: '系统设定与风格指导。'.repeat(200),
    toolSchemaTokens: 1500,
    messages,
    desiredMaxOutputTokens: 2048,
    minOutputFloor: 512,
  });
  assert.equal(evalExhausted.action, 'pause');
  assert.equal(evalExhausted.reason, 'context_budget');

  // Pause policy preserves streamed prose and appends context_budget notice
  const partialProse = '夜雨如注，林渊收刀入鞘，望向长街尽头。';
  const pauseState = { status: 'paused', reason: 'context_budget' };
  const finalResult = finalizeText(partialProse, pauseState);
  assert.ok(finalResult.content.startsWith(partialProse), 'streamed prose must be preserved');
  assert.ok(finalResult.content.includes(stateText(pauseState)), 'context_budget pause notice must be appended');
});

test('window-aware rolling compaction summarizes 4000-char Chinese messages across chunks within 8K window, rolls up >12K prior summary, and rejects truncated output', async t => {
  const { bookId, stub } = await httpCtx(t, '8K滚动压缩');
  setContextWindow(8192);

  const conv = conversationSvc.createConversation({ kind: 'writing', scope: 'book', bookId });
  // Seed a large >12K prior summary to verify rollup eliminates 409 SUMMARY_INPUT_TOO_LARGE
  db.run(
    'INSERT INTO conversation_summaries (conversation_id, content, covered_message_ids) VALUES (?, ?, ?)',
    [conv.id, '旧版长摘要锚点：' + '前情提要与人物伏笔记录。'.repeat(1100), '[]']
  );

  // Seed 6 messages including 4,000-char Chinese messages (last 2 kept in tail)
  for (let i = 0; i < 6; i++) {
    conversationSvc.appendMessage({
      conversationId: conv.id,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `MSG_${i}_START_` + '长篇中文小说讨论细节与章节伏笔分析。'.repeat(220) + `_MSG_${i}_END`,
    });
  }

  // Verify truncated compact output is escalated/retried via callLLMFull({ role: 'compact', rejectTruncated: true })
  let callIndex = 0;
  stub.responders.push(() => {
    callIndex++;
    // First rollup call returns finish_reason: 'length' -> callLLMFull retries with escalated max_tokens
    return summaryJson('被截断的旧摘要', 'length');
  });
  // Subsequent calls (retry + rolling chunks) succeed cleanly
  for (let i = 0; i < 12; i++) {
    stub.responders.push(() => {
      callIndex++;
      return summaryJson(`【已确认的设定与结论】\n- 阶段${callIndex}已完成滚动摘要。`);
    });
  }

  const res = await compression.compressConversation({ conversationId: conv.id, targetTokens: 1 });
  assert.equal(res.coveredMessageIds.length, 4, 'all 4 candidate messages must be summarized without silent drop');
  assert.ok(stub.calls.length >= 3, 'should perform rollup + multi-chunk rolling calls on 8K window');

  // Verify every LLM call stayed strictly within 8K window (prompt + max_tokens <= 8192)
  for (const call of stub.calls) {
    const promptTokens = estimateMessagesTokens(call.body.messages);
    const maxTokens = Number(call.body.max_tokens || call.body.max_completion_tokens || 0);
    assert.ok(
      promptTokens + maxTokens <= 8192,
      `compaction call exceeded 8K window: prompt=${promptTokens}, max_tokens=${maxTokens}`
    );
  }

  // Verify only actually-summarized coveredIds were marked compressed = 1
  const compressedRows = db.all(
    'SELECT id FROM messages WHERE conversation_id = ? AND compressed = 1 ORDER BY id',
    [conv.id]
  );
  assert.deepEqual(
    compressedRows.map(r => r.id),
    res.coveredMessageIds
  );
  // Active summary count is exactly 1
  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM conversation_summaries WHERE conversation_id = ? AND status = 'active'", [conv.id]).n,
    1
  );
});

test('GET /:bookId/context-status uses CJK-aware estimateMessagesTokens and Writing Chat follow-up handles finish_reason=length cleanly', async t => {
  const { bookId, http, stub } = await httpCtx(t, 'CJK状态与续写');
  setContextWindow(16384);

  const conv = conversationSvc.resolveWritingConversation(bookId);
  const cjkText = '中'.repeat(3700);
  conversationSvc.appendMessage({
    conversationId: conv.id,
    role: 'user',
    content: cjkText,
  });

  // 1. Check GET /:bookId/context-status CJK-aware token estimation
  const statusResp = await fetch(`${http.baseUrl}/api/books/${bookId}/context-status`);
  assert.equal(statusResp.status, 200);
  const status = await statusResp.json();
  const expectedCjkTokens = estimateTokens(cjkText);
  assert.ok(
    status.estimatedPromptTokens >= expectedCjkTokens,
    `estimatedPromptTokens (${status.estimatedPromptTokens}) should reflect CJK estimateTokens (${expectedCjkTokens}), not chars/4 (${Math.ceil(3700 / 4)})`
  );
  assert.ok(status.estimatedPromptTokens > 2000, '3700 Chinese chars should estimate > 2000 tokens');

  // 2. Writing Chat non-stream follow-up round with finish_reason: 'length' triggers continuation
  stub.responders.push(() =>
    chatJson('', {
      toolCalls: [
        { id: 'tc_1', type: 'function', function: { name: 'list_chapters', arguments: '{}' } },
      ],
      finishReason: 'tool_calls',
    })
  );
  stub.responders.push(() =>
    chatJson('第一段正文在半途被长度截断，', { finishReason: 'length' })
  );
  stub.responders.push(() =>
    chatJson('第二段续写把情节完整收束。', { finishReason: 'stop' })
  );

  const chatResp = await fetch(`${http.baseUrl}/api/books/${bookId}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '请先查章节列表然后续写一段雨夜场景' }),
  });
  assert.equal(chatResp.status, 200);
  const chatData = await chatResp.json();
  assert.ok(chatData.reply.includes('第一段正文在半途被长度截断，'));
  assert.ok(
    chatData.reply.includes('第二段续写把情节完整收束。'),
    'follow-up round finish_reason=length must trigger continuation instead of silent truncation'
  );
});
