// Unified Agent token budget allocator: deducts all fixed prompt overheads
// (serialized tool schemas, AGENT_SYSTEM, historyFacts, summary archive rows,
// performRequiredReads reserve, current user message, maxOutputTokens, framing)
// using CJK-aware estimateTokens before allocating remaining tokens between
// book snapshot and conversation history.
const { estimateTokens } = require('../contextBudget');
const { toOpenAITools } = require('../tools/adapters/openai');
const { resolveContextWindow, llmConfig, outputTokenBudget, systemPromptTokenBudget } = require('../llm');
const { buildModelOptions, OUTPUT_TOKEN_FLOOR, OUTPUT_TOKEN_CEIL } = require('../runtime/model-options');
const { AGENT_SYSTEM } = require('./agent');

const SNAPSHOT_BUDGET_ENV = 'NOVEL_AGENT_SNAPSHOT_TOKEN_BUDGET';
// performRequiredReads reads up to 4000 chars (CJK ~2800 tokens) + header/footer (~120 tokens)
const REQUIRED_READ_RESERVE_TOKENS = 3200;
// Safety margin for XML <ctx> wrappers, section separators, and per-message role framing
const PROMPT_FRAMING_RESERVE = 512;
// Default share of remaining budget allocated to book snapshot in book-scoped conversations
const DEFAULT_SNAPSHOT_SHARE = 0.55;

const _schemaTokensCache = new Map();

function toolProfileForMode(mode) {
  return mode === 'discuss' ? 'agent-discuss' : 'agent';
}

function estimateToolSchemaTokens(mode = 'execute') {
  const profile = toolProfileForMode(mode);
  if (!_schemaTokensCache.has(profile)) {
    const schemas = toOpenAITools(profile);
    _schemaTokensCache.set(profile, estimateTokens(JSON.stringify(schemas)));
  }
  return _schemaTokensCache.get(profile);
}

function estimateRequiredReadsReserve({ bookId, chapterId = null, userText = '', isResumeEvent = false } = {}) {
  if (isResumeEvent || !bookId || !userText) return 0;
  const writingTarget = require('../context/writing-target');
  try {
    const target = writingTarget.resolveWritingTarget(Number(bookId), chapterId ?? null, userText);
    const required = target ? writingTarget.requiredReadsFor(Number(bookId), userText, target) : [];
    return required.length * REQUIRED_READ_RESERVE_TOKENS;
  } catch {
    return writingTarget.hasFreshReadDemand(userText) ? REQUIRED_READ_RESERVE_TOKENS : 0;
  }
}

function resolveSnapshotCapEnv() {
  const raw = Number(process.env[SNAPSHOT_BUDGET_ENV]);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return Math.floor(raw);
}

function allocateAgentTokenBudget({
  mode = 'execute',
  model = null,
  contextWindow = null,
  hasBookSnapshot = false,
  historyFactsText = '',
  summaries = [],
  currentMessage = '',
  requiredReadsReserve = 0,
  snapshotCapEnv = undefined,
} = {}) {
  const explicitWin = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0
    ? Math.floor(Number(contextWindow))
    : null;
  const resolvedModel = model || (explicitWin ? '' : llmConfig().model);
  const win = explicitWin || resolveContextWindow(resolvedModel);

  const outputReserve = explicitWin
    ? Math.min(OUTPUT_TOKEN_CEIL, Math.max(OUTPUT_TOKEN_FLOOR, Math.floor(win / 8)))
    : Math.max(
      buildModelOptions({ model: resolvedModel, settings: {}, operation: 'agent' }).maxOutputTokens,
      outputTokenBudget(resolvedModel)
    );

  const toolSchemaTokens = estimateToolSchemaTokens(mode);
  const agentSystemTokens = estimateTokens(AGENT_SYSTEM);
  const historyFactsTokens = estimateTokens(historyFactsText);
  const summariesTokens = (Array.isArray(summaries) ? summaries : [])
    .reduce((sum, text) => sum + estimateTokens(text), 0);
  const currentMessageTokens = estimateTokens(currentMessage);
  const readsReserve = Math.max(0, Math.floor(Number(requiredReadsReserve) || 0));
  const framingTokens = PROMPT_FRAMING_RESERVE;

  const fixedOverhead = toolSchemaTokens
    + agentSystemTokens
    + historyFactsTokens
    + summariesTokens
    + readsReserve
    + currentMessageTokens
    + outputReserve
    + framingTokens;

  const remainingBudget = Math.max(0, win - fixedOverhead);

  let snapshotBudget = 0;
  if (hasBookSnapshot && remainingBudget > 0) {
    const writingCap = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0
      ? win
      : systemPromptTokenBudget();
    let targetSnapshot = Math.min(Math.floor(remainingBudget * DEFAULT_SNAPSHOT_SHARE), writingCap);
    const envCap = snapshotCapEnv !== undefined ? snapshotCapEnv : resolveSnapshotCapEnv();
    if (Number.isFinite(envCap) && envCap > 0) {
      targetSnapshot = Math.min(targetSnapshot, Math.floor(envCap));
    }
    snapshotBudget = Math.max(0, targetSnapshot);
  }

  const historyBudget = Math.max(0, remainingBudget - snapshotBudget);

  return {
    contextWindow: win,
    mode: mode === 'discuss' ? 'discuss' : 'execute',
    profile: toolProfileForMode(mode),
    toolSchemaTokens,
    agentSystemTokens,
    historyFactsTokens,
    summariesTokens,
    requiredReadsReserve: readsReserve,
    currentMessageTokens,
    maxOutputTokens: outputReserve,
    framingTokens,
    fixedOverhead,
    remainingBudget,
    snapshotBudget,
    historyBudget,
  };
}

module.exports = {
  allocateAgentTokenBudget,
  estimateToolSchemaTokens,
  estimateRequiredReadsReserve,
  toolProfileForMode,
  SNAPSHOT_BUDGET_ENV,
  REQUIRED_READ_RESERVE_TOKENS,
  PROMPT_FRAMING_RESERVE,
  DEFAULT_SNAPSHOT_SHARE,
};
