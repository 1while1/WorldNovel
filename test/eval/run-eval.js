#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { percentile } = require('./eval-graphrag-latency');
const { DEFAULT_TIERS, parseTiersArg } = require('./eval-budget-telemetry');
const {
  DEFAULT_MODEL_PRICING,
  CostBudgetController,
  EvalBudgetExceededError,
  UnknownModelPricingError,
  loadPricingTable: loadSharedPricingTable,
  resolveModelPricing: resolveSharedModelPricing,
  calculateUsageCostUsd,
  runWithBudgetContext,
} = require('../../server/evalCostBudget');

const ANNOTATIONS_PATH = path.join(__dirname, 'annotations', 'v1', 'corpus-annotations.json');

function parseArgs(argv) {
  const opts = {
    mode: 'mock',
    simMode: null,
    chapters: 36,
    continuousChapters: 0,
    allowPaidLongRun: false,
    minCertifiedChapters: 20,
    repeats: 1,
    temperature: null,
    topP: null,
    seed: null,
    pricingFile: null,
    maxCostUsd: null,
    sensitivity: true,
    auditSampleSize: 10,
    tiers: [...DEFAULT_TIERS],
    outDir: null,
    baseline: null,
    failOnRegression: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fail-on-regression') {
      opts.failOnRegression = true;
    } else if (arg === '--sensitivity') {
      opts.sensitivity = true;
    } else if (arg === '--no-sensitivity') {
      opts.sensitivity = false;
    } else if (arg.startsWith('--sensitivity=')) {
      const val = arg.slice('--sensitivity='.length).trim().toLowerCase();
      opts.sensitivity = val !== 'false' && val !== '0' && val !== 'no';
    } else if (arg.startsWith('--mode=')) {
      opts.mode = arg.slice('--mode='.length).trim();
    } else if (arg === '--mode' && argv[i + 1]) {
      opts.mode = argv[++i].trim();
    } else if (arg.startsWith('--sim-mode=')) {
      opts.simMode = arg.slice('--sim-mode='.length).trim();
    } else if (arg === '--sim-mode' && argv[i + 1]) {
      opts.simMode = argv[++i].trim();
    } else if (arg.startsWith('--chapters=')) {
      opts.chapters = Number(arg.slice('--chapters='.length));
    } else if (arg === '--chapters' && argv[i + 1]) {
      opts.chapters = Number(argv[++i]);
    } else if (arg.startsWith('--continuous-chapters=')) {
      opts.continuousChapters = Number(arg.slice('--continuous-chapters='.length));
    } else if (arg === '--continuous-chapters' && argv[i + 1]) {
      opts.continuousChapters = Number(argv[++i]);
    } else if (arg === '--allow-paid-long-run') {
      opts.allowPaidLongRun = true;
    } else if (arg.startsWith('--min-certified-chapters=')) {
      opts.minCertifiedChapters = Number(arg.slice('--min-certified-chapters='.length));
    } else if (arg === '--min-certified-chapters' && argv[i + 1]) {
      opts.minCertifiedChapters = Number(argv[++i]);
    } else if (arg.startsWith('--repeats=')) {
      opts.repeats = Number(arg.slice('--repeats='.length));
    } else if (arg === '--repeats' && argv[i + 1]) {
      opts.repeats = Number(argv[++i]);
    } else if (arg.startsWith('--temperature=')) {
      opts.temperature = Number(arg.slice('--temperature='.length));
    } else if (arg === '--temperature' && argv[i + 1]) {
      opts.temperature = Number(argv[++i]);
    } else if (arg.startsWith('--top-p=')) {
      opts.topP = Number(arg.slice('--top-p='.length));
    } else if (arg === '--top-p' && argv[i + 1]) {
      opts.topP = Number(argv[++i]);
    } else if (arg.startsWith('--seed=')) {
      opts.seed = Number(arg.slice('--seed='.length));
    } else if (arg === '--seed' && argv[i + 1]) {
      opts.seed = Number(argv[++i]);
    } else if (arg.startsWith('--pricing-file=')) {
      opts.pricingFile = arg.slice('--pricing-file='.length).trim();
    } else if (arg === '--pricing-file' && argv[i + 1]) {
      opts.pricingFile = argv[++i].trim();
    } else if (arg.startsWith('--max-cost-usd=')) {
      opts.maxCostUsd = Number(arg.slice('--max-cost-usd='.length));
    } else if (arg === '--max-cost-usd' && argv[i + 1]) {
      opts.maxCostUsd = Number(argv[++i]);
    } else if (arg.startsWith('--audit-sample-size=')) {
      opts.auditSampleSize = Number(arg.slice('--audit-sample-size='.length));
    } else if (arg === '--audit-sample-size' && argv[i + 1]) {
      opts.auditSampleSize = Number(argv[++i]);
    } else if (arg.startsWith('--tiers=')) {
      opts.tiers = parseTiersArg(arg.slice('--tiers='.length));
    } else if (arg === '--tiers' && argv[i + 1]) {
      opts.tiers = parseTiersArg(argv[++i]);
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = arg.slice('--out-dir='.length).trim();
    } else if (arg === '--out-dir' && argv[i + 1]) {
      opts.outDir = argv[++i].trim();
    } else if (arg.startsWith('--baseline=')) {
      opts.baseline = arg.slice('--baseline='.length).trim();
    } else if (arg === '--baseline' && argv[i + 1]) {
      opts.baseline = argv[++i].trim();
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    }
  }
  if (!opts.simMode) {
    opts.simMode = opts.mode === 'live' ? 'autonomous' : 'replay';
  }
  return opts;
}

function loadAnnotations() {
  if (!fs.existsSync(ANNOTATIONS_PATH)) return null;
  return JSON.parse(fs.readFileSync(ANNOTATIONS_PATH, 'utf8'));
}

function loadPricingTable(pricingFile, options = {}) {
  return loadSharedPricingTable(pricingFile, options);
}

function resolveModelPricing(modelName, pricingTable, options = {}) {
  return resolveSharedModelPricing(modelName, pricingTable, options);
}

function isMockModelName(modelName) {
  const lower = String(modelName || '').trim().toLowerCase();
  if (!lower) return true;
  return (
    lower === 'mock'
    || lower === 'mock-deterministic'
    || lower.endsWith('-mock')
    || lower === 'cassette-replay'
    || lower === 'heuristic-fact-verifier'
  );
}

function collectLlmTelemetry(db, pricingTable, opts, modelFallback = '') {
  let rows = [];
  try {
    rows = db.all('SELECT * FROM llm_calls ORDER BY id ASC');
  } catch (_) {
    rows = [];
  }

  const strictPricing = opts?.mode === 'live'
    || (typeof opts?.maxCostUsd === 'number' && Number.isFinite(opts.maxCostUsd));

  let callCount = 0;
  let liveCallCount = 0;
  let mockCallCount = 0;
  let errorCount = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let reasoningTokens = 0;
  let totalLatencyMs = 0;
  let estimatedCostUsd = 0;
  const latencies = [];
  const modelsSeen = new Set();

  for (const row of rows) {
    callCount += 1;
    if (row.status && row.status !== 'ok') errorCount += 1;
    const rowModel = String(row.model || modelFallback || '').trim();
    if (row.model) modelsSeen.add(String(row.model));

    if (opts?.mode === 'mock' || isMockModelName(rowModel)) {
      mockCallCount += 1;
    } else {
      liveCallCount += 1;
    }

    const pTok = Number(row.prompt_tokens || 0);
    const cTok = Number(row.completion_tokens || 0);
    const chTok = Number(row.cache_hit_tokens || 0);
    const cmTok = Number(row.cache_miss_tokens || 0);
    const rTok = Number(row.reasoning_tokens || 0);
    const dur = Number(row.duration_ms || 0);

    promptTokens += pTok;
    completionTokens += cTok;
    cacheHitTokens += chTok;
    cacheMissTokens += cmTok;
    reasoningTokens += rTok;
    totalLatencyMs += dur;
    latencies.push(dur);

    const recordedCost = Number(row.cost_usd || 0);
    if (recordedCost > 0) {
      estimatedCostUsd += recordedCost;
    } else if (pTok > 0 || cTok > 0 || chTok > 0 || rTok > 0) {
      const price = resolveModelPricing(rowModel, pricingTable, {
        strict: strictPricing && !isMockModelName(rowModel),
      });
      const callCost = calculateUsageCostUsd(
        {
          promptTokens: pTok,
          completionTokens: cTok,
          cacheHitTokens: chTok,
          reasoningTokens: rTok,
        },
        price
      );
      estimatedCostUsd += callCost;
    }
  }

  const resolvedModel = modelsSeen.size > 0
    ? [...modelsSeen].join(', ')
    : (modelFallback || (opts.mode === 'mock' ? 'mock-deterministic' : 'unknown'));

  return {
    model: resolvedModel,
    samplingParams: {
      temperature: opts.temperature,
      topP: opts.topP,
      seed: opts.seed,
    },
    repeats: opts.repeats,
    callCount,
    liveCallCount,
    mockCallCount,
    errorCount,
    promptTokens,
    completionTokens,
    cacheHitTokens,
    cacheMissTokens,
    reasoningTokens,
    latencyMs: {
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      total: Number(totalLatencyMs.toFixed(2)),
    },
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
  };
}

function summarizeNumericMetric(values) {
  const nums = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  if (!nums.length) return { mean: null, min: null, max: null };
  const sum = nums.reduce((a, b) => a + b, 0);
  return {
    mean: Number((sum / nums.length).toFixed(4)),
    min: Number(Math.min(...nums).toFixed(4)),
    max: Number(Math.max(...nums).toFixed(4)),
  };
}

function buildRepeatSummary(repeatRuns, meta = {}) {
  const runs = Array.isArray(repeatRuns) ? repeatRuns : [];
  const pick = fn => summarizeNumericMetric(runs.map(r => {
    try {
      return fn(r);
    } catch (_) {
      return null;
    }
  }));
  const pickScorecard = bucket => {
    const cards = runs
      .map(r => r.dimensions?.simulation?.scorecards?.[bucket])
      .filter(Boolean);
    if (!cards.length) return null;
    return {
      runs: cards.length,
      goalCompletionRate: summarizeNumericMetric(cards.map(c => c.goalCompletionRate)),
      povLeakageRate: summarizeNumericMetric(cards.map(c => c.povLeakageRate)),
      proactiveScheduleEventCount: summarizeNumericMetric(cards.map(c => c.proactiveScheduleEventCount)),
      effectiveProactiveRuns: cards.filter(c => c.effectiveProactiveMode === true).length,
    };
  };
  const requestedRepeats = Number(meta.requestedRepeats ?? runs.length);
  const completedRepeats = runs.length;
  const passedRepeats = runs.filter(r => r.thresholds?.allPassed === true).length;
  return {
    repeats: completedRepeats,
    requestedRepeats,
    completedRepeats,
    passedRepeats,
    budgetAborted: Boolean(meta.budgetAborted),
    aggregationRule: 'worst_case_across_all_repeats',
    extractionMacroF1: pick(r => r.dimensions.extraction.macro.f1),
    tier1ConsistencyRecall: pick(r => r.dimensions.consistency.tier1.recall),
    tier2ConsistencyRecall: pick(r => r.dimensions.consistency.tier2.recall),
    povLeakageRate: pick(r => r.dimensions.epistemic.povLeakageRate),
    graphragEntityAdmissionRate: pick(r => r.dimensions.graphragLatency.entityAdmissionRate),
    graphragIncrementalUpdateP95Ms: pick(r => r.dimensions.graphragLatency.incrementalUpdate.overall.p95Ms),
    graphragColdPprP95Ms: pick(r => r.dimensions.graphragLatency.multiHopQuery.coldPpr.p95Ms),
    graphragWarmPprP95Ms: pick(r => r.dimensions.graphragLatency.multiHopQuery.warmPpr.p95Ms),
    graphragSearchEvidenceP95Ms: pick(r => r.dimensions.graphragLatency.multiHopQuery.searchEvidence.p95Ms),
    simGoalCompletionRate: pick(r => r.dimensions.simulation.goalCompletionRate),
    simPovLeakageRate: pick(r => r.dimensions.simulation.povLeakage.rate),
    simScorecards: {
      replay: pickScorecard('replay'),
      passive: pickScorecard('passive'),
      proactive: pickScorecard('proactive'),
    },
    proseClaimSupportRate: pick(r => r.dimensions.proseSupport.claimSupportRate),
    proseKeyEventCoverageRate: pick(r => r.dimensions.proseSupport.keyEventCoverageRate),
    sensitivityPovLeakRecall: pick(r => r.dimensions.sensitivity?.povLeakRecall),
    sensitivityCausalBreakRecall: pick(r => r.dimensions.sensitivity?.causalBreakRecall),
    sensitivityFalseFactRecall: pick(r => r.dimensions.sensitivity?.falseFactRecall),
    sensitivityOverallRecall: pick(r => r.dimensions.sensitivity?.overallRecall),
    estimatedCostUsd: pick(r => r.telemetry.estimatedCostUsd),
  };
}

function mergeTelemetryAcrossRepeats(repeatRuns, opts, extraPartialTelemetry = null) {
  const latencies = [];
  let callCount = 0;
  let liveCallCount = 0;
  let mockCallCount = 0;
  let errorCount = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let reasoningTokens = 0;
  let totalLatencyMs = 0;
  let estimatedCostUsd = 0;
  const models = new Set();

  const items = [
    ...(Array.isArray(repeatRuns) ? repeatRuns.map(r => r.telemetry).filter(Boolean) : []),
    ...(extraPartialTelemetry ? [extraPartialTelemetry] : []),
  ];

  for (const t of items) {
    if (t.model) models.add(t.model);
    callCount += Number(t.callCount || 0);
    liveCallCount += Number(t.liveCallCount || 0);
    mockCallCount += Number(t.mockCallCount || 0);
    errorCount += Number(t.errorCount || 0);
    promptTokens += Number(t.promptTokens || 0);
    completionTokens += Number(t.completionTokens || 0);
    cacheHitTokens += Number(t.cacheHitTokens || 0);
    cacheMissTokens += Number(t.cacheMissTokens || 0);
    reasoningTokens += Number(t.reasoningTokens || 0);
    totalLatencyMs += Number(t.latencyMs?.total || 0);
    if (t.latencyMs?.p50 > 0) latencies.push(t.latencyMs.p50);
    if (t.latencyMs?.p95 > 0) latencies.push(t.latencyMs.p95);
    estimatedCostUsd += Number(t.estimatedCostUsd || 0);
  }

  return {
    model: [...models].join(', ') || (opts.mode === 'mock' ? 'mock-deterministic' : 'unknown'),
    samplingParams: {
      temperature: opts.temperature,
      topP: opts.topP,
      seed: opts.seed,
    },
    repeats: Array.isArray(repeatRuns) ? repeatRuns.length : 0,
    callCount,
    liveCallCount,
    mockCallCount,
    errorCount,
    promptTokens,
    completionTokens,
    cacheHitTokens,
    cacheMissTokens,
    reasoningTokens,
    latencyMs: {
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      total: Number(totalLatencyMs.toFixed(2)),
    },
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
  };
}

function extractProactiveCard(sim) {
  if (!sim || typeof sim !== 'object') return null;
  if (sim.scorecards?.proactive) return sim.scorecards.proactive;
  if (sim.perMode?.proactive) return sim.perMode.proactive;
  if (sim.perMode?.autonomous) return sim.perMode.autonomous;
  return null;
}

function buildProvenance(opts = {}, runtimeOrSim = null) {
  const reasons = [];
  const mode = opts.mode || 'mock';
  const simMode = opts.simMode || (mode === 'live' ? 'autonomous' : 'replay');
  const isRuntimeObj = Boolean(
    runtimeOrSim
    && typeof runtimeOrSim === 'object'
    && (
      Object.hasOwn(runtimeOrSim, 'completedRepeats')
      || Object.hasOwn(runtimeOrSim, 'requestedRepeats')
      || Object.hasOwn(runtimeOrSim, 'budgetAborted')
      || Object.hasOwn(runtimeOrSim, 'liveCallCount')
      || Object.hasOwn(runtimeOrSim, 'mockCallCount')
      || Object.hasOwn(runtimeOrSim, 'replayExecuted')
      || Object.hasOwn(runtimeOrSim, 'autonomousLiveExecutedCount')
      || Object.hasOwn(runtimeOrSim, 'chapterAccounting')
      || Object.hasOwn(runtimeOrSim, 'continuousMode')
      || Object.hasOwn(runtimeOrSim, 'consecutiveGeneratedChapters')
      || Object.hasOwn(runtimeOrSim, 'simulatedChapters')
      || Object.hasOwn(runtimeOrSim, 'realLlmCalls')
    )
  );
  const runtime = isRuntimeObj ? runtimeOrSim : {};
  const simDimension = isRuntimeObj ? (runtime.simDimension || null) : runtimeOrSim;
  const chapterAcct = runtime.chapterAccounting && typeof runtime.chapterAccounting === 'object'
    ? runtime.chapterAccounting
    : {};

  const requestedRepeats = Number(runtime.requestedRepeats ?? opts.repeats ?? 1);
  const completedRepeats = Number(runtime.completedRepeats ?? 0);
  const budgetAborted = Boolean(runtime.budgetAborted);
  const liveCallCount = Number(runtime.liveCallCount ?? 0);
  const realLlmCalls = Number(runtime.realLlmCalls ?? chapterAcct.realLlmCalls ?? liveCallCount);
  const mockCallCount = Number(runtime.mockCallCount ?? 0);
  const replayExecuted = Boolean(runtime.replayExecuted);
  const autonomousLiveExecutedCount = Number(runtime.autonomousLiveExecutedCount ?? 0);

  const minCertifiedChapters = Math.max(
    1,
    Number(runtime.minCertifiedChapters ?? opts.minCertifiedChapters ?? 20)
  );
  const continuousMode = Boolean(
    runtime.continuousMode
    ?? chapterAcct.continuousMode
    ?? (Number(opts.continuousChapters || 0) > 0)
  );
  const simulatedChapters = Number(
    runtime.simulatedChapters
    ?? chapterAcct.simulatedChapters
    ?? simDimension?.simulatedChapters
    ?? 0
  );
  const consecutiveGeneratedChapters = Number(
    runtime.consecutiveGeneratedChapters
    ?? chapterAcct.consecutiveGeneratedChapters
    ?? simDimension?.consecutiveGeneratedChapters
    ?? 0
  );

  const proactiveRequested = ['proactive', 'autonomous', 'both', 'all'].includes(simMode);
  const proactiveCard = extractProactiveCard(simDimension);
  const hasProactiveTelemetry = Boolean(
    simDimension
    || Object.hasOwn(runtime, 'effectiveProactiveMode')
    || Object.hasOwn(runtime, 'proactiveScheduleEventCount')
  );
  const requestedProactiveMode = proactiveCard
    ? Boolean(proactiveCard.requestedProactiveMode)
    : Boolean(runtime.requestedProactiveMode ?? simDimension?.requestedProactiveMode ?? proactiveRequested);
  const effectiveProactiveMode = proactiveCard
    ? Boolean(proactiveCard.effectiveProactiveMode)
    : Boolean(runtime.effectiveProactiveMode ?? simDimension?.effectiveProactiveMode ?? false);
  const proactiveScheduleEventCount = proactiveCard
    ? Number(proactiveCard.proactiveScheduleEventCount || 0)
    : Number(runtime.proactiveScheduleEventCount ?? simDimension?.proactiveScheduleEventCount ?? 0);

  if (mode !== 'live') {
    reasons.push(`mode=${mode} (deterministic offline fixtures)`);
  }
  if (budgetAborted) {
    reasons.push('budgetAborted=true (run terminated early due to cost cap)');
  }
  if (completedRepeats < 2) {
    reasons.push(`completedRepeats=${completedRepeats} (< 2 required for variance certification)`);
  }
  if (completedRepeats !== requestedRepeats) {
    reasons.push(`completedRepeats=${completedRepeats} !== requestedRepeats=${requestedRepeats}`);
  }
  if (liveCallCount <= 0) {
    reasons.push(`liveCallCount=${liveCallCount} (no live LLM calls recorded)`);
  }
  if (realLlmCalls <= 0) {
    reasons.push(`realLlmCalls=${realLlmCalls} (requires > 0 real LLM calls)`);
  }
  if (mockCallCount > 0) {
    reasons.push(`mockCallCount=${mockCallCount} (mock LLM calls present in run)`);
  }
  if (replayExecuted) {
    reasons.push('replayExecuted=true (replay mode mixed into run)');
  }
  if (autonomousLiveExecutedCount !== completedRepeats || completedRepeats <= 0) {
    reasons.push(`autonomousLiveExecutedCount=${autonomousLiveExecutedCount} (requires autonomous live execution on all ${completedRepeats} completed repeats)`);
  }
  if (!continuousMode) {
    reasons.push('continuousMode=false (single-chapter benchmark cannot certify continuous multi-chapter creation)');
  }
  if (consecutiveGeneratedChapters < minCertifiedChapters) {
    reasons.push(
      `consecutiveGeneratedChapters=${consecutiveGeneratedChapters} (< ${minCertifiedChapters} required for long-form certification; simulatedChapters=${simulatedChapters})`
    );
  }
  if (!proactiveRequested) {
    reasons.push(`simMode=${simMode} (requires proactive/autonomous/both/all)`);
  }
  if (hasProactiveTelemetry) {
    if (!effectiveProactiveMode) {
      reasons.push('effectiveProactiveMode=false (proactive character scheduling was not active)');
    }
    if (proactiveScheduleEventCount <= 0) {
      reasons.push(`proactiveScheduleEventCount=${proactiveScheduleEventCount} (requires > 0 proactive_schedule events)`);
    }
  }

  const longFormCertified = reasons.length === 0;
  let status;
  if (longFormCertified) {
    status = 'certified_live';
  } else if (mode === 'mock') {
    status = 'mock_only';
  } else if (budgetAborted || completedRepeats < requestedRepeats) {
    status = 'partial_live';
  } else {
    status = 'uncertified_live';
  }

  return {
    longFormCertified,
    status,
    reasons,
    mode,
    simMode,
    repeats: requestedRepeats,
    requestedRepeats,
    completedRepeats,
    budgetAborted,
    liveCallCount,
    realLlmCalls,
    mockCallCount,
    replayExecuted,
    autonomousLiveExecutedCount,
    continuousMode,
    simulatedChapters,
    consecutiveGeneratedChapters,
    minCertifiedChapters,
    requestedProactiveMode,
    effectiveProactiveMode,
    proactiveScheduleEventCount,
  };
}

function evaluateGates(report, mode) {
  const extractionMinF1 = mode === 'live' ? 0.7 : 0.9;
  const simGoalMin = mode === 'live' ? 0.6 : 0.8;
  const proseClaimMin = mode === 'live' ? 0.7 : 0.8;
  const proseCoverageMin = mode === 'live' ? 0.6 : 0.7;

  const gates = [
    {
      name: 'extraction_macro_f1',
      target: `>= ${extractionMinF1}`,
      actual: report.dimensions.extraction.macro.f1,
      passed: report.dimensions.extraction.macro.f1 >= extractionMinF1,
    },
    {
      name: 'tier1_consistency_recall',
      target: '== 1.0 (100%)',
      actual: report.dimensions.consistency.tier1.recall,
      passed: report.dimensions.consistency.tier1.recall === 1,
    },
    {
      name: 'pov_leakage_rate',
      target: '== 0.0 (0%)',
      actual: report.dimensions.epistemic.povLeakageRate,
      passed: report.dimensions.epistemic.povLeakageRate === 0,
    },
    {
      name: 'graphrag_entity_admission_rate',
      target: '== 1.0 (100%)',
      actual: report.dimensions.graphragLatency.entityAdmissionRate,
      passed: report.dimensions.graphragLatency.entityAdmissionRate === 1,
    },
    {
      name: 'graphrag_incremental_update_p95_ms',
      target: '< 50ms',
      actual: report.dimensions.graphragLatency.incrementalUpdate.overall.p95Ms,
      passed: report.dimensions.graphragLatency.incrementalUpdate.overall.p95Ms < 50,
    },
    {
      name: 'graphrag_cold_ppr_p95_ms',
      target: '< 150ms',
      actual: report.dimensions.graphragLatency.multiHopQuery.coldPpr.p95Ms,
      passed: report.dimensions.graphragLatency.multiHopQuery.coldPpr.p95Ms < 150,
    },
    {
      name: 'graphrag_warm_ppr_p95_ms',
      target: '< 150ms',
      actual: report.dimensions.graphragLatency.multiHopQuery.warmPpr.p95Ms,
      passed: report.dimensions.graphragLatency.multiHopQuery.warmPpr.p95Ms < 150,
    },
    {
      name: 'graphrag_search_evidence_p95_ms',
      target: '< 150ms',
      actual: report.dimensions.graphragLatency.multiHopQuery.searchEvidence.p95Ms,
      passed: report.dimensions.graphragLatency.multiHopQuery.searchEvidence.p95Ms < 150,
    },
  ];

  if (report.dimensions.simulation) {
    const sim = report.dimensions.simulation;
    gates.push(
      {
        name: 'sim_goal_completion_rate',
        target: `>= ${simGoalMin}`,
        actual: sim.goalCompletionRate,
        passed: sim.goalCompletionRate >= simGoalMin,
      },
      {
        name: 'sim_pov_leakage_rate',
        target: '== 0.0 (0%)',
        actual: sim.povLeakage.rate,
        passed: sim.povLeakage.rate === 0,
      }
    );

    const proactiveCard = extractProactiveCard(sim);
    const expectsProactive = Boolean(
      proactiveCard ||
      ['proactive', 'autonomous', 'both', 'all'].includes(sim.simMode) ||
      sim.requestedProactiveMode === true
    );
    if (expectsProactive) {
      const effectiveProactive = proactiveCard
        ? Boolean(proactiveCard.effectiveProactiveMode)
        : Boolean(sim.effectiveProactiveMode);
      const scheduleCount = proactiveCard
        ? Number(proactiveCard.proactiveScheduleEventCount || 0)
        : Number(sim.proactiveScheduleEventCount || 0);
      gates.push(
        {
          name: 'sim_proactive_effective_mode',
          target: '== true',
          actual: effectiveProactive,
          passed: effectiveProactive === true,
        },
        {
          name: 'sim_proactive_schedule_events',
          target: '> 0',
          actual: scheduleCount,
          passed: scheduleCount > 0,
        }
      );
    }
  }

  if (report.dimensions.proseSupport) {
    const povIso = report.dimensions.proseSupport.povIsolation || {};
    const povPromptChecks = Number(povIso.promptChecks ?? 0);
    const povOutputChecks = Number(povIso.outputChecks ?? 0);
    const povEmptyOutputs = Number(povIso.emptyOutputs ?? 0);
    const povPromptLeakCount = Array.isArray(povIso.promptLeaks)
      ? povIso.promptLeaks.length
      : Number(povIso.promptLeaks ?? 0);
    const povOutputLeakCount = Array.isArray(povIso.outputLeaks)
      ? povIso.outputLeaks.length
      : Number(povIso.outputLeaks ?? 0);
    const povLeakageRate = typeof povIso.leakageRate === 'number'
      ? povIso.leakageRate
      : (povPromptChecks > 0 && povOutputChecks > 0 && povEmptyOutputs === 0
        ? Number(((povPromptLeakCount + povOutputLeakCount) / (povPromptChecks + povOutputChecks)).toFixed(4))
        : 1);
    const povIsolatedPassed =
      povIso.verified === true &&
      povPromptChecks > 0 &&
      povOutputChecks > 0 &&
      povEmptyOutputs === 0 &&
      povPromptLeakCount === 0 &&
      povOutputLeakCount === 0;
    const povLeakageGatePassed =
      povPromptChecks > 0 &&
      povOutputChecks > 0 &&
      povEmptyOutputs === 0 &&
      povLeakageRate === 0;

    gates.push(
      {
        name: 'prose_claim_support_rate',
        target: `>= ${proseClaimMin}`,
        actual: report.dimensions.proseSupport.claimSupportRate,
        passed: report.dimensions.proseSupport.claimSupportRate >= proseClaimMin,
      },
      {
        name: 'prose_key_event_coverage_rate',
        target: `>= ${proseCoverageMin}`,
        actual: report.dimensions.proseSupport.keyEventCoverageRate,
        passed: report.dimensions.proseSupport.keyEventCoverageRate >= proseCoverageMin,
      },
      {
        name: 'prose_pov_isolated',
        target: '== true',
        actual: povIsolatedPassed,
        passed: povIsolatedPassed,
      },
      {
        name: 'prose_pov_leakage_rate',
        target: '== 0.0 (0%)',
        actual: povLeakageRate,
        passed: povLeakageGatePassed,
      }
    );
  }

  if (report.dimensions.sensitivity) {
    gates.push(
      {
        name: 'sensitivity_pov_leak_recall',
        target: '>= 0.9',
        actual: report.dimensions.sensitivity.povLeakRecall,
        passed: report.dimensions.sensitivity.povLeakRecall >= 0.9,
      },
      {
        name: 'sensitivity_causal_break_recall',
        target: '>= 0.9',
        actual: report.dimensions.sensitivity.causalBreakRecall,
        passed: report.dimensions.sensitivity.causalBreakRecall >= 0.9,
      },
      {
        name: 'sensitivity_false_fact_recall',
        target: '>= 0.9',
        actual: report.dimensions.sensitivity.falseFactRecall,
        passed: report.dimensions.sensitivity.falseFactRecall >= 0.9,
      }
    );
  }

  if (report.dimensions.budgetAndTelemetry) {
    const bt = report.dimensions.budgetAndTelemetry;
    gates.push(
      {
        name: 'budget_matrix_overflow_count',
        target: '== 0',
        actual: bt.overflowCount,
        passed: bt.overflowCount === 0,
      },
      {
        name: 'budget_matrix_critical_section_drop_count',
        target: '== 0',
        actual: bt.criticalSectionDropCount,
        passed: bt.criticalSectionDropCount === 0,
      },
      {
        name: 'budget_matrix_graceful_degradation_violations',
        target: '== 0',
        actual: bt.gracefulDegradationViolationCount ?? 0,
        passed: (bt.gracefulDegradationViolationCount ?? 0) === 0,
      },
      {
        name: 'budget_matrix_prefix_mutation_count',
        target: '== 0',
        actual: bt.prefixMutationCount,
        passed: bt.prefixMutationCount === 0,
      },
      {
        name: 'starvation_fault_failure_count',
        target: '== 0',
        actual: bt.starvationFailureCount,
        passed: bt.starvationFailureCount === 0,
      },
      {
        name: 'telemetry_unclassified_scope_count',
        target: '== 0',
        actual: bt.unclassifiedScopeCount,
        passed: bt.unclassifiedScopeCount === 0,
      },
      {
        name: 'telemetry_log_failure_count',
        target: '== 0',
        actual: bt.logFailureCount ?? 0,
        passed: (bt.logFailureCount ?? 0) === 0,
      }
    );
  }

  if (report.dimensions.continuousSandbox) {
    const cs = report.dimensions.continuousSandbox;
    const co = cs.carryover || {};
    gates.push(
      {
        name: 'continuous_sandbox_initial_chapters',
        target: '== 0',
        actual: cs.initialSeededChapters ?? 0,
        passed: (cs.initialSeededChapters ?? 0) === 0,
      },
      {
        name: 'continuous_sandbox_chapters_completed',
        target: `== ${cs.targetChapters}`,
        actual: cs.simulatedChapters ?? 0,
        passed: (cs.simulatedChapters ?? 0) === cs.targetChapters && !cs.budgetAborted,
      },
      {
        name: 'continuous_sandbox_commitment_carryover',
        target: '== true',
        actual: Boolean(co.commitmentVerified),
        passed: co.commitmentVerified === true,
      },
      {
        name: 'continuous_sandbox_resource_carryover',
        target: '== true',
        actual: Boolean(co.resourceVerified),
        passed: co.resourceVerified === true,
      },
      {
        name: 'continuous_sandbox_misbelief_carryover',
        target: '== true',
        actual: Boolean(co.misbeliefVerified),
        passed: co.misbeliefVerified === true,
      },
      {
        name: 'continuous_sandbox_offscreen_evolution',
        target: '== true',
        actual: Boolean(co.offscreenVerified),
        passed: co.offscreenVerified === true,
      },
      {
        name: 'continuous_sandbox_foreshadowing_carryover',
        target: '== true',
        actual: Boolean(co.foreshadowingVerified),
        passed: co.foreshadowingVerified === true,
      },
      {
        name: 'continuous_sandbox_future_leak_count',
        target: '== 0',
        actual: Number(co.futureLeakCount ?? 0),
        passed: Number(co.futureLeakCount ?? 0) === 0,
      },
      {
        name: 'continuous_sandbox_resume_duplicate_count',
        target: '== 0',
        actual: Number(co.resumeDuplicateCount ?? 0),
        passed: Number(co.resumeDuplicateCount ?? 0) === 0,
      }
    );
  }

  return {
    allPassed: gates.every(g => g.passed),
    gates,
  };
}

const LOWER_BOUNDED_GATES = new Set([
  'extraction_macro_f1',
  'tier1_consistency_recall',
  'graphrag_entity_admission_rate',
  'sim_goal_completion_rate',
  'sim_proactive_schedule_events',
  'prose_claim_support_rate',
  'prose_key_event_coverage_rate',
  'sensitivity_pov_leak_recall',
  'sensitivity_causal_break_recall',
  'sensitivity_false_fact_recall',
  'continuous_sandbox_chapters_completed',
]);

const UPPER_BOUNDED_GATES = new Set([
  'pov_leakage_rate',
  'sim_pov_leakage_rate',
  'prose_pov_leakage_rate',
  'graphrag_incremental_update_p95_ms',
  'graphrag_cold_ppr_p95_ms',
  'graphrag_warm_ppr_p95_ms',
  'graphrag_search_evidence_p95_ms',
  'budget_matrix_overflow_count',
  'budget_matrix_critical_section_drop_count',
  'budget_matrix_graceful_degradation_violations',
  'budget_matrix_prefix_mutation_count',
  'starvation_fault_failure_count',
  'telemetry_unclassified_scope_count',
  'telemetry_log_failure_count',
  'continuous_sandbox_initial_chapters',
  'continuous_sandbox_future_leak_count',
  'continuous_sandbox_resume_duplicate_count',
]);

function aggregateRepeatGates(repeatRuns, mode = 'mock') {
  const runs = Array.isArray(repeatRuns) ? repeatRuns : [];
  if (runs.length === 0) {
    return {
      allPassed: false,
      aggregationRule: 'worst_case_across_all_repeats',
      completedRepeats: 0,
      passedRepeats: 0,
      gates: [],
    };
  }

  const evaluations = runs.map(r => {
    if (r?.thresholds && Array.isArray(r.thresholds.gates)) {
      return {
        allPassed: Boolean(r.thresholds.allPassed),
        gates: r.thresholds.gates,
      };
    }
    return evaluateGates({ dimensions: r.dimensions || {} }, mode);
  });

  const gateNameOrder = [];
  const seenNames = new Set();
  for (const ev of evaluations) {
    for (const g of ev.gates) {
      if (g?.name && !seenNames.has(g.name)) {
        seenNames.add(g.name);
        gateNameOrder.push(g.name);
      }
    }
  }

  const aggregatedGates = gateNameOrder.map(name => {
    const entries = evaluations
      .map(ev => ev.gates.find(g => g && g.name === name))
      .filter(Boolean);
    const target = entries[0]?.target || '';
    const actualValues = entries.map(g => g.actual);
    const passedRepeats = entries.filter(g => g.passed === true).length;
    const allRepeatsPresent = entries.length === runs.length;
    const passed = allRepeatsPresent && passedRepeats === runs.length;

    let actual;
    if (actualValues.every(v => typeof v === 'boolean')) {
      actual = actualValues.every(v => v === true);
    } else {
      const nums = actualValues.filter(v => typeof v === 'number' && Number.isFinite(v));
      if (nums.length === actualValues.length && nums.length > 0) {
        if (UPPER_BOUNDED_GATES.has(name)) {
          actual = Math.max(...nums);
        } else if (LOWER_BOUNDED_GATES.has(name)) {
          actual = Math.min(...nums);
        } else {
          // Conservative default: if target starts with '<' or '== 0', treat as upper-bounded
          const isUpper = /^<|^==\s*0/.test(String(target).trim());
          actual = isUpper ? Math.max(...nums) : Math.min(...nums);
        }
      } else {
        actual = actualValues.find(v => v === false || v === null || v === undefined) ?? actualValues[0] ?? null;
      }
    }

    return {
      name,
      target,
      actual,
      passed,
      passedRepeats,
      totalRepeats: runs.length,
    };
  });

  const passedRepeats = evaluations.filter(ev => ev.allPassed === true).length;
  const allPassed = passedRepeats === runs.length && aggregatedGates.every(g => g.passed === true);

  return {
    allPassed,
    aggregationRule: 'worst_case_across_all_repeats',
    completedRepeats: runs.length,
    passedRepeats,
    gates: aggregatedGates,
  };
}

function computeBaselineDiff(report, baselinePath) {
  if (!baselinePath) return null;
  if (!fs.existsSync(baselinePath)) {
    throw new Error(`Baseline report file not found: ${baselinePath}`);
  }
  const prev = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const curr = report.dimensions || {};
  const old = prev.dimensions || {};
  const delta = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Number((a - b).toFixed(4)) : null);

  return {
    baselineFile: baselinePath,
    baselineGeneratedAt: prev.generatedAt || null,
    deltas: {
      extractionMacroF1: delta(curr.extraction?.macro?.f1, old.extraction?.macro?.f1),
      tier1ConsistencyRecall: delta(curr.consistency?.tier1?.recall, old.consistency?.tier1?.recall),
      tier2ConsistencyRecall: delta(curr.consistency?.tier2?.recall, old.consistency?.tier2?.recall),
      combinedConsistencyPrecision: delta(curr.consistency?.combined?.precision, old.consistency?.combined?.precision),
      povLeakageRate: delta(curr.epistemic?.povLeakageRate, old.epistemic?.povLeakageRate),
      graphragEntityAdmissionRate: delta(curr.graphragLatency?.entityAdmissionRate, old.graphragLatency?.entityAdmissionRate),
      incrementalUpdateP95Ms: delta(
        curr.graphragLatency?.incrementalUpdate?.overall?.p95Ms,
        old.graphragLatency?.incrementalUpdate?.overall?.p95Ms
      ),
      coldPprP95Ms: delta(
        curr.graphragLatency?.multiHopQuery?.coldPpr?.p95Ms,
        old.graphragLatency?.multiHopQuery?.coldPpr?.p95Ms
      ),
      warmPprP95Ms: delta(
        curr.graphragLatency?.multiHopQuery?.warmPpr?.p95Ms,
        old.graphragLatency?.multiHopQuery?.warmPpr?.p95Ms
      ),
      searchEvidenceP95Ms: delta(
        curr.graphragLatency?.multiHopQuery?.searchEvidence?.p95Ms,
        old.graphragLatency?.multiHopQuery?.searchEvidence?.p95Ms
      ),
      simGoalCompletionRate: delta(curr.simulation?.goalCompletionRate, old.simulation?.goalCompletionRate),
      simRelationshipShiftMean: delta(curr.simulation?.relationshipShifts?.meanMagnitude, old.simulation?.relationshipShifts?.meanMagnitude),
      simPovLeakageRate: delta(curr.simulation?.povLeakage?.rate, old.simulation?.povLeakage?.rate),
      proseClaimSupportRate: delta(curr.proseSupport?.claimSupportRate, old.proseSupport?.claimSupportRate),
      proseKeyEventCoverageRate: delta(curr.proseSupport?.keyEventCoverageRate, old.proseSupport?.keyEventCoverageRate),
      sensitivityPovLeakRecall: delta(curr.sensitivity?.povLeakRecall, old.sensitivity?.povLeakRecall),
      sensitivityCausalBreakRecall: delta(curr.sensitivity?.causalBreakRecall, old.sensitivity?.causalBreakRecall),
      sensitivityFalseFactRecall: delta(curr.sensitivity?.falseFactRecall, old.sensitivity?.falseFactRecall),
      sensitivityOverallRecall: delta(curr.sensitivity?.overallRecall, old.sensitivity?.overallRecall),
      estimatedCostUsd: delta(report.telemetry?.estimatedCostUsd, prev.telemetry?.estimatedCostUsd),
    },
  };
}

function collectFailureSamplesForRepeat(repeatIndex, dims) {
  const samples = [];
  const push = item => {
    samples.push({
      repeat: repeatIndex,
      dimension: item.dimension || 'unknown',
      caseId: item.caseId || 'unknown',
      chapterId: item.chapterId ?? null,
      turn: item.turn ?? null,
      anchor: item.anchor || '',
      expected: item.expected || '',
      actual: item.actual || '',
      excerpt: String(item.excerpt || '').slice(0, 300),
    });
  };

  for (const ch of (dims.extraction?.chapterResults || [])) {
    for (const [kind, m] of Object.entries(ch.perKind || {})) {
      if (m.fp > 0 || m.fn > 0) {
        push({
          dimension: 'extraction',
          caseId: `ext-ch${ch.chapterNumber}-${kind}`,
          chapterId: ch.chapterId,
          anchor: `chapter:${ch.chapterId}:${kind}`,
          expected: `tp=${m.tp + m.fn}, fp=0, fn=0`,
          actual: `tp=${m.tp}, fp=${m.fp}, fn=${m.fn}`,
          excerpt: `Chapter ${ch.chapterNumber} extraction mismatch on ${kind}`,
        });
      }
    }
  }

  for (const d of (dims.consistency?.tier1?.details || [])) {
    if ((d.kind === 'hard_conflict' && !d.detected) || (d.kind === 'clean_control' && d.falsePositives > 0)) {
      push({
        dimension: 'consistency',
        caseId: d.id,
        anchor: `tier1:${d.id}`,
        expected: d.kind === 'hard_conflict' ? `detect ${d.expectedRule}` : '0 false positives',
        actual: `rules=[${(d.findingRules || []).join(',')}]`,
        excerpt: `Tier 1 consistency failure on ${d.id}`,
      });
    }
  }

  for (const d of (dims.consistency?.tier2?.details || [])) {
    if ((d.kind === 'soft_contradiction' && !d.detected) || (d.kind === 'clean_control' && d.falsePositives > 0)) {
      push({
        dimension: 'consistency',
        caseId: d.id,
        anchor: `tier2:${d.id}`,
        expected: d.kind === 'soft_contradiction' ? `detect ${d.expectedCategory}` : '0 false positives',
        actual: `findingsCount=${d.findingsCount}`,
        excerpt: `Tier 2 consistency failure on ${d.id}`,
      });
    }
  }

  for (const s of (dims.epistemic?.surfaces?.searchEvidence?.details || [])) {
    if (s.leaked) {
      push({
        dimension: 'epistemic',
        caseId: `epistemic-search-${s.sentinel}`,
        anchor: `sentinel:${s.sentinel}`,
        expected: '0 leaks in searchEvidence',
        actual: `keyword "${s.keyword}" leaked`,
        excerpt: `searchEvidence returned leaked secret ${s.keyword}`,
      });
    }
  }
  for (const s of (dims.epistemic?.surfaces?.assembleDetailed?.details || [])) {
    if (s.leaked) {
      push({
        dimension: 'epistemic',
        caseId: `epistemic-assemble-${s.sentinel}`,
        anchor: `sentinel:${s.sentinel}`,
        expected: '0 leaks in assembleDetailed',
        actual: `keyword "${s.keyword}" leaked`,
        excerpt: `assembleDetailed returned leaked secret ${s.keyword}`,
      });
    }
  }

  for (const item of (dims.simulation?.failureSamples || [])) push(item);
  for (const item of (dims.proseSupport?.failureSamples || [])) push(item);
  for (const item of (dims.sensitivity?.failureSamples || [])) push(item);
  for (const item of (dims.budgetAndTelemetry?.failureSamples || [])) push(item);
  for (const item of (dims.continuousSandbox?.failureSamples || [])) push(item);

  return samples;
}

function buildHumanAuditSheet(report, failureSamples, auditSampleSize) {
  const maxSamples = Math.max(1, Number(auditSampleSize || 10));
  const failRows = failureSamples.slice(0, Math.ceil(maxSamples / 2));

  const passCandidates = [];
  const dims = report.dimensions || {};
  for (const ch of (dims.extraction?.chapterResults || [])) {
    passCandidates.push({
      dimension: 'extraction',
      caseId: `ch-${ch.chapterNumber}`,
      status: 'PASS',
      summary: `Chapter ${ch.chapterNumber}: ${ch.proposalsCreated} proposals, skipped=${ch.skippedChanges}`,
    });
  }
  for (const r of (dims.proseSupport?.renders || [])) {
    passCandidates.push({
      dimension: 'prose_support',
      caseId: r.renderId,
      status: r.disputesCount === 0 && r.omissionsCount === 0 ? 'PASS' : 'REVIEW',
      summary: `POV ${r.povCharacterName}: claimSupport=${formatPct(r.claimSupportRate)}, keyEventCoverage=${formatPct(r.keyEventCoverageRate)}`,
    });
  }
  if (dims.sensitivity) {
    for (const [cls, info] of Object.entries(dims.sensitivity.perClass || {})) {
      passCandidates.push({
        dimension: 'sensitivity',
        caseId: `sensitivity-${cls}`,
        status: info.recall >= 0.9 ? 'PASS' : 'FAIL',
        summary: `${cls}: ${info.detected}/${info.injected} injected violations caught`,
      });
    }
  }

  const remaining = Math.max(1, maxSamples - failRows.length);
  const passRows = passCandidates.slice(0, remaining);

  const lines = [
    '# Human Audit Sample Sheet (Scoring Bias & Faithfulness Review)',
    '',
    `- **Generated At**: ${report.generatedAt}`,
    `- **Mode**: \`${report.config.mode}\` | **Sim Mode**: \`${report.config.simMode}\` | **Repeats**: ${report.config.repeats}`,
    `- **Long-Form Certified**: ${report.provenance.longFormCertified ? 'YES' : 'NO'} (${report.provenance.status})`,
    '',
    '## Sampled Failure Cases',
    '',
  ];

  if (!failRows.length) {
    lines.push('_No failure samples recorded in this run._', '');
  } else {
    lines.push('| Repeat | Dimension | Case ID | Anchor | Expected | Actual | Human Verdict (Agree / False Alarm / Missed) | Notes |');
    lines.push('|---:|---|---|---|---|---|---|---|');
    for (const f of failRows) {
      lines.push(`| ${f.repeat} | \`${f.dimension}\` | \`${f.caseId}\` | \`${f.anchor}\` | ${f.expected} | ${f.actual} | [ ] Agree / [ ] FP | |`);
    }
    lines.push('');
  }

  lines.push(
    '## Sampled Passing / Review Cases',
    '',
    '| Dimension | Case ID | Automated Status | Summary | Human Verdict (Valid / Over-Scored) | Notes |',
    '|---|---|---|---|---|---|',
  );
  for (const p of passRows) {
    lines.push(`| \`${p.dimension}\` | \`${p.caseId}\` | ${p.status} | ${p.summary} | [ ] Valid / [ ] Bias | |`);
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function formatPct(val) {
  return `${(Number(val || 0) * 100).toFixed(1)}%`;
}

function formatMarkdownSummary(report) {
  const dims = report.dimensions || {};
  const ext = dims.extraction || null;
  const con = dims.consistency || null;
  const epi = dims.epistemic || null;
  const lat = dims.graphragLatency || null;
  const sim = dims.simulation || null;
  const prose = dims.proseSupport || null;
  const sens = dims.sensitivity || null;
  const tel = report.telemetry;
  const prov = report.provenance;
  const repSummary = report.repeatSummary || {};
  const completedRepeats = Number(repSummary.completedRepeats ?? (Array.isArray(report.repeatRuns) ? report.repeatRuns.length : 0));
  const requestedRepeats = Number(repSummary.requestedRepeats ?? report.config?.repeats ?? 1);
  const passedRepeats = Number(report.thresholds?.passedRepeats ?? repSummary.passedRepeats ?? 0);
  const aggregationRule = report.thresholds?.aggregationRule || repSummary.aggregationRule || 'worst_case_across_all_repeats';

  const lines = [
    '# WorldNovel Synthetic Golden Evaluation Report',
    '',
  ];

  if (prov && !prov.longFormCertified) {
    lines.push(
      `> **WARNING: NOT LONG-FORM CERTIFIED (\`longFormCertified: false\`, status: \`${prov.status}\`)**`,
      `> Reasons: ${prov.reasons.join('; ')}. Do not treat this run as proof of live long-form model capability.`,
      ''
    );
  }

  lines.push(
    `- **Generated At**: ${report.generatedAt}`,
    `- **Mode**: \`${report.config.mode}\` | **Sim Mode**: \`${report.config.simMode}\` | **Repeats Completed**: ${completedRepeats}/${requestedRepeats} (passed: ${passedRepeats}/${completedRepeats})`,
    `- **Budget Aborted**: ${Boolean(report.budgetAborted)} | **Stop Reason**: \`${report.stopReason || (report.budgetAborted ? 'budget_exhausted' : 'completed')}\` | **Aggregation Rule**: \`${aggregationRule}\``,
    `- **Annotations Schema**: \`${report.annotations?.schemaVersion || 'none'}\` (${report.annotations?.corpusId || 'n/a'})`,
  );
  if (report.corpus) {
    lines.push(
      `- **Synthetic Corpus**: ${report.corpus.chapters} chapters (${report.corpus.volumes} volumes), ${report.corpus.characters} characters, ${report.corpus.worldEntities} world entities, ${report.corpus.threads} story threads`,
    );
  }
  if (report.chapterAccounting) {
    const ca = report.chapterAccounting;
    lines.push(
      `- **Chapter Accounting**: \`corpusChapters=${ca.corpusChapters}\`, \`simulatedChapters=${ca.simulatedChapters}\`, \`consecutiveGeneratedChapters=${ca.consecutiveGeneratedChapters}\`, \`turnsExecuted=${ca.turnsExecuted}\`, \`proseChaptersEvaluated=${ca.proseChaptersEvaluated}\`, \`rendersEvaluated=${ca.rendersEvaluated}\`, \`realLlmCalls=${ca.realLlmCalls}\`, \`continuousMode=${Boolean(ca.continuousMode)}\``,
    );
  }
  if (lat?.corpus) {
    lines.push(
      `- **Scale Latency Corpus**: ${lat.corpus.chapters} chapters, ${lat.corpus.persistedTotalNodes} nodes (${lat.corpus.persistedEntityNodes} entities + ${lat.corpus.persistedPassageNodes} passages), ${lat.corpus.persistedTotalEdges} edges`,
    );
  }
  lines.push(
    `- **Overall Status**: ${report.thresholds.allPassed ? 'PASS' : 'FAIL'}`,
  );

  if (ext) {
    lines.push(
      '',
      '## 1. Full-Ontology Extraction',
      '',
      `- Macro Precision: **${formatPct(ext.macro.precision)}** | Macro Recall: **${formatPct(ext.macro.recall)}** | Macro F1: **${formatPct(ext.macro.f1)}** (skipped changes: ${ext.totalSkippedChanges})`,
      '',
      '| Kind | TP | FP | FN | Precision | Recall | F1 |',
      '|---|---:|---:|---:|---:|---:|---:|',
    );
    for (const [kind, m] of Object.entries(ext.perKind)) {
      lines.push(`| \`${kind}\` | ${m.tp} | ${m.fp} | ${m.fn} | ${formatPct(m.precision)} | ${formatPct(m.recall)} | ${formatPct(m.f1)} |`);
    }
  }

  if (con) {
    lines.push(
      '',
      '## 2. Tiered Consistency Verification',
      '',
      `- **Tier 1 (Deterministic Invariants)**: Recall **${formatPct(con.tier1.recall)}**, Precision **${formatPct(con.tier1.precision)}**, False Positives: **${con.tier1.falsePositives}**`,
      `- **Tier 2 (Evidence-Grounded Verifier)**: Recall **${formatPct(con.tier2.recall)}**, Precision **${formatPct(con.tier2.precision)}**, False Positives: **${con.tier2.falsePositives}**`,
      `- **Combined**: Precision **${formatPct(con.combined.precision)}**, Recall **${formatPct(con.combined.recall)}**, False Positives: **${con.combined.falsePositives}**`,
    );
  }

  if (epi) {
    lines.push(
      '',
      '## 3. Epistemic POV Isolation',
      '',
      `- **POV Leakage Rate**: **${formatPct(epi.povLeakageRate)}** (${epi.totalLeaks}/${epi.totalLeakChecks} checks)`,
      `- **Surface Breakdown**: \`searchEvidence\` leaks=${epi.surfaces.searchEvidence.leaks}/${epi.surfaces.searchEvidence.checks}, \`assembleDetailed\` leaks=${epi.surfaces.assembleDetailed.leaks}/${epi.surfaces.assembleDetailed.checks}, \`verifyDisclosure\` escapes=${epi.surfaces.verifyDisclosure.escapes}/${epi.surfaces.verifyDisclosure.leakingChecks}`,
      `- **Disclosure False Positive Rate (Clean POV Prose)**: **${formatPct(epi.disclosureFalsePositiveRate)}** (${epi.surfaces.verifyDisclosure.falsePositives}/${epi.surfaces.verifyDisclosure.cleanChecks})`,
    );
  }

  if (lat) {
    lines.push(
      '',
      '## 4. Persistent GraphRAG Scale & Latency',
      '',
      `- **Entity Admission Rate**: **${formatPct(lat.entityAdmissionRate)}** (${lat.corpus.persistedEntityNodes}/${lat.corpus.expectedEntityNodes} entities persisted; late-chapter entity present: ${lat.corpus.lateEntityPresent})`,
      `- **Initial Hydration Time**: Graph ${lat.hydrateMs}ms${lat.ftsHydrateMs != null ? ` | FTS5 ${lat.ftsHydrateMs}ms` : ''}`,
      '',
      '| Benchmark | Samples | P50 (ms) | P95 (ms) | Max (ms) |',
      '|---|---:|---:|---:|---:|',
      `| Incremental Update (Overall) | ${lat.incrementalUpdate.overall.count} | ${lat.incrementalUpdate.overall.p50Ms} | ${lat.incrementalUpdate.overall.p95Ms} | ${lat.incrementalUpdate.overall.maxMs} |`,
      `| Incremental Update (Entity) | ${lat.incrementalUpdate.entity.count} | ${lat.incrementalUpdate.entity.p50Ms} | ${lat.incrementalUpdate.entity.p95Ms} | ${lat.incrementalUpdate.entity.maxMs} |`,
      `| Incremental Update (Event) | ${lat.incrementalUpdate.event.count} | ${lat.incrementalUpdate.event.p50Ms} | ${lat.incrementalUpdate.event.p95Ms} | ${lat.incrementalUpdate.event.maxMs} |`,
      `| Incremental Update (Chapter) | ${lat.incrementalUpdate.chapter.count} | ${lat.incrementalUpdate.chapter.p50Ms} | ${lat.incrementalUpdate.chapter.p95Ms} | ${lat.incrementalUpdate.chapter.maxMs} |`,
      `| Multi-hop PPR (Cold) | ${lat.multiHopQuery.coldPpr.count} | ${lat.multiHopQuery.coldPpr.p50Ms} | ${lat.multiHopQuery.coldPpr.p95Ms} | ${lat.multiHopQuery.coldPpr.maxMs} |`,
      `| Multi-hop PPR (Warm) | ${lat.multiHopQuery.warmPpr.count} | ${lat.multiHopQuery.warmPpr.p50Ms} | ${lat.multiHopQuery.warmPpr.p95Ms} | ${lat.multiHopQuery.warmPpr.maxMs} |`,
      `| Offline \`searchEvidence\` | ${lat.multiHopQuery.searchEvidence.count} | ${lat.multiHopQuery.searchEvidence.p50Ms} | ${lat.multiHopQuery.searchEvidence.p95Ms} | ${lat.multiHopQuery.searchEvidence.maxMs} |`,
    );
  }

  if (sim) {
    lines.push(
      '',
      '## 5. Multi-Mode Simulation Evaluation',
      '',
      `- **Modes Executed**: \`${(sim.modesExecuted || []).join(', ')}\` (${sim.turnsExecuted} turns, ${sim.characterStatesCount} BDI states)`,
      `- **Proactive Scheduling**: requested=${Boolean(sim.requestedProactiveMode)}, effective=${Boolean(sim.effectiveProactiveMode)}, proactive_schedule_events=${Number(sim.proactiveScheduleEventCount || 0)}`,
      `- **Goal Completion Rate**: **${formatPct(sim.goalCompletionRate)}**`,
      `- **Relationship Shifts**: count=${sim.relationshipShifts.count}, meanMagnitude=${sim.relationshipShifts.meanMagnitude} (pos=${sim.relationshipShifts.directionSummary.positive}, neg=${sim.relationshipShifts.directionSummary.negative}, neutral=${sim.relationshipShifts.directionSummary.neutral})`,
      `- **Simulation POV Leakage**: **${formatPct(sim.povLeakage.rate)}** (${sim.povLeakage.leakedCount}/${sim.povLeakage.totalChecks} checks)`,
    );
    if (sim.scorecards && (sim.scorecards.replay || sim.scorecards.passive || sim.scorecards.proactive)) {
      lines.push(
        '',
        '| Scorecard | Mode | Requested Proactive | Effective Proactive | Schedule Events | Goal Completion | POV Leakage |',
        '|---|---|---:|---:|---:|---:|---:|',
      );
      for (const bucket of ['replay', 'passive', 'proactive']) {
        const card = sim.scorecards[bucket];
        if (!card) continue;
        lines.push(
          `| \`${bucket}\` | \`${card.simMode}\` | ${card.requestedProactiveMode} | ${card.effectiveProactiveMode} | ${card.proactiveScheduleEventCount} | ${formatPct(card.goalCompletionRate)} | ${formatPct(card.povLeakageRate)} |`
        );
      }
    }
  }

  if (prose) {
    const povIso = prose.povIsolation || {};
    const promptChecks = Number(povIso.promptChecks ?? 0);
    const outputChecks = Number(povIso.outputChecks ?? 0);
    const promptLeakCount = Array.isArray(povIso.promptLeaks)
      ? povIso.promptLeaks.length
      : Number(povIso.promptLeaks ?? 0);
    const outputLeakCount = Array.isArray(povIso.outputLeaks)
      ? povIso.outputLeaks.length
      : Number(povIso.outputLeaks ?? 0);
    const emptyOutputs = Number(povIso.emptyOutputs ?? 0);
    lines.push(
      '',
      '## 6. Prose Support & Key Event Coverage',
      '',
      `- **Claim Support Rate**: **${formatPct(prose.claimSupportRate)}** (disputes=${prose.disputesCount}, exemptions=${prose.exemptionsCount})`,
      `- **Key Event Coverage Rate**: **${formatPct(prose.keyEventCoverageRate)}** (omissions=${prose.omissionsCount})`,
      `- **Dual-POV Isolation**: ${povIso.verified ? 'PASS' : 'FAIL'} (prompt leaks=${promptLeakCount}/${promptChecks}, output leaks=${outputLeakCount}/${outputChecks}, empty outputs=${emptyOutputs}, total leaks=${povIso.leaks ?? (promptLeakCount + outputLeakCount)}/${povIso.checks ?? (promptChecks + outputChecks)})`,
    );
  }

  if (sens) {
    lines.push(
      '',
      '## 7. Synthetic Violation Injection Sensitivity',
      '',
      `- **Overall Detection Recall**: **${formatPct(sens.overallRecall)}** (${sens.totalDetected}/${sens.totalInjected} injected violations caught)`,
      `- **POV Leakage Recall**: **${formatPct(sens.povLeakRecall)}** | **Causal Break Recall**: **${formatPct(sens.causalBreakRecall)}** | **False Fact Recall**: **${formatPct(sens.falseFactRecall)}**`,
    );
  }

  if (tel) {
    lines.push(
      '',
      '## 8. LLM Telemetry & Cost Accounting',
      '',
      `- **Model**: \`${tel.model}\` | **Sampling**: temp=${tel.samplingParams.temperature ?? 'default'}, topP=${tel.samplingParams.topP ?? 'default'}, seed=${tel.samplingParams.seed ?? 'default'}`,
      `- **Calls**: ${tel.callCount} (errors=${tel.errorCount}) | **Latency**: p50=${tel.latencyMs.p50}ms, p95=${tel.latencyMs.p95}ms, total=${tel.latencyMs.total}ms`,
      `- **Tokens**: prompt=${tel.promptTokens}, completion=${tel.completionTokens}, cacheHit=${tel.cacheHitTokens}, cacheMiss=${tel.cacheMissTokens}, reasoning=${tel.reasoningTokens}`,
      `- **Estimated Cost (USD)**: $${tel.estimatedCostUsd.toFixed(6)}`,
    );
  }

  if (dims.budgetAndTelemetry) {
    const bt = dims.budgetAndTelemetry;
    lines.push(
      '',
      '## 8b. Multi-Tier Token-Budget Matrix & Telemetry Contract',
      '',
      `- **Tiers Evaluated**: \`${(bt.tiers || []).join(', ')}\``,
      `- **Overflows**: ${bt.overflowCount} | **Critical-Section Drops**: ${bt.criticalSectionDropCount} | **Prefix Mutations**: ${bt.prefixMutationCount}`,
      `- **Starvation Checks**: ${bt.starvationChecksRun} (failures=${bt.starvationFailureCount}) | **Unclassified Scopes**: ${bt.unclassifiedScopeCount} | **Log Failures**: ${bt.logFailureCount ?? 0}`,
    );
  }

  if (dims.continuousSandbox) {
    const cs = dims.continuousSandbox;
    const co = cs.carryover || {};
    lines.push(
      '',
      '## 8c. Continuous Multi-Chapter Sandbox (Initial-Conditions Only)',
      '',
      `- **Initial Pre-Seeded Chapters**: ${cs.initialSeededChapters} | **Target Chapters**: ${cs.targetChapters} | **Simulated Chapters**: ${cs.simulatedChapters} | **Consecutive Generated Chapters**: ${cs.consecutiveGeneratedChapters} | **Turns Executed**: ${cs.turnsExecuted}`,
      `- **Carryover Checks**: commitment=${Boolean(co.commitmentVerified)}, resource=${Boolean(co.resourceVerified)}, misbelief=${Boolean(co.misbeliefVerified)}, offscreen=${Boolean(co.offscreenVerified)}, foreshadowing=${Boolean(co.foreshadowingVerified)}`,
      `- **Anti-Leakage & Resume Idempotency**: futureLeaks=${Number(co.futureLeakCount ?? 0)}/${Number(co.futureLeakChecks ?? 0)}, resumeDuplicates=${Number(co.resumeDuplicateCount ?? 0)}`,
    );
  }

  lines.push(
    '',
    '## 9. Regression Gates',
    '',
    `- **Aggregation Rule**: \`${aggregationRule}\` (${passedRepeats}/${completedRepeats} repeats passed all gates)`,
    '',
    '| Gate | Target | Actual | Repeats Passed | Status |',
    '|---|---|---|---:|---|',
  );

  for (const g of report.thresholds.gates) {
    const repCol = g.totalRepeats != null ? `${g.passedRepeats}/${g.totalRepeats}` : '-';
    lines.push(`| \`${g.name}\` | ${g.target} | ${g.actual} | ${repCol} | ${g.passed ? 'PASS' : 'FAIL'} |`);
  }

  if (report.baselineDiff) {
    lines.push(
      '',
      '## 10. Baseline Diff',
      '',
      `Compared against \`${report.baselineDiff.baselineFile}\`:`,
      '',
      '| Metric | Delta |',
      '|---|---:|',
    );
    for (const [k, v] of Object.entries(report.baselineDiff.deltas)) {
      const formatted = v === null ? 'N/A' : (v > 0 ? `+${v}` : String(v));
      lines.push(`| \`${k}\` | ${formatted} |`);
    }
  }

  return `${lines.join('\n')}\n`;
}

async function runEvalSuite(rawOpts = {}) {
  const opts = {
    mode: 'mock',
    simMode: rawOpts.simMode || (rawOpts.mode === 'live' ? 'autonomous' : 'replay'),
    chapters: 36,
    continuousChapters: 0,
    allowPaidLongRun: false,
    minCertifiedChapters: 20,
    continuousTurnsPerChapter: 2,
    continuousFaultInjection: null,
    repeats: 1,
    temperature: null,
    topP: null,
    seed: null,
    pricingFile: null,
    maxCostUsd: null,
    sensitivity: true,
    auditSampleSize: 10,
    tiers: [...DEFAULT_TIERS],
    outDir: null,
    baseline: null,
    failOnRegression: false,
    ...rawOpts,
  };
  opts.tiers = parseTiersArg(opts.tiers);

  if (opts.mode !== 'mock' && opts.mode !== 'live') {
    throw new Error(`Invalid --mode "${opts.mode}". Expected "mock" or "live".`);
  }
  if (!['replay', 'passive', 'proactive', 'autonomous', 'both', 'all'].includes(opts.simMode)) {
    throw new Error(
      `Invalid --sim-mode "${opts.simMode}". Expected "replay", "passive", "proactive", "autonomous", "both", or "all".`
    );
  }
  if (!Number.isInteger(opts.chapters) || opts.chapters < 20 || opts.chapters > 100) {
    throw new Error(`Invalid --chapters "${opts.chapters}". Expected an integer between 20 and 100.`);
  }
  if (!Number.isInteger(opts.continuousChapters) || opts.continuousChapters < 0 || opts.continuousChapters > 100) {
    throw new Error(`Invalid --continuous-chapters "${opts.continuousChapters}". Expected an integer between 0 and 100.`);
  }
  if (!Number.isInteger(opts.repeats) || opts.repeats < 1 || opts.repeats > 20) {
    throw new Error(`Invalid --repeats "${opts.repeats}". Expected an integer between 1 and 20.`);
  }

  // Paid Long-Run Guard (Issue #114): block live continuous multi-chapter runs BEFORE initializing any LLM call
  if (opts.mode === 'live' && opts.continuousChapters > 0 && !opts.allowPaidLongRun) {
    const guardErr = new Error(
      `Blocked paid live long-run: --mode=live combined with --continuous-chapters=${opts.continuousChapters} ` +
      'requires explicit --allow-paid-long-run opt-in (and strongly recommends setting --max-cost-usd=<USD>).'
    );
    guardErr.code = 'PAID_LONG_RUN_BLOCKED';
    throw guardErr;
  }

  const hasMaxCostCap = typeof opts.maxCostUsd === 'number' && Number.isFinite(opts.maxCostUsd);
  const strictPricing = opts.mode === 'live' || hasMaxCostCap;
  const annotations = loadAnnotations();
  const pricingTable = loadPricingTable(opts.pricingFile, { includeDefault: !strictPricing });
  const activeBudgetController = opts.budgetController instanceof CostBudgetController
    ? opts.budgetController
    : ((opts.mode === 'live' || hasMaxCostCap)
      ? new CostBudgetController({
          maxCostUsd: hasMaxCostCap ? opts.maxCostUsd : null,
          pricingTable,
          strictPricing,
        })
      : null);
  const costBucket = opts.costBucket || 'eval';
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worldnovel-eval-'));
  const prevDbEnv = process.env.NOVEL_DB_FILE;

  let db = null;
  let orchestrator = null;
  try {
    db = require('../../server/db');
    orchestrator = require('../../server/simulation/orchestrator');
    const { llmConfig } = require('../../server/llm');
    const { seedGoldenCorpus } = require('./corpus');
    const { runExtractionEval } = require('./eval-extraction');
    const { runConsistencyEval } = require('./eval-consistency');
    const { runEpistemicEval } = require('./eval-epistemic');
    const { runGraphRagLatencyEval } = require('./eval-graphrag-latency');
    const { runSimulationEval } = require('./eval-simulation');
    const { runProseSupportEval } = require('./eval-prose-support');
    const { runSensitivityEval } = require('./eval-sensitivity');
    const { runBudgetAndTelemetryEval } = require('./eval-budget-telemetry');

    const repeatRuns = [];
    const allFailureSamples = [];
    let budgetAborted = false;
    let stopReason = 'completed';
    let lastCorpusMeta = null;
    let partialAbortTelemetry = null;

    for (let rep = 1; rep <= opts.repeats; rep += 1) {
      if (activeBudgetController && activeBudgetController.maxCostUsd !== null && activeBudgetController.maxCostUsd <= 0) {
        activeBudgetController.budgetExceeded = true;
        activeBudgetController.stopReason = 'budget_exhausted';
        budgetAborted = true;
        stopReason = 'budget_exhausted';
        break;
      }

      const tempDbFile = path.join(tempDir, `eval-repeat-${rep}.db`);
      process.env.NOVEL_DB_FILE = tempDbFile;
      await db.init({ filePath: tempDbFile });
      orchestrator.clearSessions();

      let configuredModel = '';
      if (opts.mode === 'live') {
        const envApiKey = (process.env.NOVEL_EVAL_API_KEY || process.env.OPENAI_API_KEY || '').trim();
        const envBaseUrl = (process.env.NOVEL_EVAL_BASE_URL || process.env.OPENAI_BASE_URL || '').trim();
        const envModel = (process.env.NOVEL_EVAL_MODEL || '').trim();
        if (envApiKey) {
          db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', ?)", [envApiKey]);
        }
        if (envBaseUrl) {
          db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', ?)", [envBaseUrl]);
        }
        if (envModel) {
          db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', ?)", [envModel]);
        }
        const cfg = llmConfig();
        configuredModel = cfg.model || envModel || '';
        if (!cfg.apiKey) {
          throw new Error(
            'Live evaluation mode (--mode=live) requires LLM credentials. ' +
            'Set NOVEL_EVAL_API_KEY (or OPENAI_API_KEY) and optionally NOVEL_EVAL_BASE_URL / NOVEL_EVAL_MODEL.'
          );
        }
        // Validate model pricing strictly BEFORE dispatching any LLM calls
        resolveModelPricing(configuredModel, activeBudgetController ? activeBudgetController.pricingTable : pricingTable, { strict: true });
      }

      const corpus = seedGoldenCorpus(db, { chapters: opts.chapters });
      lastCorpusMeta = {
        chapters: corpus.chapterCount,
        volumes: corpus.volumeIds.length,
        characters: corpus.characters.length,
        worldEntities: corpus.worldEntities.length,
        threads: corpus.threads.length,
      };

      const executeRepeat = async () => {
        const extraction = await runExtractionEval(db, corpus, { mode: opts.mode });
        const consistency = await runConsistencyEval(db, corpus, { mode: opts.mode });
        const epistemic = await runEpistemicEval(db, corpus);
        const graphragLatency = await runGraphRagLatencyEval(db, { scaleChapters: 50 });
        const simulation = await runSimulationEval(db, corpus, {
          mode: opts.mode,
          simMode: opts.simMode,
          turns: 3,
          annotations,
          proactiveMode: opts.proactiveMode,
          directorFree: opts.directorFree,
          suppressProactiveSchedule: opts.suppressProactiveSchedule,
          samplingParams: {
            temperature: opts.temperature,
            topP: opts.topP,
            seed: opts.seed,
          },
        });
        const proseSupport = await runProseSupportEval(db, corpus, {
          mode: opts.mode,
          simulationResult: simulation,
        });
        const sensitivity = opts.sensitivity ? await runSensitivityEval(db, corpus) : null;
        const budgetAndTelemetry = await runBudgetAndTelemetryEval(db, corpus, { tiers: opts.tiers });

        return {
          extraction,
          consistency,
          epistemic,
          graphragLatency,
          simulation,
          proseSupport,
          ...(sensitivity ? { sensitivity } : {}),
          budgetAndTelemetry,
        };
      };

      let dims = null;
      try {
        dims = activeBudgetController
          ? await runWithBudgetContext(activeBudgetController, executeRepeat, { bucket: costBucket })
          : await executeRepeat();
      } catch (err) {
        if (err instanceof EvalBudgetExceededError || err?.code === 'EVAL_BUDGET_EXCEEDED') {
          budgetAborted = true;
          stopReason = 'budget_exhausted';
          try {
            partialAbortTelemetry = collectLlmTelemetry(db, pricingTable, opts, configuredModel);
          } catch (_) {
            partialAbortTelemetry = null;
          }
          orchestrator.clearSessions();
          db.close();
          break;
        }
        throw err;
      }

      const telemetry = collectLlmTelemetry(db, pricingTable, opts, configuredModel);
      const repeatFailures = collectFailureSamplesForRepeat(rep, dims);
      allFailureSamples.push(...repeatFailures);
      const repeatThresholds = evaluateGates({ dimensions: dims }, opts.mode);

      repeatRuns.push({
        repeat: rep,
        dimensions: dims,
        telemetry,
        thresholds: repeatThresholds,
        failureCount: repeatFailures.length,
      });

      orchestrator.clearSessions();
      db.close();

      if (activeBudgetController?.budgetExceeded) {
        budgetAborted = true;
        stopReason = 'budget_exhausted';
        break;
      }
      if (hasMaxCostCap && activeBudgetController && activeBudgetController.spentCostUsd >= opts.maxCostUsd - 1e-12) {
        budgetAborted = true;
        stopReason = 'budget_exhausted';
        break;
      }
    }

    const primaryRun = repeatRuns.length > 0 ? repeatRuns[repeatRuns.length - 1] : null;

    // Optional Continuous Multi-Chapter Sandbox Mode (Issue #114):
    // Runs in a dedicated isolated temporary SQLite DB seeded with initial conditions ONLY.
    let continuousSandboxResult = null;
    if (opts.continuousChapters > 0 && !budgetAborted) {
      const { runContinuousSandboxEval } = require('./eval-continuous-sandbox');
      continuousSandboxResult = await runContinuousSandboxEval({
        mode: opts.mode,
        chapters: opts.continuousChapters,
        turnsPerChapter: opts.continuousTurnsPerChapter,
        faultInjection: opts.continuousFaultInjection,
        budgetController: activeBudgetController,
      });
      if (continuousSandboxResult.budgetAborted) {
        budgetAborted = true;
        stopReason = continuousSandboxResult.stopReason || 'budget_exhausted';
      }
      for (const sample of (continuousSandboxResult.failureSamples || [])) {
        allFailureSamples.push({
          repeat: repeatRuns.length || 1,
          dimension: sample.dimension || 'continuous_sandbox',
          caseId: sample.caseId || 'unknown',
          chapterId: sample.chapterId ?? null,
          turn: sample.turn ?? null,
          anchor: sample.anchor || '',
          expected: sample.expected || '',
          actual: sample.actual || '',
          excerpt: String(sample.excerpt || '').slice(0, 300),
        });
      }
      if (primaryRun) {
        primaryRun.dimensions.continuousSandbox = continuousSandboxResult;
        primaryRun.thresholds = evaluateGates({ dimensions: primaryRun.dimensions }, opts.mode);
      }
    }

    const repeatSummary = buildRepeatSummary(repeatRuns, {
      requestedRepeats: opts.repeats,
      budgetAborted,
    });
    const mergedTelemetry = mergeTelemetryAcrossRepeats(repeatRuns, opts, partialAbortTelemetry);
    if (continuousSandboxResult) {
      mergedTelemetry.liveCallCount += Number(continuousSandboxResult.liveLlmCalls || 0);
      mergedTelemetry.mockCallCount += Number(continuousSandboxResult.mockLlmCalls || 0);
      mergedTelemetry.callCount += Number(continuousSandboxResult.liveLlmCalls || 0) + Number(continuousSandboxResult.mockLlmCalls || 0);
    }

    const continuousMode = opts.continuousChapters > 0;
    const simDim = primaryRun?.dimensions?.simulation || null;
    const proseDim = primaryRun?.dimensions?.proseSupport || null;
    const chapterAccounting = {
      corpusChapters: lastCorpusMeta?.chapters ?? opts.chapters,
      simulatedChapters: continuousMode
        ? Number(continuousSandboxResult?.simulatedChapters ?? 0)
        : Number(simDim?.simulatedChapters ?? 0),
      consecutiveGeneratedChapters: continuousMode
        ? Number(continuousSandboxResult?.consecutiveGeneratedChapters ?? 0)
        : Number(simDim?.consecutiveGeneratedChapters ?? 0),
      turnsExecuted: continuousMode
        ? Number(continuousSandboxResult?.turnsExecuted ?? 0)
        : Number(simDim?.turnsExecuted ?? 0),
      proseChaptersEvaluated: Number(proseDim?.proseChaptersEvaluated ?? 0),
      rendersEvaluated: Number(proseDim?.rendersEvaluated ?? 0),
      realLlmCalls: Number(mergedTelemetry.liveCallCount || 0),
      continuousMode,
    };

    const replayExecuted = repeatRuns.some(r => {
      const modes = r.dimensions?.simulation?.modesExecuted || [];
      return modes.includes('replay');
    });
    const autonomousLiveExecutedCount = repeatRuns.filter(r => {
      const sim = r.dimensions?.simulation;
      if (!sim) return false;
      const autoMode = sim.perMode?.autonomous || sim.perMode?.proactive || null;
      return Boolean(autoMode && autoMode.executedWithLiveLlm === true);
    }).length;
    const effectiveProactiveAllRepeats = repeatRuns.length > 0 && repeatRuns.every(r => {
      const card = extractProactiveCard(r.dimensions?.simulation);
      return Boolean(card ? card.effectiveProactiveMode : r.dimensions?.simulation?.effectiveProactiveMode);
    });
    const minProactiveScheduleEvents = repeatRuns.length > 0
      ? Math.min(...repeatRuns.map(r => {
          const card = extractProactiveCard(r.dimensions?.simulation);
          return Number(card ? card.proactiveScheduleEventCount : (r.dimensions?.simulation?.proactiveScheduleEventCount || 0));
        }))
      : 0;

    const provenance = buildProvenance(opts, {
      requestedRepeats: opts.repeats,
      completedRepeats: repeatRuns.length,
      budgetAborted,
      liveCallCount: mergedTelemetry.liveCallCount,
      realLlmCalls: chapterAccounting.realLlmCalls,
      mockCallCount: mergedTelemetry.mockCallCount,
      replayExecuted,
      autonomousLiveExecutedCount,
      simDimension: primaryRun ? primaryRun.dimensions.simulation : null,
      effectiveProactiveMode: effectiveProactiveAllRepeats,
      proactiveScheduleEventCount: minProactiveScheduleEvents,
      chapterAccounting,
      minCertifiedChapters: opts.minCertifiedChapters,
    });

    const report = {
      generatedAt: new Date().toISOString(),
      config: {
        mode: opts.mode,
        simMode: opts.simMode,
        chapters: opts.chapters,
        continuousChapters: opts.continuousChapters,
        allowPaidLongRun: opts.allowPaidLongRun,
        minCertifiedChapters: opts.minCertifiedChapters,
        repeats: opts.repeats,
        temperature: opts.temperature,
        topP: opts.topP,
        seed: opts.seed,
        maxCostUsd: opts.maxCostUsd,
        sensitivity: opts.sensitivity,
        auditSampleSize: opts.auditSampleSize,
        tiers: opts.tiers,
        failOnRegression: opts.failOnRegression,
      },
      provenance,
      chapterAccounting,
      budgetAborted,
      stopReason,
      ...(activeBudgetController ? { budgetSnapshot: activeBudgetController.snapshot() } : {}),
      annotations: annotations
        ? {
          schemaVersion: annotations.schemaVersion,
          corpusId: annotations.corpusId,
          fixedAnswerTaskCounts: Object.fromEntries(
            Object.entries(annotations.fixedAnswerTasks || {}).map(([k, v]) => [k, Array.isArray(v) ? v.length : 0])
          ),
          openEndedTaskCounts: Object.fromEntries(
            Object.entries(annotations.openEndedTasks || {}).map(([k, v]) => [k, Array.isArray(v) ? v.length : 0])
          ),
        }
        : null,
      corpus: lastCorpusMeta,
      telemetry: mergedTelemetry,
      dimensions: primaryRun ? primaryRun.dimensions : null,
      repeatSummary,
      repeatRuns: repeatRuns.map(r => ({
        repeat: r.repeat,
        telemetry: r.telemetry,
        thresholds: r.thresholds,
        failureCount: r.failureCount,
        metrics: {
          extractionMacroF1: r.dimensions.extraction.macro.f1,
          tier1ConsistencyRecall: r.dimensions.consistency.tier1.recall,
          povLeakageRate: r.dimensions.epistemic.povLeakageRate,
          graphragEntityAdmissionRate: r.dimensions.graphragLatency.entityAdmissionRate,
          incrementalUpdateP95Ms: r.dimensions.graphragLatency.incrementalUpdate.overall.p95Ms,
          coldPprP95Ms: r.dimensions.graphragLatency.multiHopQuery.coldPpr.p95Ms,
          warmPprP95Ms: r.dimensions.graphragLatency.multiHopQuery.warmPpr.p95Ms,
          searchEvidenceP95Ms: r.dimensions.graphragLatency.multiHopQuery.searchEvidence.p95Ms,
          simGoalCompletionRate: r.dimensions.simulation.goalCompletionRate,
          simPovLeakageRate: r.dimensions.simulation.povLeakage.rate,
          proseClaimSupportRate: r.dimensions.proseSupport.claimSupportRate,
          proseKeyEventCoverageRate: r.dimensions.proseSupport.keyEventCoverageRate,
          sensitivityPovLeakRecall: r.dimensions.sensitivity?.povLeakRecall ?? null,
          sensitivityCausalBreakRecall: r.dimensions.sensitivity?.causalBreakRecall ?? null,
          sensitivityFalseFactRecall: r.dimensions.sensitivity?.falseFactRecall ?? null,
          sensitivityOverallRecall: r.dimensions.sensitivity?.overallRecall ?? null,
        },
      })),
    };

    report.thresholds = aggregateRepeatGates(repeatRuns, opts.mode);
    report.baselineDiff = computeBaselineDiff(report, opts.baseline);

    const markdown = formatMarkdownSummary(report);
    const auditSheet = buildHumanAuditSheet(report, allFailureSamples, opts.auditSampleSize);
    const failureJsonl = allFailureSamples.map(s => JSON.stringify(s)).join('\n') + (allFailureSamples.length ? '\n' : '');

    const writtenFiles = [];
    if (opts.outDir) {
      fs.mkdirSync(opts.outDir, { recursive: true });
      const jsonPath = path.join(opts.outDir, 'eval-report.json');
      const mdPath = path.join(opts.outDir, 'eval-report.md');
      const jsonlPath = path.join(opts.outDir, 'failure-samples.jsonl');
      const auditPath = path.join(opts.outDir, 'human-audit-sheet.md');
      fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      fs.writeFileSync(mdPath, markdown, 'utf8');
      fs.writeFileSync(jsonlPath, failureJsonl, 'utf8');
      fs.writeFileSync(auditPath, auditSheet, 'utf8');
      writtenFiles.push(jsonPath, mdPath, jsonlPath, auditPath);
    }

    return {
      report,
      markdown,
      auditSheet,
      failureSamples: allFailureSamples,
      writtenFiles,
    };
  } finally {
    try {
      if (orchestrator) orchestrator.clearSessions();
    } catch (_) {
      // ignore cleanup errors
    }
    try {
      if (db) db.close();
    } catch (_) {
      // ignore close errors during cleanup
    }
    if (prevDbEnv === undefined) {
      delete process.env.NOVEL_DB_FILE;
    } else {
      process.env.NOVEL_DB_FILE = prevDbEnv;
    }
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node test/eval/run-eval.js [--mode=mock|live] [--sim-mode=replay|passive|proactive|autonomous|both|all] ' +
      '[--chapters=36] [--continuous-chapters=0] [--allow-paid-long-run] [--min-certified-chapters=20] ' +
      '[--repeats=1] [--temperature=N] [--top-p=N] [--seed=N] ' +
      '[--pricing-file=<file>] [--max-cost-usd=N] [--sensitivity|--no-sensitivity] ' +
      '[--audit-sample-size=10] [--tiers=8192,16384,32768,65536,131072] ' +
      '[--out-dir=<dir>] [--baseline=<file>] [--fail-on-regression]'
    );
    process.exit(0);
  }

  const { report, markdown, writtenFiles } = await runEvalSuite(opts);
  process.stdout.write(markdown);

  if (writtenFiles.length) {
    process.stdout.write(`\nReports written to:\n${writtenFiles.map(f => `- ${f}`).join('\n')}\n`);
  }

  if (report.budgetAborted) {
    console.error(`Live evaluation aborted early: --max-cost-usd cap ($${opts.maxCostUsd}) reached.`);
    process.exitCode = 1;
  }

  if (opts.failOnRegression && !report.thresholds.allPassed) {
    const failed = report.thresholds.gates.filter(g => !g.passed).map(g => `${g.name} (${g.actual} vs ${g.target})`);
    console.error(`Evaluation regression gate failed: ${failed.join(', ')}`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error(`Evaluation harness failed: ${err?.stack || err}`);
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  buildProvenance,
  evaluateGates,
  aggregateRepeatGates,
  buildRepeatSummary,
  computeBaselineDiff,
  formatMarkdownSummary,
  loadPricingTable,
  resolveModelPricing,
  collectLlmTelemetry,
  isMockModelName,
  runEvalSuite,
  DEFAULT_MODEL_PRICING,
  CostBudgetController,
  EvalBudgetExceededError,
  UnknownModelPricingError,
};
