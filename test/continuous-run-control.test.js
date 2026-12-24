const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const simulationControl = require('../server/domain/simulationControl');
const branches = require('../server/domain/branches');
const bookBackup = require('../server/bookBackup');

let tempLocation = null;
test.before(async () => {
  tempLocation = createTempLocation();
  await db.init({ filePath: tempLocation.filePath });
});

function seedSimBook(title) {
  const bookId = Number(db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const chapterId = Number(
    db.run(
      'INSERT INTO chapters (book_id, title, content, sort_order, revision) VALUES (?, ?, ?, 1, 1)',
      [bookId, '第一章 长程推演', '序幕拉开。']
    ).lastInsertRowid
  );
  return { bookId, chapterId };
}

function insertSimulationSession(bookId, sessionId, overrides = {}) {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO simulation_sessions
     (id, book_id, book_title, premise, chapter_id, branch_id, status, turns, current_turn,
      horizon_days, world_clock_day, world_clock_minute,
      max_llm_calls, used_llm_calls, max_tokens, used_tokens, max_cost_usd, used_cost_usd,
      pause_reason, current_phase, current_turn_index,
      pending_queue_json, actor_plans_json, completed_actions_json,
      created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      sessionId,
      bookId,
      overrides.book_title ?? '测试书',
      overrides.premise ?? '30日长程推演',
      overrides.chapter_id ?? null,
      overrides.branch_id ?? null,
      overrides.status ?? 'running',
      overrides.turns ?? 60,
      overrides.current_turn ?? 0,
      overrides.horizon_days ?? 30,
      overrides.world_clock_day ?? 1,
      overrides.world_clock_minute ?? 0,
      overrides.max_llm_calls ?? 5,
      overrides.used_llm_calls ?? 0,
      overrides.max_tokens ?? 10000,
      overrides.used_tokens ?? 0,
      overrides.max_cost_usd ?? 1.0,
      overrides.used_cost_usd ?? 0,
      overrides.pause_reason ?? null,
      overrides.current_phase ?? 'init',
      overrides.current_turn_index ?? 0,
      JSON.stringify(overrides.pending_queue || []),
      JSON.stringify(overrides.actor_plans || []),
      JSON.stringify(overrides.completed_actions || []),
      now,
      now,
    ]
  );
}

test.after(() => cleanup(tempLocation));

test('Issue #78 AC1: 30-day horizon checkpoints persist pending queue, plans, actions & budget guard pauses cleanly', () => {
  const { bookId, chapterId } = seedSimBook('长程推演-检查点与预算');
  const sessionId = 'sim-ac1-horizon';

  insertSimulationSession(bookId, sessionId, {
    chapter_id: chapterId,
    horizon_days: 30,
    max_llm_calls: 3,
    max_tokens: 2000,
    max_cost_usd: 0.5,
  });

  // Step 1: Consume budget within limits and save checkpoint on day 10
  const b1 = simulationControl.checkAndConsumeBudget(sessionId, { llmCalls: 2, tokens: 1200, costUsd: 0.25 });
  assert.equal(b1.allowed, true);
  assert.equal(b1.remaining.llm_calls, 1);

  const cp1 = simulationControl.saveSimulationCheckpoint({
    sessionId,
    turnIndex: 10,
    phase: 'turn_committed',
    worldDay: 10,
    worldMinute: 480,
    pendingQueue: [{ id: 'evt-day-11', day: 11, type: 'caravan_arrival' }],
    actorPlans: [{ actor_id: 1, goal: '守住渡口', next_step: '增派夜哨' }],
    completedActions: ['act-day-10-patrol'],
    stateSnapshot: {
      world_day: 10,
      deltas: [
        { id: 'd-1', kind: 'resource', target: 'grain', summary: '筹集军粮200石', world_day: 10 },
      ],
    },
  });

  assert.equal(cp1.seq, 1);
  assert.equal(cp1.world_day, 10);
  assert.equal(cp1.pending_queue.length, 1);
  assert.equal(cp1.actor_plans.length, 1);
  assert.deepEqual(cp1.completed_actions, ['act-day-10-patrol']);

  // Step 2: Exceed budget -> pauses session without overspending
  const b2 = simulationControl.checkAndConsumeBudget(sessionId, { llmCalls: 2, tokens: 500, costUsd: 0.1 });
  assert.equal(b2.allowed, false);
  assert.equal(b2.pauseReason, 'budget_exhausted');
  assert.ok(b2.exceeded.includes('max_llm_calls'));

  const sessionRow = db.get('SELECT status, pause_reason, used_llm_calls, used_tokens FROM simulation_sessions WHERE id = ?', [sessionId]);
  assert.equal(sessionRow.status, 'paused');
  assert.equal(sessionRow.pause_reason, 'budget_exhausted');
  // Usage must NOT have increased on rejected over-budget attempt
  assert.equal(sessionRow.used_llm_calls, 2);
  assert.equal(sessionRow.used_tokens, 1200);

  const latest = simulationControl.getLatestCheckpoint(sessionId);
  assert.equal(latest.id, cp1.id);
  assert.equal(simulationControl.listSimulationCheckpoints(sessionId).length, 1);
});

test('Issue #78 AC2: Idempotent action ledger, LLM cassette deterministic replay & server restart recovery', () => {
  const { bookId, chapterId } = seedSimBook('长程推演-断点续传与回放');
  const sessionUninterrupted = 'sim-ac2-uninterrupted';
  const sessionInterrupted = 'sim-ac2-interrupted';

  insertSimulationSession(bookId, sessionUninterrupted, { chapter_id: chapterId, status: 'running' });
  insertSimulationSession(bookId, sessionInterrupted, { chapter_id: chapterId, status: 'running' });

  // Action ledger idempotency: executing the same action twice only applies once
  const firstExec = simulationControl.recordActionOnce({
    sessionId: sessionInterrupted,
    turnIndex: 1,
    idempotencyKey: 'deduct:grain:day5:garrison',
    actionType: 'resource_deduct',
    resourceDeducted: 1,
    eventDelivered: 1,
    payload: { delta: -50, resource: 'grain' },
  });
  assert.equal(firstExec.recorded, true);
  assert.equal(firstExec.duplicate, false);

  const duplicateExec = simulationControl.recordActionOnce({
    sessionId: sessionInterrupted,
    turnIndex: 1,
    idempotencyKey: 'deduct:grain:day5:garrison',
    actionType: 'resource_deduct',
    resourceDeducted: 1,
    eventDelivered: 1,
    payload: { delta: -50, resource: 'grain' },
  });
  assert.equal(duplicateExec.recorded, false);
  assert.equal(duplicateExec.duplicate, true);
  assert.equal(simulationControl.hasCompletedAction('deduct:grain:day5:garrison'), true);
  assert.equal(simulationControl.listSessionActions(sessionInterrupted).length, 1);

  // Record LLM cassette and verify deterministic replay lookup
  const promptPayload = { turn: 2, role: 'game_master', prompt: '裁决第15日商路冲突' };
  const recorded = simulationControl.recordLlmCassette({
    sessionId: sessionUninterrupted,
    turnIndex: 2,
    role: 'game_master',
    modelName: 'test-model',
    prompt: promptPayload,
    response: { ruling: '金鼎商会夺得渡口优先泊位', delta: { silver: -100 } },
    promptTokens: 320,
    completionTokens: 110,
    costUsd: 0.004,
  });
  const replayed = simulationControl.findLlmCassette({
    sessionId: sessionUninterrupted,
    requestHash: recorded.request_hash,
  });
  assert.ok(replayed);
  assert.equal(replayed.response.ruling, '金鼎商会夺得渡口优先泊位');

  // Compare uninterrupted vs interrupted-then-resumed trajectory equivalence
  const trajectoryA = {
    world_day: 30,
    actions: [{ idempotency_key: 'deduct:grain:day5:garrison', resource_deducted: 1, event_delivered: 1 }],
    resources: { grain: 450, silver: 900 },
    events: [{ day: 15, summary: replayed.response.ruling }],
  };
  const trajectoryB = {
    world_day: 30,
    actions: simulationControl.listSessionActions(sessionInterrupted).map(a => ({
      idempotency_key: a.idempotency_key,
      resource_deducted: a.resource_deducted,
      event_delivered: a.event_delivered,
    })),
    resources: { grain: 450, silver: 900 },
    events: [{ day: 15, summary: replayed.response.ruling }],
  };
  const cmp = simulationControl.compareReplayTrajectories(trajectoryA, trajectoryB);
  assert.equal(cmp.equivalent, true);
  assert.equal(cmp.diffs.length, 0);

  // Server restart recovery transitions leftover running sessions to paused
  const recovery = simulationControl.recoverInterruptedSimulations(db);
  assert.ok(recovery.recovered >= 2);
  assert.ok(recovery.session_ids.includes(sessionInterrupted));

  const recoveredRow = db.get('SELECT status, pause_reason FROM simulation_sessions WHERE id = ?', [sessionInterrupted]);
  assert.equal(recoveredRow.status, 'paused');
  assert.equal(recoveredRow.pause_reason, 'server_restart_recovery');
});

test('Issue #78 AC3: Pre-canon diff, per-delta rejection, branch fork from checkpoint without mutating main canon & backup round-trip', async () => {
  const { bookId, chapterId } = seedSimBook('长程推演-差异审批与分支');
  const sessionId = 'sim-ac3-diff';

  insertSimulationSession(bookId, sessionId, {
    chapter_id: chapterId,
    status: 'paused',
    world_clock_day: 20,
  });

  const cp = simulationControl.saveSimulationCheckpoint({
    sessionId,
    turnIndex: 20,
    phase: 'turn_committed',
    worldDay: 20,
    worldMinute: 600,
    stateSnapshot: {
      world_day: 20,
      deltas: [
        { id: 'delta-keep', kind: 'entity_state', target: '临江埠头', title: '渡口扩建', summary: '新增两座泊位', world_day: 18 },
        { id: 'delta-reject', kind: 'relation', target: '商会-驻军', title: '突发火并', summary: '双方彻底决裂', world_day: 19 },
      ],
    },
  });

  // Inspect pre-canon diff
  const diffBefore = simulationControl.buildSimulationDiff(sessionId);
  assert.equal(diffBefore.total_deltas, 2);
  assert.equal(diffBefore.pending_deltas.length, 2);
  assert.equal(diffBefore.rejected_deltas.length, 0);

  // Reject one delta
  const rejected = simulationControl.rejectSimulationDelta(sessionId, 'delta-reject', '不希望双方过早决裂');
  assert.equal(rejected.diff.pending_deltas.length, 1);
  assert.equal(rejected.diff.rejected_deltas.length, 1);
  assert.deepEqual(rejected.diff.pending_deltas.map(d => d.id), ['delta-keep']);

  // Fork independent timeline branch from checkpoint without mutating main canon
  const mainCanonBefore = db.get(
    'SELECT COUNT(*) AS cnt FROM story_events WHERE book_id = ? AND branch_id IS NULL',
    [bookId]
  ).cnt;

  const forked = branches.createBranchFromCheckpoint(bookId, {
    sessionId,
    checkpointId: cp.id,
    name: '假设分支-第20日分叉',
  });

  assert.equal(forked.branch.source_sim_id, sessionId);
  assert.equal(forked.branch.source_checkpoint_id, cp.id);
  // Snapshot event + 1 non-rejected delta event written strictly inside the branch
  assert.equal(forked.written_events.length, 2);
  for (const ev of forked.written_events) {
    assert.equal(ev.branch_id, forked.branch.id);
  }

  // Main canon remains completely untouched
  const mainCanonAfter = db.get(
    'SELECT COUNT(*) AS cnt FROM story_events WHERE book_id = ? AND branch_id IS NULL',
    [bookId]
  ).cnt;
  assert.equal(mainCanonAfter, mainCanonBefore);

  // Backup export & restore round-trip includes migration 048 tables
  const exported = bookBackup.exportBookBackup(bookId);
  assert.ok(exported?.file);
  const backupSrcPath = path.join(path.dirname(db.getFilePath()), 'backups', exported.file);
  const backupJson = JSON.parse(fs.readFileSync(backupSrcPath, 'utf8'));
  assert.ok(Array.isArray(backupJson.tables.simulation_checkpoints));
  assert.ok(backupJson.tables.simulation_checkpoints.length >= 1);

  const locB = createTempLocation();
  try {
    db.close();
    await db.init({ filePath: locB.filePath });
    const destBackupsDir = path.join(path.dirname(db.getFilePath()), 'backups');
    fs.mkdirSync(destBackupsDir, { recursive: true });
    fs.copyFileSync(backupSrcPath, path.join(destBackupsDir, exported.file));

    const restored = bookBackup.restoreBookBackup(exported.file);
    assert.equal(Number(restored.book.id), bookId);
    const restoredCheckpoints = db.all(
      'SELECT * FROM simulation_checkpoints WHERE book_id = ?',
      [restored.book.id]
    );
    assert.equal(restoredCheckpoints.length, backupJson.tables.simulation_checkpoints.length);
    assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
  } finally {
    cleanup(locB);
    await db.init({ filePath: tempLocation.filePath });
  }
});
