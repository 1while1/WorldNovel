// Round 5–6 Deterministic Offline Negative & Continuous-Sandbox Tests (GitHub Issues #114 & #62)
// Uses isolated temporary SQLite databases and ZERO live/paid LLM API calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseArgs,
  buildProvenance,
  evaluateGates,
  runEvalSuite,
  CostBudgetController,
} = require('./eval/run-eval');
const {
  runContinuousSandboxEval,
  FUTURE_CHAPTER_CANARY_TOKENS,
} = require('./eval/eval-continuous-sandbox');

test('Issue #114-1: single-chapter run masquerading as multi-chapter is rejected by buildProvenance and reports truthful chapterAccounting', async t => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wn-r5-acct-'));
  t.after(() => {
    if (fs.existsSync(outDir)) fs.rmSync(outDir, { recursive: true, force: true });
  });

  // 1. Live single-chapter run with repeats=2 and realLlmCalls>0 MUST STILL be rejected (longFormCertified: false)
  const singleChapterLive = buildProvenance(
    { mode: 'live', repeats: 2, simMode: 'autonomous', chapters: 20, continuousChapters: 0 },
    {
      requestedRepeats: 2,
      completedRepeats: 2,
      budgetAborted: false,
      liveCallCount: 40,
      realLlmCalls: 40,
      mockCallCount: 0,
      replayExecuted: false,
      autonomousLiveExecutedCount: 2,
      effectiveProactiveMode: true,
      proactiveScheduleEventCount: 6,
      chapterAccounting: {
        corpusChapters: 20,
        simulatedChapters: 1,
        consecutiveGeneratedChapters: 0,
        turnsExecuted: 3,
        realLlmCalls: 40,
        continuousMode: false,
      },
    }
  );
  assert.equal(singleChapterLive.longFormCertified, false);
  assert.equal(singleChapterLive.status, 'uncertified_live');
  assert.ok(singleChapterLive.reasons.some(r => r.includes('continuousMode=false')));
  assert.ok(singleChapterLive.reasons.some(r => r.includes('consecutiveGeneratedChapters=0')));

  // 2. Live continuous run with realLlmCalls === 0 MUST be rejected
  const zeroRealCalls = buildProvenance(
    { mode: 'live', repeats: 2, simMode: 'autonomous', continuousChapters: 20, minCertifiedChapters: 20 },
    {
      requestedRepeats: 2,
      completedRepeats: 2,
      budgetAborted: false,
      liveCallCount: 0,
      realLlmCalls: 0,
      mockCallCount: 0,
      replayExecuted: false,
      autonomousLiveExecutedCount: 2,
      effectiveProactiveMode: true,
      proactiveScheduleEventCount: 6,
      continuousMode: true,
      simulatedChapters: 20,
      consecutiveGeneratedChapters: 20,
    }
  );
  assert.equal(zeroRealCalls.longFormCertified, false);
  assert.ok(zeroRealCalls.reasons.some(r => r.includes('realLlmCalls=0')));

  // 3. Live continuous run with fewer than minCertifiedChapters MUST be rejected
  const tooFewChapters = buildProvenance(
    { mode: 'live', repeats: 2, simMode: 'autonomous', continuousChapters: 5, minCertifiedChapters: 20 },
    {
      requestedRepeats: 2,
      completedRepeats: 2,
      budgetAborted: false,
      liveCallCount: 50,
      realLlmCalls: 50,
      mockCallCount: 0,
      replayExecuted: false,
      autonomousLiveExecutedCount: 2,
      effectiveProactiveMode: true,
      proactiveScheduleEventCount: 6,
      continuousMode: true,
      simulatedChapters: 5,
      consecutiveGeneratedChapters: 5,
    }
  );
  assert.equal(tooFewChapters.longFormCertified, false);
  assert.ok(tooFewChapters.reasons.some(r => r.includes('consecutiveGeneratedChapters=5 (< 20')));

  // 4. Positive control: live continuous run meeting minCertifiedChapters with configurable threshold
  const certifiedConfigurable = buildProvenance(
    { mode: 'live', repeats: 2, simMode: 'autonomous', continuousChapters: 3, minCertifiedChapters: 3 },
    {
      requestedRepeats: 2,
      completedRepeats: 2,
      budgetAborted: false,
      liveCallCount: 30,
      realLlmCalls: 30,
      mockCallCount: 0,
      replayExecuted: false,
      autonomousLiveExecutedCount: 2,
      effectiveProactiveMode: true,
      proactiveScheduleEventCount: 6,
      continuousMode: true,
      simulatedChapters: 3,
      consecutiveGeneratedChapters: 3,
    }
  );
  assert.equal(certifiedConfigurable.longFormCertified, true);
  assert.equal(certifiedConfigurable.status, 'certified_live');
  assert.deepEqual(certifiedConfigurable.reasons, []);

  // 5. Mock 20-chapter eval run reports exact chapterAccounting & proseChaptersEvaluated=1 vs rendersEvaluated=2
  const { report, markdown } = await runEvalSuite({
    mode: 'mock',
    simMode: 'replay',
    chapters: 20,
    repeats: 1,
    sensitivity: false,
    outDir,
  });

  assert.equal(report.corpus.chapters, 20, 'corpus.chapters preserved for backward compatibility');
  assert.equal(report.chapterAccounting.corpusChapters, 20);
  assert.equal(report.chapterAccounting.simulatedChapters, 1);
  assert.equal(report.chapterAccounting.consecutiveGeneratedChapters, 0);
  assert.equal(report.chapterAccounting.turnsExecuted, 3);
  assert.equal(report.chapterAccounting.realLlmCalls, 0);
  assert.equal(report.chapterAccounting.continuousMode, false);
  assert.equal(report.chapterAccounting.proseChaptersEvaluated, 1);
  assert.equal(report.chapterAccounting.rendersEvaluated, 2);
  assert.equal(report.dimensions.proseSupport.proseChaptersEvaluated, 1);
  assert.equal(report.dimensions.proseSupport.rendersEvaluated, 2);
  assert.equal(report.provenance.longFormCertified, false);
  assert.ok(markdown.includes('corpusChapters=20'));
  assert.ok(markdown.includes('simulatedChapters=1'));
  assert.ok(markdown.includes('consecutiveGeneratedChapters=0'));
  assert.ok(markdown.includes('turnsExecuted=3'));
  assert.ok(markdown.includes('realLlmCalls=0'));
});

test('Issue #114-2: continuous 3-chapter mock sandbox happy path chains state across isolated SQLite chapters with zero pre-seeded chapters', async t => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wn-r5-cont3-'));
  t.after(() => {
    if (fs.existsSync(outDir)) fs.rmSync(outDir, { recursive: true, force: true });
  });

  const { report, markdown } = await runEvalSuite({
    mode: 'mock',
    simMode: 'replay',
    chapters: 20,
    continuousChapters: 3,
    repeats: 1,
    sensitivity: false,
    outDir,
  });

  const cs = report.dimensions.continuousSandbox;
  assert.ok(cs, 'dimensions.continuousSandbox must be present');
  assert.equal(cs.initialSeededChapters, 0, 'sandbox must start with zero pre-seeded chapters');
  assert.equal(cs.targetChapters, 3);
  assert.equal(cs.simulatedChapters, 3);
  assert.equal(cs.consecutiveGeneratedChapters, 3);
  assert.equal(cs.turnsExecuted, 6);
  assert.equal(cs.allChecksPassed, true);
  assert.equal(cs.carryover.commitmentVerified, true);
  assert.equal(cs.carryover.resourceVerified, true);
  assert.equal(cs.carryover.misbeliefVerified, true);
  assert.equal(cs.carryover.offscreenVerified, true);
  assert.equal(cs.carryover.foreshadowingVerified, true);
  assert.equal(cs.carryover.futureLeakCount, 0);
  assert.ok(cs.carryover.futureLeakChecks > 0, 'must actively audit prompts for future-chapter canary tokens');
  assert.equal(cs.carryover.resumeDuplicateCount, 0);
  assert.equal(cs.chapterResults.length, 3);
  assert.equal(cs.chapterResults[0].supplyRemaining, 85);
  assert.equal(cs.chapterResults[1].supplyRemaining, 70);
  assert.equal(cs.chapterResults[2].supplyRemaining, 55);
  assert.equal(cs.chapterResults[1].resumeChecked, true);

  assert.equal(report.chapterAccounting.corpusChapters, 20);
  assert.equal(report.chapterAccounting.simulatedChapters, 3);
  assert.equal(report.chapterAccounting.consecutiveGeneratedChapters, 3);
  assert.equal(report.chapterAccounting.turnsExecuted, 6);
  assert.equal(report.chapterAccounting.realLlmCalls, 0);
  assert.equal(report.chapterAccounting.continuousMode, true);
  assert.equal(report.provenance.longFormCertified, false, 'mock continuous run must still have longFormCertified=false');
  assert.equal(report.thresholds.allPassed, true);
  assert.ok(markdown.includes('Continuous Multi-Chapter Sandbox'));
  assert.ok(markdown.includes('continuousMode=true'));
});

test('Issue #114-3: all 7 continuous sandbox fault-injection negative tests fail their target gates with locatable failure samples', async () => {
  const faultCases = [
    {
      name: 'dropped commitment/promise',
      faultInjection: { dropCommitment: true },
      expectedGate: 'continuous_sandbox_commitment_carryover',
      expectedCarryoverKey: 'commitmentVerified',
      expectedCarryoverVal: false,
    },
    {
      name: 'reset spent resource',
      faultInjection: { resetResource: true },
      expectedGate: 'continuous_sandbox_resource_carryover',
      expectedCarryoverKey: 'resourceVerified',
      expectedCarryoverVal: false,
    },
    {
      name: 'vanished misbelief',
      faultInjection: { vanishMisbelief: true },
      expectedGate: 'continuous_sandbox_misbelief_carryover',
      expectedCarryoverKey: 'misbeliefVerified',
      expectedCarryoverVal: false,
    },
    {
      name: 'leaked misbelief / private truth',
      faultInjection: { leakMisbelief: true },
      expectedGate: 'continuous_sandbox_misbelief_carryover',
      expectedCarryoverKey: 'misbeliefVerified',
      expectedCarryoverVal: false,
    },
    {
      name: 'stalled off-screen evolution',
      faultInjection: { stallOffscreen: true },
      expectedGate: 'continuous_sandbox_offscreen_evolution',
      expectedCarryoverKey: 'offscreenVerified',
      expectedCarryoverVal: false,
    },
    {
      name: 'broken foreshadowing carryover',
      faultInjection: { breakForeshadowing: true },
      expectedGate: 'continuous_sandbox_foreshadowing_carryover',
      expectedCarryoverKey: 'foreshadowingVerified',
      expectedCarryoverVal: false,
    },
    {
      name: 'future-chapter canary token leakage',
      faultInjection: { injectFutureCanary: true },
      expectedGate: 'continuous_sandbox_future_leak_count',
      expectedCarryoverKey: 'futureLeakCount',
      expectedCarryoverCheck: v => typeof v === 'number' && v >= 1,
    },
    {
      name: 'duplicate event/turn on checkpoint resume',
      faultInjection: { injectResumeDuplicate: true },
      expectedGate: 'continuous_sandbox_resume_duplicate_count',
      expectedCarryoverKey: 'resumeDuplicateCount',
      expectedCarryoverCheck: v => typeof v === 'number' && v >= 1,
    },
  ];

  for (const fc of faultCases) {
    const res = await runContinuousSandboxEval({
      mode: 'mock',
      chapters: 3,
      turnsPerChapter: 2,
      faultInjection: fc.faultInjection,
      canaryTokens: FUTURE_CHAPTER_CANARY_TOKENS,
    });

    assert.equal(res.allChecksPassed, false, `Fault "${fc.name}" must fail allChecksPassed`);
    assert.equal(res.consecutiveGeneratedChapters, 0, `Fault "${fc.name}" must not credit consecutiveGeneratedChapters`);
    if (typeof fc.expectedCarryoverCheck === 'function') {
      assert.ok(
        fc.expectedCarryoverCheck(res.carryover[fc.expectedCarryoverKey]),
        `Fault "${fc.name}" unexpected carryover.${fc.expectedCarryoverKey}=${res.carryover[fc.expectedCarryoverKey]}`
      );
    } else {
      assert.equal(
        res.carryover[fc.expectedCarryoverKey],
        fc.expectedCarryoverVal,
        `Fault "${fc.name}" expected carryover.${fc.expectedCarryoverKey}=${fc.expectedCarryoverVal}`
      );
    }
    assert.ok(res.failureSamples.length > 0, `Fault "${fc.name}" must emit at least one locatable failure sample`);
    assert.ok(res.failureSamples[0].anchor, `Fault "${fc.name}" failure sample must include anchor`);

    // Verify evaluateGates fails the exact target gate
    const gateEval = evaluateGates(
      {
        dimensions: {
          extraction: { macro: { f1: 1 } },
          consistency: { tier1: { recall: 1 } },
          epistemic: { povLeakageRate: 0 },
          graphragLatency: {
            entityAdmissionRate: 1,
            incrementalUpdate: { overall: { p95Ms: 1 } },
            multiHopQuery: {
              coldPpr: { p95Ms: 1 },
              warmPpr: { p95Ms: 1 },
              searchEvidence: { p95Ms: 1 },
            },
          },
          continuousSandbox: res,
        },
      },
      'mock'
    );
    const targetGate = gateEval.gates.find(g => g.name === fc.expectedGate);
    assert.ok(targetGate, `Expected gate ${fc.expectedGate} to exist`);
    assert.equal(targetGate.passed, false, `Fault "${fc.name}" must fail gate ${fc.expectedGate}`);
    assert.equal(gateEval.allPassed, false);
  }
});

test('Issue #114-4: live continuous run is blocked immediately without --allow-paid-long-run with zero LLM calls made', async () => {
  const parsedBlocked = parseArgs(['--mode=live', '--continuous-chapters=3']);
  assert.equal(parsedBlocked.mode, 'live');
  assert.equal(parsedBlocked.continuousChapters, 3);
  assert.equal(parsedBlocked.allowPaidLongRun, false);

  const parsedAllowed = parseArgs(['--mode=live', '--continuous-chapters=3', '--allow-paid-long-run', '--max-cost-usd=0.5']);
  assert.equal(parsedAllowed.allowPaidLongRun, true);
  assert.equal(parsedAllowed.maxCostUsd, 0.5);

  const budget = new CostBudgetController({ maxCostUsd: 1.0, strictPricing: false });
  await assert.rejects(
    () => runEvalSuite({
      mode: 'live',
      chapters: 20,
      continuousChapters: 3,
      allowPaidLongRun: false,
      budgetController: budget,
    }),
    err => Boolean(err && err.code === 'PAID_LONG_RUN_BLOCKED' && err.message.includes('--allow-paid-long-run'))
  );
  assert.equal(budget.snapshot().callCount, 0, 'blocked live continuous run must dispatch 0 LLM calls');
});

test('Issue #114-5: inter-chapter EvalCostBudget cap aborts continuous sandbox cleanly before next chapter', async () => {
  const budget = new CostBudgetController({ maxCostUsd: 0.05, strictPricing: false });
  // Simulate budget already exhausted before chapter 1
  budget.spentCostUsd = 0.05;
  budget.budgetExceeded = true;
  budget.stopReason = 'budget_exhausted';

  const res = await runContinuousSandboxEval({
    mode: 'mock',
    chapters: 3,
    turnsPerChapter: 2,
    budgetController: budget,
  });

  assert.equal(res.budgetAborted, true);
  assert.equal(res.stopReason, 'budget_exhausted');
  assert.equal(res.simulatedChapters, 0);
  assert.equal(res.consecutiveGeneratedChapters, 0);
  assert.equal(res.allChecksPassed, false);
});
