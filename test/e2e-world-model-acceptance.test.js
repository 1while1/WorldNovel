// End-to-End World-Model Acceptance Suite (GitHub Issue #62) &
// Dual-Mode Eval Suite Regression Checks (GitHub Issue #77)
// Deterministic mock mode — zero live API dependency, safe for CI `npm test`.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runWorldModelAcceptance } = require('../tools/run-world-model-acceptance');
const { runEvalSuite } = require('./eval/run-eval');

test('Issue #62 E2E World-Model Acceptance: 2 factions, 3 characters, 30-day offscreen, branch divergence, v5 backup/restore/resume idempotency, storyline -> dual-POV -> verifier -> export, and 20-chapter stability', async t => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wn-accept-out-'));
  t.after(() => {
    if (fs.existsSync(outDir)) {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  const { report, reportFilePath } = await runWorldModelAcceptance({
    mode: 'mock',
    chapters: 20,
    outDir,
    skipStability: false,
  });

  assert.equal(report.verdicts.allPassed, true, `Expected all Issue #62 stages to pass: ${JSON.stringify(report.verdicts.stageResults)}`);

  // Stage 1: World setup
  const s1 = report.stages.stage1WorldSetup;
  assert.equal(s1.factions.length, 2, 'must create 2 factions');
  assert.equal(s1.characters.length, 3, 'must create 3 characters');
  assert.ok(s1.privateIntelItem, 'must create private intel item');
  assert.ok(s1.limitedResource, 'must create limited resource entity');
  assert.equal(s1.deadlineDay, 15, 'must create time-bound commitment');

  // Stage 2: 30-day progression with off-screen departure & return
  const s2 = report.stages.stage2ThirtyDayOffscreen;
  assert.equal(s2.status, 'finished');
  assert.ok(s2.worldDayReached >= 30, `expected >= 30 story days, got ${s2.worldDayReached}`);
  assert.ok(s2.elapsedDays >= 30, `expected >= 30 elapsed days, got ${s2.elapsedDays}`);
  assert.ok(s2.offscreenEventsCount > 0, 'must generate offscreen events');
  assert.ok(s2.discoveredCluesCount > 0, 'protagonist must discover offscreen clues');
  assert.ok(s2.causalEdgeCount > 0, 'must persist branch-scoped event_causal_edges');
  assert.equal(s2.causalChainVerified, true);
  assert.equal(s2.firstBreakpoint, null);
  assert.equal(s2.actorReturnVerified, true, `Zhou off-screen departure & return must be verified: ${JSON.stringify(s2.actorReturnDetails)}`);
  assert.ok(s2.actorReturnDetails.absentTurns.length > 0, 'Zhou must be absent in early turns');
  assert.ok(s2.actorReturnDetails.returnTurns.length > 0, 'Zhou must act after returning');
  assert.ok(s2.actorReturnDetails.actorOffscreenEventsCount > 0, 'Zhou must generate off-screen events while absent');
  assert.ok(s2.actorReturnDetails.actorOffscreenCluesCount > 0, 'Zhou must generate off-screen clues while absent');
  assert.ok(s2.actorReturnDetails.traceableReturnStatesCount > 0, 'Zhou must leave traceable simulation_character_states on return');
  assert.equal(s2.requestedProactiveMode, true);
  assert.equal(s2.effectiveProactiveMode, true);
  assert.ok(s2.proactiveScheduleEventCount >= s2.turnsExecuted);

  // Stage 3: Independent branch comparison without polluting main branch
  const s3 = report.stages.stage3BranchComparison;
  assert.equal(s3.singleVariableControl, true, 'Stage 3 must isolate only secret_reef_map with identical run config');
  assert.equal(s3.outcomesDiverged, true, 'alternate branch must produce structured divergent outcome');
  assert.equal(s3.mainBranchUnpolluted, true, 'all 9 canonical tables must remain unpolluted');

  // Stage 4: Interrupt, v5 backup, delete, restore, resume idempotency + behavioral equivalence (#107)
  const s4 = report.stages.stage4BackupRestoreResume;
  assert.equal(s4.pausedStatus, 'paused');
  assert.equal(s4.tablesRestoredCleanly, true, 'all 10 simulation & continuity tables must restore with exact row counts');
  assert.equal(s4.continuityTablesParity, true, 'scheduled_events, character_mental_states, character_commitments, and world_clocks must restore with exact parity');
  for (const tbl of ['scheduled_events', 'character_mental_states', 'character_commitments', 'world_clocks']) {
    assert.ok(s4.beforeCounts[tbl] > 0, `${tbl} must be seeded before backup`);
    assert.equal(s4.afterCounts[tbl], s4.beforeCounts[tbl], `${tbl} row count must match after restore`);
  }
  assert.equal(s4.scheduledEventSingleFireVerified, true, 'restored pending scheduled_event must execute exactly once on double clock advance');
  assert.equal(s4.scheduledEventRunsCount, 1, 'scheduled_event_runs must record exactly 1 execution');
  assert.equal(s4.resumedStatus, 'finished');
  assert.equal(s4.zeroDuplicateTurns, true, 'resumed simulation must have zero duplicate turns');
  assert.equal(s4.restartEquivalence.passed, true, `restart equivalence failed: ${JSON.stringify(s4.restartEquivalence.mismatches)}`);
  assert.equal(s4.backupRestoreEquivalence.passed, true, `backup-restore equivalence failed: ${JSON.stringify(s4.backupRestoreEquivalence.mismatches)}`);
  assert.equal(s4.clueDiscoveryEquivalence.passed, true, `clue discovery equivalence failed: ${JSON.stringify(s4.clueDiscoveryEquivalence)}`);
  assert.equal(s4.restartEquivalence.candidate.startWorldDay, 5);
  assert.equal(s4.restartEquivalence.candidate.worldClockDay, 17);
  assert.equal(s4.restartEquivalence.candidate.turnCount, 4);
  assert.equal(s4.restartEquivalence.candidate.resourceDeductionCount, 4);
  assert.equal(s4.restartEquivalence.candidate.offscreenEventsCount, 0);
  assert.ok(s4.clueDiscoveryEquivalence.restart.candidate.discoveredCluesCount > 0);
  assert.equal(s4.provenance.deterministic, true);
  assert.equal(s4.provenance.liveLlm, false);
  assert.equal(s4.provenance.executionType, 'deterministic_recorded_responses');
  assert.equal(report.provenance.requestedMode, 'mock');
  assert.deepEqual(report.provenance.realLlmChecks, []);

  // Stage 5: Storyline -> Dual-POV rendering -> Pre-export verification -> Explicit export
  const s5 = report.stages.stage5StorylineDualPovVerifyExport;
  assert.ok(s5.candidatesCount >= 2, 'storyline planner must generate >= 2 candidates');
  assert.equal(s5.strictPovIsolated, true, `dual-POV renders must have zero leaks: ${JSON.stringify(s5.povAudit)}`);
  assert.equal(s5.zeroAutoCanonVerified, true, 'must preserve Zero-Auto-Canon before explicit export');
  assert.equal(s5.separateMetricsVerified, true, 'both POV A and POV B must meet thresholds with non-zero denominators');
  assert.equal(s5.draftRejectZeroCanonVerified, true, 'rejecting renderSu must leave chapters, scenes, and story_events unchanged');
  assert.equal(s5.editedDraftStaleBlockedVerified, true, 'exporting author-edited renderLin before re-verification must fail with VERIFICATION_STALE and 0 writes');
  assert.equal(s5.explicitExportVerified, true, 'explicit export after re-verification must create chapter and scene');
  assert.equal(s5.exportGuardChecks.staleVerificationBlocked, true, 'stale prose export must be blocked with 409');
  assert.equal(s5.exportGuardChecks.staleZeroDbWrites, true, 'stale prose export rejection must perform 0 DB writes');
  assert.equal(s5.exportGuardChecks.autoConfirmationBypassRemoved, true);
  for (const key of ['povA', 'povB']) {
    const v = s5.verifications[key];
    assert.equal(typeof v.claimSupportRate, 'number');
    assert.equal(typeof v.keyEventCoverageRate, 'number');
    assert.ok(v.objectiveClaimCount > 0, `${key} must have objectiveClaimCount > 0`);
    assert.ok(v.keyEventCount > 0, `${key} must have keyEventCount > 0`);
    assert.ok(Array.isArray(v.unsupportedClaims), `${key} must expose unsupportedClaims`);
    assert.ok(Array.isArray(v.omittedKeyEvents), `${key} must expose omittedKeyEvents`);
    assert.ok(Array.isArray(v.blockingDisputes), `${key} must expose blockingDisputes`);
    assert.equal(v.passed, true, `${key} verification must pass thresholds`);
  }

  // Stage 6: Archived JSON report & 20-50 chapter stability
  assert.ok(reportFilePath && fs.existsSync(reportFilePath), 'acceptance-report.json must be written');
  const archived = JSON.parse(fs.readFileSync(reportFilePath, 'utf8'));
  assert.equal(archived.verdicts.allPassed, true);
  assert.equal(archived.verdicts.executedStagesPassed, true);
  assert.equal(archived.verdicts.allStagesExecuted, true);
  assert.equal(archived.verdicts.fullAcceptanceCertified, false, 'mock run must not claim full acceptance certification');
  assert.equal(archived.executionScope, 'single_repeat_quick_check');
  assert.ok(archived.costTelemetry.callCount > 0, 'must archive LLM call telemetry');
  assert.equal(
    archived.costTelemetry.total.callCount,
    archived.costTelemetry.mainStages.callCount + archived.costTelemetry.stage6Stability.callCount,
    'total callCount must equal mainStages + stage6Stability'
  );
  assert.equal(
    archived.costTelemetry.total.totalCostUsd,
    Number((archived.costTelemetry.mainStages.totalCostUsd + archived.costTelemetry.stage6Stability.totalCostUsd).toFixed(6)),
    'total cost must equal mainStages + stage6Stability'
  );
  assert.equal(archived.stages.stage6StabilityArchive.status, 'passed');
  assert.equal(archived.stages.stage6StabilityArchive.executed, true);
  assert.equal(archived.stages.stage6StabilityArchive.passed, true);
  assert.ok(archived.stages.stage6StabilityArchive.stabilityEval.provenance, 'Stage 6 must propagate provenance');
  assert.equal(archived.stages.stage6StabilityArchive.stabilityEval.provenance.longFormCertified, false);
  assert.equal(archived.stages.stage6StabilityArchive.stabilityEval.corpusChapters, 20);
  assert.equal(archived.stages.stage6StabilityArchive.stabilityEval.simulatedChapters, 1);
  assert.equal(archived.stages.stage6StabilityArchive.stabilityEval.consecutiveGeneratedChapters, 0);
  assert.equal(archived.stages.stage6StabilityArchive.stabilityEval.turnsExecuted, 3);
  assert.equal(archived.stages.stage6StabilityArchive.stabilityEval.realLlmCalls, 0);
  assert.equal(archived.stages.stage6StabilityArchive.stabilityEval.continuousMode, false);
  assert.ok(
    archived.stages.stage6StabilityArchive.stabilityEval.graphragSearchEvidenceP95Ms < 150,
    'GraphRAG searchEvidence P95 must be < 150ms'
  );
});

test('Issue #77 Eval Suite: supports --sim-mode=both, --repeats=2, --out-dir artifacts, --baseline diff, and mock provenance guard', async t => {
  const outDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'wn-eval-out1-'));
  const outDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wn-eval-out2-'));
  t.after(() => {
    for (const d of [outDir1, outDir2]) {
      if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  const run1 = await runEvalSuite({
    mode: 'mock',
    simMode: 'both',
    chapters: 20,
    repeats: 2,
    sensitivity: true,
    auditSampleSize: 6,
    outDir: outDir1,
    failOnRegression: true,
  });

  assert.equal(run1.report.thresholds.allPassed, true, 'all eval regression gates must pass');
  assert.equal(run1.report.provenance.longFormCertified, false, 'mock run must never set longFormCertified=true');
  assert.ok(run1.markdown.includes('NOT LONG-FORM CERTIFIED'), 'markdown must include provenance warning banner');
  assert.equal(run1.report.annotations.schemaVersion, '1.0.0');
  assert.equal(run1.report.repeatRuns.length, 2, 'must preserve per-repeat details');
  for (const repRun of run1.report.repeatRuns) {
    assert.ok(repRun.thresholds && Array.isArray(repRun.thresholds.gates), 'each repeatRun must persist thresholds');
    assert.equal(repRun.thresholds.allPassed, true);
  }
  assert.equal(run1.report.thresholds.aggregationRule, 'worst_case_across_all_repeats');
  assert.equal(run1.report.repeatSummary.repeats, 2);
  assert.deepEqual(run1.report.dimensions.simulation.modesExecuted, ['replay', 'autonomous']);
  assert.equal(run1.report.chapterAccounting.corpusChapters, 20);
  assert.equal(run1.report.chapterAccounting.simulatedChapters, 1);
  assert.equal(run1.report.chapterAccounting.consecutiveGeneratedChapters, 0);
  assert.equal(run1.report.chapterAccounting.realLlmCalls, 0);
  assert.equal(run1.report.chapterAccounting.continuousMode, false);
  assert.equal(run1.report.dimensions.proseSupport.proseChaptersEvaluated, 1);
  assert.equal(run1.report.dimensions.proseSupport.rendersEvaluated, 2);

  // Verify all 4 artifacts exported
  for (const filename of ['eval-report.json', 'eval-report.md', 'failure-samples.jsonl', 'human-audit-sheet.md']) {
    assert.ok(fs.existsSync(path.join(outDir1, filename)), `expected artifact ${filename} to exist`);
  }

  // Run second pass with --baseline pointing to run1's eval-report.json
  const run2 = await runEvalSuite({
    mode: 'mock',
    simMode: 'replay',
    chapters: 20,
    repeats: 1,
    sensitivity: true,
    baseline: path.join(outDir1, 'eval-report.json'),
    outDir: outDir2,
  });

  assert.ok(run2.report.baselineDiff, 'baselineDiff must be computed when baseline is provided');
  assert.equal(typeof run2.report.baselineDiff.deltas.simGoalCompletionRate, 'number');
  assert.equal(typeof run2.report.baselineDiff.deltas.proseClaimSupportRate, 'number');
  assert.equal(typeof run2.report.baselineDiff.deltas.sensitivityOverallRecall, 'number');
  assert.equal(typeof run2.report.baselineDiff.deltas.estimatedCostUsd, 'number');
});
