// Versioned limits for the writing chat's message history and tool facts.
// Keeps legacy constants for backward compatibility while scaling history depth
// and full-text retention smoothly with the active context window + unused system budget.
const { truncateChars } = require('../utils/truncate');
const { estimateTokens } = require('../contextBudget');

const HISTORY_BUDGET_VERSION = 2;
const HISTORY_MESSAGE_LIMIT = 12;
const HISTORY_RECENT_FULL_COUNT = 4;
const HISTORY_OLD_MAX_CHARS = 300;
const TOOL_FACT_RESULT_MAX_CHARS = 1200;
const TOOL_FACT_TOTAL_MAX_CHARS = 4000;
const TOOL_FACTS_PER_RUN = 16;

// 按模型上下文窗口与系统提示词剩余 token 动态缩放历史轮次与全文保留数
function resolveHistoryBudget(contextWindow, unusedSystemTokens = 0) {
  const win = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0
    ? Math.floor(Number(contextWindow))
    : 16000;
  const unused = Number.isFinite(Number(unusedSystemTokens)) && Number(unusedSystemTokens) > 0
    ? Math.floor(Number(unusedSystemTokens))
    : 0;

  let messageLimit = HISTORY_MESSAGE_LIMIT;
  let recentFullCount = HISTORY_RECENT_FULL_COUNT;
  let oldMaxTokens = 240;
  let baseHistoryTokens = Math.max(1200, Math.floor(win * 0.2));

  if (win >= 128000) {
    messageLimit = 48;
    recentFullCount = 24;
    oldMaxTokens = 1200;
    baseHistoryTokens = Math.floor(win * 0.35);
  } else if (win >= 64000) {
    messageLimit = 32;
    recentFullCount = 14;
    oldMaxTokens = 800;
    baseHistoryTokens = Math.floor(win * 0.30);
  } else if (win >= 32000) {
    messageLimit = 20;
    recentFullCount = 8;
    oldMaxTokens = 450;
    baseHistoryTokens = Math.floor(win * 0.25);
  }

  // 将系统提示未用完的余量按比例让渡给历史消息（多保留最近全文轮次）
  const bonusFullTurns = unused > 0 ? Math.min(16, Math.floor(unused / 2000)) : 0;
  recentFullCount = Math.min(messageLimit, recentFullCount + bonusFullTurns);
  const totalHistoryTokens = baseHistoryTokens + Math.floor(unused * 0.6);

  return {
    messageLimit,
    recentFullCount,
    oldMaxTokens,
    totalHistoryTokens,
  };
}

// 码点安全 + token 感知的历史消息裁剪（沿用机器样式省略标记，避免模型模仿正文句式）
function trimHistoryTextToTokens(text, maxTokens) {
  const s = typeof text === 'string' ? text : '';
  const limit = Math.floor(Number(maxTokens) || 0);
  if (!s || limit <= 0) return s;
  if (estimateTokens(s) <= limit) return s;
  const chars = Array.from(s);
  let lo = 1;
  let hi = chars.length;
  let best = '';
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const omitted = chars.length - mid;
    const suffix = `\n[... 前文另有 ${omitted} 字已省略]`;
    const candidate = truncateChars(s, mid, { suffix: '', reserveSuffix: false }).content + suffix;
    if (estimateTokens(candidate) <= limit) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best) return best;
  const fallback = truncateChars(s, Math.min(chars.length, 64), { suffix: '', reserveSuffix: false }).content;
  const omitted = Math.max(0, chars.length - Array.from(fallback).length);
  return omitted > 0 ? `${fallback}\n[... 前文另有 ${omitted} 字已省略]` : fallback;
}

module.exports = {
  HISTORY_BUDGET_VERSION,
  HISTORY_MESSAGE_LIMIT,
  HISTORY_RECENT_FULL_COUNT,
  HISTORY_OLD_MAX_CHARS,
  TOOL_FACT_RESULT_MAX_CHARS,
  TOOL_FACT_TOTAL_MAX_CHARS,
  TOOL_FACTS_PER_RUN,
  resolveHistoryBudget,
  trimHistoryTextToTokens,
};
