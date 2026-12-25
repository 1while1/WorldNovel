// Agent 模型工厂：复用项目现有多渠道配置（settings 表 / apikey 文件兜底）
// 免费渠道 apiKey 为空时不传，createOpenAICompatible 不会加 Authorization 头。
const db = require('../db');
const llm = require('../llm');
const contextBudget = require('../contextBudget');
const urlGuard = require('../urlGuard');
const { getActiveBudgetContext } = require('../evalCostBudget');
const { loadSDK } = require('./sdk');
const { detectModelCapabilities, applyModelCapabilitiesToBody, ROLE_PROFILES } = require('../runtime/model-options');
const {
  applyThinkingMode,
  thinkingDisabledModel,
  matchesList,
  listFromRaw,
  THINKING_OFF_SETTING,
} = require('../runtime/thinking-mode');

// provider 名即 AI SDK 的 providerOptions 命名空间键（SDK 读 providerOptions[name] 与
// 驼峰 providerOptions[toCamelCase(name)]）；写成别的名字（如 openaiCompatible）会被静默
// 丢弃——渠道字段从未出网（G2 独立审查 P1 实证：构造器测试全绿而出网体无字段）。
const PROVIDER_NAME = 'novel-agent';

function resolveModelNameForRequest(explicitModel, body) {
  if (explicitModel) return String(explicitModel);
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === 'object' && parsed.model) {
        return String(parsed.model);
      }
    } catch { /* 非 JSON 请求体保持原样 */ }
  }
  return '';
}

function rewriteAgentRequestBody(body, { model, role, disableThinking, settings } = {}) {
  if (body === undefined) return undefined;
  const resolvedModel = resolveModelNameForRequest(model, body);
  const caps = detectModelCapabilities(resolvedModel);
  const roleProfile = role && Object.hasOwn(ROLE_PROFILES, role) ? ROLE_PROFILES[role] : null;
  const roleDisablesThinking = Boolean(
    roleProfile
    && roleProfile.preferDisableThinking
    && caps.supportsThinkingToggle
    && disableThinking !== false
  );
  const disabledBySettings = settings && typeof settings === 'object'
    ? matchesList(resolvedModel, listFromRaw(settings[THINKING_OFF_SETTING]))
    : thinkingDisabledModel(resolvedModel);
  const shouldDisableThinking = disableThinking === true
    || roleDisablesThinking
    || (disableThinking !== false && disabledBySettings);
  const needsCapRewrite = caps.omitTemperature || caps.useMaxCompletionTokens;
  if (!shouldDisableThinking && !needsCapRewrite) return body;

  if (typeof body === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return body;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return body;
    if (shouldDisableThinking) {
      applyThinkingMode(parsed, { disableThinking: true });
    }
    const rewritten = needsCapRewrite ? applyModelCapabilitiesToBody(parsed, caps) : parsed;
    return JSON.stringify(rewritten);
  }

  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const out = { ...body };
    if (shouldDisableThinking) {
      applyThinkingMode(out, { disableThinking: true });
    }
    return needsCapRewrite ? applyModelCapabilitiesToBody(out, caps) : out;
  }

  return body;
}

function buildSafeUpstreamStatusError(res, bodyText) {
  const isLimit = llm.isNonRetryableLimitError({ message: String(bodyText || '') });
  const msg = isLimit
    ? `LLM 请求失败 ${res.status}（上游配额或余额不足 / quota exceeded）`
    : `LLM 请求失败 ${res.status}`;
  const err = new Error(msg);
  err.status = res.status;
  if (isLimit) err.__nonRetryableLimit = true;
  const retryAfter = llm.parseRetryAfterHeader(res.headers);
  if (retryAfter != null) err.retryAfter = retryAfter;
  return err;
}

function isWatchdogError(err) {
  return Boolean(err && typeof err === 'object' && (err.__watchdog === true || err.code === 'WATCHDOG_TIMEOUT'));
}

// 包裹流式响应体：每次等待下一块数据超过 stallTimeoutMs（默认 90s）即主动中止底层连接并报错。
function wrapStallGuardedResponse(res, { stallTimeoutMs, attemptAc, externalSignal, onExternalAbort }) {
  const reader = res.body.getReader();
  let stallTimer = null;
  let settled = false;

  const cleanup = () => {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  let streamController = null;
  let pendingAbortError = null;
  const onStreamExternalAbort = () => {
    if (settled) return;
    settled = true;
    cleanup();
    const reason = (externalSignal && externalSignal.reason) || Object.assign(new Error('aborted by caller'), { name: 'AbortError' });
    if (reason && typeof reason === 'object') reason.__userAbort = true;
    try { attemptAc.abort(reason); } catch { /* 已中止 */ }
    try { reader.cancel(reason).catch(() => {}); } catch { /* 流已关闭 */ }
    if (streamController) {
      try { streamController.error(reason); } catch { /* 流已终结 */ }
    } else {
      pendingAbortError = reason;
    }
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onStreamExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onStreamExternalAbort, { once: true });
    }
  }

  const guardedBody = new ReadableStream({
    start(controller) {
      streamController = controller;
      if (pendingAbortError !== null) {
        const err = pendingAbortError;
        pendingAbortError = null;
        try { controller.error(err); } catch { /* 流已终结 */ }
      }
    },
    pull(controller) {
      if (pendingAbortError !== null) {
        const err = pendingAbortError;
        pendingAbortError = null;
        try { controller.error(err); } catch { /* 流已终结 */ }
        return;
      }
      if (settled) return;
      return new Promise((resolve) => {
        stallTimer = setTimeout(() => {
          if (settled) return resolve();
          settled = true;
          cleanup();
          if (externalSignal) externalSignal.removeEventListener('abort', onStreamExternalAbort);
          const stallErr = new Error(`stream stalled: ${stallTimeoutMs}ms 内无数据`);
          stallErr.code = 'STREAM_STALL_TIMEOUT';
          stallErr.__stallTimeout = true;
          try { attemptAc.abort(stallErr); } catch { /* 已中止 */ }
          try { reader.cancel(stallErr).catch(() => {}); } catch { /* 流已关闭 */ }
          try { controller.error(stallErr); } catch { /* 流已终结 */ }
          resolve();
        }, stallTimeoutMs);

        reader.read().then(
          ({ done, value }) => {
            if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
            if (settled) return resolve();
            if (done) {
              settled = true;
              cleanup();
              if (externalSignal) externalSignal.removeEventListener('abort', onStreamExternalAbort);
              try { controller.close(); } catch { /* 流已终结 */ }
              return resolve();
            }
            try { controller.enqueue(value); } catch { /* 流已终结 */ }
            resolve();
          },
          (err) => {
            if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
            if (settled) return resolve();
            settled = true;
            cleanup();
            if (externalSignal) externalSignal.removeEventListener('abort', onStreamExternalAbort);
            try { controller.error(err); } catch { /* 流已终结 */ }
            resolve();
          },
        );
      });
    },
    cancel(reason) {
      if (settled) return;
      settled = true;
      cleanup();
      if (externalSignal) externalSignal.removeEventListener('abort', onStreamExternalAbort);
      try { attemptAc.abort(reason); } catch { /* 已中止 */ }
      try { return reader.cancel(reason).catch(() => {}); } catch { /* 流已关闭 */ }
    },
  });

  // 兼容标准 Response / Headers 以及单测中的轻量响应对象（如自定义 { get() } headers）
  const hasCustomHeadersObject = res.headers
    && !(res.headers instanceof Headers)
    && typeof res.headers.get === 'function';
  if (hasCustomHeadersObject) {
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText || '',
      headers: res.headers,
      url: res.url || '',
      body: guardedBody,
    };
  }
  return new Response(guardedBody, {
    status: res.status || 200,
    statusText: res.statusText || '',
    headers: res.headers,
  });
}

// Agent 共享传输守护 fetch：
//   1. 按模型能力改写即将出网的 JSON 请求体（非推理模型逐字节不变）；
//   2. 复用 server/llm.js 的 withRetry / isRetryableError / isNonRetryableLimitError /
//      parseRetryAfterHeader / RETRY_MAX_ATTEMPTS / RETRY_AFTER_CEILING_MS；
//   3. 首字节超时 STREAM_FIRST_BYTE_TIMEOUT_MS（360s），拿到响应头即清除；
//   4. 流式响应体包裹 STREAM_STALL_TIMEOUT_MS（90s）静默看门狗；
//   5. 始终经 urlGuard.guardedFetch 保留 SSRF 与重定向防护。
function createAgentFetch({
  model,
  role,
  disableThinking,
  settings,
  firstByteTimeoutMs = llm.STREAM_FIRST_BYTE_TIMEOUT_MS,
  stallTimeoutMs = llm.STREAM_STALL_TIMEOUT_MS,
  maxAttempts = llm.RETRY_MAX_ATTEMPTS,
  baseDelay,
  maxDelay,
  sleep,
  fetchImpl,
  onRetry,
} = {}) {
  const baseFetch = fetchImpl || ((url, init) => urlGuard.guardedFetch(url, init, { label: 'base_url' }));
  const retries = Math.max(0, Number(maxAttempts) - 1);

  return async function agentFetch(url, init = {}) {
    const externalSignal = init && init.signal ? init.signal : undefined;
    const rewrittenBody = init && init.body !== undefined
      ? rewriteAgentRequestBody(init.body, { model, role, disableThinking, settings })
      : undefined;
    const baseInit = init ? { ...init } : {};
    if (rewrittenBody !== undefined) baseInit.body = rewrittenBody;

    const retryOpts = {
      retries,
      signal: externalSignal,
      ...(baseDelay !== undefined ? { baseDelay } : {}),
      ...(maxDelay !== undefined ? { maxDelay } : {}),
      ...(sleep ? { sleep } : {}),
      ...(onRetry ? { onRetry } : {}),
    };

    return llm.withRetry(async () => {
      if (externalSignal && externalSignal.aborted) {
        const abortReason = externalSignal.reason || Object.assign(new Error('aborted by caller'), { name: 'AbortError' });
        if (abortReason && typeof abortReason === 'object') abortReason.__userAbort = true;
        throw abortReason;
      }

      const budgetCtx = getActiveBudgetContext();
      const budgetController = budgetCtx && !budgetCtx.skipFetchReservation ? budgetCtx.controller : null;
      let budgetReservation = null;
      if (budgetController) {
        let reqModel = model || '';
        let estPromptTokens = 0;
        let estMaxOutput = 4000;
        if (typeof rewrittenBody === 'string') {
          try {
            const parsed = JSON.parse(rewrittenBody);
            if (parsed && typeof parsed === 'object') {
              if (parsed.model) reqModel = String(parsed.model);
              if (Array.isArray(parsed.messages)) {
                estPromptTokens = contextBudget.estimateMessagesTokens(parsed.messages);
              }
              const parsedOut = Number(parsed.max_tokens ?? parsed.max_completion_tokens ?? 0);
              if (Number.isFinite(parsedOut) && parsedOut > 0) estMaxOutput = parsedOut;
            }
          } catch { /* non-JSON body */ }
        }
        budgetReservation = budgetController.reserve({
          model: reqModel,
          promptTokens: estPromptTokens,
          maxOutputTokens: estMaxOutput,
          scope: 'agentFetch',
        });
        if (budgetCtx) {
          budgetCtx.lastReservation = budgetReservation;
        }
      }

      const attemptAc = new AbortController();
      let timedOut = false;
      const firstByteTimer = firstByteTimeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            const e = new Error(`request timeout (${firstByteTimeoutMs}ms)`);
            e.__timeout = true;
            attemptAc.abort(e);
          }, firstByteTimeoutMs)
        : null;

      const onExternalAbort = () => attemptAc.abort(externalSignal && externalSignal.reason);
      if (externalSignal) externalSignal.addEventListener('abort', onExternalAbort, { once: true });

      try {
        const res = await baseFetch(url, { ...baseInit, signal: attemptAc.signal });
        if (firstByteTimer) clearTimeout(firstByteTimer);
        if (!res.ok) {
          if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
          if (budgetController && budgetReservation) budgetController.release(budgetReservation);
          const bodyText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
          throw buildSafeUpstreamStatusError(res, bodyText);
        }
        if (res.body && typeof res.body.getReader === 'function' && stallTimeoutMs > 0) {
          return wrapStallGuardedResponse(res, {
            stallTimeoutMs,
            attemptAc,
            externalSignal,
            onExternalAbort,
          });
        }
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        return res;
      } catch (err) {
        if (budgetController && budgetReservation) budgetController.release(budgetReservation);
        if (firstByteTimer) clearTimeout(firstByteTimer);
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        if (timedOut && err && typeof err === 'object') {
          err.__timeout = true;
        } else if ((externalSignal && externalSignal.aborted) || isWatchdogError(err)) {
          if (err && typeof err === 'object') err.__userAbort = true;
        }
        throw err;
      }
    }, retryOpts);
  };
}

function normalizeRoleKey(role) {
  if (typeof role !== 'string') return '';
  return role.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function readRoleSetting(roleKey) {
  if (!roleKey) return null;
  try {
    const mapRow = db.get('SELECT value FROM settings WHERE key = ?', ['role_models']);
    if (mapRow && typeof mapRow.value === 'string' && mapRow.value.trim()) {
      try {
        const parsed = JSON.parse(mapRow.value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const entry = parsed[roleKey];
          if (typeof entry === 'string' && entry.trim()) return { model: entry.trim() };
          if (entry && typeof entry === 'object') return entry;
        }
      } catch { /* 非法 JSON 忽略，回退单项键或默认配置 */ }
    }
    const singleRow = db.get('SELECT value FROM settings WHERE key = ?', [`role_model_${roleKey}`]);
    if (singleRow && typeof singleRow.value === 'string' && singleRow.value.trim()) {
      return { model: singleRow.value.trim() };
    }
  } catch { /* db 未初始化或只读测试场景：回退默认配置 */ }
  return null;
}

function normalizeOverride(override) {
  if (!override) return null;
  if (typeof override === 'string') {
    const trimmed = override.trim();
    return trimmed ? { model: trimmed } : null;
  }
  if (typeof override === 'object') {
    const model = typeof override.model === 'string' ? override.model.trim() : '';
    const baseUrl = typeof (override.baseUrl ?? override.base_url) === 'string'
      ? String(override.baseUrl ?? override.base_url).trim().replace(/\/+$/, '')
      : '';
    const hasApiKey = Object.hasOwn(override, 'apiKey') || Object.hasOwn(override, 'api_key');
    const apiKey = hasApiKey ? String(override.apiKey ?? override.api_key ?? '') : undefined;
    return {
      ...(model ? { model } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(hasApiKey ? { apiKey } : {}),
    };
  }
  return null;
}

function resolveModelConfig(options = {}) {
  const base = llm.llmConfig();
  const roleKey = normalizeRoleKey(options.role);
  const roleCfg = normalizeOverride(readRoleSetting(roleKey));
  const explicitCfg = normalizeOverride(
    options.modelOverride !== undefined
      ? options.modelOverride
      : (typeof options.model === 'string' || (options.model && typeof options.model === 'object') ? options.model : null)
  );
  const merged = {
    baseUrl: base.baseUrl,
    apiKey: base.apiKey,
    model: base.model,
    role: roleKey || null,
  };
  for (const layer of [roleCfg, explicitCfg]) {
    if (!layer) continue;
    if (layer.baseUrl) {
      if (urlGuard.hasBaseUrlOriginChanged(merged.baseUrl, layer.baseUrl) && layer.apiKey === undefined) {
        merged.apiKey = '';
      }
      merged.baseUrl = layer.baseUrl;
    }
    if (layer.apiKey !== undefined) merged.apiKey = layer.apiKey;
    if (layer.model) merged.model = layer.model;
  }
  if (typeof options.baseUrlOverride === 'string' && options.baseUrlOverride.trim()) {
    const nextBaseUrl = options.baseUrlOverride.trim().replace(/\/+$/, '');
    if (urlGuard.hasBaseUrlOriginChanged(merged.baseUrl, nextBaseUrl) && options.apiKeyOverride === undefined) {
      merged.apiKey = '';
    }
    merged.baseUrl = nextBaseUrl;
  }
  if (options.apiKeyOverride !== undefined) {
    merged.apiKey = String(options.apiKeyOverride || '');
  }
  return merged;
}

async function getModel(options = {}) {
  const { baseUrl, apiKey, model, role } = resolveModelConfig(options);
  urlGuard.assertPublicBaseUrl(baseUrl, { label: 'base_url' });
  const { createOpenAICompatible } = await loadSDK();
  const provider = createOpenAICompatible({
    name: PROVIDER_NAME,
    baseURL: baseUrl,
    apiKey: apiKey || undefined,
    includeUsage: true,
    fetch: createAgentFetch({ ...options, model }),
  });
  return { model: provider(model), modelName: model, baseUrl, role };
}

module.exports = { getModel, resolveModelConfig, createAgentFetch, wrapStallGuardedResponse, PROVIDER_NAME };
