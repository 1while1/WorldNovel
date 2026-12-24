// Wave 3: Unit tests for eval harness --tiers option and token-budget/telemetry regression gates.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseArgs, evaluateGates } = require('./eval/run-eval');
const { DEFAULT_TIERS, parseTiersArg } = require('./eval/eval-budget-telemetry');

function makePassingReport(btOverrides = {}) {
  return {
    dimensions: {
      extraction: { macro: { f1: 1 } },
      consistency: { tier1: { recall: 1 } },
      epistemic: { povLeakageRate: 0 },
      graphragLatency: {
        entityAdmissionRate: 1,
        incrementalUpdate: { overall: { p95Ms: 10 } },
        multiHopQuery: {
          coldPpr: { p95Ms: 10 },
          warmPpr: { p95Ms: 5 },
          searchEvidence: { p95Ms: 20 },
        },
      },
      simulation: { goalCompletionRate: 1, povLeakage: { rate: 0 } },
      proseSupport: {
        claimSupportRate: 1,
        keyEventCoverageRate: 1,
        povIsolation: {
          promptChecks: 4,
          promptLeaks: [],
          outputChecks: 4,
          outputLeaks: [],
          emptyOutputs: 0,
          leakageRate: 0,
          verified: true,
          checks: 8,
          leaks: 0,
        },
      },
      sensitivity: { povLeakRecall: 1, causalBreakRecall: 1, falseFactRecall: 1 },
      budgetAndTelemetry: {
        tiers: [...DEFAULT_TIERS],
        overflowCount: 0,
        criticalSectionDropCount: 0,
        gracefulDegradationViolationCount: 0,
        prefixMutationCount: 0,
        starvationChecksRun: 5,
        starvationFailureCount: 0,
        telemetryRowsAudited: 31,
        unclassifiedScopeCount: 0,
        logFailureCount: 0,
        ...btOverrides,
      },
    },
  };
}

test('parseArgs supports --tiers option with defaults, deduplication, sorting, and validation', () => {
  const def = parseArgs([]);
  assert.deepEqual(def.tiers, DEFAULT_TIERS);

  const eq = parseArgs(['--tiers=65536,8192,32768,8192']);
  assert.deepEqual(eq.tiers, [8192, 32768, 65536]);

  const spaced = parseArgs(['--tiers', '16384,131072']);
  assert.deepEqual(spaced.tiers, [16384, 131072]);

  assert.throws(() => parseTiersArg('2048'), /Invalid --tiers/);
  assert.throws(() => parseTiersArg('not-a-number'), /Invalid --tiers/);
  assert.throws(() => parseTiersArg('8192.5'), /Invalid --tiers/);
});

test('evaluateGates passes when all Wave 3 budget and telemetry counters are zero', () => {
  const res = evaluateGates(makePassingReport(), 'mock');
  assert.equal(res.allPassed, true);
  const names = res.gates.map(g => g.name);
  for (const required of [
    'budget_matrix_overflow_count',
    'budget_matrix_critical_section_drop_count',
    'budget_matrix_graceful_degradation_violations',
    'budget_matrix_prefix_mutation_count',
    'starvation_fault_failure_count',
    'telemetry_unclassified_scope_count',
    'telemetry_log_failure_count',
  ]) {
    assert.ok(names.includes(required), `missing gate ${required}`);
  }
});

test('evaluateGates fails on any individual Wave 3 budget, starvation, prefix, or telemetry violation', () => {
  const cases = [
    { field: 'overflowCount', gate: 'budget_matrix_overflow_count' },
    { field: 'criticalSectionDropCount', gate: 'budget_matrix_critical_section_drop_count' },
    { field: 'gracefulDegradationViolationCount', gate: 'budget_matrix_graceful_degradation_violations' },
    { field: 'prefixMutationCount', gate: 'budget_matrix_prefix_mutation_count' },
    { field: 'starvationFailureCount', gate: 'starvation_fault_failure_count' },
    { field: 'unclassifiedScopeCount', gate: 'telemetry_unclassified_scope_count' },
    { field: 'logFailureCount', gate: 'telemetry_log_failure_count' },
  ];

  for (const { field, gate } of cases) {
    const res = evaluateGates(makePassingReport({ [field]: 1 }), 'mock');
    assert.equal(res.allPassed, false, `evaluateGates must fail when ${field}=1`);
    const targetGate = res.gates.find(g => g.name === gate);
    assert.ok(targetGate, `gate ${gate} not found`);
    assert.equal(targetGate.passed, false, `gate ${gate} must report passed=false`);
    assert.equal(targetGate.actual, 1);
  }
});
