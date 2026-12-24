// S3-04 + Wave 2A: Window-aware rolling compaction, restoration, and conversation archive.
//   - Derives compaction input token budget dynamically from resolveContextWindow(model)
//     minus SUMMARY_SYSTEM, output reserve, and CJK safety margin (never fixed 12,000 chars).
//   - Partitions toCompress into ordered token-bounded chunks using CJK-aware estimateTokens
//     (no fixed 500-char clipping, no tail-only drop; codepoint-safe splitting only when a
//     single message exceeds the single-chunk token budget).
//   - Eliminates 409 SUMMARY_INPUT_TOO_LARGE via automatic summary-rollup pass whenever
//     active prior summaries exceed their rolling budget share.
//   - Runs sequential rolling summarization via callLLMFull({ role: 'compact', rejectTruncated: true })
//     and marks ONLY actually-summarized coveredIds as compressed = 1 atomically.
const crypto = require('crypto');
const db = require('../db');
const { callLLMFull } = require('../llm');
const { estimateTokens } = require('../contextBudget');
const { truncateChars } = require('../utils/truncate');
const svc = require('./service');
const runSvc = require('../runtime/run-service');

const MAX_COMPACT_CHUNKS = 8;
const MAX_ROLLUP_CHUNKS = 6;
const MIN_INPUT_TOKEN_BUDGET = 512;
const PRIOR_SUMMARY_SHARE = 0.35;
const MIN_CHUNK_TOKEN_BUDGET = 256;

// 四节摘要指令（唯一含义来源）：设想节必须显式标注非事实，防止「可能让角色离开」
// 被总结成「角色已经离开」（任务书原文反例）。
const SUMMARY_SYSTEM = `你是小说工坊的对话档案管理员。把一段创作对话压缩成存档摘要，600字以内，必须分四节输出：
【已确认的资料与设定】作者已确认的资料引用、设定与决定。
【已执行的动作与结果】已真实执行并结算的动作（以对话中的工具/确认记录为准）。
【未决问题】尚未解决、等待作者决定的问题。
【作者尚未采纳的设想】仍在讨论中的想法与假设——这些不是事实，不得写成既定剧情或已发生的事。
只输出摘要正文。这份摘要会替代原对话进入后续上下文，必须保住对后续工作有用的信息。`;

const ROLLUP_SYSTEM = `你是小说工坊的对话档案管理员。请把多份前版存档摘要合并精简为一份紧凑的滚动存档摘要，500字以内，严格保持四节结构：
【已确认的资料与设定】
【已执行的动作与结果】
【未决问题】
【作者尚未采纳的设想】（必须保留“尚未采纳/非事实”标注，不得写成已定事实）
只输出合并后的摘要正文。`;

function fail(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function getCompressionRatio() {
  const row = db.get('SELECT value FROM settings WHERE key = ?', ['compression_ratio']);
  const n = Number(row && row.value);
  if (!n || n < 0.5 || n > 0.95) return 0.8;
  return n;
}

function formatMessageLine(m) {
  const prefix = m && m.role === 'user' ? '作者：' : 'AI：';
  return prefix + String((m && m.content) || '');
}

/**
 * Legacy compatibility helper (exported via routes/chat.js for unit tests; zero
 * production compaction callers): formats messages with optional per-message
 * codepoint clipping (default 500 chars with '…' marker; pass null/0 to disable)
 * and tail-preserving total limit (default 12000 chars, surrogate-pair safe).
 *
 * Wave 2A production rolling compaction uses partitionMessagesIntoChunks +
 * splitTextByTokenBudget instead (lossless token-bounded chunking with zero
 * 500-char clipping and zero overflow drop) and does not call this helper.
 */
function buildCompressTranscript(messages, { perMessage = 500, total = 12000 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const transcript = list
    .map(m => {
      const content = String((m && m.content) || '');
      const clipped = Number.isFinite(Number(perMessage)) && Number(perMessage) > 0 && content.length > Number(perMessage)
        ? truncateChars(content, Number(perMessage), { suffix: '…', reserveSuffix: false }).content
        : content;
      return (m && m.role === 'user' ? '作者：' : 'AI：') + clipped;
    })
    .join('\n');
  if (Number.isFinite(Number(total)) && Number(total) > 0 && transcript.length > Number(total)) {
    let cut = transcript.length - Math.floor(Number(total));
    // Avoid slicing in the middle of a UTF-16 surrogate pair
    if (cut > 0 && cut < transcript.length) {
      const code = transcript.charCodeAt(cut);
      if (code >= 0xDC00 && code <= 0xDFFF) cut += 1;
    }
    return transcript.slice(cut);
  }
  return transcript;
}

/**
 * Codepoint-safe splitting of a single oversized string into ordered slices each
 * fitting within maxTokens (CJK-aware estimateTokens).
 */
function splitTextByTokenBudget(text, maxTokens) {
  const s = String(text || '');
  const limit = Math.max(64, Math.floor(Number(maxTokens) || 256));
  if (!s) return [];
  if (estimateTokens(s) <= limit) return [s];

  const chars = Array.from(s);
  const parts = [];
  let start = 0;
  while (start < chars.length) {
    let lo = 1;
    let hi = chars.length - start;
    let bestLen = 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = chars.slice(start, start + mid).join('');
      if (estimateTokens(candidate) <= limit) {
        bestLen = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    parts.push(chars.slice(start, start + bestLen).join(''));
    start += bestLen;
  }
  return parts;
}

/**
 * Partition ordered messages into token-bounded chunks using CJK-aware estimateTokens.
 * Never clips messages to 500 chars and never drops overflow.
 * If a single message exceeds chunkTokenBudget, splits it codepoint-safely across
 * multiple chunks and only attaches its message id to the final sub-chunk so that
 * a message is only marked compressed=1 once ALL of its content has been summarized.
 *
 * @returns {Array<{ text: string, messageIds: number[] }>}
 */
function partitionMessagesIntoChunks(messages, chunkTokenBudget) {
  const budget = Math.max(MIN_CHUNK_TOKEN_BUDGET, Math.floor(Number(chunkTokenBudget) || 1024));
  const chunks = [];
  let currentLines = [];
  let currentIds = [];
  let currentTokens = 0;

  const flush = () => {
    if (currentLines.length) {
      chunks.push({ text: currentLines.join('\n'), messageIds: currentIds });
      currentLines = [];
      currentIds = [];
      currentTokens = 0;
    }
  };

  for (const m of (Array.isArray(messages) ? messages : [])) {
    if (!m) continue;
    const line = formatMessageLine(m);
    const lineTokens = estimateTokens(line) + 1;

    if (lineTokens > budget) {
      // Flush any accumulated messages before splitting an oversized message
      flush();
      const prefix = m.role === 'user' ? '作者：' : 'AI：';
      const contentSlices = splitTextByTokenBudget(String(m.content || ''), Math.max(64, budget - estimateTokens(prefix) - 16));
      for (let i = 0; i < contentSlices.length; i++) {
        const tag = contentSlices.length > 1 ? `[分段 ${i + 1}/${contentSlices.length}] ` : '';
        const isFinalSlice = i === contentSlices.length - 1;
        chunks.push({
          text: `${prefix}${tag}${contentSlices[i]}`,
          messageIds: isFinalSlice && m.id !== undefined ? [m.id] : [],
        });
      }
      continue;
    }

    if (currentLines.length > 0 && currentTokens + lineTokens > budget) {
      flush();
    }
    currentLines.push(line);
    if (m.id !== undefined) currentIds.push(m.id);
    currentTokens += lineTokens;
  }
  flush();
  return chunks;
}

/**
 * Derive dynamic compaction token budgets from resolveContextWindow(model),
 * reserving SUMMARY_SYSTEM, compact output headroom, and CJK safety margin.
 */
function computeCompactionBudget({ model = null, contextWindow = null } = {}) {
  const { resolveContextWindow, llmConfig } = require('../llm');
  const { buildModelOptions } = require('../runtime/model-options');
  const resolvedModel = model || llmConfig().model;
  const win = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0
    ? Math.floor(Number(contextWindow))
    : resolveContextWindow(resolvedModel);

  const compactOpts = buildModelOptions({ model: resolvedModel, role: 'compact' });
  const roleMaxTokens = Number.isFinite(Number(compactOpts && compactOpts.maxOutputTokens)) && Number(compactOpts.maxOutputTokens) > 0
    ? Math.floor(Number(compactOpts.maxOutputTokens))
    : 2048;
  const systemTokens = estimateTokens(SUMMARY_SYSTEM);
  // On tight windows (8K), scale compact output reserve so even a rejectTruncated retry escalation fits cleanly inside win
  const maxOutputForWindow = win <= 8192
    ? Math.min(roleMaxTokens, 1200)
    : Math.min(roleMaxTokens, Math.max(1200, Math.floor(win * 0.2)));
  const outputReserve = Math.max(512, maxOutputForWindow);
  const escalatedOutputReserve = Math.min(
    Math.max(outputReserve, win - systemTokens - MIN_INPUT_TOKEN_BUDGET),
    Math.ceil(outputReserve * 1.5)
  );
  const safetyMargin = Math.max(256, Math.floor(win * 0.08));
  const inputTokenBudget = Math.max(
    MIN_INPUT_TOKEN_BUDGET,
    win - systemTokens - Math.max(outputReserve, escalatedOutputReserve) - safetyMargin
  );
  const priorSummaryBudget = Math.max(256, Math.floor(inputTokenBudget * PRIOR_SUMMARY_SHARE));

  return {
    model: resolvedModel,
    contextWindow: win,
    systemTokens,
    outputReserve,
    escalatedOutputReserve,
    safetyMargin,
    inputTokenBudget,
    priorSummaryBudget,
  };
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    const err = signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error('Compaction aborted'), { name: 'AbortError' });
    throw err;
  }
}

/**
 * Condense oversized active prior summaries into a compact rolling summary so
 * prior summaries never deadlock future compactions with 409 SUMMARY_INPUT_TOO_LARGE.
 */
async function rollupPriorSummaries(priorText, { budget, conv, conversationId, signal }) {
  if (!priorText || estimateTokens(priorText) <= budget.priorSummaryBudget) {
    return priorText;
  }
  const rollupHeading = '【请合并精简以下前版存档摘要】\n';
  const rollupChunkBudget = Math.max(MIN_CHUNK_TOKEN_BUDGET, budget.inputTokenBudget - estimateTokens(rollupHeading) - 64);
  const slices = splitTextByTokenBudget(priorText, rollupChunkBudget).slice(0, MAX_ROLLUP_CHUNKS);
  let rolled = '';
  for (let i = 0; i < slices.length; i++) {
    throwIfAborted(signal);
    const userContent = rolled
      ? `【已合并摘要】\n${rolled}\n\n【后续前版摘要片段 ${i + 1}/${slices.length}】\n${slices[i]}`
      : `${rollupHeading}${slices[i]}`;
    const res = await callLLMFull([
      { role: 'system', content: ROLLUP_SYSTEM },
      { role: 'user', content: userContent },
    ], {
      role: 'compact',
      maxTokens: budget.outputReserve,
      retryMaxTokens: budget.escalatedOutputReserve,
      rejectTruncated: true,
      temperature: 0.2,
      signal,
      meta: { bookId: conv.book_id, conversationId, scope: 'conversation-compact-rollup' },
    });
    rolled = String(res.content || '').trim();
  }
  return rolled;
}

// 保留区：从最新往回累计 tokens（CJK 感知，与 contextBudget.estimateTokens 同口径），
// 界内保留——当前用户请求与正在结算的工具配对永远在保留区内（任务书预算要求）。
function keepBoundary(active, targetTokens) {
  let acc = 0;
  let keepCount = 0;
  for (let i = active.length - 1; i >= 0; i--) {
    acc += estimateTokens(active[i].content);
    if (acc > targetTokens) break;
    keepCount++;
  }
  // 极小预算也必须保住最新请求；最后若是 assistant，连同前面的 user 一起保留。
  const lastUser = active.findLastIndex(row => row.role === 'user');
  if (lastUser >= 0) keepCount = Math.max(keepCount, active.length - lastUser);
  return Math.max(1, keepCount);
}

async function compressConversation({
  conversationId,
  expectedLastMessageId,
  targetTokens,
  signal = null,
  excludeRunId = null,
  contextWindow = null,
  maxChunks = MAX_COMPACT_CHUNKS,
}) {
  const conv = svc.getConversation(conversationId);
  if (!conv) throw fail(404, 'CONVERSATION_NOT_FOUND', '会话不存在');
  if (conv.status !== 'active') throw fail(409, 'CONVERSATION_ARCHIVED', '会话已归档，不能压缩');
  // 正在进行的运行（含待确认）不得压缩——不能把进行中的工具调用与其结果拆成半个对话。
  const activeRun = runSvc.findActiveRun(conversationId, { excludeRunId });
  if (activeRun) throw fail(409, 'CONVERSATION_ACTIVE_RUN', '会话存在活跃运行，压缩须等运行结束');

  const active = db.all(
    'SELECT id, role, content, tools_json FROM messages WHERE conversation_id = ? AND COALESCE(compressed, 0) = 0 ORDER BY id ASC',
    [conversationId]
  );
  if (!active.length) throw fail(400, 'NOTHING_TO_COMPRESS', '会话没有活跃消息，无需压缩');
  // 源版本乐观锁：expectedLastMessageId 与当前最大消息 id 不符 = 压缩期间有新消息 → 拒绝
  if (expectedLastMessageId !== undefined && expectedLastMessageId !== null) {
    const currentLast = active[active.length - 1].id;
    if (Number(expectedLastMessageId) !== Number(currentLast)) {
      throw fail(409, 'SOURCE_CHANGED', '会话在压缩请求后出现了新消息，请重试');
    }
  }

  const budget = computeCompactionBudget({ contextWindow });
  const effectiveTarget = Number(targetTokens) > 0
    ? Math.floor(Number(targetTokens))
    : Math.floor(budget.contextWindow * getCompressionRatio());

  const keepCount = keepBoundary(active, effectiveTarget);
  const toCompress = active.slice(0, active.length - keepCount);
  if (toCompress.length < 2) {
    throw fail(400, 'NOTHING_TO_COMPRESS', '活跃对话太少或已低于预算，无需压缩');
  }

  // 摘要生成失败时直接抛出——此时尚无任何行变更（旧上下文与完整历史原样保留）
  const activeSummaries = db.all(
    "SELECT id, content FROM conversation_summaries WHERE conversation_id = ? AND status = 'active' ORDER BY id ASC",
    [conversationId]
  );
  const rawPrevious = activeSummaries
    .map((row, i) => '【前版存档摘要 ' + (i + 1) + '】\n' + row.content)
    .join('\n\n');

  // Step 1: Roll up prior summaries if they exceed their rolling budget share (eliminates 409 SUMMARY_INPUT_TOO_LARGE)
  let runningSummary = rawPrevious;
  let rolledUpPrior = false;
  if (rawPrevious && estimateTokens(rawPrevious) > budget.priorSummaryBudget) {
    runningSummary = await rollupPriorSummaries(rawPrevious, { budget, conv, conversationId, signal });
    rolledUpPrior = true;
  }

  // Step 2: Partition toCompress into ordered token-bounded chunks
  const headingOverhead = estimateTokens('\n\n【本次待归档对话】\n') + estimateTokens('【前版存档摘要】\n') + 32;
  const reservedForPrior = Math.min(
    budget.priorSummaryBudget,
    Math.max(estimateTokens(runningSummary), Math.floor(budget.inputTokenBudget * 0.25))
  );
  const chunkTokenBudget = Math.max(
    MIN_CHUNK_TOKEN_BUDGET,
    budget.inputTokenBudget - reservedForPrior - headingOverhead
  );
  const allChunks = partitionMessagesIntoChunks(toCompress, chunkTokenBudget);
  const chunkCap = Math.max(1, Math.floor(Number(maxChunks) || MAX_COMPACT_CHUNKS));
  const chunksToRun = allChunks.slice(0, chunkCap);

  // Step 3: Sequential rolling summarization across chunks, tracking exact coveredIds
  const coveredIds = [];
  let totalSourceChars = 0;
  let totalUsageEstimate = 0;

  for (let i = 0; i < chunksToRun.length; i++) {
    throwIfAborted(signal);
    const chunk = chunksToRun[i];
    // If intermediate rolling summary grew past priorSummaryBudget, condense it before next chunk
    if (runningSummary && estimateTokens(runningSummary) > budget.priorSummaryBudget) {
      runningSummary = await rollupPriorSummaries(runningSummary, { budget, conv, conversationId, signal });
    }
    const priorBlock = runningSummary
      ? (i === 0 && !rolledUpPrior ? runningSummary : `【前版存档摘要】\n${runningSummary}`)
      : '';
    const transcriptHeading = priorBlock ? '\n\n【本次待归档对话】\n' : '';
    const sourceText = priorBlock + transcriptHeading + chunk.text;
    totalSourceChars += sourceText.length;
    totalUsageEstimate += estimateTokens(sourceText);

    const res = await callLLMFull([
      { role: 'system', content: SUMMARY_SYSTEM },
      { role: 'user', content: sourceText },
    ], {
      role: 'compact',
      maxTokens: budget.outputReserve,
      retryMaxTokens: budget.escalatedOutputReserve,
      rejectTruncated: true,
      temperature: 0.3,
      signal,
      meta: { bookId: conv.book_id, conversationId, scope: 'conversation-compact' },
    });
    runningSummary = String(res.content || '').trim();
    if (chunk.messageIds.length) {
      coveredIds.push(...chunk.messageIds);
    }
  }

  if (!coveredIds.length) {
    throw fail(409, 'COMPACT_CHUNK_LIMIT', '单条消息超出本轮分块上限，未改动历史');
  }

  const finalSummary = runningSummary;
  const fingerprint = crypto.createHash('sha256')
    .update(JSON.stringify({
      conversationId,
      coveredIds,
      transcriptLength: totalSourceChars,
      previousSummaryIds: activeSummaries.map(row => row.id),
    }))
    .digest('hex');

  // 落库单事务（A12 原则：归档标记、存档行、摘要记录同生同死，不留半更新）
  // CRITICAL: mark ONLY actually-summarized coveredIds as compressed = 1
  const placeholders = coveredIds.map(() => '?').join(',');
  const summaryId = db.transaction(() => {
    const currentLast = db.get('SELECT MAX(id) AS id FROM messages WHERE conversation_id = ? AND COALESCE(compressed, 0) = 0', [conversationId]);
    const currentSummaries = db.all("SELECT id, content FROM conversation_summaries WHERE conversation_id = ? AND status = 'active' ORDER BY id ASC", [conversationId]);
    if (currentLast?.id !== active[active.length - 1].id
      || JSON.stringify(currentSummaries) !== JSON.stringify(activeSummaries)
      || runSvc.findActiveRun(conversationId, { excludeRunId })) {
      throw fail(409, 'SOURCE_CHANGED', '会话在摘要生成期间发生变化，请重试压缩');
    }
    if (activeSummaries.length) {
      const oldIds = activeSummaries.map(row => row.id);
      db.run("UPDATE conversation_summaries SET status = 'superseded' WHERE conversation_id = ? AND id IN (" + oldIds.map(() => '?').join(',') + ")", [conversationId, ...oldIds]);
    }
    db.run(`UPDATE messages SET compressed = 1 WHERE conversation_id = ? AND id IN (${placeholders})`,
      [conversationId, ...coveredIds]);
    db.run(
      `INSERT INTO messages (book_id, conversation_id, role, content, reasoning, compressed, source, created_at)
       VALUES (?, ?, 'assistant', ?, '', 2, 'system', datetime('now','localtime'))`,
      [conv.book_id, conversationId, '【上下文压缩存档】\n' + finalSummary]
    );
    const r = db.run(
      `INSERT INTO conversation_summaries (conversation_id, content, covered_message_ids, source_fingerprint, usage_estimate, status)
       VALUES (?, ?, ?, ?, ?, 'active')`,
      [conversationId, finalSummary, JSON.stringify(coveredIds), fingerprint, totalUsageEstimate]
    );
    return r.lastInsertRowid;
  });
  return {
    summaryId,
    coveredMessageIds: coveredIds,
    sourceFingerprint: fingerprint,
    usageEstimate: totalUsageEstimate,
    summary: finalSummary,
    chunksProcessed: chunksToRun.length,
    totalChunks: allChunks.length,
    rolledUpPrior,
  };
}

function restoreConversation(conversationId) {
  const conv = svc.getConversation(conversationId);
  if (!conv) throw fail(404, 'CONVERSATION_NOT_FOUND', '会话不存在');
  if (runSvc.findActiveRun(conversationId)) {
    throw fail(409, 'CONVERSATION_ACTIVE_RUN', '会话存在活跃运行，还原须等运行结束');
  }
  const archived = db.get('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND compressed = 1', [conversationId]);
  db.transaction(() => {
    db.run('DELETE FROM messages WHERE conversation_id = ? AND compressed = 2', [conversationId]);
    db.run('UPDATE messages SET compressed = 0 WHERE conversation_id = ? AND compressed = 1', [conversationId]);
    db.run("UPDATE conversation_summaries SET status = 'superseded' WHERE conversation_id = ? AND status = 'active'", [conversationId]);
  });
  return { conversationId, restored: (archived && archived.n) || 0 };
}

module.exports = {
  compressConversation,
  restoreConversation,
  buildCompressTranscript,
  partitionMessagesIntoChunks,
  splitTextByTokenBudget,
  computeCompactionBudget,
  getCompressionRatio,
  keepBoundary,
  SUMMARY_SYSTEM,
  ROLLUP_SYSTEM,
  MAX_COMPACT_CHUNKS,
};
