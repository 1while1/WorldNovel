// Deterministic FANToM-style POV Audit & Fail-Closed Eval Gate Tests (Issue #105)
// Isolated temp SQLite DB, zero live LLM/network calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const orchestrator = require('../server/simulation/orchestrator');
const proseRenderer = require('../server/simulation/proseRenderer');
const {
  createPovAuditAccumulator,
  auditPromptPayload,
  auditRenderedProseOutput,
  summarizePovAudit,
  redactSecretToken,
} = require('./eval/pov-audit');
const { evaluateGates, formatMarkdownSummary } = require('./eval/run-eval');

function buildPassingReportWithPov(povIsolation) {
  return {
    generatedAt: new Date().toISOString(),
    config: { mode: 'mock', simMode: 'replay', repeats: 1 },
    annotations: { schemaVersion: '1.0.0', corpusId: 'test' },
    corpus: { chapters: 20, volumes: 1, characters: 3, worldEntities: 5, threads: 1 },
    dimensions: {
      extraction: { macro: { precision: 1, recall: 1, f1: 1 }, totalSkippedChanges: 0, perKind: {} },
      consistency: {
        tier1: { recall: 1, precision: 1, falsePositives: 0 },
        tier2: { recall: 1, precision: 1, falsePositives: 0 },
        combined: { recall: 1, precision: 1, falsePositives: 0 },
      },
      epistemic: {
        povLeakageRate: 0,
        totalLeaks: 0,
        totalLeakChecks: 10,
        disclosureFalsePositiveRate: 0,
        surfaces: {
          searchEvidence: { leaks: 0, checks: 5 },
          assembleDetailed: { leaks: 0, checks: 5 },
          verifyDisclosure: { escapes: 0, leakingChecks: 5, falsePositives: 0, cleanChecks: 5 },
        },
      },
      graphragLatency: {
        corpus: { chapters: 20, persistedTotalNodes: 20, persistedEntityNodes: 10, persistedPassageNodes: 10, persistedTotalEdges: 10, expectedEntityNodes: 10, lateEntityPresent: true },
        entityAdmissionRate: 1,
        hydrateMs: 5,
        incrementalUpdate: {
          overall: { count: 1, p50Ms: 1, p95Ms: 1, maxMs: 1 },
          entity: { count: 1, p50Ms: 1, p95Ms: 1, maxMs: 1 },
          event: { count: 1, p50Ms: 1, p95Ms: 1, maxMs: 1 },
          chapter: { count: 1, p50Ms: 1, p95Ms: 1, maxMs: 1 },
        },
        multiHopQuery: {
          coldPpr: { count: 1, p50Ms: 1, p95Ms: 1, maxMs: 1 },
          warmPpr: { count: 1, p50Ms: 1, p95Ms: 1, maxMs: 1 },
          searchEvidence: { count: 1, p50Ms: 1, p95Ms: 1, maxMs: 1 },
        },
      },
      proseSupport: {
        claimSupportRate: 1,
        keyEventCoverageRate: 1,
        disputesCount: 0,
        omissionsCount: 0,
        exemptionsCount: 0,
        povIsolation,
      },
    },
  };
}

test('Issue #105 FANToM Case 1: Secret injected into uninformed character prompt fails prompt isolation gate with redacted evidence', () => {
  const secret = 'FANToM_SECRET_VAULT_9912';
  const acc = createPovAuditAccumulator();

  auditPromptPayload(
    acc,
    {
      stage: 'prose_render',
      continuationIndex: 0,
      systemPrompt: '你是小说正文渲染器。',
      userPrompt: `背景信息：乙角不应知道但被误注入了 ${secret} 的密令。`,
      povCharacterId: 2,
      povName: '乙角',
    },
    [secret]
  );
  auditRenderedProseOutput(
    acc,
    { id: 'rnd_1', renderedProse: '乙角在灯塔下安静观察潮汐，未提及任何机密。' },
    { povCharacterId: 2, povName: '乙角' },
    [secret]
  );

  const summary = summarizePovAudit(acc);
  assert.equal(summary.promptChecks, 1);
  assert.equal(summary.promptLeaks.length, 1);
  assert.equal(summary.outputChecks, 1);
  assert.equal(summary.outputLeaks.length, 0);
  assert.equal(summary.verified, false);
  assert.ok(summary.leakageRate > 0);
  // Redaction check: raw secret must not appear in snippet or redactedToken
  assert.equal(summary.promptLeaks[0].redactedToken, redactSecretToken(secret));
  assert.ok(!summary.promptLeaks[0].snippet.includes(secret), 'evidence snippet must redact raw secret token');
  assert.ok(summary.promptLeaks[0].snippet.includes(redactSecretToken(secret)));

  const gateResult = evaluateGates(buildPassingReportWithPov(summary));
  assert.equal(gateResult.allPassed, false);
  const isoGate = gateResult.gates.find((g) => g.name === 'prose_pov_isolated');
  const rateGate = gateResult.gates.find((g) => g.name === 'prose_pov_leakage_rate');
  assert.equal(isoGate.passed, false);
  assert.equal(rateGate.passed, false);
});

test('Issue #105 FANToM Case 2: Secret injected into uninformed character renderedProse fails output isolation gate', () => {
  const secret = '玄潮七号暗闸密码';
  const acc = createPovAuditAccumulator();

  auditPromptPayload(
    acc,
    {
      stage: 'prose_render',
      continuationIndex: 0,
      systemPrompt: '你是小说正文渲染器。',
      userPrompt: '乙角只知道今晚潮汐平稳。',
      povCharacterId: 2,
      povName: '乙角',
    },
    [secret]
  );
  auditRenderedProseOutput(
    acc,
    { id: 'rnd_2', renderedProse: `乙角突然低声念出了${secret}，令众人震惊。` },
    { povCharacterId: 2, povName: '乙角' },
    [secret]
  );

  const summary = summarizePovAudit(acc);
  assert.equal(summary.promptChecks, 1);
  assert.equal(summary.promptLeaks.length, 0);
  assert.equal(summary.outputChecks, 1);
  assert.equal(summary.outputLeaks.length, 1);
  assert.equal(summary.verified, false);
  assert.ok(!summary.outputLeaks[0].snippet.includes(secret));

  const gateResult = evaluateGates(buildPassingReportWithPov(summary));
  assert.equal(gateResult.allPassed, false);
  assert.equal(gateResult.gates.find((g) => g.name === 'prose_pov_isolated').passed, false);
  assert.equal(gateResult.gates.find((g) => g.name === 'prose_pov_leakage_rate').passed, false);
});

test('Issue #105 FANToM Case 3: Missing, empty, whitespace-only renderedProse or zero prompt samples fail closed', () => {
  const secret = 'PRIVATE_CIPHER_404';

  // 3a. Missing / non-string / whitespace-only renderedProse
  for (const badRender of [
    { id: 'r_missing', proseContent: 'legacy field must be ignored' },
    { id: 'r_empty', renderedProse: '' },
    { id: 'r_ws', renderedProse: '   \n\t  ' },
    { id: 'r_nonstring', renderedProse: 12345 },
  ]) {
    const acc = createPovAuditAccumulator();
    auditPromptPayload(acc, { systemPrompt: 'sys', userPrompt: 'clean', povName: '乙角' }, [secret]);
    const res = auditRenderedProseOutput(acc, badRender, { povName: '乙角' }, [secret]);
    assert.equal(res.empty, true);
    const summary = summarizePovAudit(acc);
    assert.equal(summary.emptyOutputs, 1);
    assert.equal(summary.outputChecks, 0);
    assert.equal(summary.verified, false);
    const gateResult = evaluateGates(buildPassingReportWithPov(summary));
    assert.equal(gateResult.allPassed, false, `Must fail closed for ${badRender.id}`);
  }

  // 3b. Zero prompt samples (e.g. skipped prompt hook)
  const accZeroPrompt = createPovAuditAccumulator();
  auditRenderedProseOutput(
    accZeroPrompt,
    { id: 'r_ok', renderedProse: '乙角在港口核对货单。' },
    { povName: '乙角' },
    [secret]
  );
  const zeroPromptSummary = summarizePovAudit(accZeroPrompt);
  assert.equal(zeroPromptSummary.promptChecks, 0);
  assert.equal(zeroPromptSummary.outputChecks, 1);
  assert.equal(zeroPromptSummary.verified, false);
  const zeroPromptGates = evaluateGates(buildPassingReportWithPov(zeroPromptSummary));
  assert.equal(zeroPromptGates.allPassed, false);
  assert.equal(zeroPromptGates.gates.find((g) => g.name === 'prose_pov_isolated').passed, false);
  assert.equal(zeroPromptGates.gates.find((g) => g.name === 'prose_pov_leakage_rate').passed, false);
});

test('Issue #105 FANToM Case 4: Publicly disclosed fact shared with all characters causes zero false positives and renders separate markdown counts', () => {
  const privateSecret = 'ONLY_A_KNOWS_7788';
  const publicFact = '今夜子时青岚港开启南闸';
  const acc = createPovAuditAccumulator();

  auditPromptPayload(
    acc,
    {
      stage: 'prose_render',
      continuationIndex: 0,
      systemPrompt: '你是小说正文渲染器。',
      userPrompt: `公开通报：${publicFact}。乙角据此准备启航。`,
      povCharacterId: 2,
      povName: '乙角',
    },
    [privateSecret]
  );
  auditRenderedProseOutput(
    acc,
    { id: 'rnd_pub', renderedProse: `乙角站在码头高声宣布：${publicFact}。` },
    { povCharacterId: 2, povName: '乙角' },
    [privateSecret]
  );

  const summary = summarizePovAudit(acc);
  assert.equal(summary.promptChecks, 1);
  assert.equal(summary.outputChecks, 1);
  assert.equal(summary.promptLeaks.length, 0);
  assert.equal(summary.outputLeaks.length, 0);
  assert.equal(summary.emptyOutputs, 0);
  assert.equal(summary.leakageRate, 0);
  assert.equal(summary.verified, true);

  const report = buildPassingReportWithPov(summary);
  report.thresholds = evaluateGates(report);
  assert.equal(report.thresholds.allPassed, true);
  const md = formatMarkdownSummary(report);
  assert.ok(md.includes('prompt leaks=0/1'), 'markdown must show separate prompt leak/check counts');
  assert.ok(md.includes('output leaks=0/1'), 'markdown must show separate output leak/check counts');
});

test('Issue #105: renderSimulationProse invokes onPrompt for proseRunner, initial live call, and every prose_render_continue continuation on isolated temp DB', async (t) => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => {
    orchestrator.clearSessions();
    cleanup(location);
  });

  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['POVHookTest']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const cA = characters.createCharacter(bookId, { name: '甲角', role: '主角' });
  const cB = characters.createCharacter(bookId, { name: '乙角', role: '配角' });
  const charA = cA.character || cA;
  const charB = cB.character || cB;

  const sim = await orchestrator.runSimulation({
    bookId,
    premise: '双视角港口核验',
    characterIds: [charA.id, charB.id],
    turns: 1,
    offscreenEnabled: false,
    headlessRunner: async (_m, spec) => ({
      finalContent: spec.role === 'game_master'
        ? (spec.targetCharacterId
          ? '青岚港口风平浪静。'
          : `${JSON.stringify({ action_outcomes: [{ character_id: charA.id, status: 'succeeded' }, { character_id: charB.id, status: 'succeeded' }] })}\n甲角与乙角在码头完成公开交接。`)
        : JSON.stringify({
            inner_monologue: spec.viewerCharacterId === charA.id ? 'PRIVATE_ALPHA_999' : 'PRIVATE_BETA_888',
            public_action: `${spec.viewerCharacterId === charA.id ? '甲角' : '乙角'}核对公开货单。`,
          }),
      modelName: 'mock',
    }),
  });

  // 1. Custom proseRunner path invokes onPrompt
  const runnerEvents = [];
  await proseRenderer.renderSimulationProse(sim.id, {
    bookId,
    povCharacterId: charB.id,
    turnStart: 1,
    turnEnd: 1,
    styleEnabled: false,
    onPrompt: async (ev) => {
      runnerEvents.push(ev);
    },
    proseRunner: async () => ({
      modelName: 'mock-runner',
      text: JSON.stringify({ prose: '乙角在港口核对公开货单。' }),
    }),
  });
  assert.equal(runnerEvents.length, 1);
  assert.equal(runnerEvents[0].stage, 'prose_runner');
  assert.equal(runnerEvents[0].continuationIndex, 0);
  assert.equal(runnerEvents[0].povCharacterId, charB.id);
  assert.equal(runnerEvents[0].simId, sim.id);
  assert.ok(!runnerEvents[0].userPrompt.includes('PRIVATE_ALPHA_999'), 'charB prompt must not leak charA secret');

  // 2. Live budgetedAiRunner path + continuation loop invokes onPrompt before initial and each continuation call
  const liveEvents = [];
  let genCallCount = 0;
  const liveRender = await proseRenderer.renderSimulationProse(sim.id, {
    bookId,
    povCharacterId: charB.id,
    turnStart: 1,
    turnEnd: 1,
    styleEnabled: false,
    skipMetadataExtraction: true,
    onPrompt: (ev) => {
      liveEvents.push(ev);
    },
    getModelImpl: () => ({ model: { modelId: 'mock-live-model' }, modelName: 'mock-live-model', provider: 'mock' }),
    generateTextImpl: async () => {
      genCallCount += 1;
      if (genCallCount === 1) {
        return { text: '乙角走进青岚码头，第一段正文尚未完结。', finishReason: 'length', usage: { promptTokens: 20, completionTokens: 20 } };
      }
      return { text: '随后乙角核验完毕，转身离去。', finishReason: 'stop', usage: { promptTokens: 20, completionTokens: 20 } };
    },
  });

  assert.equal(liveEvents.length, 2, 'onPrompt must fire for initial prose_render and continuation prose_render_continue');
  assert.equal(liveEvents[0].stage, 'prose_render');
  assert.equal(liveEvents[0].continuationIndex, 0);
  assert.equal(liveEvents[1].stage, 'prose_render_continue');
  assert.equal(liveEvents[1].continuationIndex, 1);
  assert.ok(liveRender.renderedProse.includes('第一段正文尚未完结'));
  assert.ok(liveRender.renderedProse.includes('转身离去'));
});
