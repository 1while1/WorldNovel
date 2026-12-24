// Round 3 Strict Acceptance Negative Fault-Injection & Contract Tests
// Covers GitHub Issues #108, #109, and #110 in isolated temporary SQLite databases (0 live LLM calls).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  runWorldModelAcceptance,
  verifyStage2CausalChain,
  computeCanonicalSnapshotDigest,
  compareCanonicalSnapshots,
  verifyStage3ConfigParity,
  verifyStage3StructuredDivergence,
} = require('../tools/run-world-model-acceptance');
const { runEvalSuite, buildProvenance } = require('./eval/run-eval');

async function withIsolatedDb(tag, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wn-r3-${tag}-`));
  const filePath = path.join(dir, 'test.db');
  const prevEnv = process.env.NOVEL_DB_FILE;
  process.env.NOVEL_DB_FILE = filePath;
  const db = require('../server/db');
  const orchestrator = require('../server/simulation/orchestrator');
  try {
    orchestrator.clearSessions();
    try { db.close(); } catch (_) { /* ignore */ }
    await db.init({ filePath });
    return await fn({ db, orchestrator, filePath, dir });
  } finally {
    try { orchestrator.clearSessions(); } catch (_) { /* ignore */ }
    try { db.close(); } catch (_) { /* ignore */ }
    if (prevEnv === undefined) delete process.env.NOVEL_DB_FILE;
    else process.env.NOVEL_DB_FILE = prevEnv;
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function seedValidStage2Fixture(db, orchestrator) {
  const { seedBook } = require('../server/migrations/001-character-hub');
  const characters = require('../server/domain/characters');
  const worldEntities = require('../server/domain/worldEntities');
  const offscreenEngine = require('../server/domain/offscreenEngine');
  const storyLedger = require('../server/domain/storyLedger');

  const now = new Date().toISOString();
  const bookId = Number(
    db.run('INSERT INTO books (title, created_at, updated_at) VALUES (?, ?, ?)', ['Stage2故障注入书', now, now]).lastInsertRowid
  );
  db.transaction(() => seedBook(db, bookId));
  const chapterId = Number(
    db.run(
      'INSERT INTO chapters (book_id, title, content, sort_order, revision) VALUES (?, ?, ?, 1, 1)',
      [bookId, '第一章 港口', '青岚码头雾气弥漫。']
    ).lastInsertRowid
  );
  const port = worldEntities.createEntity(bookId, { entity_type: 'location', name: '青岚码头', summary: '港口' });
  const greySail = worldEntities.createEntity(bookId, { entity_type: 'faction', name: '灰帆商会', summary: '商会' });
  const lin = characters.createCharacter(bookId, { name: '林栖舟', role: '主角' }).character;
  const su = characters.createCharacter(bookId, { name: '苏微澜', role: '配角' }).character;

  storyLedger.commitEvent(bookId, {
    title: '设定目标',
    chapter_id: chapterId,
    story_time_order: 1,
    changes: [{ change_kind: 'character_state', subject_ref: String(lin.id), field_key: 'goal', new_value: '完成航图测绘' }],
  });

  offscreenEngine.upsertActorEvolutionProfile(bookId, {
    actor_type: 'faction',
    actor_id: greySail.id,
    importance_tier: 'primary',
    goals: ['在青岚码头控盘补给'],
    plans: [{ step: '在青岚码头调配货船', location_id: port.id }],
    resources: { silver: 1200, supplies: 60 },
    offscreen_enabled: 1,
  });

  const sim = await orchestrator.runSimulation({
    bookId,
    chapterId,
    branchId: null,
    premise: '青岚码头三十日推演',
    characterIds: [lin.id, su.id],
    turns: 10,
    horizonDays: 30,
    daysPerTurn: 3,
    offscreenEnabled: true,
    protagonistId: lin.id,
    protagonistLocationId: port.id,
    presentCharacterIds: [lin.id, su.id],
    proactiveMode: true,
    headlessRunner: async (_msgs, spec) => {
      const turn = Number(spec.turn || 1);
      if (spec.role === 'game_master') {
        if (spec.targetCharacterId) {
          return { finalContent: `第${turn}回合观察`, text: `第${turn}回合观察`, modelName: 'mock', outcome: { status: 'completed' } };
        }
        return {
          finalContent: `第${turn}回合裁决\n${JSON.stringify({ action_outcomes: [{ character_id: lin.id, status: 'succeeded' }, { character_id: su.id, status: 'succeeded' }] })}`,
          modelName: 'mock',
          outcome: { status: 'completed' },
        };
      }
      return {
        finalContent: JSON.stringify({
          inner_monologue: `第${turn}回合独白`,
          public_action: `第${turn}回合核对航图与补给`,
          action_type: 'act',
          bdi_update: {
            beliefs: [`第${turn}回合掌握港口动向`],
            desires: ['完成暗礁航图测绘'],
            intentions: ['核对补给并推进测绘'],
            emotional_state: '专注',
          },
        }),
        modelName: 'mock',
        outcome: { status: 'completed' },
      };
    },
  });

  return { bookId, chapterId, port, greySail, lin, su, sim };
}

test('Issue #108 negative controls: rejects (a) cross-branch clue, (b) missing causal edges, (c) temporal inversion, and (d) zero elapsed days', async () => {
  await withIsolatedDb('issue108', async ({ db, orchestrator }) => {
    const { bookId, lin, sim } = await seedValidStage2Fixture(db, orchestrator);
    const branches = require('../server/domain/branches');

    // Baseline valid run must pass
    const validRes = verifyStage2CausalChain(db, {
      bookId,
      branchId: null,
      simResult: sim,
      protagonistId: lin.id,
      minElapsedDays: 30,
      initialClockTime: sim.startWorldDay,
    });
    assert.equal(validRes.causalChainVerified, true, `Expected valid chain to pass: ${JSON.stringify(validRes.firstBreakpoint)}`);
    assert.equal(validRes.firstBreakpoint, null);
    assert.ok(validRes.causalEdgeCount > 0, 'must persist branch-scoped event_causal_edges');
    assert.ok(validRes.verifiedChains.length > 0, 'must find at least one complete verified chain');

    // (d) Zero elapsed days (startWorldDay=30, worldClockDay=30)
    const zeroElapsed = verifyStage2CausalChain(db, {
      bookId,
      branchId: null,
      simResult: { ...sim, startWorldDay: 30, worldClockDay: 30 },
      protagonistId: lin.id,
      minElapsedDays: 30,
      initialClockTime: 30,
    });
    assert.equal(zeroElapsed.causalChainVerified, false);
    assert.equal(zeroElapsed.firstBreakpoint?.code, 'INSUFFICIENT_ELAPSED_DAYS');

    // (c) Temporal inversion: occurred_day=29, discovered_at_day=28, responseTurn=4
    db.exec('SAVEPOINT sp_temporal');
    try {
      const sampleClue = db.get(
        'SELECT id, offscreen_event_id FROM offscreen_clues WHERE book_id = ? AND branch_id IS NULL AND discovered_at_day IS NOT NULL LIMIT 1',
        [bookId]
      );
      db.run('UPDATE offscreen_events SET occurred_day = 29 WHERE id = ?', [sampleClue.offscreen_event_id]);
      db.run('UPDATE offscreen_clues SET discovered_at_day = 28 WHERE id = ?', [sampleClue.id]);
      const inverted = verifyStage2CausalChain(db, {
        bookId,
        branchId: null,
        simResult: {
          ...sim,
          transcript: sim.transcript.map(t => (t.turn === 4 ? { ...t, worldClockDay: 4 } : t)),
        },
        protagonistId: lin.id,
        minElapsedDays: 30,
        initialClockTime: sim.startWorldDay,
      });
      assert.equal(inverted.causalChainVerified, false);
      assert.equal(inverted.firstBreakpoint?.code, 'TEMPORAL_ORDER_VIOLATION');
    } finally {
      db.exec('ROLLBACK TO SAVEPOINT sp_temporal');
      db.exec('RELEASE SAVEPOINT sp_temporal');
    }

    // (b) Missing event_causal_edges rows
    db.exec('SAVEPOINT sp_edges');
    try {
      db.run('DELETE FROM event_causal_edges WHERE book_id = ? AND branch_id IS NULL', [bookId]);
      const missingEdges = verifyStage2CausalChain(db, {
        bookId,
        branchId: null,
        simResult: sim,
        protagonistId: lin.id,
        minElapsedDays: 30,
        initialClockTime: sim.startWorldDay,
      });
      assert.equal(missingEdges.causalChainVerified, false);
      assert.equal(missingEdges.firstBreakpoint?.code, 'MISSING_CAUSAL_EDGE');
    } finally {
      db.exec('ROLLBACK TO SAVEPOINT sp_edges');
      db.exec('RELEASE SAVEPOINT sp_edges');
    }

    // (a) Unrelated / cross-branch clue
    db.exec('SAVEPOINT sp_cross');
    try {
      const otherBranch = branches.createBranch(bookId, { name: '其他分支', description: 'cross-branch fault' });
      const otherBranchId = Number(otherBranch.id ?? otherBranch.branch?.id);
      const sampleClue = db.get(
        'SELECT id, offscreen_event_id FROM offscreen_clues WHERE book_id = ? AND branch_id IS NULL AND discovered_at_day IS NOT NULL LIMIT 1',
        [bookId]
      );
      db.run('UPDATE offscreen_events SET branch_id = ? WHERE id = ?', [otherBranchId, sampleClue.offscreen_event_id]);
      const crossBranch = verifyStage2CausalChain(db, {
        bookId,
        branchId: null,
        simResult: sim,
        protagonistId: lin.id,
        minElapsedDays: 30,
        initialClockTime: sim.startWorldDay,
      });
      assert.equal(crossBranch.causalChainVerified, false);
      assert.equal(crossBranch.firstBreakpoint?.code, 'UNRELATED_OR_CROSS_BRANCH_CLUE');
    } finally {
      db.exec('ROLLBACK TO SAVEPOINT sp_cross');
      db.exec('RELEASE SAVEPOINT sp_cross');
    }
  });
});

test('Issue #109 copy-on-write offscreen isolation & Stage 3 negative controls (punctuation-only diff, parameter drift, 9-table canonical mutations)', async () => {
  await withIsolatedDb('issue109', async ({ db }) => {
    const { seedBook } = require('../server/migrations/001-character-hub');
    const characters = require('../server/domain/characters');
    const worldEntities = require('../server/domain/worldEntities');
    const branches = require('../server/domain/branches');
    const offscreenEngine = require('../server/domain/offscreenEngine');
    const worldClock = require('../server/domain/worldClock');

    const now = new Date().toISOString();
    const bookId = Number(
      db.run('INSERT INTO books (title, created_at, updated_at) VALUES (?, ?, ?)', ['Issue109隔离测试', now, now]).lastInsertRowid
    );
    db.transaction(() => seedBook(db, bookId));
    const chapterId = Number(
      db.run('INSERT INTO chapters (book_id, title, content, sort_order, revision) VALUES (?, ?, ?, 1, 1)', [bookId, '第一章', '正文']).lastInsertRowid
    );
    const greySail = worldEntities.createEntity(bookId, { entity_type: 'faction', name: '灰帆商会', summary: '商会' });
    const lin = characters.createCharacter(bookId, { name: '林栖舟', role: '主角' }).character;

    offscreenEngine.upsertActorEvolutionProfile(bookId, {
      actor_type: 'faction',
      actor_id: greySail.id,
      importance_tier: 'primary',
      goals: ['稳固外海补给'],
      plans: [{ step: '调配补给', resource_deltas: { silver: -100, supplies: -10 } }],
      resources: { silver: 1200, supplies: 60 },
      offscreen_enabled: 1,
    });

    const alt = branches.createBranch(bookId, { name: '子分支', description: 'CoW test' });
    const altId = Number(alt.id ?? alt.branch?.id);

    // Run offscreen evolution on child branch WITHOUT pre-seeding branch profile -> must copy-on-write!
    offscreenEngine.runOffscreenEvolution(db, {
      bookId,
      branchId: altId,
      fromDay: 1,
      toDay: 6,
      offscreenEnabled: true,
      scopeKey: 'cow_probe',
    });

    const canonRow = db.get(
      'SELECT resources_json, last_tick_day FROM actor_evolution_profiles WHERE book_id = ? AND branch_id IS NULL AND actor_id = ?',
      [bookId, greySail.id]
    );
    assert.deepEqual(JSON.parse(canonRow.resources_json), { silver: 1200, supplies: 60 }, 'canonical greySail resources must stay untouched');
    assert.equal(canonRow.last_tick_day, 0, 'canonical greySail last_tick_day must remain 0');

    const branchProfiles = offscreenEngine.listActorEvolutionProfiles(db, bookId, { branchId: altId });
    assert.equal(branchProfiles.length, 1, 'listActorEvolutionProfiles must deduplicate by (actor_type, actor_id)');
    assert.equal(branchProfiles[0].branch_id, altId, 'must prefer branch-scoped row over canonical row');
    assert.deepEqual(branchProfiles[0].resources, { silver: 600, supplies: 0 });

    // Negative control 1: Reject punctuation-only diff ('。' -> '！') with identical structured state
    const identicalState = [{ turn: 1, beliefs: ['补给有限'], desires: ['完成测绘'], intentions: ['核对航图'] }];
    const punctOnly = verifyStage3StructuredDivergence({
      branchDiff: { belief_diffs: [], mental_state_diffs: [], character_state_diffs: [], world_entity_diffs: [] },
      mainProfiles: [{ actor_type: 'faction', actor_id: greySail.id, resources: { silver: 1200 } }],
      altProfiles: [{ actor_type: 'faction', actor_id: greySail.id, resources: { silver: 1200 } }],
      mainCharStates: identicalState,
      altCharStates: identicalState,
      controlledFactKey: 'secret_reef_map',
    });
    assert.equal(punctOnly.outcomesDiverged, false, 'punctuation-only text diff with identical structured state must be rejected');

    // Negative control 2: Reject confounded parameter drift
    const baseCfg = {
      turns: 10,
      horizonDays: 30,
      daysPerTurn: 3,
      offscreenEnabled: true,
      protagonistId: lin.id,
      protagonistLocationId: 1,
      presentCharacterIds: [lin.id],
      proactiveMode: true,
      premise: '中性前提',
    };
    for (const [field, badVal] of [
      ['turns', 3],
      ['horizonDays', 9],
      ['offscreenEnabled', false],
      ['presentCharacterIds', [lin.id, 999]],
      ['premise', '剧透前提：联合勘测'],
    ]) {
      const drifted = verifyStage3ConfigParity(baseCfg, { ...baseCfg, [field]: badVal });
      assert.equal(drifted.singleVariableControl, false, `parameter drift on ${field} must set singleVariableControl=false`);
    }

    // Negative control 3: Reject canonical mutations across canonical tables
    worldClock.setWorldClock(db, bookId, { branchId: null, current_story_time: 1, calendar_unit: 'day' });
    const snapBefore = computeCanonicalSnapshotDigest(db, bookId, 'sim_none');

    const mutations = [
      ['actor_evolution_profiles', () => db.run("UPDATE actor_evolution_profiles SET last_tick_day = 99 WHERE book_id = ? AND branch_id IS NULL", [bookId])],
      ['character_beliefs', () => db.run(
        `INSERT INTO character_beliefs (book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim, created_at, updated_at)
         VALUES (?, ?, 'fact', 'k', 'f1', 'known', 'mutated', ?, ?)`,
        [bookId, lin.id, now, now]
      )],
      ['character_commitments', () => db.run(
        `INSERT INTO character_commitments (book_id, branch_id, character_id, commitment_id, summary, status, progress, due_condition, effective_chapter_id, story_time_order, updated_at)
         VALUES (?, NULL, ?, 'c_mut', 'mut', 'active', 0, 'd', ?, 1, ?)`,
        [bookId, lin.id, chapterId, now]
      )],
      ['story_events', () => db.run(
        `INSERT INTO story_events (book_id, branch_id, title, summary, origin, created_by, created_at)
         VALUES (?, NULL, 'mut_ev', 's', 'manual', 'test', ?)`,
        [bookId, now]
      )],
      ['offscreen_events', () => db.run(
        `INSERT INTO offscreen_events (book_id, branch_id, actor_type, actor_id, action_type, summary, occurred_day, occurred_minute, idempotency_key, created_at)
         VALUES (?, NULL, 'faction', ?, 'act', 'mut', 1, 0, 'mut_oe_1', ?)`,
        [bookId, greySail.id, now]
      )],
      ['offscreen_clues', () => {
        const oeId = Number(db.run(
          `INSERT INTO offscreen_events (book_id, branch_id, actor_type, actor_id, action_type, summary, occurred_day, occurred_minute, idempotency_key, created_at)
           VALUES (?, NULL, 'faction', ?, 'act', 'mut2', 1, 0, 'mut_oe_2', ?)`,
          [bookId, greySail.id, now]
        ).lastInsertRowid);
        db.run(
          `INSERT INTO offscreen_clues (book_id, branch_id, offscreen_event_id, clue_text, discovered_by_json, created_at)
           VALUES (?, NULL, ?, 'mut_clue', '[]', ?)`,
          [bookId, oeId, now]
        );
      }],
      ['world_clocks', () => db.run(
        'UPDATE world_clocks SET current_story_time = 99 WHERE book_id = ? AND branch_id IS NULL',
        [bookId]
      )],
    ];

    for (const [tableName, mutateFn] of mutations) {
      db.exec('SAVEPOINT sp_mut');
      try {
        mutateFn();
        const snapAfter = computeCanonicalSnapshotDigest(db, bookId, 'sim_none');
        const cmp = compareCanonicalSnapshots(snapBefore, snapAfter);
        assert.equal(cmp.mainBranchUnpolluted, false, `canonical mutation in ${tableName} must fail mainBranchUnpolluted`);
        assert.ok(
          cmp.mutatedTables.some(m => m.table === tableName),
          `mutatedTables must report ${tableName}`
        );
      } finally {
        db.exec('ROLLBACK TO SAVEPOINT sp_mut');
        db.exec('RELEASE SAVEPOINT sp_mut');
      }
    }
  });
});

test('Issue #110 negative controls & mode separation: proactiveMode=false, suppressed schedule events, passive isolation, and all-mode scorecards', async () => {
  // 1. Forcing proactiveMode=false in Stage 2 must fail Stage 2 and overall verdict
  const forcedPassiveStage2 = await runWorldModelAcceptance({
    mode: 'mock',
    chapters: 20,
    turns: 10,
    proactiveMode: false,
    skipStability: true,
  });
  assert.equal(forcedPassiveStage2.report.stages.stage2ThirtyDayOffscreen.requestedProactiveMode, false);
  assert.equal(forcedPassiveStage2.report.stages.stage2ThirtyDayOffscreen.effectiveProactiveMode, false);
  assert.equal(forcedPassiveStage2.report.stages.stage2ThirtyDayOffscreen.proactiveScheduleEventCount, 0);
  assert.equal(forcedPassiveStage2.report.stages.stage2ThirtyDayOffscreen.passed, false);
  assert.equal(forcedPassiveStage2.report.verdicts.allPassed, false);

  // 2. Suppressing proactive_schedule events to 0 in Stage 2 must fail Stage 2
  const suppressedStage2 = await runWorldModelAcceptance({
    mode: 'mock',
    chapters: 20,
    turns: 10,
    proactiveMode: true,
    suppressProactiveSchedule: true,
    skipStability: true,
  });
  assert.equal(suppressedStage2.report.stages.stage2ThirtyDayOffscreen.proactiveScheduleEventCount, 0);
  assert.equal(suppressedStage2.report.stages.stage2ThirtyDayOffscreen.effectiveProactiveMode, false);
  assert.equal(suppressedStage2.report.stages.stage2ThirtyDayOffscreen.passed, false);
  assert.equal(suppressedStage2.report.verdicts.allPassed, false);

  // 3. Forcing proactiveMode=false in proactive eval must fail thresholds.allPassed
  const forcedPassiveEval = await runEvalSuite({
    mode: 'mock',
    simMode: 'proactive',
    proactiveMode: false,
    chapters: 20,
    repeats: 1,
    sensitivity: false,
  });
  assert.equal(forcedPassiveEval.report.thresholds.allPassed, false);
  const effGate = forcedPassiveEval.report.thresholds.gates.find(g => g.name === 'sim_proactive_effective_mode');
  const evtGate = forcedPassiveEval.report.thresholds.gates.find(g => g.name === 'sim_proactive_schedule_events');
  assert.equal(effGate?.passed, false);
  assert.equal(evtGate?.passed, false);

  // 4. Suppressing proactive_schedule events to 0 in proactive eval must fail thresholds.allPassed
  const suppressedEval = await runEvalSuite({
    mode: 'mock',
    simMode: 'proactive',
    suppressProactiveSchedule: true,
    chapters: 20,
    repeats: 1,
    sensitivity: false,
  });
  assert.equal(suppressedEval.report.thresholds.allPassed, false);
  assert.equal(suppressedEval.report.dimensions.simulation.proactiveScheduleEventCount, 0);

  // 5. Passive mode keeps metrics separate from proactive and never certifies long-form
  const passiveEval = await runEvalSuite({
    mode: 'mock',
    simMode: 'passive',
    chapters: 20,
    repeats: 1,
    sensitivity: false,
  });
  assert.equal(passiveEval.report.dimensions.simulation.effectiveProactiveMode, false);
  assert.ok(passiveEval.report.dimensions.simulation.scorecards.passive, 'passive scorecard must be populated');
  assert.equal(passiveEval.report.dimensions.simulation.scorecards.proactive, null, 'proactive scorecard must remain null in passive mode');
  assert.equal(passiveEval.report.provenance.longFormCertified, false);

  // Even in live mode with repeats>=2, passive mode must never certify longFormCertified
  const passiveLiveProv = buildProvenance(
    { mode: 'live', repeats: 2, simMode: 'passive' },
    passiveEval.report.dimensions.simulation
  );
  assert.equal(passiveLiveProv.longFormCertified, false);

  // 6. All-mode separates replay, passive, and proactive scorecards and verifies director-free proactive scheduling
  const allEval = await runEvalSuite({
    mode: 'mock',
    simMode: 'all',
    chapters: 20,
    repeats: 1,
    sensitivity: false,
  });
  assert.equal(allEval.report.thresholds.allPassed, true);
  assert.deepEqual(allEval.report.dimensions.simulation.modesExecuted, ['replay', 'passive', 'proactive']);
  assert.equal(allEval.report.dimensions.simulation.scorecards.replay.effectiveProactiveMode, false);
  assert.equal(allEval.report.dimensions.simulation.scorecards.passive.effectiveProactiveMode, false);
  assert.equal(allEval.report.dimensions.simulation.scorecards.proactive.requestedProactiveMode, true);
  assert.equal(allEval.report.dimensions.simulation.scorecards.proactive.effectiveProactiveMode, true);
  assert.ok(allEval.report.dimensions.simulation.scorecards.proactive.proactiveScheduleEventCount >= 3);
  assert.equal(allEval.report.dimensions.simulation.perMode.proactive.directorFree, true);
});
