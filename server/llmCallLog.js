// 调用台账（对齐 Codex CLI 会话 JSONL 的 token_count 事件）：每次模型调用落库一条，
// 含真实 usage、请求组成估算、finish_reason、状态与耗时；上下文仪表/组成面板/统计的唯一数据源。
// 写入失败绝不影响主流程。
const db = require('./db');

const FINISH_REASON_MAX_LEN = 64;
const ERROR_CODE_MAX_LEN = 64;

let logFailureCount = 0;

function getLogFailureCount() {
  return logFailureCount;
}

function resetLogFailureCount() {
  logFailureCount = 0;
}

function sanitizeFinishReason(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, FINISH_REASON_MAX_LEN);
}

function sanitizeErrorCode(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, ERROR_CODE_MAX_LEN);
}

function record(e) {
  const entry = e || {};
  try {
    const finishReason = sanitizeFinishReason(entry.finishReason);
    const truncated = (entry.truncated === true || entry.truncated === 1 || finishReason === 'length') ? 1 : 0;
    const errorCode = sanitizeErrorCode(entry.errorCode ?? entry.error_code ?? '');
    const simulationId = entry.simulationId ?? entry.simulation_id ?? null;
    const rawCost = Number(entry.costUsd ?? entry.cost_usd ?? 0);
    const costUsd = Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : 0;
    db.run(
      `INSERT INTO llm_calls (book_id, conversation_id, scope, model, base_url, prompt_tokens, completion_tokens, cache_hit_tokens, cache_miss_tokens, reasoning_tokens, system_tokens, history_tokens, tool_tokens, schema_tokens, output_reserve, finish_reason, truncated, status, error, error_code, simulation_id, cost_usd, duration_ms, parts_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.bookId != null && entry.bookId !== '' ? Number(entry.bookId) : null,
        entry.conversationId || null,
        entry.scope || 'llm',
        entry.model || '',
        entry.baseUrl || '',
        entry.promptTokens | 0,
        entry.completionTokens | 0,
        entry.cacheHitTokens | 0,
        entry.cacheMissTokens | 0,
        entry.reasoningTokens | 0,
        entry.systemTokens | 0,
        entry.historyTokens | 0,
        entry.toolTokens | 0,
        entry.schemaTokens | 0,
        entry.outputReserve | 0,
        finishReason,
        truncated,
        entry.status || 'ok',
        entry.error || '',
        errorCode,
        simulationId != null && simulationId !== '' ? String(simulationId) : null,
        costUsd,
        entry.durationMs | 0,
        entry.partsJson || '',
        entry.createdAt || new Date().toISOString(),
      ]
    );
  } catch (err) {
    // 台账写入失败绝不影响主流程，但必须显式告警并计数以便观测与测试断言
    logFailureCount += 1;
    console.warn(`[llmCallLog] 写入 llm_calls 失败 (scope=${entry.scope || 'llm'}): ${err && err.message ? err.message : String(err)}`);
  }
}

// usage 归因（对齐 pi UsageRecord.cause，agent/src/harness/session/types.ts:190-201）：
// 把 llm_calls.scope 归并为「为什么发起这次调用」的少数桶（主对话/压缩/摘要/抽取/校验/推演/工具派生），
// 供统计与预算分析统一口径。只在 JS 读出侧打标（withCause），不做表结构迁移——scope 原值完整保留在库里。
function usageCause(scope) {
  const s = String(scope || '');
  if (s === 'compact' || s.startsWith('conversation-compact')) return 'compaction';
  if (s.startsWith('chapter-extract')) return 'extraction';
  if (s.startsWith('consistency') || s === 'disclosure_gate' || s.startsWith('prose_fact_verify')) return 'verification';
  if (s.startsWith('simulation:') || s.startsWith('storyline') || s.startsWith('prose_render')) return 'simulation';
  if (s.startsWith('chat') || s.startsWith('agent')) return 'assistant';
  if (s === 'summarize' || s === 'story-state' || s === 'drift-check') return 'summary';
  if (s === 'polish' || s === 'consult' || s === 'advisor') return 'tool';
  return 'other';
}

// 行内补 cause 字段（不改库、不改既有字段）
function withCause(row) { return row ? { ...row, cause: usageCause(row.scope) } : row; }

// 最近一次带真实 usage 的调用（供仪表显示真实占用）
function lastWithUsage(bookId) {
  return withCause(db.get('SELECT * FROM llm_calls WHERE book_id = ? AND prompt_tokens > 0 ORDER BY id DESC LIMIT 1', [Number(bookId)]));
}

function lastWithUsageForConversation(conversationId) {
  if (!conversationId) return null;
  return withCause(db.get(
    "SELECT * FROM llm_calls WHERE conversation_id = ? AND scope IN ('chat', 'chat-stream', 'chat-continue', 'chat-stream-continue', 'chat-followup', 'chat-followup-retry', 'chat-readverify-retry', 'chat-stream-fallback', 'chat-regen', 'agent') AND status = 'ok' AND prompt_tokens > 0 ORDER BY id DESC LIMIT 1",
    [conversationId]
  ));
}

// 最近一次带请求组成估算的调用（供组成面板；仅聊天主请求记录组成）
function lastComposition(bookId) {
  return withCause(db.get('SELECT * FROM llm_calls WHERE book_id = ? AND system_tokens > 0 ORDER BY id DESC LIMIT 1', [Number(bookId)]));
}

function lastCompositionForConversation(conversationId) {
  if (!conversationId) return null;
  return withCause(db.get(
    "SELECT * FROM llm_calls WHERE conversation_id = ? AND scope IN ('chat', 'chat-stream') AND status = 'ok' AND system_tokens > 0 ORDER BY id DESC LIMIT 1",
    [conversationId]
  ));
}

// 最近 limit 条调用（供组成面板的调用记录表）
function list(bookId, limit) {
  return db.all('SELECT * FROM llm_calls WHERE book_id = ? ORDER BY id DESC LIMIT ?', [Number(bookId), Number(limit) > 0 ? Number(limit) : 10]).map(withCause);
}

module.exports = {
  record,
  lastWithUsage,
  lastWithUsageForConversation,
  lastComposition,
  lastCompositionForConversation,
  list,
  usageCause,
  sanitizeFinishReason,
  sanitizeErrorCode,
  FINISH_REASON_MAX_LEN,
  ERROR_CODE_MAX_LEN,
  getLogFailureCount,
  resetLogFailureCount,
};
