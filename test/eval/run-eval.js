#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { percentile } = require('./eval-graphrag-latency');
const { DEFAULT_TIERS, parseTiersArg } = require('./eval-budget-telemetry');

const ANNOTATIONS_PATH = path.join(__dirname, 'annotations', 'v1', 'corpus-annotations.json');

// Built-in USD pricing table per 1M tokens (overridable via --pricing-file)
const DEFAULT_MODEL_PRICING = {
  'gpt-4o': { inputPer1M: 2.5, outputPer1M: 10.0, cacheHitPer1M: 1.25, reasoningPer1M: 10.0 },
  'gpt-4o-mini': { inputPer1M: 0.15, outputPer1M: 0.6, cacheHitPer1M: 0.075, reasoningPer1M: 0.6 },
  'gpt-4.1': { inputPer1M: 2.0, outputPer1M: 8.0, cacheHitPer1M: 0.5, reasoningPer1M: 8.0 },
  'gpt-4.1-mini': { inputPer1M: 0.4, outputPer1M: 1.6, cacheHitPer1M: 0.1, reasoningPer1M: 1.6 },
  'deepseek-chat': { inputPer1M: 0.27, outputPer1M: 1.1, cacheHitPer1M: 0.07, reasoningPer1M: 1.1 },
  'deepseek-reasoner': { inputPer1M: 0.55, outputPer1M: 2.19, cacheHitPer1M: 0.14, reasoningPer1M: 2.19 },
  'claude-3-5-sonnet': { inputPer1M: 3.0, outputPer1M: 15.0, cacheHitPer1M: 0.3, reasoningPer1M: 15.0 },
  default: { inputPer1M: 0.5, outputPer1M: 1.5, cacheHitPer1M: 0.125, reasoningPer1M: 1.5 },
};

function parseArgs(argv) {
  const opts = {
    mode: 'mock',
    simMode: null,
    chapters: 36,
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

function loadPricingTable(pricingFile) {
  const table = { ...DEFAULT_MODEL_PRICING };
  if (pricingFile) {
    if (!fs.existsSync(pricingFile)) {
      throw new Error(`Pricing file not found: ${pricingFile}`);
    }
    const custom = JSON.parse(fs.readFileSync(pricingFile, 'utf8'));
    if (custom && typeof custom === 'object') {
      Object.assign(table, custom);
    }
  }
  return table;
}

function resolveModelPricing(modelName, pricingTable) {
  const key = String(modelName || '').trim().toLowerCase();
  if (!key) return pricingTable.default || DEFAULT_MODEL_PRICING.default;
  if (pricingTable[key]) return pricingTable[key];
  for (const [k, v] of Object.entries(pricingTable)) {
    if (k !== 'default' && key.includes(k.toLowerCase())) {
      return v;
    }
  }
  return pricingTable.default || DEFAULT_MODEL_PRICING.default;
}

function collectLlmTelemetry(db, pricingTable, opts, modelFallback = '') {
  let rows = [];
  try {
    rows = db.all('SELECT * FROM llm_calls ORDER BY id ASC');
  } catch (_) {
    rows = [];
  }

  let callCount = 0;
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
    if (row.model) modelsSeen.add(String(row.model));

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
      const price = resolveModelPricing(row.model || modelFallback, pricingTable);
      const billableInput = Math.max(0, pTok - chTok);
      const callCost =
        (billableInput / 1_000_000) * Number(price.inputPer1M || 0) +
        (chTok / 1_000_000) * Number(price.cacheHitPer1M || 0) +
        (cTok / 1_000_000) * Number(price.outputPer1M || 0) +
        (rTok / 1_000_000) * Number(price.reasoningPer1M || 0);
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

function buildRepeatSummary(repeatRuns) {
  const pick = fn => summarizeNumericMetric(repeatRuns.map(fn));
  const pickScorecard = bucket => {
    const cards = repeatRuns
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
  return {
    repeats: repeatRuns.length,
    extractionMacroF1: pick(r => r.dimensions.extraction.macro.f1),
    tier1ConsistencyRecall: pick(r => r.dimensions.consistency.tier1.recall),
    tier2ConsistencyRecall: pick(r => r.dimensions.consistency.tier2.recall),
    povLeakageRate: pick(r => r.dimensions.epistemic.povLeakageRate),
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
    sensitivityOverallRecall: pick(r => r.dimensions.sensitivity?.overallRecall),
    estimatedCostUsd: pick(r => r.telemetry.estimatedCostUsd),
  };
}

function mergeTelemetryAcrossRepeats(repeatRuns, opts) {
  const latencies = [];
  let callCount = 0;
  let errorCount = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let reasoningTokens = 0;
  let totalLatencyMs = 0;
  let estimatedCostUsd = 0;
  const models = new Set();

  for (const run of repeatRuns) {
    const t = run.telemetry;
    if (t.model) models.add(t.model);
    callCount += t.callCount;
    errorCount += t.errorCount;
    promptTokens += t.promptTokens;
    completionTokens += t.completionTokens;
    cacheHitTokens += t.cacheHitTokens;
    cacheMissTokens += t.cacheMissTokens;
    reasoningTokens += t.reasoningTokens;
    totalLatencyMs += t.latencyMs.total;
    if (t.latencyMs.p50 > 0) latencies.push(t.latencyMs.p50);
    if (t.latencyMs.p95 > 0) latencies.push(t.latencyMs.p95);
    estimatedCostUsd += t.estimatedCostUsd;
  }

  return {
    model: [...models].join(', ') || (opts.mode === 'mock' ? 'mock-deterministic' : 'unknown'),
    samplingParams: {
      temperature: opts.temperature,
      topP: opts.topP,
      seed: opts.seed,
    },
    repeats: repeatRuns.length,
    callCount,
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

function buildProvenance(opts, simDimension = null) {
  const reasons = [];
  const proactiveRequested = ['proactive', 'autonomous', 'both', 'all'].includes(opts.simMode);
  const proactiveCard = extractProactiveCard(simDimension);
  const requestedProactiveMode = proactiveCard
    ? Boolean(proactiveCard.requestedProactiveMode)
    : Boolean(simDimension?.requestedProactiveMode ?? proactiveRequested);
  const effectiveProactiveMode = proactiveCard
    ? Boolean(proactiveCard.effectiveProactiveMode)
    : Boolean(simDimension?.effectiveProactiveMode);
  const proactiveScheduleEventCount = proactiveCard
    ? Number(proactiveCard.proactiveScheduleEventCount || 0)
    : Number(simDimension?.proactiveScheduleEventCount || 0);

  if (opts.mode === 'mock') reasons.push('mode=mock (deterministic offline fixtures)');
  if (opts.repeats < 2) reasons.push(`repeats=${opts.repeats} (< 2 required for variance certification)`);
  if (!proactiveRequested) {
    reasons.push(`simMode=${opts.simMode} (requires proactive/autonomous/both/all)`);
  }
  if (!effectiveProactiveMode) {
    reasons.push('effectiveProactiveMode=false (proactive character scheduling was not active)');
  }
  if (proactiveScheduleEventCount <= 0) {
    reasons.push(`proactiveScheduleEventCount=${proactiveScheduleEventCount} (requires > 0 proactive_schedule events)`);
  }
  const longFormCertified = reasons.length === 0;
  return {
    longFormCertified,
    status: longFormCertified ? 'certified_live' : (opts.mode === 'mock' ? 'mock_only' : 'uncertified_live'),
    reasons,
    mode: opts.mode,
    simMode: opts.simMode,
    repeats: opts.repeats,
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

  return {
    allPassed: gates.every(g => g.passed),
    gates,
  };
}

function computeBaselineDiff(report, baselinePath) {
  if (!baselinePath) return null;
  if (!fs.existsSync(baselinePath)) {
    throw new Error(`Baseline report file not found: ${baselinePath}`);
  }
  const prev = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const curr = report.dimensions;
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

  return samples;
}

function buildHumanAuditSheet(report, failureSamples, auditSampleSize) {
  const maxSamples = Math.max(1, Number(auditSampleSize || 10));
  const failRows = failureSamples.slice(0, Math.ceil(maxSamples / 2));

  const passCandidates = [];
  for (const ch of (report.dimensions.extraction?.chapterResults || [])) {
    passCandidates.push({
      dimension: 'extraction',
      caseId: `ch-${ch.chapterNumber}`,
      status: 'PASS',
      summary: `Chapter ${ch.chapterNumber}: ${ch.proposalsCreated} proposals, skipped=${ch.skippedChanges}`,
    });
  }
  for (const r of (report.dimensions.proseSupport?.renders || [])) {
    passCandidates.push({
      dimension: 'prose_support',
      caseId: r.renderId,
      status: r.disputesCount === 0 && r.omissionsCount === 0 ? 'PASS' : 'REVIEW',
      summary: `POV ${r.povCharacterName}: claimSupport=${formatPct(r.claimSupportRate)}, keyEventCoverage=${formatPct(r.keyEventCoverageRate)}`,
    });
  }
  if (report.dimensions.sensitivity) {
    for (const [cls, info] of Object.entries(report.dimensions.sensitivity.perClass || {})) {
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
  const ext = report.dimensions.extraction;
  const con = report.dimensions.consistency;
  const epi = report.dimensions.epistemic;
  const lat = report.dimensions.graphragLatency;
  const sim = report.dimensions.simulation;
  const prose = report.dimensions.proseSupport;
  const sens = report.dimensions.sensitivity;
  const tel = report.telemetry;
  const prov = report.provenance;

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
    `- **Mode**: \`${report.config.mode}\` | **Sim Mode**: \`${report.config.simMode}\` | **Repeats**: ${report.config.repeats}`,
    `- **Annotations Schema**: \`${report.annotations?.schemaVersion || 'none'}\` (${report.annotations?.corpusId || 'n/a'})`,
    `- **Synthetic Corpus**: ${report.corpus.chapters} chapters (${report.corpus.volumes} volumes), ${report.corpus.characters} characters, ${report.corpus.worldEntities} world entities, ${report.corpus.threads} story threads`,
    `- **Scale Latency Corpus**: ${lat.corpus.chapters} chapters, ${lat.corpus.persistedTotalNodes} nodes (${lat.corpus.persistedEntityNodes} entities + ${lat.corpus.persistedPassageNodes} passages), ${lat.corpus.persistedTotalEdges} edges`,
    `- **Overall Status**: ${report.thresholds.allPassed ? 'PASS' : 'FAIL'}`,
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

  lines.push(
    '',
    '## 2. Tiered Consistency Verification',
    '',
    `- **Tier 1 (Deterministic Invariants)**: Recall **${formatPct(con.tier1.recall)}**, Precision **${formatPct(con.tier1.precision)}**, False Positives: **${con.tier1.falsePositives}**`,
    `- **Tier 2 (Evidence-Grounded Verifier)**: Recall **${formatPct(con.tier2.recall)}**, Precision **${formatPct(con.tier2.precision)}**, False Positives: **${con.tier2.falsePositives}**`,
    `- **Combined**: Precision **${formatPct(con.combined.precision)}**, Recall **${formatPct(con.combined.recall)}**, False Positives: **${con.combined.falsePositives}**`,
    '',
    '## 3. Epistemic POV Isolation',
    '',
    `- **POV Leakage Rate**: **${formatPct(epi.povLeakageRate)}** (${epi.totalLeaks}/${epi.totalLeakChecks} checks)`,
    `- **Surface Breakdown**: \`searchEvidence\` leaks=${epi.surfaces.searchEvidence.leaks}/${epi.surfaces.searchEvidence.checks}, \`assembleDetailed\` leaks=${epi.surfaces.assembleDetailed.leaks}/${epi.surfaces.assembleDetailed.checks}, \`verifyDisclosure\` escapes=${epi.surfaces.verifyDisclosure.escapes}/${epi.surfaces.verifyDisclosure.leakingChecks}`,
    `- **Disclosure False Positive Rate (Clean POV Prose)**: **${formatPct(epi.disclosureFalsePositiveRate)}** (${epi.surfaces.verifyDisclosure.falsePositives}/${epi.surfaces.verifyDisclosure.cleanChecks})`,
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

  if (report.dimensions.budgetAndTelemetry) {
    const bt = report.dimensions.budgetAndTelemetry;
    lines.push(
      '',
      '## 8b. Multi-Tier Token-Budget Matrix & Telemetry Contract',
      '',
      `- **Tiers Evaluated**: \`${(bt.tiers || []).join(', ')}\``,
      `- **Overflows**: ${bt.overflowCount} | **Critical-Section Drops**: ${bt.criticalSectionDropCount} | **Prefix Mutations**: ${bt.prefixMutationCount}`,
      `- **Starvation Checks**: ${bt.starvationChecksRun} (failures=${bt.starvationFailureCount}) | **Unclassified Scopes**: ${bt.unclassifiedScopeCount} | **Log Failures**: ${bt.logFailureCount ?? 0}`,
    );
  }

  lines.push(
    '',
    '## 9. Regression Gates',
    '',
    '| Gate | Target | Actual | Status |',
    '|---|---|---|---|',
  );

  for (const g of report.thresholds.gates) {
    lines.push(`| \`${g.name}\` | ${g.target} | ${g.actual} | ${g.passed ? 'PASS' : 'FAIL'} |`);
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
  if (!Number.isInteger(opts.repeats) || opts.repeats < 1 || opts.repeats > 20) {
    throw new Error(`Invalid --repeats "${opts.repeats}". Expected an integer between 1 and 20.`);
  }

  const annotations = loadAnnotations();
  const pricingTable = loadPricingTable(opts.pricingFile);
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
    let cumulativeCostUsd = 0;
    let budgetAborted = false;
    let lastCorpusMeta = null;

    for (let rep = 1; rep <= opts.repeats; rep += 1) {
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
      }

      const corpus = seedGoldenCorpus(db, { chapters: opts.chapters });
      lastCorpusMeta = {
        chapters: corpus.chapterCount,
        volumes: corpus.volumeIds.length,
        characters: corpus.characters.length,
        worldEntities: corpus.worldEntities.length,
        threads: corpus.threads.length,
      };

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

      const dims = {
        extraction,
        consistency,
        epistemic,
        graphragLatency,
        simulation,
        proseSupport,
        ...(sensitivity ? { sensitivity } : {}),
        budgetAndTelemetry,
      };

      const telemetry = collectLlmTelemetry(db, pricingTable, opts, configuredModel);
      cumulativeCostUsd += telemetry.estimatedCostUsd;

      const repeatFailures = collectFailureSamplesForRepeat(rep, dims);
      allFailureSamples.push(...repeatFailures);

      repeatRuns.push({
        repeat: rep,
        dimensions: dims,
        telemetry,
        failureCount: repeatFailures.length,
      });

      orchestrator.clearSessions();
      db.close();

      if (opts.mode === 'live' && typeof opts.maxCostUsd === 'number' && Number.isFinite(opts.maxCostUsd) && cumulativeCostUsd >= opts.maxCostUsd) {
        budgetAborted = true;
        break;
      }
    }

    const primaryRun = repeatRuns[repeatRuns.length - 1];
    const repeatSummary = buildRepeatSummary(repeatRuns);
    const mergedTelemetry = mergeTelemetryAcrossRepeats(repeatRuns, opts);
    const provenance = buildProvenance(opts, primaryRun.dimensions.simulation);

    const report = {
      generatedAt: new Date().toISOString(),
      config: {
        mode: opts.mode,
        simMode: opts.simMode,
        chapters: opts.chapters,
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
      budgetAborted,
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
      dimensions: primaryRun.dimensions,
      repeatSummary,
      repeatRuns: repeatRuns.map(r => ({
        repeat: r.repeat,
        telemetry: r.telemetry,
        failureCount: r.failureCount,
        metrics: {
          extractionMacroF1: r.dimensions.extraction.macro.f1,
          tier1ConsistencyRecall: r.dimensions.consistency.tier1.recall,
          povLeakageRate: r.dimensions.epistemic.povLeakageRate,
          searchEvidenceP95Ms: r.dimensions.graphragLatency.multiHopQuery.searchEvidence.p95Ms,
          simGoalCompletionRate: r.dimensions.simulation.goalCompletionRate,
          simPovLeakageRate: r.dimensions.simulation.povLeakage.rate,
          proseClaimSupportRate: r.dimensions.proseSupport.claimSupportRate,
          proseKeyEventCoverageRate: r.dimensions.proseSupport.keyEventCoverageRate,
          sensitivityOverallRecall: r.dimensions.sensitivity?.overallRecall ?? null,
        },
      })),
    };

    report.thresholds = evaluateGates(report, opts.mode);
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
      '[--chapters=36] [--repeats=1] [--temperature=N] [--top-p=N] [--seed=N] ' +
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
  buildRepeatSummary,
  computeBaselineDiff,
  formatMarkdownSummary,
  runEvalSuite,
  DEFAULT_MODEL_PRICING,
};
