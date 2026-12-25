// Shared evaluation cost budget controller & strict model pricing resolver (Issue #113).
// Provides AsyncLocalStorage-scoped pre-call reservation and post-call settlement
// across server/llm.js, server/agent/model.js, server/agent/agent.js,
// server/simulation/budgetedAiRunner.js, server/simulation/orchestrator.js,
// test/eval/run-eval.js, and tools/run-world-model-acceptance.js.
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs');

// Built-in USD pricing table per 1M tokens (strict: no silent 'default' fallback).
const DEFAULT_MODEL_PRICING = Object.freeze({
  'gpt-4o': { inputPer1M: 2.5, outputPer1M: 10.0, cacheHitPer1M: 1.25, reasoningPer1M: 10.0 },
  'gpt-4o-mini': { inputPer1M: 0.15, outputPer1M: 0.6, cacheHitPer1M: 0.075, reasoningPer1M: 0.6 },
  'gpt-4.1': { inputPer1M: 2.0, outputPer1M: 8.0, cacheHitPer1M: 0.5, reasoningPer1M: 8.0 },
  'gpt-4.1-mini': { inputPer1M: 0.4, outputPer1M: 1.6, cacheHitPer1M: 0.1, reasoningPer1M: 1.6 },
  'deepseek-chat': { inputPer1M: 0.27, outputPer1M: 1.1, cacheHitPer1M: 0.07, reasoningPer1M: 1.1 },
  'deepseek-reasoner': { inputPer1M: 0.55, outputPer1M: 2.19, cacheHitPer1M: 0.14, reasoningPer1M: 2.19 },
  'claude-3-5-sonnet': { inputPer1M: 3.0, outputPer1M: 15.0, cacheHitPer1M: 0.3, reasoningPer1M: 15.0 },
});

// Used ONLY in non-strict offline mock mode when no budget cap or live mode is active.
const NON_STRICT_FALLBACK_PRICING = Object.freeze({
  inputPer1M: 0.5,
  outputPer1M: 1.5,
  cacheHitPer1M: 0.125,
  reasoningPer1M: 1.5,
});

class EvalBudgetExceededError extends Error {
  constructor(message, details = {}) {
    super(message || 'Evaluation cost budget exceeded');
    this.name = 'EvalBudgetExceededError';
    this.code = 'EVAL_BUDGET_EXCEEDED';
    this.__nonRetryableLimit = true;
    this.__evalBudgetExceeded = true;
    this.details = details;
  }
}

class UnknownModelPricingError extends Error {
  constructor(modelName, details = {}) {
    const label = String(modelName || '').trim() || '(empty)';
    super(`Unknown or incomplete model pricing for "${label}". Supply explicit numeric inputPer1M and outputPer1M rates via --pricing-file.`);
    this.name = 'UnknownModelPricingError';
    this.code = 'UNKNOWN_MODEL_PRICING';
    this.__nonRetryableLimit = true;
    this.__unknownModelPricing = true;
    this.model = label;
    this.details = { model: label, ...details };
  }
}

function isBudgetOrPricingError(err) {
  if (!err || typeof err !== 'object') return false;
  return Boolean(
    err instanceof EvalBudgetExceededError
    || err instanceof UnknownModelPricingError
    || err.__evalBudgetExceeded
    || err.__unknownModelPricing
    || err.code === 'EVAL_BUDGET_EXCEEDED'
    || err.code === 'UNKNOWN_MODEL_PRICING'
    || err.name === 'EvalBudgetExceededError'
    || err.name === 'UnknownModelPricingError'
  );
}

function isValidRate(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizePricingEntry(entry, modelName) {
  if (!entry || typeof entry !== 'object') return null;
  if (!isValidRate(entry.inputPer1M) || !isValidRate(entry.outputPer1M)) {
    return null;
  }
  const cacheHitPer1M = entry.cacheHitPer1M === undefined
    ? entry.inputPer1M
    : (isValidRate(entry.cacheHitPer1M) ? entry.cacheHitPer1M : null);
  const reasoningPer1M = entry.reasoningPer1M === undefined
    ? entry.outputPer1M
    : (isValidRate(entry.reasoningPer1M) ? entry.reasoningPer1M : null);
  if (cacheHitPer1M === null || reasoningPer1M === null) {
    return null;
  }
  return {
    model: modelName || null,
    inputPer1M: entry.inputPer1M,
    outputPer1M: entry.outputPer1M,
    cacheHitPer1M,
    reasoningPer1M,
  };
}

function loadPricingTable(pricingFile = null, options = {}) {
  const includeDefault = Boolean(options.includeDefault);
  const table = {};
  for (const [k, v] of Object.entries(DEFAULT_MODEL_PRICING)) {
    table[k] = { ...v };
  }
  if (includeDefault) {
    table.default = { ...NON_STRICT_FALLBACK_PRICING };
  }
  if (pricingFile) {
    if (!fs.existsSync(pricingFile)) {
      throw new Error(`Pricing file not found: ${pricingFile}`);
    }
    const custom = JSON.parse(fs.readFileSync(pricingFile, 'utf8'));
    if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
      for (const [k, v] of Object.entries(custom)) {
        if (!includeDefault && String(k).trim().toLowerCase() === 'default') {
          continue;
        }
        table[k] = v;
      }
    }
  }
  return table;
}

function resolveModelPricing(modelName, pricingTable = DEFAULT_MODEL_PRICING, options = {}) {
  const strict = options.strict !== false;
  const rawName = String(modelName || '').trim();
  const key = rawName.toLowerCase();
  const table = pricingTable && typeof pricingTable === 'object' ? pricingTable : {};

  let matchedKey = null;
  let matchedEntry = null;

  if (key) {
    // 1. Exact case-insensitive match (never match 'default' in strict mode)
    for (const [k, v] of Object.entries(table)) {
      const kLower = String(k).trim().toLowerCase();
      if (kLower === 'default') continue;
      if (kLower === key) {
        matchedKey = k;
        matchedEntry = v;
        break;
      }
    }
    // 2. Longest substring match (e.g. 'gpt-4o-2024-08-06' matches 'gpt-4o', 'gpt-4o-mini-2024' matches 'gpt-4o-mini')
    if (!matchedEntry) {
      let bestLen = -1;
      for (const [k, v] of Object.entries(table)) {
        const kLower = String(k).trim().toLowerCase();
        if (!kLower || kLower === 'default') continue;
        if (key.includes(kLower) && kLower.length > bestLen) {
          bestLen = kLower.length;
          matchedKey = k;
          matchedEntry = v;
        }
      }
    }
  }

  if (matchedEntry) {
    const normalized = normalizePricingEntry(matchedEntry, matchedKey);
    if (normalized) return normalized;
    if (strict) {
      throw new UnknownModelPricingError(rawName, {
        reason: 'incomplete_or_invalid_rates',
        matchedKey,
      });
    }
  }

  if (strict) {
    throw new UnknownModelPricingError(rawName, {
      reason: key ? 'model_not_found' : 'empty_model_name',
      availableModels: Object.keys(table).filter(k => k.toLowerCase() !== 'default'),
    });
  }

  const fallback = normalizePricingEntry(table.default, 'default') || { ...NON_STRICT_FALLBACK_PRICING, model: 'default' };
  return fallback;
}

function calculateUsageCostUsd(usage = {}, pricing = null) {
  if (!pricing || typeof pricing !== 'object') return 0;
  const u = usage && typeof usage === 'object' ? usage : {};
  const promptTokens = Math.max(0, Number(u.promptTokens ?? u.prompt_tokens ?? u.inputTokens ?? 0) || 0);
  const completionTokens = Math.max(0, Number(u.completionTokens ?? u.completion_tokens ?? u.outputTokens ?? 0) || 0);
  const cacheHitTokens = Math.max(
    0,
    Number(
      u.cacheHitTokens
      ?? u.cache_hit_tokens
      ?? u.prompt_cache_hit_tokens
      ?? u.cachedInputTokens
      ?? u.inputTokenDetails?.cacheReadTokens
      ?? 0
    ) || 0
  );
  const reasoningTokens = Math.max(
    0,
    Number(
      u.reasoningTokens
      ?? u.reasoning_tokens
      ?? u.outputTokenDetails?.reasoningTokens
      ?? u.completion_tokens_details?.reasoning_tokens
      ?? 0
    ) || 0
  );
  const billableInput = Math.max(0, promptTokens - cacheHitTokens);
  const cost =
    (billableInput / 1_000_000) * Number(pricing.inputPer1M || 0) +
    (cacheHitTokens / 1_000_000) * Number(pricing.cacheHitPer1M ?? pricing.inputPer1M ?? 0) +
    (completionTokens / 1_000_000) * Number(pricing.outputPer1M || 0) +
    (reasoningTokens / 1_000_000) * Number(pricing.reasoningPer1M ?? pricing.outputPer1M ?? 0);
  return Number(Math.max(0, cost).toFixed(8));
}

function estimateUpperBoundCostUsd({
  model,
  promptTokens = 0,
  maxOutputTokens = 0,
  pricingTable = DEFAULT_MODEL_PRICING,
  strict = true,
} = {}) {
  const pricing = resolveModelPricing(model, pricingTable, { strict });
  const pTok = Math.max(0, Number(promptTokens) || 0);
  const outTok = Math.max(0, Number(maxOutputTokens) || 0);
  const outRate = Math.max(Number(pricing.outputPer1M || 0), Number(pricing.reasoningPer1M ?? pricing.outputPer1M ?? 0));
  const estimatedCostUsd = Number(
    ((pTok / 1_000_000) * Number(pricing.inputPer1M || 0) + (outTok / 1_000_000) * outRate).toFixed(8)
  );
  return { estimatedCostUsd, pricing };
}

function roundUsd(val) {
  return Number((Number(val) || 0).toFixed(6));
}

class CostBudgetController {
  constructor({
    maxCostUsd = null,
    pricingTable = null,
    strictPricing = true,
  } = {}) {
    this.maxCostUsd = typeof maxCostUsd === 'number' && Number.isFinite(maxCostUsd)
      ? Math.max(0, maxCostUsd)
      : null;
    this.strictPricing = Boolean(strictPricing);
    this.pricingTable = pricingTable || loadPricingTable(null, { includeDefault: !this.strictPricing });
    this.spentCostUsd = 0;
    this.callCount = 0;
    this.promptTokens = 0;
    this.completionTokens = 0;
    this.cacheHitTokens = 0;
    this.reasoningTokens = 0;
    this.budgetExceeded = false;
    this.stopReason = null;
    this._nextReservationId = 1;
    this._reservations = new Map();
    this._buckets = new Map();
  }

  _getOrCreateBucket(name) {
    const key = String(name || 'default');
    if (!this._buckets.has(key)) {
      this._buckets.set(key, {
        callCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        cacheHitTokens: 0,
        reasoningTokens: 0,
        totalCostUsd: 0,
      });
    }
    return this._buckets.get(key);
  }

  get reservedCostUsd() {
    let sum = 0;
    for (const r of this._reservations.values()) {
      sum += r.estimatedCostUsd;
    }
    return Number(sum.toFixed(8));
  }

  get remainingCostUsd() {
    if (this.maxCostUsd === null) return null;
    return Math.max(0, Number((this.maxCostUsd - this.spentCostUsd - this.reservedCostUsd).toFixed(8)));
  }

  reserve({ model, promptTokens = 0, maxOutputTokens = 0, scope = 'llm', bucket = null } = {}) {
    const { estimatedCostUsd, pricing } = estimateUpperBoundCostUsd({
      model,
      promptTokens,
      maxOutputTokens,
      pricingTable: this.pricingTable,
      strict: this.strictPricing,
    });

    if (this.maxCostUsd !== null) {
      const committed = this.spentCostUsd + this.reservedCostUsd;
      const exceeds = this.maxCostUsd <= 0 || (committed + estimatedCostUsd > this.maxCostUsd + 1e-12);
      if (exceeds) {
        this.budgetExceeded = true;
        this.stopReason = 'budget_exhausted';
        throw new EvalBudgetExceededError(
          `Evaluation cost budget exceeded before dispatch (${scope}, model=${model || 'unknown'}): `
          + `requested=$${estimatedCostUsd.toFixed(6)}, committed=$${committed.toFixed(6)}, cap=$${this.maxCostUsd.toFixed(6)}`,
          {
            model: model || '',
            scope,
            maxCostUsd: this.maxCostUsd,
            spentCostUsd: roundUsd(this.spentCostUsd),
            reservedCostUsd: roundUsd(this.reservedCostUsd),
            requestedCostUsd: roundUsd(estimatedCostUsd),
            remainingCostUsd: roundUsd(this.remainingCostUsd),
          }
        );
      }
    }

    const reservationId = `res_${this._nextReservationId++}`;
    const ctx = budgetStorage.getStore();
    const resolvedBucket = bucket || (ctx && ctx.bucket) || 'default';
    const reservation = {
      id: reservationId,
      model: String(model || ''),
      scope,
      bucket: resolvedBucket,
      estimatedCostUsd,
      pricing,
      settled: false,
      released: false,
    };
    this._reservations.set(reservationId, reservation);
    return reservation;
  }

  release(reservation) {
    if (!reservation || reservation.released) return false;
    reservation.released = true;
    return this._reservations.delete(reservation.id);
  }

  settle(reservation, usage = {}, options = {}) {
    const u = usage && typeof usage === 'object' ? usage : {};
    const pTok = Math.max(0, Number(u.promptTokens ?? u.prompt_tokens ?? u.inputTokens ?? 0) || 0);
    const cTok = Math.max(0, Number(u.completionTokens ?? u.completion_tokens ?? u.outputTokens ?? 0) || 0);
    const chTok = Math.max(
      0,
      Number(
        u.cacheHitTokens
        ?? u.cache_hit_tokens
        ?? u.prompt_cache_hit_tokens
        ?? u.cachedInputTokens
        ?? u.inputTokenDetails?.cacheReadTokens
        ?? 0
      ) || 0
    );
    const rTok = Math.max(
      0,
      Number(
        u.reasoningTokens
        ?? u.reasoning_tokens
        ?? u.outputTokenDetails?.reasoningTokens
        ?? u.completion_tokens_details?.reasoning_tokens
        ?? 0
      ) || 0
    );

    if (reservation) {
      if (reservation.settled) return reservation.actualCostUsd || 0;
      reservation.settled = true;
      this.release(reservation);
    }

    let actualCostUsd = 0;
    const pricing = reservation?.pricing
      || (options.model ? resolveModelPricing(options.model, this.pricingTable, { strict: this.strictPricing }) : null);
    if (pTok > 0 || cTok > 0 || chTok > 0 || rTok > 0) {
      actualCostUsd = pricing ? calculateUsageCostUsd(u, pricing) : 0;
    } else if (typeof options.recordedCostUsd === 'number' && Number.isFinite(options.recordedCostUsd) && options.recordedCostUsd > 0) {
      actualCostUsd = options.recordedCostUsd;
    }

    this.spentCostUsd = Number((this.spentCostUsd + actualCostUsd).toFixed(8));
    this.callCount += 1;
    this.promptTokens += pTok;
    this.completionTokens += cTok;
    this.cacheHitTokens += chTok;
    this.reasoningTokens += rTok;

    const ctx = budgetStorage.getStore();
    const bucketName = options.bucket || reservation?.bucket || (ctx && ctx.bucket) || 'default';
    const b = this._getOrCreateBucket(bucketName);
    b.callCount += 1;
    b.promptTokens += pTok;
    b.completionTokens += cTok;
    b.cacheHitTokens += chTok;
    b.reasoningTokens += rTok;
    b.totalCostUsd = Number((b.totalCostUsd + actualCostUsd).toFixed(8));

    if (reservation) {
      reservation.actualCostUsd = actualCostUsd;
    }
    return roundUsd(actualCostUsd);
  }

  getBucketSummary(name) {
    const b = this._buckets.get(String(name || 'default'));
    if (!b) {
      return {
        callCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalCostUsd: 0,
      };
    }
    return {
      callCount: b.callCount,
      promptTokens: b.promptTokens,
      completionTokens: b.completionTokens,
      totalCostUsd: roundUsd(b.totalCostUsd),
    };
  }

  snapshot() {
    const buckets = {};
    for (const [k, v] of this._buckets.entries()) {
      buckets[k] = {
        callCount: v.callCount,
        promptTokens: v.promptTokens,
        completionTokens: v.completionTokens,
        totalCostUsd: roundUsd(v.totalCostUsd),
      };
    }
    return {
      maxCostUsd: this.maxCostUsd,
      spentCostUsd: roundUsd(this.spentCostUsd),
      reservedCostUsd: roundUsd(this.reservedCostUsd),
      remainingCostUsd: this.remainingCostUsd !== null ? roundUsd(this.remainingCostUsd) : null,
      callCount: this.callCount,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      budgetExceeded: this.budgetExceeded,
      stopReason: this.stopReason,
      buckets,
    };
  }
}

const budgetStorage = new AsyncLocalStorage();

function runWithBudgetContext(controller, fn, options = {}) {
  const prev = budgetStorage.getStore() || {};
  const next = {
    controller: controller !== undefined ? controller : prev.controller || null,
    bucket: options.bucket !== undefined ? options.bucket : (prev.bucket || 'default'),
    skipFetchReservation: options.skipFetchReservation !== undefined
      ? Boolean(options.skipFetchReservation)
      : Boolean(prev.skipFetchReservation),
    lastReservation: options.resetLastReservation ? null : (prev.lastReservation || null),
  };
  return budgetStorage.run(next, fn);
}

function getActiveBudgetContext() {
  return budgetStorage.getStore() || null;
}

function getActiveBudgetController() {
  const store = budgetStorage.getStore();
  return store && store.controller ? store.controller : null;
}

module.exports = {
  DEFAULT_MODEL_PRICING,
  NON_STRICT_FALLBACK_PRICING,
  EvalBudgetExceededError,
  UnknownModelPricingError,
  isBudgetOrPricingError,
  loadPricingTable,
  resolveModelPricing,
  calculateUsageCostUsd,
  estimateUpperBoundCostUsd,
  CostBudgetController,
  runWithBudgetContext,
  getActiveBudgetContext,
  getActiveBudgetController,
};
