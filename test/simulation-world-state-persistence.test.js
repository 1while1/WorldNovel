// Deterministic isolated temp-DB tests for GitHub Issue #107:
// World-state persistence, hydration, override precedence, legacy NULL fallbacks,
// cassette replay equivalence, and negative fault-injection verification.
// Zero live/paid LLM calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const characters = require('../server/domain/characters');
const worldEntities = require('../server/domain/worldEntities');
const offscreenEngine = require('../server/domain/offscreenEngine');
const bookBackup = require('../server/bookBackup');
const orchestrator = require('../server/simulation/orchestrator');
const {
  collectWorldStateTrajectory,
  compareWorldStateTrajectories,
} = require('../tools/run-world-model-acceptance');

function makeDeterministicRunner({ c1, c2, c3, pauseOnTurn = null }) {
  return async (_messages, spec) => {
    const turn = Number(spec.turn || 1);
    if (spec.role === 'critic') {
      if (pauseOnTurn && turn === pauseOnTurn) {
        return {
          finalContent: JSON.stringify({
            action: 'pause_for_author',
            reason: 'deterministic_pause',
            directive: 'resume_after_pause',
          }),
          modelName: 'test-critic-mock',
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, cost_usd: 0 },
          outcome: { status: 'completed' },
        };
      }
      return {
        finalContent: JSON.stringify({ action: 'approve', reason: 'ok', directive: '' }),
        modelName: 'test-critic-mock',
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, cost_usd: 0 },
        outcome: { status: 'completed' },
      };
    }

    if (spec.role === 'game_master') {
      if (spec.targetCharacterId) {
        const text = `第${turn}回合观察：码头清点补给箱。`;
        return {
          finalContent: text,
          text,
          modelName: 'test-gm-mock',
          usage: { prompt_tokens: 25, completion_tokens: 15, total_tokens: 40, cost_usd: 0 },
          outcome: { status: 'completed' },
        };
      }
      const text = [
        `第${turn}回合裁决：在场角色完成补给核验。`,
        JSON.stringify({
          action_outcomes: [
            { character_id: c1.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
            { character_id: c2.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
          ],
        }),
      ].join('\n');
      return {
        finalContent: text,
        text,
        modelName: 'test-gm-mock',
        usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50, cost_usd: 0 },
        outcome: { status: 'completed' },
      };
    }

    const vid = Number(spec.viewerCharacterId);
    const name = vid === c1.id ? c1.name : (vid === c2.id ? c2.name : c3.name);
    const payload = {
      inner_monologue: `${name}独白t${turn}`,
      public_action: `${name}执行第${turn}回合码头测绘`,
      action_type: 'act',
      ...(vid === c1.id
        ? {
            action_intent: {
              title: '清点补给箱',
              summary: `第${turn}回合补给扣减`,
              changes: [
                {
                  change_kind: 'character_state',
                  subject_ref: String(c1.id),
                  field_key: 'supply_crates',
                  new_value: String(Math.max(0, 100 - turn * 5)),
                },
              ],
            },
          }
        : {}),
      bdi_update: {
        beliefs: [`t${turn}补给已记录`],
        desires: ['完成测绘'],
        intentions: ['核验补给'],
        emotional_state: '冷静',
      },
    };
    const text = JSON.stringify(payload);
    return {
      finalContent: text,
      text,
      modelName: 'test-actor-mock',
      usage: { prompt_tokens: 25, completion_tokens: 25, total_tokens: 50, cost_usd: 0 },
      outcome: { status: 'completed' },
    };
  };
}

function seedWorld(title = '世界状态持久化测试') {
  const now = new Date().toISOString();
  const bookId = Number(
    db.run('INSERT INTO books (title, created_at, updated_at) VALUES (?, ?, ?)', [title, now, now])
      .lastInsertRowid
  );
  const chapterId = Number(
    db.run(
      'INSERT INTO chapters (book_id, title, content, sort_order, updated_at) VALUES (?, ?, ?, 1, ?)',
      [bookId, '第一章 码头', '夜色初降。', now]
    ).lastInsertRowid
  );
  const port = worldEntities.createEntity(bookId, {
    entity_type: 'location',
    name: '青岚码头',
    summary: '补给港口',
  });
  const guild = worldEntities.createEntity(bookId, {
    entity_type: 'faction',
    name: '灰帆商会',
    summary: '外海商帮',
  });
  const supply = worldEntities.createEntity(bookId, {
    entity_type: 'item',
    name: '补给箱',
    summary: '有限资源',
  });
  db.run(
    `INSERT INTO state_field_definitions (book_id, field_key, label, value_type, options_json, enabled, sort_order, created_at, updated_at)
     VALUES (?, 'supply_crates', '补给箱余量', 'text', '[]', 1, 1, ?, ?)`,
    [bookId, now, now]
  );
  const c1 = characters.createCharacter(bookId, { name: '林栖舟', role: '主角' }).character;
  const c2 = characters.createCharacter(bookId, { name: '苏微澜', role: '配角' }).character;
  const c3 = characters.createCharacter(bookId, { name: '周砚青', role: '离场者' }).character;
  offscreenEngine.upsertActorEvolutionProfile(bookId, {
    actor_type: 'faction',
    actor_id: guild.id,
    importance_tier: 'primary',
    goals: ['控制码头补给'],
    plans: [{ step: '在青岚码头联络船夫', location_id: port.id }],
    resources: { silver: 500 },
    offscreen_enabled: 1,
  });
  return { bookId, chapterId, port, guild, supply, c1, c2, c3 };
}

async function openFreshDb(locs, tag) {
  const loc = createTempLocation(`ws-107-${tag}`);
  locs.push(loc);
  orchestrator.clearSessions();
  db.close();
  await db.init({ filePath: loc.filePath });
  return loc;
}

test('Issue #107 canonical scenario: uninterrupted control matches server restart and fresh-DB backup-restore without resume overrides', async t => {
  const locs = [];
  t.after(() => {
    orchestrator.clearSessions();
    db.close();
    for (const loc of locs) cleanup(loc);
  });

  const buildOpts = (w, pauseOnTurn) => ({
    bookId: w.bookId,
    chapterId: w.chapterId,
    branchId: null,
    premise: 'Issue #107 标准场景',
    characterIds: [w.c1.id, w.c2.id, w.c3.id],
    turns: 10,
    worldClockDay: 5,
    horizonDays: 12,
    daysPerTurn: 3,
    offscreenEnabled: false,
    protagonistId: w.c1.id,
    protagonistLocationId: w.port.id,
    presentCharacterIds: [w.c1.id, w.c2.id],
    includeCritic: true,
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn }),
  });

  // 1. Uninterrupted control
  await openFreshDb(locs, 'ctrl');
  let w = seedWorld('对照组');
  const ctrl = await orchestrator.runSimulation(buildOpts(w, null));
  const controlTraj = collectWorldStateTrajectory(db, orchestrator, ctrl.id, w.bookId);

  assert.equal(controlTraj.status, 'finished');
  assert.equal(controlTraj.startWorldDay, 5);
  assert.equal(controlTraj.deadlineDay, 17);
  assert.equal(controlTraj.worldClockDay, 17);
  assert.equal(controlTraj.daysPerTurn, 3);
  assert.equal(controlTraj.offscreenEnabled, false);
  assert.equal(controlTraj.turnCount, 4);
  assert.equal(controlTraj.resourceDeductionCount, 4);
  assert.equal(controlTraj.turnCommitKeys.length, 4);
  assert.equal(controlTraj.offscreenEventsCount, 0);
  assert.deepEqual(controlTraj.actorsPerTurn, [
    [w.c1.id, w.c2.id],
    [w.c1.id, w.c2.id],
    [w.c1.id, w.c2.id],
    [w.c1.id, w.c2.id],
  ]);

  // 2. Server restart (clearSessions + DB close & reopen, NO resume overrides)
  const restartLoc = await openFreshDb(locs, 'restart');
  w = seedWorld('重启组');
  const paused1 = await orchestrator.runSimulation(buildOpts(w, 2));
  assert.equal(paused1.status, 'paused');

  orchestrator.clearSessions();
  db.close();
  await db.init({ filePath: restartLoc.filePath });

  // Verify DB-backed listSimulations (sessionRowToJSON) exposes all 6 persisted fields before hydration
  const listed = orchestrator.listSimulations(w.bookId).find(s => s.id === paused1.id);
  assert.equal(listed.startWorldDay, 5);
  assert.equal(listed.daysPerTurn, 3);
  assert.equal(listed.offscreenEnabled, false);
  assert.equal(listed.protagonistId, w.c1.id);
  assert.equal(listed.protagonistLocationId, w.port.id);
  assert.deepEqual(listed.presentCharacterIds, [w.c1.id, w.c2.id]);

  const res1 = orchestrator.resumeSimulation(paused1.id, {
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: null }),
  });
  await res1.promise;
  const restartTraj = collectWorldStateTrajectory(db, orchestrator, paused1.id, w.bookId);
  const restartEq = compareWorldStateTrajectories(controlTraj, restartTraj, {
    absentCharacterIds: [w.c3.id],
    expectOffscreenSuppressed: true,
  });
  assert.equal(restartEq.passed, true, `Restart diverged: ${JSON.stringify(restartEq.mismatches)}`);

  // 3. Fresh isolated temp-DB backup-restore (NO resume overrides)
  const srcLoc = await openFreshDb(locs, 'bkp-src');
  w = seedWorld('备份源');
  const paused2 = await orchestrator.runSimulation(buildOpts(w, 2));
  assert.equal(paused2.status, 'paused');
  const backup = bookBackup.exportBookBackup(w.bookId);
  const backupJson = fs.readFileSync(
    path.join(path.dirname(srcLoc.filePath), 'backups', backup.file),
    'utf8'
  );

  const dstLoc = await openFreshDb(locs, 'bkp-dst');
  const dstBackupsDir = path.join(path.dirname(dstLoc.filePath), 'backups');
  fs.mkdirSync(dstBackupsDir, { recursive: true });
  fs.writeFileSync(path.join(dstBackupsDir, backup.file), backupJson, 'utf8');
  bookBackup.restoreBookBackup(backup.file);

  const res2 = orchestrator.resumeSimulation(paused2.id, {
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: null }),
  });
  await res2.promise;
  const restoreTraj = collectWorldStateTrajectory(db, orchestrator, paused2.id, w.bookId);
  const restoreEq = compareWorldStateTrajectories(controlTraj, restoreTraj, {
    absentCharacterIds: [w.c3.id],
    expectOffscreenSuppressed: true,
  });
  assert.equal(restoreEq.passed, true, `Backup-restore diverged: ${JSON.stringify(restoreEq.mismatches)}`);
});

test('Issue #107 offscreenEnabled=true: protagonist clue discovery matches control across server restart and backup-restore', async t => {
  const locs = [];
  t.after(() => {
    orchestrator.clearSessions();
    db.close();
    for (const loc of locs) cleanup(loc);
  });

  const buildOpts = (w, pauseOnTurn) => ({
    bookId: w.bookId,
    chapterId: w.chapterId,
    branchId: null,
    premise: '离场线索发现等价验证',
    characterIds: [w.c1.id, w.c2.id, w.c3.id],
    turns: 10,
    worldClockDay: 5,
    horizonDays: 12,
    daysPerTurn: 3,
    offscreenEnabled: true,
    protagonistId: w.c1.id,
    protagonistLocationId: w.port.id,
    presentCharacterIds: [w.c1.id, w.c2.id],
    includeCritic: true,
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn }),
  });

  // Control
  await openFreshDb(locs, 'clue-ctrl');
  let w = seedWorld('线索对照');
  const ctrl = await orchestrator.runSimulation(buildOpts(w, null));
  const controlTraj = collectWorldStateTrajectory(db, orchestrator, ctrl.id, w.bookId);
  assert.ok(controlTraj.offscreenEventsCount > 0, 'control must emit offscreen events');
  assert.ok(controlTraj.discoveredCluesCount > 0, 'control protagonist must discover clues');

  // Restart
  const restartLoc = await openFreshDb(locs, 'clue-restart');
  w = seedWorld('线索重启');
  const paused1 = await orchestrator.runSimulation(buildOpts(w, 2));
  orchestrator.clearSessions();
  db.close();
  await db.init({ filePath: restartLoc.filePath });
  await orchestrator.resumeSimulation(paused1.id, {
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: null }),
  }).promise;
  const restartTraj = collectWorldStateTrajectory(db, orchestrator, paused1.id, w.bookId);
  const restartEq = compareWorldStateTrajectories(controlTraj, restartTraj, {
    absentCharacterIds: [w.c3.id],
    expectClueDiscovery: true,
  });
  assert.equal(restartEq.passed, true, `Clue restart diverged: ${JSON.stringify(restartEq.mismatches)}`);

  // Backup-restore into fresh temp DB
  const srcLoc = await openFreshDb(locs, 'clue-src');
  w = seedWorld('线索备份源');
  const paused2 = await orchestrator.runSimulation(buildOpts(w, 2));
  const backup = bookBackup.exportBookBackup(w.bookId);
  const backupJson = fs.readFileSync(
    path.join(path.dirname(srcLoc.filePath), 'backups', backup.file),
    'utf8'
  );
  const dstLoc = await openFreshDb(locs, 'clue-dst');
  const dstBackupsDir = path.join(path.dirname(dstLoc.filePath), 'backups');
  fs.mkdirSync(dstBackupsDir, { recursive: true });
  fs.writeFileSync(path.join(dstBackupsDir, backup.file), backupJson, 'utf8');
  bookBackup.restoreBookBackup(backup.file);

  await orchestrator.resumeSimulation(paused2.id, {
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: null }),
  }).promise;
  const restoreTraj = collectWorldStateTrajectory(db, orchestrator, paused2.id, w.bookId);
  const restoreEq = compareWorldStateTrajectories(controlTraj, restoreTraj, {
    absentCharacterIds: [w.c3.id],
    expectClueDiscovery: true,
  });
  assert.equal(restoreEq.passed, true, `Clue backup-restore diverged: ${JSON.stringify(restoreEq.mismatches)}`);
});

test('Author override precedence: explicit daysPerTurn=0 and offscreenEnabled=false override hydrated values and persist across restarts', async t => {
  const locs = [];
  t.after(() => {
    orchestrator.clearSessions();
    db.close();
    for (const loc of locs) cleanup(loc);
  });

  const loc = await openFreshDb(locs, 'override');
  const w = seedWorld('覆盖优先级');
  const paused = await orchestrator.runSimulation({
    bookId: w.bookId,
    chapterId: w.chapterId,
    branchId: null,
    premise: '覆盖优先级测试',
    characterIds: [w.c1.id, w.c2.id, w.c3.id],
    turns: 4,
    worldClockDay: 5,
    horizonDays: 12,
    daysPerTurn: 3,
    offscreenEnabled: true,
    protagonistId: w.c1.id,
    protagonistLocationId: w.port.id,
    presentCharacterIds: [w.c1.id, w.c2.id],
    includeCritic: true,
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: 1 }),
  });
  assert.equal(paused.status, 'paused');
  const dayAfterTurn1 = paused.worldClockDay;
  assert.equal(dayAfterTurn1, 8);

  // Restart and resume with explicit falsy overrides: daysPerTurn: 0, offscreenEnabled: false, pause again on turn 2
  orchestrator.clearSessions();
  db.close();
  await db.init({ filePath: loc.filePath });

  const offEventsBefore = db.get('SELECT COUNT(*) AS n FROM offscreen_events WHERE book_id = ?', [w.bookId]).n;
  const paused2 = await orchestrator.resumeSimulation(paused.id, {
    daysPerTurn: 0,
    offscreenEnabled: false,
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: 2 }),
  }).promise;
  assert.equal(paused2.status, 'paused');
  assert.equal(paused2.daysPerTurn, 0);
  assert.equal(paused2.offscreenEnabled, false);
  assert.equal(paused2.worldClockDay, dayAfterTurn1, 'daysPerTurn=0 must not advance worldClockDay');

  // Restart AGAIN and resume OMITTING overrides: must retain persisted daysPerTurn=0 and offscreenEnabled=false
  orchestrator.clearSessions();
  db.close();
  await db.init({ filePath: loc.filePath });

  const hydrated = orchestrator.getSimulation(paused.id);
  assert.equal(hydrated.daysPerTurn, 0);
  assert.equal(hydrated.offscreenEnabled, false);
  assert.equal(hydrated.startWorldDay, 5);

  const finished = await orchestrator.resumeSimulation(paused.id, {
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: null }),
  }).promise;
  assert.equal(finished.status, 'finished');
  assert.equal(finished.daysPerTurn, 0);
  assert.equal(finished.offscreenEnabled, false);
  assert.equal(finished.worldClockDay, dayAfterTurn1);
  const offEventsAfter = db.get('SELECT COUNT(*) AS n FROM offscreen_events WHERE book_id = ?', [w.bookId]).n;
  assert.equal(offEventsAfter, offEventsBefore, 'offscreenEnabled=false override must prevent further offscreen events');
});

test('Legacy NULL rows hydrate with deterministic fallbacks and function/map presentCharacterIds behave safely', async t => {
  const locs = [];
  t.after(() => {
    orchestrator.clearSessions();
    db.close();
    for (const loc of locs) cleanup(loc);
  });

  const loc = await openFreshDb(locs, 'legacy-and-map');
  const w = seedWorld('旧行与在场映射');

  // 1. Turn-keyed map presentCharacterIds persists and hydrates verbatim
  const turnMap = { '1': [w.c1.id], '2': [w.c1.id, w.c2.id], '3': [w.c1.id, w.c3.id] };
  const mapPaused = await orchestrator.runSimulation({
    bookId: w.bookId,
    chapterId: w.chapterId,
    branchId: null,
    premise: '回合映射在场名单',
    characterIds: [w.c1.id, w.c2.id, w.c3.id],
    turns: 3,
    worldClockDay: 3,
    daysPerTurn: 1,
    offscreenEnabled: false,
    presentCharacterIds: turnMap,
    includeCritic: true,
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: 1 }),
  });
  orchestrator.clearSessions();
  db.close();
  await db.init({ filePath: loc.filePath });

  const hydratedMap = orchestrator.getSimulation(mapPaused.id);
  assert.deepEqual(hydratedMap.presentCharacterIds, turnMap);
  const mapFinished = await orchestrator.resumeSimulation(mapPaused.id, {
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: null }),
  }).promise;
  assert.deepEqual(
    mapFinished.transcript.map(t => t.actions.map(a => Number(a.characterId)).sort((a, b) => a - b)),
    [[w.c1.id], [w.c1.id, w.c2.id], [w.c1.id, w.c3.id]]
  );

  // 2. Function-valued presentCharacterIds works in memory and persists NULL in SQLite
  const fnSim = await orchestrator.runSimulation({
    bookId: w.bookId,
    chapterId: w.chapterId,
    branchId: null,
    premise: '函数在场名单',
    characterIds: [w.c1.id, w.c2.id, w.c3.id],
    turns: 2,
    offscreenEnabled: false,
    presentCharacterIds: turn => (turn === 1 ? [w.c1.id] : [w.c1.id, w.c2.id]),
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: null }),
  });
  assert.deepEqual(
    fnSim.transcript.map(t => t.actions.map(a => Number(a.characterId)).sort((a, b) => a - b)),
    [[w.c1.id], [w.c1.id, w.c2.id]]
  );
  assert.equal(fnSim.presentCharacterIds, null, 'function presentCharacterIds must serialize as null in toJSON');
  const fnRow = db.get('SELECT present_character_ids_json FROM simulation_sessions WHERE id = ?', [fnSim.id]);
  assert.equal(fnRow.present_character_ids_json, null);

  // 3. Simulate legacy pre-052 row with NULL in all 6 columns
  const legacyPaused = await orchestrator.runSimulation({
    bookId: w.bookId,
    chapterId: w.chapterId,
    branchId: null,
    premise: '旧版NULL行兼容',
    characterIds: [w.c1.id, w.c2.id],
    turns: 3,
    worldClockDay: 4,
    horizonDays: 5,
    daysPerTurn: 2,
    offscreenEnabled: false,
    includeCritic: true,
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: 1 }),
  });
  db.run(
    `UPDATE simulation_sessions
     SET start_world_day = NULL,
         days_per_turn = NULL,
         offscreen_enabled = NULL,
         protagonist_id = NULL,
         protagonist_location_id = NULL,
         present_character_ids_json = NULL
     WHERE id = ?`,
    [legacyPaused.id]
  );
  orchestrator.clearSessions();
  const legacyHydrated = orchestrator.getSimulation(legacyPaused.id);
  assert.equal(legacyHydrated.daysPerTurn, 1, 'legacy NULL days_per_turn with horizonDays must fallback to 1');
  assert.equal(legacyHydrated.offscreenEnabled, true, 'legacy NULL offscreen_enabled must fallback to true');
  assert.equal(legacyHydrated.protagonistId, null);
  assert.equal(legacyHydrated.protagonistLocationId, null);
  assert.equal(legacyHydrated.presentCharacterIds, null);
  assert.ok(Number.isFinite(legacyHydrated.startWorldDay));

  const legacyDone = await orchestrator.resumeSimulation(legacyPaused.id, {
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: null }),
  }).promise;
  assert.equal(legacyDone.status, 'finished');
});

test('Cassette replay preserves hydrated world-state config after restart and respects explicit replay overrides', async t => {
  const locs = [];
  t.after(() => {
    orchestrator.clearSessions();
    db.close();
    for (const loc of locs) cleanup(loc);
  });

  const loc = await openFreshDb(locs, 'cassette');
  const w = seedWorld('磁带重放');
  const recorded = await orchestrator.runSimulation({
    bookId: w.bookId,
    chapterId: w.chapterId,
    branchId: null,
    premise: '磁带录制',
    characterIds: [w.c1.id, w.c2.id, w.c3.id],
    turns: 10,
    worldClockDay: 5,
    horizonDays: 12,
    daysPerTurn: 3,
    offscreenEnabled: false,
    protagonistId: w.c1.id,
    protagonistLocationId: w.port.id,
    presentCharacterIds: [w.c1.id, w.c2.id],
    replayMode: 'record',
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: null }),
  });
  const sourceTraj = collectWorldStateTrajectory(db, orchestrator, recorded.id, w.bookId);

  // Restart server & replay without overrides
  orchestrator.clearSessions();
  db.close();
  await db.init({ filePath: loc.filePath });

  const replayed = await orchestrator.replaySimulationFromCassette(recorded.id, {
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: null }),
  });
  const replayTraj = collectWorldStateTrajectory(db, orchestrator, replayed.simulation.id, w.bookId);
  const eq = compareWorldStateTrajectories(sourceTraj, replayTraj, {
    absentCharacterIds: [w.c3.id],
    expectOffscreenSuppressed: true,
  });
  assert.equal(eq.passed, true, `Cassette replay diverged: ${JSON.stringify(eq.mismatches)}`);

  // Replay WITH explicit overrides (daysPerTurn: 0, offscreenEnabled: false, presentCharacterIds: [c1])
  const overridden = await orchestrator.replaySimulationFromCassette(recorded.id, {
    turns: 2,
    daysPerTurn: 0,
    offscreenEnabled: false,
    presentCharacterIds: [w.c1.id],
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: null }),
  });
  assert.equal(overridden.simulation.daysPerTurn, 0);
  assert.equal(overridden.simulation.worldClockDay, 5);
  assert.deepEqual(overridden.simulation.presentCharacterIds, [w.c1.id]);
  assert.deepEqual(
    overridden.simulation.transcript.map(t => t.actions.map(a => Number(a.characterId))),
    [[w.c1.id], [w.c1.id]]
  );
});

test('Negative / fault-injection tests: corrupting persisted world-state config causes equivalence verifier to fail', async t => {
  const locs = [];
  t.after(() => {
    orchestrator.clearSessions();
    db.close();
    for (const loc of locs) cleanup(loc);
  });

  const buildOpts = (w, offscreenEnabled, pauseOnTurn) => ({
    bookId: w.bookId,
    chapterId: w.chapterId,
    branchId: null,
    premise: '故障注入验证',
    characterIds: [w.c1.id, w.c2.id, w.c3.id],
    turns: 10,
    worldClockDay: 5,
    horizonDays: 12,
    daysPerTurn: 3,
    offscreenEnabled,
    protagonistId: w.c1.id,
    protagonistLocationId: w.port.id,
    presentCharacterIds: [w.c1.id, w.c2.id],
    includeCritic: true,
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn }),
  });

  // Baseline control (offscreenEnabled = false)
  await openFreshDb(locs, 'neg-ctrl-off');
  let w = seedWorld('负向对照-关');
  const ctrlOff = await orchestrator.runSimulation(buildOpts(w, false, null));
  const baselineOff = collectWorldStateTrajectory(db, orchestrator, ctrlOff.id, w.bookId);

  const faults = [
    {
      name: 'drop days_per_turn',
      sql: 'UPDATE simulation_sessions SET days_per_turn = NULL WHERE id = ?',
      expectedFields: ['daysPerTurn', 'turnCount', 'ledgerKeys', 'resourceDeductionCount'],
    },
    {
      name: 'drop present_character_ids_json',
      sql: 'UPDATE simulation_sessions SET present_character_ids_json = NULL WHERE id = ?',
      expectedFields: ['actorsPerTurn', 'absentCharacterExclusion'],
    },
    {
      name: 'flip offscreen_enabled to 1',
      sql: 'UPDATE simulation_sessions SET offscreen_enabled = 1 WHERE id = ?',
      expectedFields: ['offscreenEnabled', 'offscreenEventsCount', 'offscreenSuppression'],
    },
    {
      name: 'shift start_world_day forward',
      sql: 'UPDATE simulation_sessions SET start_world_day = world_clock_day WHERE id = ?',
      expectedFields: ['startWorldDay', 'deadlineDay', 'worldClockDay', 'turnCount'],
    },
  ];

  for (let i = 0; i < faults.length; i += 1) {
    const fault = faults[i];
    const loc = await openFreshDb(locs, `neg-fault-${i}`);
    w = seedWorld(`故障-${fault.name}`);
    const paused = await orchestrator.runSimulation(buildOpts(w, false, 2));
    db.run(fault.sql, [paused.id]);
    orchestrator.clearSessions();
    db.close();
    await db.init({ filePath: loc.filePath });

    await orchestrator.resumeSimulation(paused.id, {
      headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: null }),
    }).promise;
    const mutatedTraj = collectWorldStateTrajectory(db, orchestrator, paused.id, w.bookId);
    const verdict = compareWorldStateTrajectories(baselineOff, mutatedTraj, {
      absentCharacterIds: [w.c3.id],
      expectOffscreenSuppressed: true,
    });
    assert.equal(verdict.passed, false, `Expected fault "${fault.name}" to fail equivalence check`);
    const mismatchFields = new Set(verdict.mismatches.map(m => m.field));
    for (const f of fault.expectedFields) {
      assert.ok(
        mismatchFields.has(f),
        `Expected fault "${fault.name}" to report mismatch on "${f}", got: ${[...mismatchFields].join(', ')}`
      );
    }
  }

  // Fault 5: drop protagonist_id & protagonist_location_id when offscreenEnabled = true
  await openFreshDb(locs, 'neg-ctrl-on');
  w = seedWorld('负向对照-开');
  const ctrlOn = await orchestrator.runSimulation(buildOpts(w, true, null));
  const baselineOn = collectWorldStateTrajectory(db, orchestrator, ctrlOn.id, w.bookId);

  const clueFaultLoc = await openFreshDb(locs, 'neg-fault-protag');
  w = seedWorld('故障-丢失主角位置');
  const pausedOn = await orchestrator.runSimulation(buildOpts(w, true, 2));
  db.run(
    'UPDATE simulation_sessions SET protagonist_id = NULL, protagonist_location_id = NULL WHERE id = ?',
    [pausedOn.id]
  );
  orchestrator.clearSessions();
  db.close();
  await db.init({ filePath: clueFaultLoc.filePath });

  await orchestrator.resumeSimulation(pausedOn.id, {
    headlessRunner: makeDeterministicRunner({ ...w, supplyId: w.supply.id, pauseOnTurn: null }),
  }).promise;
  const mutatedOn = collectWorldStateTrajectory(db, orchestrator, pausedOn.id, w.bookId);
  const verdictOn = compareWorldStateTrajectories(baselineOn, mutatedOn, {
    absentCharacterIds: [w.c3.id],
    expectClueDiscovery: true,
  });
  assert.equal(verdictOn.passed, false, 'Dropping protagonist_id/protagonist_location_id must fail clue discovery equivalence');
  assert.ok(
    verdictOn.mismatches.some(m => m.field === 'discoveredCluesCount'),
    `Expected discoveredCluesCount mismatch, got: ${JSON.stringify(verdictOn.mismatches)}`
  );
});
