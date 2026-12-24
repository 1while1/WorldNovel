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

// 声明式模型能力注册表（剥离可选 provider/ 前缀后的小写模型名匹配）：
// 严格区分「线协议改写标志」（omitTemperature / useMaxCompletionTokens）与
// 「推理能力标志」（isReasoning / supportsThinkingToggle / watchdogMs）：
//   · OpenAI o1/o3/o4、gpt-5 与 deepseek-reasoner/r1/qwq/-reasoner/-thinking：
//     保留既有 omitTemperature + useMaxCompletionTokens 线协议兼容；
//   · 11 个内置模型（server/modelProfiles.js）与主流兼容推理族：
//     isReasoning=true（获 540s 看门狗与推理预算隔离），但 omitTemperature=false /
//     useMaxCompletionTokens=false，不破坏兼容网关的标准字段。
const BUILTIN_CAPABILITY_ENTRIES = Object.freeze({
  'deepseek-v4-flash': { isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  'deepseek-v4-flash-free': { isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  'mimo-v2.5-free': { isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  'nemotron-3-ultra-free': { isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  'north-mini-code-free': { isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  'agnes-2.5-flash': { isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  'agnes-2.5-pro': { isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  'agnes-2.0-flash': { isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  'agnes-2.5-pro-alpha': { isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  'step-3.7-flash': { isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  'step-3.5-flash': { isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
});

const MODEL_CAPABILITY_RULES = Object.freeze([
  // 严格线协议族（省略 temperature + max_tokens → max_completion_tokens）
  { pattern: /^o[134](?:$|-)/, isReasoning: true, omitTemperature: true, useMaxCompletionTokens: true, supportsThinkingToggle: false },
  { pattern: /^gpt-5(?:$|-)/, isReasoning: true, omitTemperature: true, useMaxCompletionTokens: true, supportsThinkingToggle: false },
  { pattern: /^deepseek-(?:reasoner|r1)(?:$|-)/, isReasoning: true, omitTemperature: true, useMaxCompletionTokens: true, supportsThinkingToggle: false },
  { pattern: /^qwq(?:$|-)/, isReasoning: true, omitTemperature: true, useMaxCompletionTokens: true, supportsThinkingToggle: false },
  { pattern: /(?:^|-)reasoner(?:$|-)/, isReasoning: true, omitTemperature: true, useMaxCompletionTokens: true, supportsThinkingToggle: false },
  { pattern: /(?:^|-)thinking(?:$|-)/, isReasoning: true, omitTemperature: true, useMaxCompletionTokens: true, supportsThinkingToggle: false },
  // 标准线协议推理族（保留 temperature / max_tokens，按需支持思考开关）
  { pattern: /^deepseek-v4(?:$|-)/, isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  { pattern: /^agnes-2\.\d+(?:$|-)/, isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  { pattern: /^step-3\.\d+(?:$|-)/, isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  { pattern: /^mimo-v2\.5(?:$|-)/, isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  { pattern: /^nemotron-3-ultra(?:$|-)/, isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  { pattern: /^north-mini-code(?:$|-)/, isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  { pattern: /^qwen3(?:$|-)/, isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: true },
  { pattern: /^gemini-2\.5(?:$|-)/, isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: false },
  { pattern: /^claude-(?:3[.-]7|4|sonnet-4|opus-4|haiku-4)(?:$|-)/, isReasoning: true, omitTemperature: false, useMaxCompletionTokens: false, supportsThinkingToggle: false },
]);

// 角色/意图配置（role-based thinking routing + 推理预算隔离）：
// 工具/JSON/校验/压缩类调用在模型支持关思考时优先关闭思考，否则在目标正文预算之上隔离预留推理空间。
const ROLE_PROFILES = Object.freeze({
  utility_json: Object.freeze({ contentTokens: 1024, reasoningHeadroom: 2048, preferDisableThinking: true }),
  summarization: Object.freeze({ contentTokens: 2048, reasoningHeadroom: 2048, preferDisableThinking: false }),
  verification: Object.freeze({ contentTokens: 1536, reasoningHeadroom: 2560, preferDisableThinking: true }),
  compact: Object.freeze({ contentTokens: 2400, reasoningHeadroom: 2048, preferDisableThinking: true }),
  creative_prose: Object.freeze({ operation: 'chat', preferDisableThinking: false }),
  agent_step: Object.freeze({ operation: 'agent', preferDisableThinking: false }),
});

function normalizeModelId(model) {
  const raw = String(model || '').trim().toLowerCase();
  if (!raw) return '';
  const slash = raw.lastIndexOf('/');
  return slash >= 0 ? raw.slice(slash + 1) : raw;
}

// 能力探测（纯函数）：识别推理模型并返回分离的线协议与推理/看门狗标志。
// 非推理模型全部为 false + 180s 看门狗，保证请求体与历史行为逐位一致。
function detectModelCapabilities(model) {
  const baseName = normalizeModelId(model);
  if (!baseName) {
    return {
      isReasoning: false,
      omitTemperature: false,
      useMaxCompletionTokens: false,
      supportsThinkingToggle: false,
      watchdogMs: runPolicy.DEFAULT_MAX_DURATION_MS,
    };
  }
  const exact = Object.hasOwn(BUILTIN_CAPABILITY_ENTRIES, baseName)
    ? BUILTIN_CAPABILITY_ENTRIES[baseName]
    : null;
  const matched = exact || MODEL_CAPABILITY_RULES.find(rule => rule.pattern.test(baseName)) || null;
  const isReasoning = Boolean(matched && matched.isReasoning);
  return {
    isReasoning,
    omitTemperature: Boolean(matched && matched.omitTemperature),
    useMaxCompletionTokens: Boolean(matched && matched.useMaxCompletionTokens),
    supportsThinkingToggle: Boolean(matched && matched.supportsThinkingToggle),
    watchdogMs: isReasoning ? REASONING_WATCHDOG_MS : runPolicy.DEFAULT_MAX_DURATION_MS,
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

function readCachedMaxOutputTokens(model) {
  try {
    const modelInfo = require('../modelInfo');
    return modelInfo.getCachedMaxOutputTokens(model);
  } catch {
    return null;
  }
}

function outputBudgetFor(model, operation, opts = {}) {
  const { role = null, maxTokens = null, thinkingDisabled = false, capabilities = null } = opts || {};
  let win = 0;
  try {
    win = resolveContextWindow(model);
  } catch {
    win = 0; // 库未初始化（纯网关单测不建库）：走兜底下限，绝不因预算查询打死请求
  }
  const cachedCap = readCachedMaxOutputTokens(model);
  const clampToCap = (val) => {
    const floored = Math.max(64, Math.floor(val));
    return cachedCap ? Math.min(floored, cachedCap) : floored;
  };
  const roleProfile = role && Object.hasOwn(ROLE_PROFILES, role) ? ROLE_PROFILES[role] : null;
  if (roleProfile && !roleProfile.operation) {
    const caps = capabilities || detectModelCapabilities(model);
    const contentBudget = Number(maxTokens) > 0 ? Math.floor(Number(maxTokens)) : roleProfile.contentTokens;
    const headroom = caps.isReasoning && !thinkingDisabled ? roleProfile.reasoningHeadroom : 0;
    return clampToCap(Math.min(OUTPUT_TOKEN_CEIL, contentBudget + headroom));
  }
  const effectiveOp = (roleProfile && roleProfile.operation) || operation;
  const base = Math.min(OUTPUT_TOKEN_CEIL, Math.max(OUTPUT_TOKEN_FLOOR, win ? Math.floor(win / 8) : OUTPUT_TOKEN_FLOOR));
  if (effectiveOp === 'agent') {
    // Agent 单步产出（工具调用+短说明）远小于整章正文：步数预算已由 run-policy 管，
    // 这里按写作的一半给足，同时不低于 floor（思考+工具参数同样吃 max_tokens）。
    return clampToCap(Math.max(OUTPUT_TOKEN_FLOOR, Math.floor(base / 2)));
  }
  return clampToCap(base);
}

function thinkingDisabledModelFromSettings(model, settingsList) {
  return matchesList(model, listFromRaw(settingsList));
}

// 唯一权威构造器：operation ∈ 'chat' | 'agent'，可选 role ∈ ROLE_PROFILES。
// 返回 { requestOverrides, maxOutputTokens, timeoutMs, watchdogMs, omitTemperature, useMaxCompletionTokens, capabilities, signal }——
//   · requestOverrides 只含允许字段（模型在 disable 名单内、显式 disableThinking，或工具/校验角色命中支持关思考模型时下发）；
//   · maxOutputTokens 由同一函数按 operation/role 与缓存 max_output_tokens 决定、可解释；
//   · capabilities / omitTemperature / useMaxCompletionTokens / watchdogMs 由模型能力决定；
//   · timeoutMs/signal 供网关与 SDK 统一装配（SDK 不叠加第二层无限重试）。
function buildModelOptions({ model, settings, operation, role, maxTokens, signal, disableThinking } = {}) {
  const op = operation === 'agent' ? 'agent' : 'chat';
  const settingsList = settings && settings[THINKING_OFF_SETTING] !== undefined
    ? String(settings[THINKING_OFF_SETTING])
    : null;
  const capabilities = detectModelCapabilities(model);
  const roleProfile = role && Object.hasOwn(ROLE_PROFILES, role) ? ROLE_PROFILES[role] : null;
  const requestOverrides = {};
  const disabledBySettings = settingsList !== null
    ? thinkingDisabledModelFromSettings(model, settingsList)
    : thinkingDisabledModel(model);
  const disabledByRole = Boolean(
    roleProfile
    && roleProfile.preferDisableThinking
    && capabilities.supportsThinkingToggle
    && disableThinking !== false
  );
  const disabled = disableThinking === true || disabledBySettings || disabledByRole;
  if (disabled) Object.assign(requestOverrides, buildThinkingOffOverrides());
  const watchdogMs = capabilities.watchdogMs;
  return {
    requestOverrides,
    maxOutputTokens: outputBudgetFor(model, op, { role, maxTokens, thinkingDisabled: disabled, capabilities }),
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
  outputBudgetFor,
  normalizeModelId,
  BUILTIN_CAPABILITY_ENTRIES,
  MODEL_CAPABILITY_RULES,
  ROLE_PROFILES,
  OUTPUT_TOKEN_FLOOR,
  OUTPUT_TOKEN_CEIL,
  REASONING_WATCHDOG_MS,
};
