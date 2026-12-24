const context = require('../../server/context');
const { estimateTokens, estimateMessagesTokens } = require('../../server/contextBudget');
const { allocateInteractiveTokenBudget } = require('../../server/agent/token-budget');
const { descriptor } = require('../../server/tools/registry');
const { assembleWritingChatMessages } = require('../../server/routes/chat');
const { HISTORY_MESSAGE_LIMIT } = require('../../server/context/history-budget');
const conversationSvc = require('../../server/conversations/service');
const llmCallLog = require('../../server/llmCallLog');
const {
  parseCharacterDualChannelOutput,
  parseGmActionOutcomes,
  parseCriticVerdict,
} = require('../../server/simulation/orchestrator');
const { parseRendererOutput } = require('../../server/simulation/proseRenderer');

const DEFAULT_TIERS = [8192, 16384, 32768, 65536, 131072];

const DYNAMIC_TITLES = [
  '世界观设定',
  '人物卡片',
  '人物中枢快照（正典投影）',
  '未结故事线索',
  '故事状态簿（作者草稿·非正典）',
  '前情记忆',
  '当前场景元信息',
  '本轮写作定位',
  '相关证据（正典资料、定稿正文与草稿命中）',
];

const KNOWN_TELEMETRY_SCOPES = [
  'consistency-decompose',
  'chapter-extract',
  'simulation:character',
  'simulation:gm',
  'simulation:critic',
  'prose_render',
  'storyline-plan',
  'conversation-compact',
  'chat',
  'agent',
];

function extractStaticPrefix(systemText) {
  const text = String(systemText || '');
  let cutIdx = text.length;
  for (const title of DYNAMIC_TITLES) {
    const marker = `<ctx name="${title}"`;
    const idx = text.indexOf(marker);
    if (idx !== -1 && idx < cutIdx) {
      cutIdx = idx;
    }
  }
  return text.slice(0, cutIdx);
}

function parseTiersArg(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return [...DEFAULT_TIERS];
  }
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  const parsed = items
    .map(v => String(v).trim())
    .filter(Boolean)
    .map(v => Number(v));

  if (!parsed.length || parsed.some(n => !Number.isInteger(n) || n < 4096)) {
    throw new Error(`Invalid --tiers "${raw}". Expected comma-separated integers >= 4096 (e.g. 8192,16384,32768,65536,131072).`);
  }
  return [...new Set(parsed)].sort((a, b) => a - b);
}

async function runBudgetAndTelemetryEval(db, corpus, opts = {}) {
  const tiers = parseTiersArg(opts.tiers);
  const bookId = corpus.bookId;
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const targetChapter = corpus.chapters[Math.min(11, corpus.chapters.length - 1)] || corpus.chapters[0];
  const targetScene = (corpus.scenes || []).find(s => s.chapterId === targetChapter?.id) || corpus.scenes?.[0] || null;
  const povChar = (corpus.characters || []).find(c => c.id === targetScene?.povCharacterId) || corpus.characters?.[0] || null;

  const scopeOpts = {
    sceneId: targetScene?.id,
    viewerCharacterId: povChar?.id,
    povCharacterId: povChar?.id,
    epistemicMode: 'pov',
  };

  // Create an isolated writing conversation with multi-turn Chinese history for writing chat budget checks.
  const conv = conversationSvc.createConversation({
    kind: 'writing',
    scope: 'book',
    bookId,
    title: 'Eval Budget Matrix Conversation',
  });
  for (let i = 1; i <= 14; i += 1) {
    conversationSvc.appendMessage({
      conversationId: conv.id,
      bookId,
      role: i % 2 === 1 ? 'user' : 'assistant',
      content: `第${i}轮写作记录：围绕${povChar?.name || '主角'}在青岚星港核对航图与青铜星象仪刻度，补充现场细节。`.repeat(4),
      source: 'writing',
    });
  }

  const prevWindowRow = db.get("SELECT value FROM settings WHERE key = 'context_window'");
  const prevModelRow = db.get("SELECT value FROM settings WHERE key = 'model'");

  const perTier = [];
  const failureSamples = [];
  let overflowCount = 0;
  let criticalSectionDropCount = 0;
  let gracefulDegradationViolationCount = 0;
  let prefixMutationCount = 0;

  try {
    db.run(
      "INSERT INTO settings (key, value) VALUES ('model', 'gpt-4o') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    );

    for (const tier of tiers) {
      db.run(
        "INSERT INTO settings (key, value) VALUES ('context_window', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [String(tier)]
      );

      const tierFailures = [];

      // 1 & 2. Agent execute (+1 read) and discuss (read-only) budget invariants.
      for (const mode of ['execute', 'discuss']) {
        const plan = allocateInteractiveTokenBudget({
          contextWindow: tier,
          model: 'gpt-4o',
          surface: 'agent',
          mode,
          hasBookSnapshot: true,
          currentMessage: '请检查青铜星象仪与潮汐档案局的线索衔接并给出修改建议。',
          requiredReadsCount: mode === 'execute' ? 1 : 0,
        });

        if (mode === 'discuss') {
          for (const toolName of (plan.toolNames || [])) {
            const def = descriptor(toolName);
            if (def?.mutation !== 'read') {
              criticalSectionDropCount += 1;
              tierFailures.push(`discuss_non_readonly_tool:${toolName}`);
            }
          }
        }

        if (plan.fixedOverhead > tier || plan.fixedOverhead + plan.snapshotBudget + plan.historyBudget > tier) {
          overflowCount += 1;
          tierFailures.push(`agent_${mode}_overflow`);
          failureSamples.push({
            dimension: 'budget_telemetry',
            caseId: `budget-agent-${mode}-${tier}`,
            anchor: `tier:${tier}:agent:${mode}`,
            expected: `total <= ${tier}`,
            actual: `fixedOverhead=${plan.fixedOverhead}, snapshot=${plan.snapshotBudget}, history=${plan.historyBudget}`,
            excerpt: `Agent ${mode} token budget overflow at tier ${tier}`,
          });
        }
        if (plan.snapshotBudget < 1500 || plan.historyBudget < 1000) {
          gracefulDegradationViolationCount += 1;
          tierFailures.push(`agent_${mode}_graceful_floor`);
          failureSamples.push({
            dimension: 'budget_telemetry',
            caseId: `budget-floor-${mode}-${tier}`,
            anchor: `tier:${tier}:agent:${mode}`,
            expected: 'snapshotBudget >= 1500 && historyBudget >= 1000',
            actual: `snapshotBudget=${plan.snapshotBudget}, historyBudget=${plan.historyBudget}`,
            excerpt: `Agent ${mode} graceful degradation floor violated at tier ${tier}`,
          });
        }
      }

      // 3. Context assembly (context.assembleDetailed) across two consecutive turns.
      const ctxBudget = Math.max(1500, Math.floor(tier * 0.45));
      const ctxTurnA = await context.assembleDetailed({
        book,
        chapterId: targetChapter?.id,
        db,
        query: '继续描写青铜星象仪在风暴夜的校准细节。',
        systemTokenBudget: ctxBudget,
        ...scopeOpts,
      });
      const ctxTurnB = await context.assembleDetailed({
        book,
        chapterId: targetChapter?.id,
        db,
        query: '改写北极星哨站电报破译与潮汐档案局的线索衔接。',
        systemTokenBudget: ctxBudget,
        ...scopeOpts,
      });

      if (
        ctxTurnA.usedTokens > ctxBudget ||
        ctxTurnB.usedTokens > ctxBudget ||
        estimateTokens(ctxTurnA.text) > ctxBudget
      ) {
        overflowCount += 1;
        tierFailures.push('context_assemble_overflow');
        failureSamples.push({
          dimension: 'budget_telemetry',
          caseId: `budget-context-overflow-${tier}`,
          anchor: `tier:${tier}:context`,
          expected: `usedTokens <= ${ctxBudget}`,
          actual: `turnA=${ctxTurnA.usedTokens}, turnB=${ctxTurnB.usedTokens}`,
          excerpt: `context.assembleDetailed exceeded budget ${ctxBudget} at tier ${tier}`,
        });
      }

      const criticalMissing = [];
      if (!ctxTurnA.text.includes('创作准则')) criticalMissing.push('identity');
      if (!ctxTurnA.text.includes('本轮写作定位')) criticalMissing.push('writingTarget');
      if (targetScene && !ctxTurnA.text.includes('当前场景元信息')) criticalMissing.push('scene');
      if (povChar && !ctxTurnA.text.includes(povChar.name)) criticalMissing.push('pov');
      if (criticalMissing.length > 0) {
        criticalSectionDropCount += 1;
        tierFailures.push(`context_missing:${criticalMissing.join(',')}`);
        failureSamples.push({
          dimension: 'budget_telemetry',
          caseId: `budget-critical-drop-${tier}`,
          anchor: `tier:${tier}:context`,
          expected: 'identity, writingTarget, scene, active POV present',
          actual: `missing=[${criticalMissing.join(',')}]`,
          excerpt: `Critical sections dropped at tier ${tier}: ${criticalMissing.join(', ')}`,
        });
      }

      const prefixA = extractStaticPrefix(ctxTurnA.text);
      const prefixB = extractStaticPrefix(ctxTurnB.text);
      if (!prefixA || prefixA !== prefixB) {
        prefixMutationCount += 1;
        tierFailures.push('context_prefix_mutation');
        failureSamples.push({
          dimension: 'budget_telemetry',
          caseId: `budget-prefix-mutation-${tier}`,
          anchor: `tier:${tier}:context`,
          expected: 'static KV-cache prefix byte-identical across turns',
          actual: `lenA=${prefixA.length}, lenB=${prefixB.length}`,
          excerpt: `KV-cache static prefix mutated between turns at tier ${tier}`,
        });
      }

      // 4. Writing Chat (assembleWritingChatMessages) across two consecutive turns.
      const userMsgA = 'EVAL_TURN_A：续写本段，林栖舟检查青铜星象仪的磁偏角读数。';
      const userMsgB = 'EVAL_TURN_B：调整节奏，加入苏微澜推开档案局石门时的环境细节。';
      const chatTurnA = await assembleWritingChatMessages(
        book,
        userMsgA,
        targetChapter?.id,
        HISTORY_MESSAGE_LIMIT,
        conv.id,
        scopeOpts
      );
      const chatTurnB = await assembleWritingChatMessages(
        book,
        userMsgB,
        targetChapter?.id,
        HISTORY_MESSAGE_LIMIT,
        conv.id,
        scopeOpts
      );

      const chatTokensA = estimateMessagesTokens(chatTurnA.messages);
      const chatTokensB = estimateMessagesTokens(chatTurnB.messages);
      const schemaTokensA = Number(chatTurnA.budget?.toolSchemaTokens || 0);
      const outputReserveA = Number(chatTurnA.budget?.maxOutputTokens || 0);
      if (
        chatTurnA.budget.fixedOverhead > tier ||
        chatTokensA + schemaTokensA + outputReserveA > tier ||
        chatTokensB + schemaTokensA + outputReserveA > tier
      ) {
        overflowCount += 1;
        tierFailures.push('writing_chat_overflow');
        failureSamples.push({
          dimension: 'budget_telemetry',
          caseId: `budget-chat-overflow-${tier}`,
          anchor: `tier:${tier}:writing_chat`,
          expected: `chatTokens + schemas + outputReserve <= ${tier}`,
          actual: `turnA=${chatTokensA}+${schemaTokensA}+${outputReserveA}, turnB=${chatTokensB}+${schemaTokensA}+${outputReserveA}`,
          excerpt: `Writing chat exceeded hard cap ${tier}`,
        });
      }

      if (chatTurnA.budget.snapshotBudget < 1500 || chatTurnA.budget.historyBudget < 1000) {
        gracefulDegradationViolationCount += 1;
        tierFailures.push('writing_chat_graceful_floor');
      }

      const lastMsgA = chatTurnA.messages[chatTurnA.messages.length - 1];
      if (lastMsgA?.role !== 'user' || !String(lastMsgA.content || '').includes('EVAL_TURN_A')) {
        criticalSectionDropCount += 1;
        tierFailures.push('writing_chat_latest_turn_dropped');
      }

      const chatPrefixA = extractStaticPrefix(chatTurnA.messages[0]?.content || '');
      const chatPrefixB = extractStaticPrefix(chatTurnB.messages[0]?.content || '');
      if (!chatPrefixA || chatPrefixA !== chatPrefixB) {
        prefixMutationCount += 1;
        tierFailures.push('writing_chat_prefix_mutation');
        failureSamples.push({
          dimension: 'budget_telemetry',
          caseId: `budget-chat-prefix-mutation-${tier}`,
          anchor: `tier:${tier}:writing_chat`,
          expected: 'writing chat static prefix byte-identical across turns',
          actual: `lenA=${chatPrefixA.length}, lenB=${chatPrefixB.length}`,
          excerpt: `Writing chat KV-cache static prefix mutated at tier ${tier}`,
        });
      }

      perTier.push({
        tier,
        passed: tierFailures.length === 0,
        ctxUsedTokens: ctxTurnA.usedTokens,
        ctxBudget,
        chatTokens: chatTokensA,
        outputReserve: outputReserveA,
        failures: tierFailures,
      });
    }
  } finally {
    if (prevWindowRow) {
      db.run(
        "INSERT INTO settings (key, value) VALUES ('context_window', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [prevWindowRow.value]
      );
    } else {
      db.run("DELETE FROM settings WHERE key = 'context_window'");
    }
    if (prevModelRow) {
      db.run(
        "INSERT INTO settings (key, value) VALUES ('model', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [prevModelRow.value]
      );
    } else {
      db.run("DELETE FROM settings WHERE key = 'model'");
    }
  }

  // Deterministic offline starvation fail-closed parser checks.
  let starvationChecksRun = 0;
  let starvationFailureCount = 0;
  const checkStarvation = (caseId, fn) => {
    starvationChecksRun += 1;
    try {
      const ok = fn();
      if (!ok) {
        starvationFailureCount += 1;
        failureSamples.push({
          dimension: 'budget_telemetry',
          caseId,
          anchor: `starvation:${caseId}`,
          expected: 'fail-closed / explicit parse rejection on truncated output',
          actual: 'unexpected pass or unguarded result',
          excerpt: `Starvation fail-closed check failed: ${caseId}`,
        });
      }
    } catch (err) {
      starvationFailureCount += 1;
      failureSamples.push({
        dimension: 'budget_telemetry',
        caseId,
        anchor: `starvation:${caseId}`,
        expected: 'controlled fail-closed error handling',
        actual: String(err?.message || err),
        excerpt: `Starvation check threw unexpectedly: ${caseId}`,
      });
    }
  };

  checkStarvation('starvation-character-empty', () => {
    const res = parseCharacterDualChannelOutput('');
    return res && res.structured === false;
  });
  checkStarvation('starvation-character-truncated-json', () => {
    const res = parseCharacterDualChannelOutput('{"public_action": "检查星象仪", "private_thought": "未截断');
    return res && res.structured === false;
  });
  checkStarvation('starvation-gm-truncated-json', () => {
    const res = parseGmActionOutcomes('{"narration": "雾起", "outcomes": [{"actor":');
    return res && res.structured === false;
  });
  checkStarvation('starvation-critic-truncated-json', () => {
    const res = parseCriticVerdict('{"verdict": "continue", "summary": "');
    return res && res.structured === false && res.action === 'pause_for_author';
  });
  checkStarvation('starvation-renderer-empty', () => {
    const res = parseRendererOutput('');
    return !res?.prose || res.prose.trim() === '';
  });

  // Telemetry contract audit: known scopes must classify cleanly (never 'other'),
  // and llmCallLog must have zero silent logging failures.
  let unclassifiedScopeCount = 0;
  for (const scope of KNOWN_TELEMETRY_SCOPES) {
    if (llmCallLog.usageCause(scope) === 'other') {
      unclassifiedScopeCount += 1;
      failureSamples.push({
        dimension: 'budget_telemetry',
        caseId: `telemetry-scope-${scope}`,
        anchor: `scope:${scope}`,
        expected: 'classified usageCause !== "other"',
        actual: 'other',
        excerpt: `Known telemetry scope "${scope}" fell back to "other"`,
      });
    }
  }

  let rows = [];
  try {
    rows = db.all('SELECT id, scope, finish_reason, truncated, error_code FROM llm_calls ORDER BY id ASC');
  } catch (_) {
    rows = [];
  }
  for (const row of rows) {
    if (row.scope && llmCallLog.usageCause(row.scope) === 'other') {
      unclassifiedScopeCount += 1;
      failureSamples.push({
        dimension: 'budget_telemetry',
        caseId: `telemetry-row-${row.id}`,
        anchor: `llm_calls:${row.id}`,
        expected: 'classified usageCause !== "other"',
        actual: `scope=${row.scope} -> other`,
        excerpt: `Persisted llm_calls row ${row.id} has unclassified scope "${row.scope}"`,
      });
    }
  }

  const logFailureCount = llmCallLog.getLogFailureCount();

  return {
    tiers,
    perTier,
    overflowCount,
    criticalSectionDropCount,
    gracefulDegradationViolationCount,
    prefixMutationCount,
    starvationChecksRun,
    starvationFailureCount,
    telemetryRowsAudited: rows.length,
    unclassifiedScopeCount,
    logFailureCount,
    failureSamples,
  };
}

module.exports = {
  DEFAULT_TIERS,
  parseTiersArg,
  runBudgetAndTelemetryEval,
};
