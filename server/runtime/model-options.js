// S2-05 / C11：模型选项单一权威构造器。
// 此前两个入口各写各的：写作网关（llm.js postChat）在请求体上就地打
// enable_thinking；Agent（ai SDK）只有裸 maxOutputTokens:8000，既没有思考开关、
// 也没有按模型窗口给输出预算——同一本书、同一渠道，两种请求体口径。
//
// 本模块只做「配置映射」集中：按 operation 决定输出预算、按 settings 的
// disable_thinking_models 决定是否下发思考关闭字段、统一 abort 信号装配。
// 不更换供应商、不升级 SDK、不改网关既有重试语义。
//
// SDK 出网字段传递方式（本地安装的 @ai-sdk/openai-compatible 实测）：
// providerOptions 里 SDK 实际读取的命名空间是 providerOptionsName（本仓 'novel-agent'，
// 由 server/agent/model.js 导出同源派生）及其驼峰键；写成别的名字（如
// openaiCompatible）会被静默丢弃、字段从未出网（G2 审查 P1 实证+红测）。
const runPolicy = require('../chat/run-policy');

// 输出预算口径与 llm.js outputTokenBudget 完全一致（单一事实源，勿各写各的）
const OUTPUT_TOKEN_FLOOR = 4096;
const OUTPUT_TOKEN_CEIL = 16000;
const { resolveContextWindow, STREAM_FIRST_BYTE_TIMEOUT_MS } = require('../llm');
// G2 审查 P2-3：思考开关名单匹配与 llm.js 共用同一实现（server/runtime/thinking-mode），
// 不再各写一份——两份漂移时两个入口对同一 settings 会打出不同请求体。
const { THINKING_OFF_SETTING, buildThinkingOffOverrides, listFromRaw, matchesList, thinkingDisabledModel } = require('./thinking-mode');

// 推理模型看门狗预算：严格高于 180s 默认上限与 360s 首字节超时，避免长思考期被提前杀掉。
const REASONING_WATCHDOG_MS = Math.max(
  runPolicy.DEFAULT_MAX_DURATION_MS * 3,
  STREAM_FIRST_BYTE_TIMEOUT_MS + runPolicy.DEFAULT_MAX_DURATION_MS,
);

// 推理模型识别规则（按剥离可选 provider/ 前缀后的小写模型名匹配）：
//   · OpenAI o1 / o3 / o4 系列（o1, o1-mini, o3, o3-mini, o4-mini 等）
//   · OpenAI GPT-5 系列（gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro 等）
//   · DeepSeek 推理系列（deepseek-reasoner, deepseek-r1, deepseek-r1-*）
//   · QwQ 推理系列（qwq, qwq-32b 等）
//   · 显式 -reasoner / -thinking 后缀模型
const REASONING_MODEL_PATTERNS = [
  /^o[134](?:$|-)/,
  /^gpt-5(?:$|-)/,
  /^deepseek-(?:reasoner|r1)(?:$|-)/,
  /^qwq(?:$|-)/,
  /(?:^|-)reasoner(?:$|-)/,
  /(?:^|-)thinking(?:$|-)/,
];

function normalizeModelId(model) {
  const raw = String(model || '').trim().toLowerCase();
  if (!raw) return '';
  const slash = raw.lastIndexOf('/');
  return slash >= 0 ? raw.slice(slash + 1) : raw;
}

// 能力探测（纯函数）：识别推理模型并返回参数改写与看门狗缩放标志。
// 非推理模型全部为 false，保证请求体与历史行为逐位一致。
function detectModelCapabilities(model) {
  const baseName = normalizeModelId(model);
  const isReasoning = Boolean(baseName && REASONING_MODEL_PATTERNS.some(re => re.test(baseName)));
  return {
    isReasoning,
    omitTemperature: isReasoning,
    useMaxCompletionTokens: isReasoning,
  };
}

// 按模型能力改写即将出网的 JSON 请求体：
//   · 无任何能力改写标志时直接原样返回（非推理模型逐字节兼容，不做无谓的 parse/stringify）；
//   · omitTemperature → 移除 temperature；
//   · useMaxCompletionTokens → 将 max_tokens 重命名为 max_completion_tokens（已有则保留）。
function applyModelCapabilitiesToBody(body, modelOrCapabilities) {
  const caps = modelOrCapabilities && typeof modelOrCapabilities === 'object'
    ? modelOrCapabilities
    : detectModelCapabilities(modelOrCapabilities);
  if (!caps.omitTemperature && !caps.useMaxCompletionTokens) return body;

  if (typeof body === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return body;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return body;
    let changed = false;
    if (caps.omitTemperature && Object.hasOwn(parsed, 'temperature')) {
      delete parsed.temperature;
      changed = true;
    }
    if (caps.useMaxCompletionTokens && Object.hasOwn(parsed, 'max_tokens')) {
      if (!Object.hasOwn(parsed, 'max_completion_tokens')) {
        parsed.max_completion_tokens = parsed.max_tokens;
      }
      delete parsed.max_tokens;
      changed = true;
    }
    return changed ? JSON.stringify(parsed) : body;
  }

  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const out = { ...body };
    let changed = false;
    if (caps.omitTemperature && Object.hasOwn(out, 'temperature')) {
      delete out.temperature;
      changed = true;
    }
    if (caps.useMaxCompletionTokens && Object.hasOwn(out, 'max_tokens')) {
      if (!Object.hasOwn(out, 'max_completion_tokens')) {
        out.max_completion_tokens = out.max_tokens;
      }
      delete out.max_tokens;
      changed = true;
    }
    return changed ? out : body;
  }

  return body;
}

function outputBudgetFor(model, operation) {
  let win = 0;
  try {
    win = resolveContextWindow(model);
  } catch {
    win = 0; // 库未初始化（纯网关单测不建库）：走兜底下限，绝不因预算查询打死请求
  }
  const base = Math.min(OUTPUT_TOKEN_CEIL, Math.max(OUTPUT_TOKEN_FLOOR, win ? Math.floor(win / 8) : OUTPUT_TOKEN_FLOOR));
  if (operation === 'agent') {
    // Agent 单步产出（工具调用+短说明）远小于整章正文：步数预算已由 run-policy 管，
    // 这里按写作的一半给足，同时不低于 floor（思考+工具参数同样吃 max_tokens）。
    return Math.max(OUTPUT_TOKEN_FLOOR, Math.floor(base / 2));
  }
  return base;
}

function thinkingDisabledModelFromSettings(model, settingsList) {
  return matchesList(model, listFromRaw(settingsList));
}

// 唯一权威构造器：operation ∈ 'chat' | 'agent'。
// 返回 { requestOverrides, maxOutputTokens, timeoutMs, watchdogMs, omitTemperature, useMaxCompletionTokens, capabilities, signal }——
//   · requestOverrides 只含允许字段（模型在 disable 名单内或显式 disableThinking 时下发
//     enable_thinking:false 与 thinking:{type:'disabled'}；未配置时对象为空，与历史行为逐位一致）；
//   · maxOutputTokens 由同一函数按 operation 决定、可解释；
//   · capabilities / omitTemperature / useMaxCompletionTokens / watchdogMs 由模型能力决定；
//   · timeoutMs/signal 供网关与 SDK 统一装配（SDK 不叠加第二层无限重试）。
function buildModelOptions({ model, settings, operation, signal, disableThinking } = {}) {
  const op = operation === 'agent' ? 'agent' : 'chat';
  const settingsList = settings && settings[THINKING_OFF_SETTING] !== undefined
    ? String(settings[THINKING_OFF_SETTING])
    : null;
  const requestOverrides = {};
  const disabled = disableThinking === true || (settingsList !== null
    ? thinkingDisabledModelFromSettings(model, settingsList)
    : thinkingDisabledModel(model));
  if (disabled) Object.assign(requestOverrides, buildThinkingOffOverrides());
  const capabilities = detectModelCapabilities(model);
  const watchdogMs = capabilities.isReasoning
    ? REASONING_WATCHDOG_MS
    : runPolicy.DEFAULT_MAX_DURATION_MS;
  return {
    requestOverrides,
    maxOutputTokens: outputBudgetFor(model, op),
    timeoutMs: watchdogMs,
    watchdogMs,
    omitTemperature: capabilities.omitTemperature,
    useMaxCompletionTokens: capabilities.useMaxCompletionTokens,
    capabilities,
    signal: signal || null,
  };
}

module.exports = {
  buildModelOptions,
  detectModelCapabilities,
  applyModelCapabilitiesToBody,
  OUTPUT_TOKEN_FLOOR,
  OUTPUT_TOKEN_CEIL,
  REASONING_WATCHDOG_MS,
};
