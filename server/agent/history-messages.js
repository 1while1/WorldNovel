// Map only server-selected conversation rows to model messages. The summary
// row is produced by history-selection and hoisted into the leading system
// prompt via extractHistorySummaries; clients cannot submit system history.
const { estimateTokens } = require('../contextBudget');
const { truncateChars } = require('../utils/truncate');

const SYSTEM_EVENT_OPEN = '<server_system_event origin="server" trusted="true">';
const SYSTEM_EVENT_HEADER = '[服务端系统事件·非作者输入]';
const SYSTEM_EVENT_CLOSE = '</server_system_event>';

function trimMessageToTokens(text, maxTokens) {
  const s = typeof text === 'string' ? text : '';
  if (!s || maxTokens <= 0) return '';
  const est = estimateTokens(s);
  if (est <= maxTokens) return s;
  const suffix = '\n[... 受历史预算限制已截断]';
  const suffixTokens = estimateTokens(suffix);
  const contentBudget = maxTokens - suffixTokens;
  if (contentBudget <= 8) return '';
  const chars = Array.from(s);
  let keep = Math.max(1, Math.floor(chars.length * (contentBudget / est)));
  let candidate = truncateChars(s, keep, { suffix }).content;
  while (keep > 1 && estimateTokens(candidate) > maxTokens) {
    keep = Math.max(1, Math.floor(keep * 0.85));
    candidate = truncateChars(s, keep, { suffix }).content;
  }
  return estimateTokens(candidate) <= maxTokens ? candidate : '';
}

function isSystemEventEnvelope(content) {
  const text = typeof content === 'string' ? content.trim() : '';
  return Boolean(text && text.startsWith(SYSTEM_EVENT_OPEN) && text.endsWith(SYSTEM_EVENT_CLOSE));
}

function formatSystemEventEnvelope(content) {
  const text = String(content || '').trim();
  if (!text) return '';
  if (isSystemEventEnvelope(text)) return text;
  return `${SYSTEM_EVENT_OPEN}\n${SYSTEM_EVENT_HEADER}\n${text}\n${SYSTEM_EVENT_CLOSE}`;
}

function extractHistorySummaries(messages) {
  const summaries = [];
  for (const message of (Array.isArray(messages) ? messages : [])) {
    if (
      message &&
      message.role === 'system' &&
      message.source === 'system' &&
      typeof message.content === 'string' &&
      message.content.startsWith('【上下文压缩存档】')
    ) {
      summaries.push(message.content);
    }
  }
  return summaries;
}

function mergeConsecutiveSameRole(messages) {
  const merged = [];
  for (const msg of (Array.isArray(messages) ? messages : [])) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.role === msg.role) {
      const a = typeof prev.content === 'string' ? prev.content : '';
      const b = typeof msg.content === 'string' ? msg.content : '';
      prev.content = a && b ? `${a}\n\n${b}` : (a || b);
    } else {
      merged.push({ role: msg.role, content: msg.content });
    }
  }
  return merged;
}

function toModelHistory(messages, { maxTokens } = {}) {
  const converted = (Array.isArray(messages) ? messages : []).flatMap(message => {
    if (!message || message.role === 'system') return [];
    if (message.role !== 'user' && message.role !== 'assistant') return [];
    if (message.source === 'system') {
      const wrapped = formatSystemEventEnvelope(message.content);
      return wrapped ? [{ role: 'user', content: wrapped }] : [];
    }
    return [{ role: message.role, content: message.content }];
  });

  if (maxTokens === undefined || maxTokens === null || !Number.isFinite(Number(maxTokens))) {
    return mergeConsecutiveSameRole(converted);
  }
  const budget = Math.floor(Number(maxTokens));
  if (budget <= 0 || !converted.length) return [];

  const kept = [];
  let used = 0;
  for (let i = converted.length - 1; i >= 0; i--) {
    const msg = converted[i];
    const tokens = estimateTokens(msg.content);
    if (used + tokens <= budget) {
      kept.unshift(msg);
      used += tokens;
    } else if (kept.length === 0 && !isSystemEventEnvelope(msg.content)) {
      const trimmed = trimMessageToTokens(msg.content, budget);
      if (trimmed) {
        kept.unshift({ role: msg.role, content: trimmed });
        used += estimateTokens(trimmed);
      }
      break;
    } else {
      break;
    }
  }

  // Keep valid turn sequence starting with a user message when dropping older turns
  while (kept.length && kept[0].role !== 'user') kept.shift();
  return mergeConsecutiveSameRole(kept);
}

module.exports = {
  toModelHistory,
  mergeConsecutiveSameRole,
  extractHistorySummaries,
  formatSystemEventEnvelope,
  isSystemEventEnvelope,
};
