// Shared budgeted AI SDK runner for simulation helpers (proseRenderer, proseFactVerifier, storylinePlanner).
// Enforces buildModelOptions, providerOptions[PROVIDER_NAME], maxRetries: 0, abortSignal forwarding,
// finishReason / truncation inspection, and mandatory llmCallLog.record on both success and failure.
const llm = require('../llm');
const llmCallLog = require('../llmCallLog');
const contextBudget = require('../contextBudget');
const modelInfo = require('../modelInfo');
const {
  getActiveBudgetController,
  runWithBudgetContext,
  isBudgetOrPricingError,
} = require('../evalCostBudget');
const { getModel, PROVIDER_NAME } = require('../agent/model');
const { loadSDK } = require('../agent/sdk');
const { buildModelOptions } = require('../runtime/model-options');

function toNonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function extractAiUsage(usage) {
  const u = usage && typeof usage === 'object' ? usage : {};
  const inDetails = u.inputTokenDetails && typeof u.inputTokenDetails === 'object' ? u.inputTokenDetails : {};
  const outDetails = u.outputTokenDetails && typeof u.outputTokenDetails === 'object' ? u.outputTokenDetails : {};
  const compDetails = u.completion_tokens_details && typeof u.completion_tokens_details === 'object'
    ? u.completion_tokens_details
    : {};
  return {
    promptTokens: toNonNegInt(u.inputTokens ?? u.promptTokens ?? u.prompt_tokens),
    completionTokens: toNonNegInt(u.outputTokens ?? u.completionTokens ?? u.completion_tokens),
    cacheHitTokens: toNonNegInt(inDetails.cacheReadTokens ?? u.cachedInputTokens ?? u.prompt_cache_hit_tokens),
    cacheMissTokens: toNonNegInt(inDetails.noCacheTokens ?? u.prompt_cache_miss_tokens),
    reasoningTokens: toNonNegInt(
      outDetails.reasoningTokens ?? compDetails.reasoning_tokens ?? u.reasoningTokens ?? u.reasoning_tokens
    ),
  };
}

function resolveSafeContextWindow(modelName) {
  try {
    const win = llm.resolveContextWindow(modelName);
    if (Number.isFinite(win) && win > 0) return Math.floor(win);
  } catch (_) {
    // Fallback when DB is not initialized in isolated unit tests
  }
  return llm.DEFAULT_CONTEXT_WINDOW || 32000;
}

function resolveInputTokenBudget(modelName, outputReserve = 4096, opts = {}) {
  const {
    systemTokens = 0,
    fraction = 0.72,
    minTokens = 1024,
    maxTokens = null,
    safetyBuffer = 512,
  } = opts || {};
  const contextWindow = resolveSafeContextWindow(modelName);
  const reserve = Math.max(0, Math.floor(Number(outputReserve) || 0));
  const sys = Math.max(0, Math.floor(Number(systemTokens) || 0));
  const available = Math.max(minTokens, contextWindow - reserve - sys - safetyBuffer);
  const scaled = Math.max(minTokens, Math.floor(available * fraction));
  if (Number(maxTokens) > 0) {
    return Math.max(minTokens, Math.min(scaled, Math.floor(Number(maxTokens))));
  }
  return scaled;
}

function resolveErrorCode(err) {
  if (!err || typeof err !== 'object') return '';
  if (typeof err.code === 'string' && err.code) return err.code;
  if (typeof err.name === 'string' && err.name && err.name !== 'Error') return err.name;
  return '';
}

async function runBudgetedGenerateText(opts = {}) {
  const {
    role = null,
    modelRole = null,
    modelOverride,
    operation = 'chat',
    maxTokens = null,
    minOutputTokens = null,
    disableThinking,
    system,
    prompt,
    messages,
    temperature,
    abortSignal,
    signal,
    bookId = null,
    conversationId = null,
    simulationId = null,
    scope = 'simulation:ai',
    getModelImpl = getModel,
    generateTextImpl = null,
  } = opts;

  const effectiveSignal = abortSignal || signal || undefined;
  const resolvedRoleForModel = modelRole || role || undefined;
  const [{ model, modelName, baseUrl }, sdk] = await Promise.all([
    getModelImpl({ role: resolvedRoleForModel, modelOverride, disableThinking }),
    generateTextImpl ? Promise.resolve({ generateText: generateTextImpl }) : loadSDK(),
  ]);

  const modelOptions = buildModelOptions({
    model: modelName,
    operation,
    role,
    maxTokens,
    signal: effectiveSignal,
    disableThinking,
  });

  let maxOutputTokens = modelOptions.maxOutputTokens;
  if (Number(minOutputTokens) > 0) {
    maxOutputTokens = Math.max(Math.floor(Number(minOutputTokens)), maxOutputTokens || 0);
    let cachedCap = null;
    try {
      cachedCap = modelInfo.getCachedMaxOutputTokens(modelName);
    } catch (_) {
      cachedCap = null;
    }
    if (cachedCap && maxOutputTokens > cachedCap) {
      maxOutputTokens = cachedCap;
    }
  }

  const generateOpts = {
    model,
    maxOutputTokens,
    maxRetries: 0,
  };
  if (system !== undefined && system !== null && system !== '') {
    generateOpts.system = system;
  }
  if (Array.isArray(messages)) {
    generateOpts.messages = messages;
  } else {
    generateOpts.prompt = String(prompt == null ? '' : prompt);
  }
  if (effectiveSignal) {
    generateOpts.abortSignal = effectiveSignal;
  }
  if (temperature !== undefined && temperature !== null && !modelOptions.omitTemperature) {
    generateOpts.temperature = temperature;
  }
  if (modelOptions.requestOverrides && Object.keys(modelOptions.requestOverrides).length > 0) {
    generateOpts.providerOptions = {
      [PROVIDER_NAME]: { ...modelOptions.requestOverrides },
    };
  }

  const startedAt = Date.now();
  const budgetController = getActiveBudgetController();
  let budgetReservation = null;
  let settledCostUsd = 0;
  try {
    if (budgetController) {
      const promptEst = Array.isArray(messages)
        ? contextBudget.estimateMessagesTokens(messages)
        : contextBudget.estimateTokens(String(prompt == null ? '' : prompt));
      const systemEst = system ? contextBudget.estimateTokens(String(system)) : 0;
      budgetReservation = budgetController.reserve({
        model: modelName,
        promptTokens: promptEst + systemEst,
        maxOutputTokens,
        scope,
      });
    }
    const result = budgetController
      ? await runWithBudgetContext(budgetController, () => sdk.generateText(generateOpts), { skipFetchReservation: true })
      : await sdk.generateText(generateOpts);
    const durationMs = Date.now() - startedAt;
    const text = String(result?.text || '');
    const finishReason = llmCallLog.sanitizeFinishReason(
      result?.finishReason ?? result?.finish_reason ?? ''
    );
    const truncated = finishReason === 'length';
    const usage = extractAiUsage(result?.usage || result?.totalUsage);
    const reasoningTokens = usage.reasoningTokens;
    if (budgetController && budgetReservation) {
      settledCostUsd = budgetController.settle(budgetReservation, usage);
    }

    llmCallLog.record({
      bookId,
      conversationId,
      simulationId,
      scope,
      model: modelName,
      baseUrl: baseUrl || '',
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      cacheHitTokens: usage.cacheHitTokens,
      cacheMissTokens: usage.cacheMissTokens,
      reasoningTokens,
      costUsd: settledCostUsd,
      outputReserve: maxOutputTokens,
      finishReason,
      truncated,
      status: 'ok',
      durationMs,
    });

    return {
      text,
      finishReason,
      truncated,
      usage,
      reasoningTokens,
      costUsd: settledCostUsd,
      modelName,
      baseUrl: baseUrl || '',
      maxOutputTokens,
      providerOptions: generateOpts.providerOptions || null,
    };
  } catch (err) {
    if (budgetController && budgetReservation) {
      budgetController.release(budgetReservation);
    }
    if (isBudgetOrPricingError(err)) {
      throw err;
    }
    const durationMs = Date.now() - startedAt;
    const errFinishReason = llmCallLog.sanitizeFinishReason(
      (err && (err.finishReason || (err.evidence && err.evidence.finishReason))) || ''
    );
    const errUsage = extractAiUsage(err && (err.usage || err.evidence));
    const truncated = errFinishReason === 'length' || err?.code === 'LLM_TRUNCATED_OUTPUT';

    llmCallLog.record({
      bookId,
      conversationId,
      simulationId,
      scope,
      model: modelName,
      baseUrl: baseUrl || '',
      promptTokens: errUsage.promptTokens,
      completionTokens: errUsage.completionTokens,
      cacheHitTokens: errUsage.cacheHitTokens,
      cacheMissTokens: errUsage.cacheMissTokens,
      reasoningTokens: errUsage.reasoningTokens,
      outputReserve: maxOutputTokens,
      finishReason: errFinishReason,
      truncated,
      status: 'error',
      error: String((err && err.message) || err).slice(0, 300),
      errorCode: resolveErrorCode(err),
      durationMs,
    });
    throw err;
  }
}

module.exports = {
  runBudgetedGenerateText,
  extractAiUsage,
  resolveSafeContextWindow,
  resolveInputTokenBudget,
  PROVIDER_NAME,
};
