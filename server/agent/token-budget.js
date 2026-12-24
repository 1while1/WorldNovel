// Unified interactive pre-flight token allocator shared by Agent (execute & discuss)
// and Writing Chat. Deducts ALL actual fixed prompt costs using CJK-aware estimateTokens
// (serialized active tool schemas, AGENT_SYSTEM or TOOL_GUIDE, historyFacts/toolHistory,
// active summary archive rows, scaled required-read reserves, current user message,
// operation-accurate adaptive maxOutputTokens, and framing) before allocating remaining
// tokens between book snapshot/system context and conversation history.
const { estimateTokens } = require('../contextBudget');
const { toOpenAITools } = require('../tools/adapters/openai');
const { resolveTieredToolSelection, compactToolGuide, TIERED_WINDOW_THRESHOLD } = require('../tools/profiles/tiered');
const { resolveContextWindow, llmConfig, systemPromptTokenBudget } = require('../llm');
const { OUTPUT_TOKEN_FLOOR, OUTPUT_TOKEN_CEIL } = require('../runtime/model-options');
const { AGENT_SYSTEM } = require('./agent');
const bookTools = require('../bookTools');

const SNAPSHOT_BUDGET_ENV = 'NOVEL_AGENT_SNAPSHOT_TOKEN_BUDGET';
// Full-tier performRequiredReads reads up to 4000 chars (CJK ~2800 tokens) + header/footer (~120 tokens)
const REQUIRED_READ_RESERVE_TOKENS = 3200;
// Safety margin for XML <ctx> wrappers, section separators, and per-message role framing
const PROMPT_FRAMING_RESERVE = 512;
// Default share of remaining budget allocated to book snapshot/system context
const DEFAULT_SNAPSHOT_SHARE = 0.55;
// Minimum floor targets when remaining budget permits
const MIN_SNAPSHOT_FLOOR = 1500;
const MIN_HISTORY_FLOOR = 1000;

const FULL_WRITING_TOOL_GUIDE = '\n【工具规则】人物更新必须使用稳定人物 ID；动态状态和关系通过事件提案表达。\n'
  + bookTools.TOOL_GUIDE;

const _schemaTokensCache = new Map();

function toolProfileForMode(mode) {
  if (mode === 'writing') return 'writing';
  return mode === 'discuss' ? 'agent-discuss' : 'agent';
}

function readCachedMaxOutputCap(model) {
  if (!model) return null;
  try {
    const modelInfo = require('../modelInfo');
    return modelInfo.getCachedMaxOutputTokens(model);
  } catch {
    return null;
  }
}

/**
 * Compute operation-accurate, tier-adaptive output reserve reconciled with
 * buildModelOptions (server/runtime/model-options.js):
 * - 8K (<= 8192):  agent 1,024t / writing 1,280t (within 1,024-1,536t)
 * - 16K (<= 16384): agent 2,048t / writing 2,560t (within 2,048-3,072t)
 * - 32K+: agent = max(4096, floor(base / 2)) -> 32K: 4096, 64K: 4096, 128K: 8000
 *         writing = base -> 32K: 4096, 64K: 8192, 128K: 16000
 */
function resolveAdaptiveOutputReserve({ contextWindow, operation = 'agent', model = null } = {}) {
  const win = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0
    ? Math.floor(Number(contextWindow))
    : 32768;
  const op = operation === 'chat' || operation === 'writing' ? 'chat' : 'agent';
  let reserve;
  if (win <= 8192) {
    reserve = op === 'agent' ? 1024 : 1280;
  } else if (win <= 16384) {
    reserve = op === 'agent' ? 2048 : 2560;
  } else {
    const base = Math.min(OUTPUT_TOKEN_CEIL, Math.max(OUTPUT_TOKEN_FLOOR, Math.floor(win / 8)));
    reserve = op === 'agent'
      ? Math.max(OUTPUT_TOKEN_FLOOR, Math.floor(base / 2))
      : base;
  }
  const cachedCap = readCachedMaxOutputCap(model);
  if (cachedCap && cachedCap > 0) {
    reserve = Math.min(reserve, Math.max(256, Math.floor(cachedCap)));
  }
  return reserve;
}

/**
 * Scale mandatory chapter-read reserve proportionally on tight tiers (8K/16K)
 * so required reads never starve snapshot or history to 0.
 */
function requiredReadReservePerChapter(contextWindow = 32768) {
  const win = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0
    ? Math.floor(Number(contextWindow))
    : 32768;
  if (win <= 8192) return 1024;
  if (win <= 16384) return 1600;
  return REQUIRED_READ_RESERVE_TOKENS;
}

/**
 * Corresponding maxChars cap for performRequiredReads on each tier.
 */
function requiredReadMaxCharsForWindow(contextWindow = 32768) {
  const win = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0
    ? Math.floor(Number(contextWindow))
    : 32768;
  if (win <= 8192) return 1200;
  if (win <= 16384) return 2000;
  return 4000;
}

function framingReserveForWindow(contextWindow = 32768) {
  const win = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0
    ? Math.floor(Number(contextWindow))
    : 32768;
  if (win <= 8192) return 256;
  if (win <= 16384) return 384;
  return PROMPT_FRAMING_RESERVE;
}

function estimateToolSchemaTokens(mode = 'execute', options = {}) {
  const profile = options.profile || toolProfileForMode(mode);
  const allowedTools = options.allowedTools || null;
  if (allowedTools) {
    const schemas = toOpenAITools(profile, { allowedTools });
    return estimateTokens(JSON.stringify(schemas));
  }
  if (options.contextWindow !== undefined && options.contextWindow !== null) {
    const selection = resolveTieredToolSelection({
      profile,
      contextWindow: options.contextWindow,
      userText: options.userText || '',
      packs: options.packs || null,
    });
    return selection.schemaTokens;
  }
  if (!_schemaTokensCache.has(profile)) {
    const schemas = toOpenAITools(profile);
    _schemaTokensCache.set(profile, estimateTokens(JSON.stringify(schemas)));
  }
  return _schemaTokensCache.get(profile);
}

function estimateRequiredReadsReserve({
  bookId,
  chapterId = null,
  userText = '',
  isResumeEvent = false,
  contextWindow = 32768,
} = {}) {
  if (isResumeEvent || !bookId || !userText) return 0;
  const perRead = requiredReadReservePerChapter(contextWindow);
  const writingTarget = require('../context/writing-target');
  try {
    const target = writingTarget.resolveWritingTarget(Number(bookId), chapterId ?? null, userText);
    const required = target ? writingTarget.requiredReadsFor(Number(bookId), userText, target) : [];
    return required.length * perRead;
  } catch {
    return writingTarget.hasFreshReadDemand(userText) ? perRead : 0;
  }
}

function resolveSnapshotCapEnv() {
  const raw = Number(process.env[SNAPSHOT_BUDGET_ENV]);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return Math.floor(raw);
}

/**
 * Unified pre-flight token allocator shared by Agent (execute/discuss) and Writing Chat.
 */
function allocateInteractiveTokenBudget({
  surface = 'agent', // 'agent' | 'writing'
  mode = 'execute', // 'execute' | 'discuss' | 'writing'
  model = null,
  contextWindow = null,
  hasBookSnapshot = false,
  historyFactsText = '',
  toolHistoryText = '',
  summaries = [],
  currentMessage = '',
  requiredReadsCount = 0,
  requiredReadsReserve = null,
  snapshotCapEnv = undefined,
  allowedTools = null,
  toolPacks = null,
  toolGuideText = undefined,
  systemBaseText = undefined,
} = {}) {
  const isWriting = surface === 'writing' || mode === 'writing';
  const effectiveMode = isWriting ? 'writing' : (mode === 'discuss' ? 'discuss' : 'execute');
  const profile = toolProfileForMode(effectiveMode);

  const explicitWin = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0
    ? Math.floor(Number(contextWindow))
    : null;
  const resolvedModel = model || (explicitWin ? '' : llmConfig().model);
  const win = explicitWin || resolveContextWindow(resolvedModel);

  const outputReserve = resolveAdaptiveOutputReserve({
    contextWindow: win,
    operation: isWriting ? 'chat' : 'agent',
    model: resolvedModel || null,
  });

  // Resolve tiered vs full tool selection
  let toolSelection;
  if (allowedTools) {
    const schemas = toOpenAITools(profile, { allowedTools });
    toolSelection = {
      profile,
      tiered: win <= TIERED_WINDOW_THRESHOLD,
      packs: Array.isArray(toolPacks) ? toolPacks : [],
      allowedTools: allowedTools instanceof Set ? allowedTools : new Set(allowedTools),
      toolNames: schemas.map(s => s.function.name),
      schemas,
      schemaTokens: estimateTokens(JSON.stringify(schemas)),
    };
  } else {
    toolSelection = resolveTieredToolSelection({
      profile,
      contextWindow: win,
      userText: currentMessage,
      packs: toolPacks,
    });
  }

  const toolSchemaTokens = toolSelection.schemaTokens;

  // Base system instructions (AGENT_SYSTEM for Agent, TOOL_GUIDE for Writing Chat)
  const effectiveToolGuide = isWriting
    ? (toolGuideText !== undefined
      ? String(toolGuideText || '')
      : (toolSelection.tiered ? compactToolGuide('writing', toolSelection.packs) : FULL_WRITING_TOOL_GUIDE))
    : '';
  const agentSystemTokens = isWriting
    ? 0
    : estimateTokens(systemBaseText !== undefined ? String(systemBaseText || '') : AGENT_SYSTEM);
  const toolGuideTokens = isWriting ? estimateTokens(effectiveToolGuide) : 0;

  const combinedFacts = [historyFactsText, toolHistoryText].filter(Boolean).join('\n');
  const historyFactsTokens = estimateTokens(combinedFacts);
  const summariesTokens = (Array.isArray(summaries) ? summaries : [])
    .reduce((sum, text) => sum + estimateTokens(text), 0);
  const currentMessageTokens = estimateTokens(currentMessage);

  const perReadReserve = requiredReadReservePerChapter(win);
  let readsReserve = 0;
  if (requiredReadsReserve !== null && requiredReadsReserve !== undefined && Number(requiredReadsReserve) > 0) {
    // If caller passed a raw reserve (e.g. from legacy constant), cap per-read on tight tiers
    const rawReserve = Math.floor(Number(requiredReadsReserve));
    if (win <= TIERED_WINDOW_THRESHOLD && rawReserve >= REQUIRED_READ_RESERVE_TOKENS) {
      const estimatedCount = Math.max(1, Math.round(rawReserve / REQUIRED_READ_RESERVE_TOKENS));
      readsReserve = estimatedCount * perReadReserve;
    } else {
      readsReserve = rawReserve;
    }
  } else if (Number(requiredReadsCount) > 0) {
    readsReserve = Math.floor(Number(requiredReadsCount)) * perReadReserve;
  }

  const framingTokens = framingReserveForWindow(win);

  const fixedOverhead = toolSchemaTokens
    + agentSystemTokens
    + toolGuideTokens
    + historyFactsTokens
    + summariesTokens
    + readsReserve
    + currentMessageTokens
    + outputReserve
    + framingTokens;

  const remainingBudget = Math.max(0, win - fixedOverhead);

  let snapshotBudget = 0;
  const includeSnapshot = isWriting ? true : Boolean(hasBookSnapshot);
  if (includeSnapshot && remainingBudget > 0) {
    const writingCap = (explicitWin || isWriting)
      ? remainingBudget
      : systemPromptTokenBudget();
    let targetSnapshot = Math.min(Math.floor(remainingBudget * DEFAULT_SNAPSHOT_SHARE), writingCap);
    // Guarantee snapshot >= 1500 and history >= 1000 whenever remainingBudget >= 2500
    if (remainingBudget >= MIN_SNAPSHOT_FLOOR + MIN_HISTORY_FLOOR) {
      targetSnapshot = Math.max(MIN_SNAPSHOT_FLOOR, Math.min(targetSnapshot, remainingBudget - MIN_HISTORY_FLOOR));
    }
    const envCap = !isWriting
      ? (snapshotCapEnv !== undefined ? snapshotCapEnv : resolveSnapshotCapEnv())
      : null;
    if (Number.isFinite(envCap) && envCap > 0) {
      targetSnapshot = Math.min(targetSnapshot, Math.floor(envCap));
    }
    snapshotBudget = Math.max(0, targetSnapshot);
  }

  const historyBudget = Math.max(0, remainingBudget - snapshotBudget);

  return {
    surface: isWriting ? 'writing' : 'agent',
    contextWindow: win,
    mode: effectiveMode,
    profile,
    tiered: toolSelection.tiered,
    packs: toolSelection.packs,
    allowedTools: toolSelection.allowedTools,
    activeToolNames: toolSelection.toolNames,
    activeSchemas: toolSelection.schemas,
    toolGuideText: effectiveToolGuide,
    toolSchemaTokens,
    agentSystemTokens,
    toolGuideTokens,
    historyFactsTokens,
    summariesTokens,
    requiredReadsReserve: readsReserve,
    requiredReadMaxChars: requiredReadMaxCharsForWindow(win),
    currentMessageTokens,
    maxOutputTokens: outputReserve,
    framingTokens,
    fixedOverhead,
    remainingBudget,
    snapshotBudget,
    systemBudget: snapshotBudget,
    historyBudget,
  };
}

function allocateAgentTokenBudget(options = {}) {
  return allocateInteractiveTokenBudget({
    ...options,
    surface: 'agent',
  });
}

module.exports = {
  allocateInteractiveTokenBudget,
  allocateAgentTokenBudget,
  estimateToolSchemaTokens,
  estimateRequiredReadsReserve,
  resolveAdaptiveOutputReserve,
  requiredReadReservePerChapter,
  requiredReadMaxCharsForWindow,
  framingReserveForWindow,
  toolProfileForMode,
  SNAPSHOT_BUDGET_ENV,
  REQUIRED_READ_RESERVE_TOKENS,
  PROMPT_FRAMING_RESERVE,
  DEFAULT_SNAPSHOT_SHARE,
  FULL_WRITING_TOOL_GUIDE,
};
