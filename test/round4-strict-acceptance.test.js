// Round 4 Strict Acceptance Deterministic Offline Negative Tests
// Covers all 12 negative invariants for GitHub Issues #111, #112, and #113
// using isolated temporary SQLite databases and fake LLM clients — ZERO live/paid LLM API calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  runWorldModelAcceptance,
  parseArgs: parseAcceptanceArgs,
  evaluateStage5ProseVerification,
} = require('../tools/run-world-model-acceptance');
const {
  buildProvenance,
  aggregateRepeatGates,
  buildRepeatSummary,
  loadPricingTable,
  resolveModelPricing,
  collectLlmTelemetry,
  runEvalSuite,
} = require('./eval/run-eval');
const {
  CostBudgetController,
  EvalBudgetExceededError,
  UnknownModelPricingError,
  runWithBudgetContext,
} = require('../server/evalCostBudget');

function makeTempDbPath(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, dbFile: path.join(dir, 'test.db') };
}

function cleanupTempDir(dir) {
  if (dir && fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// =============================================================================
// Issue #111 (P1): Stage 5 Dual-POV Quality Gate & Verifier Denominator Contract
// =============================================================================

test('Issue #111-1: corrupted POV draft, 0% rate, and 0-denominator draft all fail separateMetricsVerified and Stage 5', () => {
  const cleanVer = {
    renderId: 'rnd_clean',
    claimSupportRate: 0.95,
    keyEventCoverageRate: 0.9,
    objectiveClaimCount: 10,
    supportedObjectiveClaimCount: 9,
    keyEventCount: 5,
    coveredKeyEventCount: 4,
    claims: [
      { id: 'c1', text: '林栖舟抵达青岚码头', modality: 'objective_fact', status: 'supported' },
    ],
    omissions: [],
    disputes: [],
  };

  // Case A: Corrupted POV draft with unsupported casualty claim + dropped key event
  const corruptedVer = {
    renderId: 'rnd_corrupted',
    claimSupportRate: 0.25,
    keyEventCoverageRate: 0.2,
    objectiveClaimCount: 4,
    supportedObjectiveClaimCount: 1,
    keyEventCount: 5,
    coveredKeyEventCount: 1,
    claims: [
      { id: 'c1', text: '林栖舟抵达青岚码头', modality: 'objective_fact', status: 'supported' },
      { id: 'c2', text: '周砚青当场身亡', modality: 'objective_fact', status: 'unsupported_addition', reason: '推演中无人身亡' },
    ],
    omissions: [
      { id: 'oms_1', summary: '密信送达青岚领航公会', reason: '关键事件遗漏', severity: 'blocking' },
    ],
    disputes: [
      { id: 'dsp_1', type: 'unsupported_addition', severity: 'blocking', reason: '虚构伤亡' },
      { id: 'dsp_oms_1', type: 'omission', severity: 'blocking', reason: '遗漏密信送达' },
    ],
  };

  const resCorrupted = evaluateStage5ProseVerification(cleanVer, corruptedVer, 'mock');
  assert.equal(resCorrupted.separateMetricsVerified, false, 'corrupted POV B must fail separateMetricsVerified');
  assert.equal(resCorrupted.povA.passed, true);
  assert.equal(resCorrupted.povB.passed, false);
  assert.equal(resCorrupted.povB.unsupportedClaims.length, 1);
  assert.equal(resCorrupted.povB.omittedKeyEvents.length, 1);
  assert.equal(resCorrupted.povB.blockingDisputes.length, 2);

  // Case B: 0% rate draft
  const zeroRateVer = {
    renderId: 'rnd_zero_rate',
    claimSupportRate: 0,
    keyEventCoverageRate: 0,
    objectiveClaimCount: 3,
    supportedObjectiveClaimCount: 0,
    keyEventCount: 2,
    coveredKeyEventCount: 0,
    claims: [],
    omissions: [{ id: 'o1', summary: 'ev1', reason: 'missing', severity: 'blocking' }],
    disputes: [],
  };
  const resZeroRate = evaluateStage5ProseVerification(zeroRateVer, cleanVer, 'mock');
  assert.equal(resZeroRate.separateMetricsVerified, false, '0% rate must fail');
  assert.equal(resZeroRate.povA.passed, false);

  // Case C: 0-denominator vacuous 1.0 draft
  const zeroDenomVer = {
    renderId: 'rnd_zero_denom',
    claimSupportRate: 1.0,
    keyEventCoverageRate: 1.0,
    objectiveClaimCount: 0,
    supportedObjectiveClaimCount: 0,
    keyEventCount: 0,
    coveredKeyEventCount: 0,
    claims: [],
    omissions: [],
    disputes: [],
  };
  const resZeroDenom = evaluateStage5ProseVerification(cleanVer, zeroDenomVer, 'mock');
  assert.equal(resZeroDenom.separateMetricsVerified, false, '0-denominator vacuous 1.0 must fail');
  assert.equal(resZeroDenom.povB.denominatorsValid, false);
  assert.equal(resZeroDenom.povB.passed, false);

  // Case D: NaN / out-of-range rate
  const nanVer = {
    ...cleanVer,
    claimSupportRate: Number.NaN,
  };
  const resNan = evaluateStage5ProseVerification(nanVer, cleanVer, 'mock');
  assert.equal(resNan.separateMetricsVerified, false, 'NaN rate must fail');
  assert.equal(resNan.povA.ratesFiniteAndBounded, false);
});

test('Issue #111-2,3,4: exportSimulationRender three-part guard (409 UNCONFIRMED_DISPUTES + 0 DB writes, author confirmation preserves failed quality, 409 VERIFICATION_STALE -> re-verify -> clean export)', async t => {
  const { dir, dbFile } = makeTempDbPath('wn-r4-111-');
  const prevDbEnv = process.env.NOVEL_DB_FILE;
  process.env.NOVEL_DB_FILE = dbFile;

  const db = require('../server/db');
  const orchestrator = require('../server/simulation/orchestrator');
  const proseRenderer = require('../server/simulation/proseRenderer');
  const proseFactVerifier = require('../server/simulation/proseFactVerifier');
  const characters = require('../server/domain/characters');
  const { seedBook } = require('../server/migrations/001-character-hub');

  t.after(() => {
    try { orchestrator.clearSessions(); } catch (_) { /* ignore */ }
    try { db.close(); } catch (_) { /* ignore */ }
    if (prevDbEnv === undefined) delete process.env.NOVEL_DB_FILE;
    else process.env.NOVEL_DB_FILE = prevDbEnv;
    cleanupTempDir(dir);
  });

  await db.init({ filePath: dbFile });
  orchestrator.clearSessions();
  const now = new Date().toISOString();
  const bookId = Number(
    db.run('INSERT INTO books (title, intro, created_at, updated_at) VALUES (?, ?, ?, ?)', [
      'Issue 111 Guard Test Book',
      'Negative test fixture',
      now,
      now,
    ]).lastInsertRowid
  );
  seedBook(db, bookId);
  const lin = characters.createCharacter(bookId, { name: '林栖舟', role: '主角' }).character;

  // Run a 1-turn deterministic simulation
  const sim = await orchestrator.runSimulation({
    bookId,
    premise: '林栖舟在青岚码头递交密信并核验补给箱。',
    characterIds: [lin.id],
    turns: 1,
    offscreenEnabled: false,
    headlessRunner: async (_msgs, spec) => {
      if (spec.role === 'game_master') {
        if (spec.targetCharacterId) {
          return {
            finalContent: '林栖舟抵达青岚码头，准备递交密信并清点补给箱。',
            modelName: 'test-gm-mock',
            usage: { prompt_tokens: 20, completion_tokens: 20 },
            outcome: { status: 'completed' },
          };
        }
        const outcomeHeader = JSON.stringify({
          action_outcomes: [{ character_id: lin.id, status: 'succeeded' }],
        });
        return {
          finalContent: `${outcomeHeader}\n林栖舟在青岚码头安全送达密信并完成补给核验，全员平安无伤亡。`,
          modelName: 'test-gm-mock',
          usage: { prompt_tokens: 20, completion_tokens: 20 },
          outcome: { status: 'completed' },
        };
      }
      return {
        finalContent: JSON.stringify({
          inner_monologue: '必须把密信安全送达。',
          public_action: '林栖舟在青岚码头递交密信并清点补给箱。',
          action_type: 'act',
        }),
        modelName: 'test-char-mock',
        usage: { prompt_tokens: 20, completion_tokens: 20 },
        outcome: { status: 'completed' },
      };
    },
  });

  const simId = sim.simulationId || sim.id;

  // Render a corrupted draft (unsupported casualty + omitted key event)
  const renderBad = await proseRenderer.renderSimulationProse(simId, {
    bookId,
    povCharacterId: lin.id,
    turnStart: 1,
    turnEnd: 1,
    styleEnabled: false,
    proseRunner: async () => ({
      modelName: 'test-prose-mock',
      text: JSON.stringify({
        prose: '林栖舟当场身亡，码头燃起冲天大火。',
        sceneMetadata: { title: '错误草稿' },
      }),
    }),
  });

  // Verify with custom runner returning low quality + blocking disputes + explicit denominators
  const verBad = await proseFactVerifier.verifySimulationRenderProse(bookId, simId, renderBad.id, {
    verifyRunner: async () => ({
      modelName: 'test-verify-mock',
      claims: [
        { id: 'c1', text: '林栖舟当场身亡', modality: 'objective_fact', status: 'state_conflict', reason: '与全员平安冲突' },
        { id: 'c2', text: '码头燃起冲天大火', modality: 'objective_fact', status: 'unsupported_addition', reason: '推演未发生火灾' },
      ],
      omissions: [
        { id: 'oms_1', summary: '林栖舟在青岚码头递交密信', reason: '关键事件未覆盖', severity: 'blocking' },
      ],
      totalKeyEvents: 2,
      coveredKeyEvents: 0,
    }),
  });

  assert.equal(verBad.objectiveClaimCount, 2);
  assert.equal(verBad.supportedObjectiveClaimCount, 0);
  assert.equal(verBad.keyEventCount, 2);
  assert.equal(verBad.coveredKeyEventCount, 0);
  assert.equal(verBad.claimSupportRate, 0);
  assert.equal(verBad.keyEventCoverageRate, 0);
  assert.ok(verBad.disputes.length >= 2);

  const countCanon = () => ({
    chapters: Number(db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n),
    scenes: Number(db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n),
    story_events: Number(db.get('SELECT COUNT(*) AS n FROM story_events WHERE book_id = ?', [bookId]).n),
  });
  const beforeCanon = countCanon();

  // Guard 1: Unconfirmed blocking disputes -> HTTP 409 UNCONFIRMED_DISPUTES + 0 DB writes
  assert.throws(
    () => proseRenderer.exportSimulationRender(bookId, simId, renderBad.id, {
      mode: 'new_chapter',
      title: '应被拦截的错误章',
      createScene: true,
    }),
    (err) => err && err.code === 'UNCONFIRMED_DISPUTES' && Number(err.status) === 409
  );
  assert.deepEqual(countCanon(), beforeCanon, 'UNCONFIRMED_DISPUTES must leave chapters/scenes/story_events untouched');

  // Guard 2: Author confirmation unblocks export, while verification metrics & Stage 5 verdict remain failed
  const confirmedExport = proseRenderer.exportSimulationRender(bookId, simId, renderBad.id, {
    mode: 'new_chapter',
    title: '作者强制确认导出',
    createScene: true,
    confirmedDisputes: verBad.disputes.map(d => d.id),
  });
  assert.ok(confirmedExport?.chapter?.id, 'explicit author confirmation should unblock export');
  const persistedLatest = proseFactVerifier.getLatestRenderVerification(bookId, simId, renderBad.id);
  assert.equal(persistedLatest.claimSupportRate, 0, 'persisted verification score must remain failed');
  assert.equal(persistedLatest.keyEventCoverageRate, 0, 'persisted coverage score must remain failed');
  const stage5VerdictAfterConfirm = evaluateStage5ProseVerification(verBad, verBad, 'mock');
  assert.equal(stage5VerdictAfterConfirm.separateMetricsVerified, false, 'Stage 5 quality verdict must remain failed');

  // Guard 3: Editing prose after verification -> HTTP 409 VERIFICATION_STALE (0 DB writes) -> re-verify -> clean export
  const afterConfirmCanon = countCanon();
  const fixedProse = '林栖舟在青岚码头递交密信并清点补给箱，安全送达密信并完成补给核验，全员平安无伤亡。';
  assert.throws(
    () => proseRenderer.exportSimulationRender(bookId, simId, renderBad.id, {
      mode: 'new_chapter',
      title: '修改正文后未重校验',
      content: fixedProse,
      createScene: true,
    }),
    (err) => err && err.code === 'VERIFICATION_STALE' && Number(err.status) === 409
  );
  assert.deepEqual(countCanon(), afterConfirmCanon, 'VERIFICATION_STALE must perform 0 DB writes');

  // Re-verify with updated prose (heuristic path) -> refreshes hash & metrics -> clean export without confirmedDisputes
  const verFixed = await proseFactVerifier.verifySimulationRenderProse(bookId, simId, renderBad.id, {
    content: fixedProse,
  });
  assert.ok(verFixed.objectiveClaimCount > 0, 'heuristic verifier must return objectiveClaimCount > 0');
  assert.ok(verFixed.keyEventCount > 0, 'heuristic verifier must return keyEventCount > 0');
  assert.equal(verFixed.disputes.filter(d => d.severity === 'blocking').length, 0);
  const cleanExport = proseRenderer.exportSimulationRender(bookId, simId, renderBad.id, {
    mode: 'new_chapter',
    title: '重校验通过后的干净导出',
    content: fixedProse,
    createScene: true,
  });
  assert.ok(cleanExport?.chapter?.id);
  assert.equal(countCanon().chapters, afterConfirmCanon.chapters + 1);
});

// =============================================================================
// Issue #112 (P0): Honest Runtime Provenance, Order-Independent Gates & Stage 6
// =============================================================================

test('Issue #112-1: buildProvenance rejects certified_live on budgetAborted, completedRepeats<2, liveCallCount===0, mockCallCount>0, or replayExecuted', () => {
  const baseOpts = { mode: 'live', repeats: 2, simMode: 'autonomous' };
  const validRuntime = {
    requestedRepeats: 2,
    completedRepeats: 2,
    budgetAborted: false,
    liveCallCount: 24,
    realLlmCalls: 24,
    mockCallCount: 0,
    replayExecuted: false,
    autonomousLiveExecutedCount: 2,
    continuousMode: true,
    simulatedChapters: 20,
    consecutiveGeneratedChapters: 20,
    effectiveProactiveMode: true,
    proactiveScheduleEventCount: 6,
  };

  // Positive control: all runtime evidence present
  const certified = buildProvenance(baseOpts, validRuntime);
  assert.equal(certified.longFormCertified, true);
  assert.equal(certified.status, 'certified_live');
  assert.deepEqual(certified.reasons, []);

  // Negative 1: budgetAborted=true
  const aborted = buildProvenance(baseOpts, { ...validRuntime, budgetAborted: true, completedRepeats: 1, autonomousLiveExecutedCount: 1 });
  assert.equal(aborted.longFormCertified, false);
  assert.equal(aborted.status, 'partial_live');
  assert.ok(aborted.reasons.some(r => r.includes('budgetAborted=true')));

  // Negative 2: completedRepeats < 2
  const singleRep = buildProvenance({ ...baseOpts, repeats: 1 }, { ...validRuntime, requestedRepeats: 1, completedRepeats: 1, autonomousLiveExecutedCount: 1 });
  assert.equal(singleRep.longFormCertified, false);
  assert.equal(singleRep.status, 'uncertified_live');
  assert.ok(singleRep.reasons.some(r => r.includes('completedRepeats=1')));

  // Negative 3: liveCallCount === 0
  const noLive = buildProvenance(baseOpts, { ...validRuntime, liveCallCount: 0 });
  assert.equal(noLive.longFormCertified, false);
  assert.equal(noLive.status, 'uncertified_live');
  assert.ok(noLive.reasons.some(r => r.includes('liveCallCount=0')));

  // Negative 4: mockCallCount > 0
  const hasMock = buildProvenance(baseOpts, { ...validRuntime, mockCallCount: 3 });
  assert.equal(hasMock.longFormCertified, false);
  assert.equal(hasMock.status, 'uncertified_live');
  assert.ok(hasMock.reasons.some(r => r.includes('mockCallCount=3')));

  // Negative 5: replayExecuted === true
  const mixedReplay = buildProvenance(baseOpts, { ...validRuntime, replayExecuted: true });
  assert.equal(mixedReplay.longFormCertified, false);
  assert.equal(mixedReplay.status, 'uncertified_live');
  assert.ok(mixedReplay.reasons.some(r => r.includes('replayExecuted=true')));

  // Negative 6: mock mode
  const mockOnly = buildProvenance({ mode: 'mock', repeats: 2, simMode: 'autonomous' }, { ...validRuntime, liveCallCount: 0, mockCallCount: 10 });
  assert.equal(mockOnly.longFormCertified, false);
  assert.equal(mockOnly.status, 'mock_only');
});

test('Issue #112-2,3: aggregateRepeatGates and buildRepeatSummary are strictly order-independent across [FAIL, PASS] vs [PASS, FAIL]', () => {
  const makeRepeat = ({ f1, leakage, p95Ms, goalRate, claimRate }) => ({
    dimensions: {
      extraction: { macro: { f1 } },
      consistency: { tier1: { recall: 1.0 }, tier2: { recall: 0.9 } },
      epistemic: { povLeakageRate: leakage },
      graphragLatency: {
        entityAdmissionRate: 1.0,
        incrementalUpdate: { overall: { p95Ms: 12 } },
        multiHopQuery: {
          coldPpr: { p95Ms: 40 },
          warmPpr: { p95Ms: 25 },
          searchEvidence: { p95Ms },
        },
      },
      simulation: {
        simMode: 'replay',
        goalCompletionRate: goalRate,
        povLeakage: { rate: 0 },
      },
      proseSupport: {
        claimSupportRate: claimRate,
        keyEventCoverageRate: 0.95,
        povIsolation: {
          verified: true,
          promptChecks: 4,
          outputChecks: 4,
          emptyOutputs: 0,
          promptLeaks: [],
          outputLeaks: [],
          leakageRate: 0,
        },
      },
    },
    telemetry: { estimatedCostUsd: 0.01 },
  });

  const failingRepeat = makeRepeat({ f1: 0.55, leakage: 0.25, p95Ms: 210, goalRate: 0.5, claimRate: 0.6 });
  const passingRepeat = makeRepeat({ f1: 0.98, leakage: 0.0, p95Ms: 35, goalRate: 0.95, claimRate: 0.96 });

  const aggFailPass = aggregateRepeatGates([failingRepeat, passingRepeat], 'mock');
  const aggPassFail = aggregateRepeatGates([passingRepeat, failingRepeat], 'mock');

  assert.equal(aggFailPass.allPassed, false);
  assert.equal(aggPassFail.allPassed, false);
  assert.deepEqual(aggFailPass, aggPassFail, '[FAIL, PASS] and [PASS, FAIL] must yield identical aggregated gates');

  const byName = Object.fromEntries(aggFailPass.gates.map(g => [g.name, g]));
  // Lower-bounded gates must take worst-case min
  assert.equal(byName.extraction_macro_f1.actual, 0.55);
  assert.equal(byName.extraction_macro_f1.passed, false);
  assert.equal(byName.extraction_macro_f1.passedRepeats, 1);
  assert.equal(byName.sim_goal_completion_rate.actual, 0.5);
  assert.equal(byName.prose_claim_support_rate.actual, 0.6);
  // Upper-bounded gates must take worst-case max
  assert.equal(byName.pov_leakage_rate.actual, 0.25);
  assert.equal(byName.pov_leakage_rate.passed, false);
  assert.equal(byName.graphrag_search_evidence_p95_ms.actual, 210);
  assert.equal(byName.graphrag_search_evidence_p95_ms.passed, false);

  // buildRepeatSummary must also be order-independent
  const sumA = buildRepeatSummary([failingRepeat, passingRepeat], { requestedRepeats: 2, budgetAborted: false });
  const sumB = buildRepeatSummary([passingRepeat, failingRepeat], { requestedRepeats: 2, budgetAborted: false });
  assert.deepEqual(sumA, sumB, 'buildRepeatSummary must be order-independent');
});

test('Issue #112-4: runWorldModelAcceptance with skipStability:true reports honest skipped Stage 6 and partial executionScope', async () => {
  const parsed = parseAcceptanceArgs(['--mode=mock', '--skip-stability', '--stability-repeats=3', '--max-cost-usd=1.25', '--pricing-file=/tmp/p.json']);
  assert.equal(parsed.skipStability, true);
  assert.equal(parsed.stabilityRepeats, 3);
  assert.equal(parsed.maxCostUsd, 1.25);
  assert.equal(parsed.pricingFile, '/tmp/p.json');

  const { report } = await runWorldModelAcceptance({
    mode: 'mock',
    chapters: 20,
    turns: 10,
    skipStability: true,
  });

  const s6 = report.stages.stage6StabilityArchive;
  assert.equal(s6.status, 'skipped');
  assert.equal(s6.executed, false);
  assert.equal(s6.passed, null, 'skipped Stage 6 must NEVER be passed:true');
  assert.equal(s6.skipped, true);
  assert.equal(s6.stabilityEval, null);
  assert.equal(report.executionScope, 'partial_skip_stability');
  assert.equal(report.verdicts.executedStagesPassed, true);
  assert.equal(report.verdicts.allStagesExecuted, false);
  assert.equal(report.verdicts.allPassed, false);
  assert.equal(report.verdicts.fullAcceptanceCertified, false);
  assert.equal(report.verdicts.stageResults.stage6StabilityArchive, 'SKIPPED');
  assert.equal(report.costTelemetry.stage6Stability.callCount, 0);
  assert.equal(report.costTelemetry.total.callCount, report.costTelemetry.mainStages.callCount);
});

// =============================================================================
// Issue #113 (P1): Pre-Call Budget, Post-Call Settlement, Strict Pricing & Reconciliation
// =============================================================================

test('Issue #113-1: maxCostUsd=0 dispatches 0 LLM calls and saves partial report with budgetAborted=true, stopReason=budget_exhausted', async t => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wn-r4-113-zero-'));
  const urlGuard = require('../server/urlGuard');
  const origFetch = urlGuard.guardedFetch;
  let fetchDispatched = 0;
  urlGuard.guardedFetch = async () => {
    fetchDispatched += 1;
    throw new Error('guardedFetch should never be called when maxCostUsd=0');
  };

  t.after(() => {
    urlGuard.guardedFetch = origFetch;
    cleanupTempDir(outDir);
  });

  const res = await runEvalSuite({
    mode: 'mock',
    chapters: 20,
    repeats: 2,
    maxCostUsd: 0,
    outDir,
  });

  assert.equal(fetchDispatched, 0, 'maxCostUsd=0 must dispatch 0 network calls');
  assert.equal(res.report.budgetAborted, true);
  assert.equal(res.report.stopReason, 'budget_exhausted');
  assert.equal(res.report.repeatRuns.length, 0);
  assert.equal(res.report.telemetry.callCount, 0);
  assert.equal(res.report.provenance.longFormCertified, false);
  assert.ok(fs.existsSync(path.join(outDir, 'eval-report.json')), 'partial report JSON must be saved');
  assert.ok(fs.existsSync(path.join(outDir, 'eval-report.md')), 'partial report Markdown must be saved');
});

test('Issue #113-2: exact 1-call budget dispatches 1 call, blocks 2nd pre-dispatch, and never retries EvalBudgetExceededError', async t => {
  const { dir, dbFile } = makeTempDbPath('wn-r4-113-onecall-');
  const prevDbEnv = process.env.NOVEL_DB_FILE;
  process.env.NOVEL_DB_FILE = dbFile;

  const db = require('../server/db');
  const llm = require('../server/llm');
  const urlGuard = require('../server/urlGuard');
  const origFetch = urlGuard.guardedFetch;
  const origAssertPublic = urlGuard.assertPublicBaseUrl;

  let networkCalls = 0;
  urlGuard.assertPublicBaseUrl = () => {};
  urlGuard.guardedFetch = async () => {
    networkCalls += 1;
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      json: async () => ({
        choices: [{ message: { content: 'ok response' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1000, completion_tokens: 1000 },
      }),
    };
  };

  t.after(() => {
    urlGuard.guardedFetch = origFetch;
    urlGuard.assertPublicBaseUrl = origAssertPublic;
    try { db.close(); } catch (_) { /* ignore */ }
    if (prevDbEnv === undefined) delete process.env.NOVEL_DB_FILE;
    else process.env.NOVEL_DB_FILE = prevDbEnv;
    cleanupTempDir(dir);
  });

  await db.init({ filePath: dbFile });
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'https://api.example.test/v1')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', 'test-key')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'test-fixed-model')");

  // Fixed pricing: $10/1M input, $20/1M output -> 1000 in + 1000 out = $0.03 actual; maxOutputTokens=1000 -> ~$0.020x reserve
  const pricingTable = {
    'test-fixed-model': { inputPer1M: 10, outputPer1M: 20, cacheHitPer1M: 5, reasoningPer1M: 20 },
  };
  // Budget = $0.04: covers 1st call (~$0.0201 reservation, settles to $0.03), leaving $0.01 < 2nd call reservation (~$0.0201)
  const controller = new CostBudgetController({
    maxCostUsd: 0.04,
    pricingTable,
    strictPricing: true,
  });

  await runWithBudgetContext(controller, async () => {
    const first = await llm.callLLMFull([{ role: 'user', content: 'hello world' }], {
      maxTokens: 1000,
      meta: { scope: 'eval-test' },
    });
    assert.equal(first.content, 'ok response');
    assert.equal(networkCalls, 1);
    assert.equal(controller.callCount, 1);
    assert.equal(controller.reservedCostUsd, 0, 'reservation must be released after settlement');
    assert.equal(Number(controller.spentCostUsd.toFixed(4)), 0.03);

    // 2nd call must fail pre-dispatch with EvalBudgetExceededError (0 additional network calls, no retries)
    await assert.rejects(
      () => llm.callLLMFull([{ role: 'user', content: 'second call' }], {
        maxTokens: 1000,
        rejectTruncated: true,
        meta: { scope: 'eval-test' },
      }),
      (err) => err instanceof EvalBudgetExceededError && err.code === 'EVAL_BUDGET_EXCEEDED'
    );
    assert.equal(networkCalls, 1, '2nd call must be blocked BEFORE network dispatch');
    assert.equal(controller.reservedCostUsd, 0, 'no dangling reservations after budget error');
  }, { bucket: 'mainStages' });

  // Verify llm_calls persisted cost_usd accurately
  const loggedRow = db.get("SELECT * FROM llm_calls WHERE scope = 'eval-test' ORDER BY id DESC LIMIT 1");
  assert.ok(loggedRow, '1st call must be logged to llm_calls');
  assert.equal(Number(loggedRow.cost_usd.toFixed(4)), 0.03);
});

test('Issue #113-3: unknown or incomplete model pricing throws UnknownModelPricingError pre-dispatch instead of $0 or default fallback', async t => {
  const pricingTable = loadPricingTable(null, { includeDefault: false });
  assert.equal(pricingTable.default, undefined, 'strict pricing table must not contain silent default');

  assert.throws(
    () => resolveModelPricing('unpriced-mystery-model-9000', pricingTable, { strict: true }),
    (err) => err instanceof UnknownModelPricingError && err.code === 'UNKNOWN_MODEL_PRICING'
  );

  // Incomplete rates (missing outputPer1M)
  assert.throws(
    () => resolveModelPricing('broken-model', { 'broken-model': { inputPer1M: 1.0 } }, { strict: true }),
    (err) => err instanceof UnknownModelPricingError && err.code === 'UNKNOWN_MODEL_PRICING'
  );

  // Pre-dispatch enforcement via postChatJson: 0 network calls when model is unpriced
  const llm = require('../server/llm');
  const urlGuard = require('../server/urlGuard');
  const origFetch = urlGuard.guardedFetch;
  const origAssertPublic = urlGuard.assertPublicBaseUrl;
  let fetchCalled = 0;
  urlGuard.assertPublicBaseUrl = () => {};
  urlGuard.guardedFetch = async () => {
    fetchCalled += 1;
    throw new Error('must not dispatch for unpriced model');
  };
  t.after(() => {
    urlGuard.guardedFetch = origFetch;
    urlGuard.assertPublicBaseUrl = origAssertPublic;
  });

  const strictController = new CostBudgetController({
    maxCostUsd: 5.0,
    pricingTable,
    strictPricing: true,
  });

  await runWithBudgetContext(strictController, async () => {
    await assert.rejects(
      () => llm.postChatJson({
        baseUrl: 'https://api.example.test/v1',
        apiKey: 'k',
        body: { model: 'unpriced-mystery-model-9000', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 },
      }),
      (err) => err instanceof UnknownModelPricingError && err.code === 'UNKNOWN_MODEL_PRICING'
    );
  });
  assert.equal(fetchCalled, 0, 'unpriced model must throw pre-dispatch with 0 network calls');

  // Strict collectLlmTelemetry in live mode also rejects unpriced model instead of $0
  const fakeDb = {
    all: () => [
      { model: 'unpriced-live-model', status: 'ok', prompt_tokens: 1000, completion_tokens: 500, cost_usd: 0, duration_ms: 50 },
    ],
  };
  assert.throws(
    () => collectLlmTelemetry(fakeDb, pricingTable, { mode: 'live', repeats: 1 }),
    (err) => err instanceof UnknownModelPricingError && err.code === 'UNKNOWN_MODEL_PRICING'
  );
});

test('Issue #113-4: acceptance runner shares one budget across Stages 1-5 and Stage 6 and reconciles total === mainStages + stage6Stability', async () => {
  const sharedBudget = new CostBudgetController({
    maxCostUsd: 50.0,
    strictPricing: false,
  });

  const { report } = await runWorldModelAcceptance({
    mode: 'mock',
    chapters: 20,
    turns: 10,
    skipStability: false,
    budgetController: sharedBudget,
  });

  const ct = report.costTelemetry;
  assert.ok(ct.mainStages.callCount > 0, 'Stages 1-5 must record LLM calls');
  assert.ok(ct.stage6Stability.callCount > 0, 'Stage 6 must record LLM calls');
  assert.equal(ct.total.callCount, ct.mainStages.callCount + ct.stage6Stability.callCount);
  assert.equal(ct.total.promptTokens, ct.mainStages.promptTokens + ct.stage6Stability.promptTokens);
  assert.equal(ct.total.completionTokens, ct.mainStages.completionTokens + ct.stage6Stability.completionTokens);
  assert.equal(
    ct.total.totalCostUsd,
    Number((ct.mainStages.totalCostUsd + ct.stage6Stability.totalCostUsd).toFixed(6))
  );
  // Top-level backward-compatible fields must match total
  assert.equal(ct.callCount, ct.total.callCount);
  assert.equal(ct.totalCostUsd, ct.total.totalCostUsd);
  // Shared controller snapshot must record both buckets
  assert.ok(ct.budgetSnapshot, 'shared CostBudgetController snapshot must be present');
  assert.ok(ct.budgetSnapshot.buckets.mainStages.callCount > 0, 'shared budget must track mainStages bucket');
  assert.ok(ct.budgetSnapshot.buckets.stage6Stability.callCount > 0, 'shared budget must track stage6Stability bucket');
  assert.equal(ct.budgetSnapshot.reservedCostUsd, 0, 'no dangling reservations after completion');
});
