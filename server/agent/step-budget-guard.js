// Shared per-step context-budget guard with deterministic read-only tool output folding.
// Used by:
//   - server/agent/agent.js (prepareStep in both runAgent and runAgentHeadless)
//   - server/routes/chat.js (runFollowUpRounds, retry, and continuation paths)
//
// Design constraints:
//   - Zero extra LLM calls and minimal CPU overhead per step.
//   - Never mutates persisted DB rows, readReceipts, or tool_audit_logs.
//   - Counts system prompt, active tool schemas, history, assistant reasoning,
//     tool-call arguments (including large replace_chapter / append_chapter drafts),
//     and tool results using provider usage anchor + CJK-aware estimateTokens.
//   - Folds ONLY older read-only tool outputs (mutation === 'read' in registry.js).
//   - Preserves the most recent tool round verbatim and NEVER folds write tool calls,
//     write arguments, confirmation cards, or tool error messages.
//   - Dynamically clamps per-step maxOutputTokens / max_tokens when headroom shrinks,
//     and returns action='pause' with reason='context_budget' if headroom falls below
//     the minimum output floor.
const { estimateTokens } = require('../contextBudget');
const { listAllTools } = require('../tools/registry');

const DEFAULT_MIN_OUTPUT_FLOOR = 256;
const STEP_SAFETY_MARGIN = 64;
const FOLD_NOTICE = '较早只读工具输出已折叠以保留上下文预算；如需完整原文请重新调用该只读工具。';

let _toolMutationMap = null;
function getToolMutationMap() {
  if (!_toolMutationMap) {
    _toolMutationMap = new Map(listAllTools().map(d => [d.name, d.mutation]));
  }
  return _toolMutationMap;
}

function isReadOnlyTool(toolName) {
  if (!toolName || typeof toolName !== 'string') return false;
  return getToolMutationMap().get(toolName) === 'read';
}

function safeStringify(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function safeParseJson(text) {
  if (typeof text !== 'string') return text && typeof text === 'object' ? text : null;
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * Estimate CJK-aware tokens for a single message in either OpenAI chat format
 * or AI SDK v6 ModelMessage format, including assistant reasoning and tool-call
 * arguments (such as large replace_chapter / append_chapter drafts).
 */
function estimateStepMessageTokens(msg) {
  if (!msg || typeof msg !== 'object') return 0;
  let total = 4; // per-message role/envelope overhead

  // Content: string or structured parts array
  const c = msg.content;
  if (typeof c === 'string') {
    total += estimateTokens(c);
  } else if (Array.isArray(c)) {
    for (const part of c) {
      if (!part || typeof part !== 'object') {
        if (typeof part === 'string') total += estimateTokens(part);
        continue;
      }
      if (part.type === 'text' && typeof part.text === 'string') {
        total += estimateTokens(part.text);
      } else if (part.type === 'reasoning') {
        total += estimateTokens(String(part.text ?? part.reasoning ?? ''));
      } else if (part.type === 'tool-call') {
        total += estimateTokens(String(part.toolName || ''));
        total += estimateTokens(safeStringify(part.input !== undefined ? part.input : part.args));
      } else if (part.type === 'tool-result') {
        total += estimateTokens(String(part.toolName || ''));
        const out = part.output !== undefined ? part.output : part.result;
        if (out && typeof out === 'object' && Object.hasOwn(out, 'value')) {
          total += estimateTokens(safeStringify(out.value));
        } else {
          total += estimateTokens(safeStringify(out));
        }
      } else if (typeof part.text === 'string') {
        total += estimateTokens(part.text);
      } else {
        total += estimateTokens(safeStringify(part));
      }
    }
  } else if (c && typeof c === 'object') {
    total += estimateTokens(safeStringify(c));
  }

  // OpenAI assistant reasoning fields
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
    total += estimateTokens(msg.reasoning_content);
  }
  if (typeof msg.reasoning === 'string' && msg.reasoning) {
    total += estimateTokens(msg.reasoning);
  }

  // OpenAI tool_calls array (includes write draft arguments!)
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      const fn = tc && tc.function;
      if (!fn) continue;
      total += estimateTokens(String(fn.name || ''));
      total += estimateTokens(safeStringify(fn.arguments));
    }
  }

  return total;
}

function estimateStepMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const m of messages) {
    total += estimateStepMessageTokens(m);
  }
  return total;
}

function estimateSystemTokens(system) {
  if (!system) return 0;
  if (typeof system === 'string') return estimateTokens(system);
  if (Array.isArray(system)) {
    return system.reduce((sum, item) => sum + estimateSystemTokens(item), 0);
  }
  if (typeof system === 'object' && typeof system.content === 'string') {
    return estimateTokens(system.content);
  }
  return estimateTokens(safeStringify(system));
}

// Build a lookup from toolCallId -> { toolName, args } across all assistant messages.
function indexToolCalls(messages) {
  const map = new Map();
  for (const msg of (Array.isArray(messages) ? messages : [])) {
    if (!msg || msg.role !== 'assistant') continue;
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (!tc || !tc.id) continue;
        const name = tc.function && tc.function.name ? String(tc.function.name) : '';
        const args = safeParseJson(tc.function && tc.function.arguments) || {};
        map.set(tc.id, { toolName: name, args });
      }
    }
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part && part.type === 'tool-call' && part.toolCallId) {
          const rawArgs = part.input !== undefined ? part.input : part.args;
          const args = typeof rawArgs === 'string' ? (safeParseJson(rawArgs) || {}) : (rawArgs || {});
          map.set(part.toolCallId, { toolName: String(part.toolName || ''), args });
        }
      }
    }
  }
  return map;
}

function isErrorOrConfirmationOutput(rawValue) {
  if (rawValue == null) return false;
  if (typeof rawValue === 'string') {
    const s = rawValue.trim();
    if (s.startsWith('[工具错误]') || s.includes('confirmation_required')) return true;
    const parsed = safeParseJson(s);
    if (parsed && typeof parsed === 'object') return isErrorOrConfirmationOutput(parsed);
    return false;
  }
  if (typeof rawValue === 'object') {
    if (rawValue.type === 'error-text' || rawValue.type === 'error-json' || rawValue.isError === true) return true;
    if (Object.hasOwn(rawValue, 'value')) return isErrorOrConfirmationOutput(rawValue.value);
    if (rawValue.ok === false || rawValue.status === 'error' || rawValue.status === 'confirmation_required') return true;
    if (rawValue.error && typeof rawValue.error === 'object') return true;
    if (rawValue.data && typeof rawValue.data === 'object' && rawValue.data.status === 'confirmation_required') return true;
  }
  return false;
}

function isAlreadyFolded(rawValue) {
  if (rawValue == null) return false;
  const obj = typeof rawValue === 'string' ? safeParseJson(rawValue) : rawValue;
  if (!obj || typeof obj !== 'object') return false;
  if (Object.hasOwn(obj, 'value')) return isAlreadyFolded(obj.value);
  return obj.folded === true;
}

function extractCompactMetadata(toolName, args, rawValue) {
  const parsed = typeof rawValue === 'string' ? safeParseJson(rawValue) : rawValue;
  const unwrapped = parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'value')
    ? (typeof parsed.value === 'string' ? safeParseJson(parsed.value) || parsed.value : parsed.value)
    : parsed;
  const data = unwrapped && typeof unwrapped === 'object' && unwrapped.data && typeof unwrapped.data === 'object'
    ? unwrapped.data
    : (unwrapped && typeof unwrapped === 'object' ? unwrapped : {});

  const targetIds = {};
  const idKeys = ['bookId', 'book_id', 'chapterId', 'chapter_id', 'characterId', 'character_id', 'volumeId', 'volume_id', 'id'];
  for (const src of [args, data]) {
    if (!src || typeof src !== 'object') continue;
    for (const k of idKeys) {
      if (src[k] !== undefined && src[k] !== null && targetIds[k] === undefined) {
        targetIds[k] = src[k];
      }
    }
  }

  const revision = data.revision ?? (data.chapter && data.chapter.revision) ?? null;
  const originalChars = safeStringify(unwrapped ?? rawValue).length;

  const compact = {
    tool: toolName,
    folded: true,
    status: 'ok',
    ...(Object.keys(targetIds).length ? { targetIds } : {}),
    ...(revision !== null && revision !== undefined ? { revision } : {}),
    originalChars,
    notice: FOLD_NOTICE,
  };
  return compact;
}

// Group contiguous tool-role messages into logical tool rounds (each element is an array of message indices).
function findToolRounds(messages) {
  const rounds = [];
  let current = null;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m && m.role === 'tool') {
      if (!current) {
        current = [i];
        rounds.push(current);
      } else {
        current.push(i);
      }
    } else {
      current = null;
    }
  }
  return rounds;
}

/**
 * Deterministically fold older read-only tool outputs (mutation === 'read') into
 * compact structured summaries while preserving:
 *   - the most recent tool round verbatim,
 *   - all write tool calls & arguments,
 *   - all confirmation cards,
 *   - all error tool outputs.
 * Never mutates input message objects in place.
 */
function foldOlderReadOnlyToolOutputs(messages, { targetSavingsTokens = Infinity } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages: [], foldedCount: 0, savedTokens: 0 };
  }
  const rounds = findToolRounds(messages);
  // Preserve the latest tool round verbatim -> need at least 2 tool rounds to fold anything
  if (rounds.length <= 1) {
    return { messages: messages.slice(), foldedCount: 0, savedTokens: 0 };
  }

  const callIndex = indexToolCalls(messages);
  const out = messages.slice();
  let foldedCount = 0;
  let savedTokens = 0;

  // Iterate oldest -> second-newest tool round (exclude rounds[rounds.length - 1])
  for (let r = 0; r < rounds.length - 1; r++) {
    if (savedTokens >= targetSavingsTokens) break;
    for (const idx of rounds[r]) {
      if (savedTokens >= targetSavingsTokens) break;
      const msg = out[idx];
      if (!msg || msg.role !== 'tool') continue;

      // Case A: OpenAI format { role: 'tool', tool_call_id, content: string }
      if (typeof msg.content === 'string') {
        const meta = callIndex.get(msg.tool_call_id) || { toolName: msg.name || '', args: {} };
        if (!isReadOnlyTool(meta.toolName)) continue;
        if (isAlreadyFolded(msg.content) || isErrorOrConfirmationOutput(msg.content)) continue;
        const compact = extractCompactMetadata(meta.toolName, meta.args, msg.content);
        const compactStr = JSON.stringify(compact);
        const beforeT = estimateTokens(msg.content);
        const afterT = estimateTokens(compactStr);
        if (afterT >= beforeT) continue;
        out[idx] = { ...msg, content: compactStr };
        foldedCount++;
        savedTokens += (beforeT - afterT);
        continue;
      }

      // Case B: AI SDK v6 format { role: 'tool', content: [{ type: 'tool-result', toolCallId, toolName, output }] }
      if (Array.isArray(msg.content)) {
        let changed = false;
        const newParts = msg.content.map(part => {
          if (!part || part.type !== 'tool-result') return part;
          const callMeta = callIndex.get(part.toolCallId) || { toolName: part.toolName || '', args: {} };
          const toolName = part.toolName || callMeta.toolName;
          if (!isReadOnlyTool(toolName)) return part;
          const rawOut = part.output !== undefined ? part.output : part.result;
          if (isAlreadyFolded(rawOut) || isErrorOrConfirmationOutput(rawOut)) return part;
          const compact = extractCompactMetadata(toolName, callMeta.args, rawOut);
          const beforeT = estimateStepMessageTokens({ role: 'tool', content: [part] });
          const nextPart = part.output !== undefined
            ? { ...part, output: { type: 'json', value: compact } }
            : { ...part, result: compact };
          const afterT = estimateStepMessageTokens({ role: 'tool', content: [nextPart] });
          if (afterT >= beforeT) return part;
          changed = true;
          foldedCount++;
          savedTokens += (beforeT - afterT);
          return nextPart;
        });
        if (changed) {
          out[idx] = { ...msg, content: newParts };
        }
      }
    }
  }

  return { messages: out, foldedCount, savedTokens };
}

function extractStepUsage(lastUsage, steps) {
  let raw = lastUsage;
  if (!raw && Array.isArray(steps) && steps.length > 0) {
    for (let i = steps.length - 1; i >= 0; i--) {
      const u = steps[i] && steps[i].usage;
      if (u && (Number(u.inputTokens) > 0 || Number(u.promptTokens) > 0)) {
        raw = u;
        break;
      }
    }
  }
  if (!raw || typeof raw !== 'object') return null;
  const promptTokens = Number(raw.promptTokens ?? raw.inputTokens ?? raw.prompt_tokens);
  if (!Number.isFinite(promptTokens) || promptTokens <= 0) return null;
  const completionTokens = Number(raw.completionTokens ?? raw.outputTokens ?? raw.completion_tokens) || 0;
  const outDetails = raw.outputTokenDetails || raw.completion_tokens_details || {};
  const reasoningTokens = Number(raw.reasoningTokens ?? raw.reasoning_tokens ?? outDetails.reasoningTokens ?? outDetails.reasoning_tokens) || 0;
  const effectiveCompletion = Math.max(0, Math.ceil(completionTokens) - Math.ceil(reasoningTokens));
  return {
    promptTokens: Math.ceil(promptTokens),
    effectiveCompletion,
    anchoredTokens: Math.ceil(promptTokens) + effectiveCompletion,
  };
}

/**
 * Project live input tokens for the upcoming step using provider usage anchor
 * (when available and messages were not folded) + CJK-aware estimateTokens for
 * messages appended after the anchor.
 */
function projectStepInputTokens({
  system = '',
  toolSchemaTokens = 0,
  messages = [],
  steps = null,
  lastUsage = null,
  anchoredMessageCount = null,
  useAnchor = true,
} = {}) {
  const sysT = estimateSystemTokens(system);
  const schemaT = Math.max(0, Math.floor(Number(toolSchemaTokens) || 0));
  const msgList = Array.isArray(messages) ? messages : [];
  const fullEstimate = sysT + schemaT + estimateStepMessagesTokens(msgList);

  if (!useAnchor) {
    return { projectedInputTokens: fullEstimate, anchored: false, fullEstimate };
  }

  const anchor = extractStepUsage(lastUsage, steps);
  if (!anchor) {
    return { projectedInputTokens: fullEstimate, anchored: false, fullEstimate };
  }

  // Find index of the last assistant message (or use explicit anchoredMessageCount)
  let splitIdx = -1;
  if (Number.isInteger(anchoredMessageCount) && anchoredMessageCount > 0 && anchoredMessageCount <= msgList.length) {
    splitIdx = anchoredMessageCount;
  } else {
    for (let i = msgList.length - 1; i >= 0; i--) {
      if (msgList[i] && msgList[i].role === 'assistant') {
        splitIdx = i + 1;
        break;
      }
    }
  }
  if (splitIdx < 0) {
    return { projectedInputTokens: fullEstimate, anchored: false, fullEstimate };
  }

  const trailingTokens = estimateStepMessagesTokens(msgList.slice(splitIdx));
  const anchoredProjected = anchor.anchoredTokens + trailingTokens;
  // Take the safer (higher) of anchored vs full CJK estimate if trailing includes
  // newly appended write arguments that the provider hasn't seen yet.
  return {
    projectedInputTokens: Math.max(anchoredProjected, fullEstimate),
    anchored: true,
    anchoredProjected,
    fullEstimate,
  };
}

/**
 * Evaluate live step context budget before a model call.
 * Returns:
 *   {
 *     action: 'continue' | 'pause',
 *     reason: null | 'context_budget',
 *     messages,
 *     maxOutputTokens,
 *     clamped: boolean,
 *     foldedCount: number,
 *     savedTokens: number,
 *     projectedInputTokens: number,
 *     availableOutput: number,
 *     contextWindow: number,
 *   }
 */
function evaluateStepBudget({
  contextWindow = 32768,
  desiredMaxOutputTokens = 4096,
  minOutputFloor = DEFAULT_MIN_OUTPUT_FLOOR,
  safetyMargin = STEP_SAFETY_MARGIN,
  system = '',
  toolSchemaTokens = 0,
  messages = [],
  steps = null,
  lastUsage = null,
  anchoredMessageCount = null,
} = {}) {
  const win = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0
    ? Math.floor(Number(contextWindow))
    : 32768;
  const desiredOut = Math.max(64, Math.floor(Number(desiredMaxOutputTokens) || 4096));
  const floor = Math.max(64, Math.min(desiredOut, Math.floor(Number(minOutputFloor) || DEFAULT_MIN_OUTPUT_FLOOR)));
  const margin = Math.max(0, Math.floor(Number(safetyMargin) || 0));

  let workingMessages = Array.isArray(messages) ? messages : [];
  let projection = projectStepInputTokens({
    system,
    toolSchemaTokens,
    messages: workingMessages,
    steps,
    lastUsage,
    anchoredMessageCount,
    useAnchor: true,
  });

  let foldedCount = 0;
  let savedTokens = 0;

  // If projected input exceeds window - desired output reserve - margin, fold older read-only tool outputs
  const targetMaxInput = Math.max(0, win - desiredOut - margin);
  if (projection.projectedInputTokens > targetMaxInput) {
    const neededSavings = projection.projectedInputTokens - targetMaxInput;
    const folded = foldOlderReadOnlyToolOutputs(workingMessages, { targetSavingsTokens: neededSavings });
    if (folded.foldedCount > 0) {
      workingMessages = folded.messages;
      foldedCount = folded.foldedCount;
      savedTokens = folded.savedTokens;
      // Recompute without stale pre-fold provider anchor
      projection = projectStepInputTokens({
        system,
        toolSchemaTokens,
        messages: workingMessages,
        useAnchor: false,
      });
    }
  }

  const availableOutput = Math.max(0, win - projection.projectedInputTokens - margin);
  if (availableOutput < floor) {
    return {
      action: 'pause',
      reason: 'context_budget',
      messages: workingMessages,
      maxOutputTokens: 0,
      clamped: true,
      foldedCount,
      savedTokens,
      projectedInputTokens: projection.projectedInputTokens,
      availableOutput,
      contextWindow: win,
    };
  }

  const maxOutputTokens = Math.min(desiredOut, availableOutput);
  return {
    action: 'continue',
    reason: null,
    messages: workingMessages,
    maxOutputTokens,
    clamped: maxOutputTokens < desiredOut,
    foldedCount,
    savedTokens,
    projectedInputTokens: projection.projectedInputTokens,
    availableOutput,
    contextWindow: win,
  };
}

module.exports = {
  DEFAULT_MIN_OUTPUT_FLOOR,
  STEP_SAFETY_MARGIN,
  FOLD_NOTICE,
  isReadOnlyTool,
  estimateStepMessageTokens,
  estimateStepMessagesTokens,
  foldOlderReadOnlyToolOutputs,
  projectStepInputTokens,
  evaluateStepBudget,
};
