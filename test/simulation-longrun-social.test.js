// Wave 2A end-to-end integration tests covering:
// 1. #78: 30 story-day run (>20 turns), maxLlmCalls budget pause, cumulative resume without duration/usage reset
// 2. #78 Core Acceptance: Cassette record + interrupt after 'decided' / before commit + evict/restart recovery + resume
//    -> compareReplayTrajectories + field-by-field equivalence + zero duplicate deductions/deliveries + POST /replay
// 3. #78 Author review flow via HTTP API: GET /checkpoints, GET /diff, POST /reject, POST /promote, POST /branch (Zero-Auto-Canon)
// 4. #74: Per-turn presence gate (absent character D sees zero obs/actions/missed history), deceptive transmission
//    recorded via epistemic.recordTransmission, and multi-day salience decay without mutating story_events
// 5. #71: In-simulation offscreen evolution A/B comparison (offscreenEnabled: true vs false, tiered actors, watermark)
//    + protagonist clue discovery on return
const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { listen } = require('./helpers/http');

function seedLongRunBook(title = 'Wave2A 长程推演测试书') {
  const { seedBook } = require('../server/migrations/001-character-hub');
  const characters = require('../server/domain/characters');
  const worldClock = require('../server/domain/worldClock');

  const bookId = Number(db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const chapterId = Number(
    db.run(
      "INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章 长夜漫漫', '各方势力开始在城中暗中布局。', 1)",
      [bookId]
    ).lastInsertRowid
  );
  const mainBranchId = worldClock.getWorldClock(bookId).branch_id;

  const alice = (characters.createCharacter(bookId, {
    name: '林雾',
    role: '侦探',
    intro: '冷静的私家侦探',
    personality: '敏锐、克制',
  })).character;
  const bob = (characters.createCharacter(bookId, {
    name: '沈墨',
    role: '管家',
    intro: '古宅的老管家',
    personality: '谨慎、护主',
  })).character;
  const dave = (characters.createCharacter(bookId, {
    name: '周远',
    role: '外勤旅人',
    intro: '常年在外奔波的旅人',
    personality: '豪爽、直率',
  })).character;

  return { bookId, chapterId, branchId: mainBranchId, alice, bob, dave };
}

function getPromptText(messages) {
  if (!Array.isArray(messages)) return '';
  return messages.map(m => String(m?.content || '')).join('\n');
}

function makeSimpleDeterministicRunner({ alice, bob, includeStateIntent = false } = {}) {
  let callCount = 0;
  return async (messages, spec) => {
    callCount += 1;
    const prompt = getPromptText(messages);
    if (spec.role === 'game_master') {
      if (prompt.includes('【角色行动提案】')) {
        const text = [
          '众人在古宅内完成了一轮交涉，局势悄然变化。',
          JSON.stringify({
            action_outcomes: [
              { character_id: alice.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
              ...(bob ? [{ character_id: bob.id, status: 'succeeded', blocker_reason: '', world_constraint: '' }] : []),
            ],
          }),
        ].join('\n');
        return {
          finalContent: text,
          text,
          modelName: 'mock-gm',
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60, cost_usd: 0.0005 },
          outcome: { status: 'completed' },
        };
      }
      const obs = `厅堂烛火微动，${spec.targetCharacterId === alice.id ? '林雾' : '沈墨'}注意到案几上的账册。`;
      return {
        finalContent: obs,
        text: obs,
        modelName: 'mock-gm',
        usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45, cost_usd: 0.0003 },
        outcome: { status: 'completed' },
      };
    }

    if (spec.role === 'character') {
      const isAlice = Number(spec.viewerCharacterId) === Number(alice.id);
      const payload = {
        inner_monologue: isAlice ? '必须查清账册缺页。' : '先稳住局面，不可露馅。',
        public_action: isAlice ? '林雾翻看账册并记录下缺口。' : '沈墨端茶上前，试探对方口风。',
      };
      if (includeStateIntent && isAlice) {
        payload.action_intent = {
          title: '林雾核查账册',
          summary: '林雾核查账册并登记线索',
          changes: [
            {
              change_kind: 'character_state',
              subject_ref: String(alice.id),
              field_key: 'clue_progress',
              new_value: `checked_${callCount}`,
            },
          ],
        };
      }
      const text = JSON.stringify(payload);
      return {
        finalContent: text,
        text,
        modelName: 'mock-char',
        usage: { prompt_tokens: 25, completion_tokens: 25, total_tokens: 50, cost_usd: 0.0004 },
        outcome: { status: 'completed' },
      };
    }

    return { finalContent: 'OK', text: 'OK', modelName: 'mock-other', outcome: { status: 'completed' } };
  };
}

test('Scenario 1 (#78): 30 story-day run (>20 turns), maxLlmCalls budget pause, and cumulative resume without reset', async (t) => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const orchestrator = require('../server/simulation/orchestrator');
  t.after(() => {
    orchestrator.clearSessions();
    cleanup(location);
  });

  const { bookId, chapterId, branchId, alice } = seedLongRunBook('30日长程预算熔断测试');
  const runner = makeSimpleDeterministicRunner({ alice });

  // Single character => 3 LLM calls per turn (gm_obs + character + gm_resolve).
  // With horizonDays=30, daysPerTurn=1, maxLlmCalls=5 -> turn 1 completes (3 calls),
  // turn 2 hits budget circuit breaker before finishing (5 calls max).
  const started = orchestrator.startSimulation({
    bookId,
    chapterId,
    branchId,
    premise: '林雾在古宅展开为期三十日的连续调查。',
    characterIds: [alice.id],
    horizonDays: 30,
    daysPerTurn: 1,
    maxTurns: 30,
    maxLlmCalls: 5,
    offscreenEnabled: false,
    headlessRunner: runner,
  });

  const paused = await started.promise;
  assert.equal(paused.status, 'paused', 'simulation must pause cleanly on maxLlmCalls exhaustion');
  assert.equal(paused.pauseReason, 'budget_exhausted', 'pauseReason must be budget_exhausted');
  assert.ok(paused.usedLlmCalls <= 5, `usedLlmCalls (${paused.usedLlmCalls}) must not exceed maxLlmCalls=5`);
  assert.ok(paused.usedTokens > 0, 'usedTokens must be tracked');
  assert.ok(paused.usedCostUsd > 0, 'usedCostUsd must be tracked');

  // Verify llm_calls table recorded simulation_id and cost_usd
  const llmRows = db.all('SELECT simulation_id, cost_usd FROM llm_calls WHERE simulation_id = ?', [paused.id]);
  assert.ok(llmRows.length > 0, 'llm_calls must log simulation_id rows');
  assert.ok(llmRows.some(r => Number(r.cost_usd) > 0), 'llm_calls must record positive cost_usd');

  // Verify budgets_json persisted in DB
  const dbRowBefore = db.get('SELECT budgets_json, used_llm_calls, horizon_days FROM simulation_sessions WHERE id = ?', [paused.id]);
  assert.equal(Number(dbRowBefore.horizon_days), 30);
  const savedBudgets = JSON.parse(dbRowBefore.budgets_json || '{}');
  assert.ok(typeof savedBudgets.elapsedDurationMs === 'number' && savedBudgets.elapsedDurationMs >= 0);

  const callsBeforeResume = paused.usedLlmCalls;
  const elapsedBeforeResume = savedBudgets.elapsedDurationMs;

  // Raise maxLlmCalls and resume to complete all 30 story-days (>20 turns ceiling broken)
  const resumed = orchestrator.resumeSimulation(paused.id, {
    maxLlmCalls: 200,
    headlessRunner: runner,
  });
  const finished = await resumed.promise;

  assert.equal(finished.status, 'finished', 'resumed simulation must finish cleanly');
  assert.equal(finished.transcript.length, 30, 'simulation must execute all 30 turns (>20 ceiling)');
  assert.ok(finished.worldClockDay >= 30, `worldClockDay (${finished.worldClockDay}) must reach >= 30`);
  assert.ok(finished.usedLlmCalls > callsBeforeResume, 'usedLlmCalls must accumulate across resume without resetting');
  assert.ok(
    Number(finished.budgets.elapsedDurationMs) >= elapsedBeforeResume,
    'elapsedDurationMs must accumulate across resume without resetting'
  );
});

test('Scenario 2 (#78 Core Acceptance): Cassette record + interrupt after decided / before commit + evict/restart recovery + trajectory equivalence + POST /replay', async (t) => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const orchestrator = require('../server/simulation/orchestrator');
  const simulationControl = require('../server/domain/simulationControl');
  const { createApp } = require('../server/app');
  const server = await listen(createApp());
  t.after(async () => {
    orchestrator.clearSessions();
    await server.close();
    cleanup(location);
  });

  const { bookId, chapterId, branchId, alice, bob } = seedLongRunBook('磁带回放与中断恢复测试');

  // Deterministic runner with structured state_deltas so action ledger records resource/state commits
  const deterministicRunner = async (messages, spec) => {
    const prompt = getPromptText(messages);
    if (spec.role === 'game_master') {
      if (prompt.includes('【角色行动提案】')) {
        const text = [
          '林雾与沈墨完成了本轮交涉，账目与线索均已核对。',
          JSON.stringify({
            action_outcomes: [
              { character_id: alice.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
              { character_id: bob.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
            ],
          }),
        ].join('\n');
        return {
          finalContent: text,
          text,
          modelName: 'cassette-gm',
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60, cost_usd: 0.0005 },
          outcome: { status: 'completed' },
        };
      }
      const obs = `古宅大厅内，${Number(spec.targetCharacterId) === alice.id ? '林雾' : '沈墨'}观察着书桌上的账本。`;
      return {
        finalContent: obs,
        text: obs,
        modelName: 'cassette-gm',
        usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45, cost_usd: 0.0003 },
        outcome: { status: 'completed' },
      };
    }
    if (spec.role === 'character') {
      const isAlice = Number(spec.viewerCharacterId) === alice.id;
      const text = JSON.stringify({
        inner_monologue: isAlice ? '继续核对账本数字。' : '维持表面平静。',
        public_action: isAlice ? '林雾核对账本并记下关键条目。' : '沈墨整理书桌并回应林雾。',
        action_intent: isAlice
          ? {
            title: '核对账本',
            summary: '林雾核对账本',
            changes: [
              {
                change_kind: 'character_state',
                subject_ref: String(alice.id),
                field_key: 'location',
                new_value: '书房',
              },
            ],
          }
          : undefined,
      });
      return {
        finalContent: text,
        text,
        modelName: 'cassette-actor',
        usage: { prompt_tokens: 25, completion_tokens: 20, total_tokens: 45, cost_usd: 0.0004 },
        outcome: { status: 'completed' },
      };
    }
    return { finalContent: 'OK', text: 'OK', modelName: 'cassette-other', outcome: { status: 'completed' } };
  };

  // 1. Baseline run in 'record' mode for 3 turns
  const baseline = await orchestrator.runSimulation({
    bookId,
    chapterId,
    branchId,
    premise: '古宅账本核查三回合。',
    characterIds: [alice.id, bob.id],
    turns: 3,
    horizonDays: 3,
    daysPerTurn: 1,
    replayMode: 'record',
    offscreenEnabled: false,
    headlessRunner: deterministicRunner,
  });
  assert.equal(baseline.status, 'finished');
  assert.equal(baseline.transcript.length, 3);
  const recordedCassettes = simulationControl.listLlmCassettes(db, baseline.id);
  assert.ok(recordedCassettes.length >= 15, `expected >= 15 recorded cassette entries (5 calls x 3 turns), got ${recordedCassettes.length}`);

  // 2. Replay run interrupted AFTER 'decided' and BEFORE commit on turn 2
  const throwingRunner = async () => {
    throw new Error('LIVE_LLM_SHOULD_NOT_BE_CALLED_IN_REPLAY_MODE');
  };
  const interrupted = await orchestrator.runSimulation({
    bookId,
    chapterId,
    branchId,
    premise: '古宅账本核查三回合。',
    characterIds: [alice.id, bob.id],
    turns: 3,
    horizonDays: 3,
    daysPerTurn: 1,
    replayMode: 'replay',
    replaySourceSessionId: baseline.id,
    interruptAfterPhase: 'decided',
    interruptAtTurn: 2,
    offscreenEnabled: false,
    headlessRunner: throwingRunner,
  });

  assert.equal(interrupted.status, 'paused', 'run must pause cleanly after decided phase on turn 2');
  assert.equal(interrupted.currentPhase, 'decided', 'currentPhase must be decided before commit');
  assert.equal(interrupted.currentTurn, 1, 'turn 2 must NOT be committed yet');
  assert.equal(interrupted.transcript.length, 1, 'only turn 1 should be committed before crash');

  // 3. Simulate server restart: evict in-memory sessions + mark as running/recover
  orchestrator.clearSessions();
  db.run("UPDATE simulation_sessions SET status = 'running' WHERE id = ?", [interrupted.id]);
  const recovered = simulationControl.recoverInterruptedSimulations(db);
  assert.ok(recovered.session_ids.includes(interrupted.id), 'restart recovery must transition running session to paused');

  // 4. Resume from DB after restart using throwingRunner (proves zero live LLM calls & turn 2 resumes directly from decided checkpoint)
  const resumed = orchestrator.resumeSimulation(interrupted.id, {
    headlessRunner: throwingRunner,
  });
  const recoveredFinished = await resumed.promise;

  assert.equal(recoveredFinished.status, 'finished', 'recovered replay session must finish cleanly');
  assert.equal(recoveredFinished.transcript.length, 3, 'turn 2 must not be skipped and turn 3 must complete');
  assert.equal(recoveredFinished.worldClockDay, baseline.worldClockDay, 'final worldClockDay must match baseline');
  assert.deepEqual(recoveredFinished.completedActions, baseline.completedActions, 'completedActions must match baseline exactly');

  // Verify zero duplicate action ledger commits & zero duplicate turn_finished events
  const ledgerActions = simulationControl.listSessionActions(db, recoveredFinished.id);
  const turnCommitRows = ledgerActions.filter(a => a.action_type === 'turn_commit');
  assert.equal(turnCommitRows.length, 3, 'exactly 3 turn_commit ledger rows (zero duplicate commits)');
  const turnFinishedEvents = orchestrator.listSimulationEvents(recoveredFinished.id, { limit: 500 })
    .filter(e => e.type === 'turn_finished');
  assert.equal(turnFinishedEvents.length, 3, 'exactly 3 turn_finished events (zero duplicate deliveries)');

  // Verify trajectory equivalence via compareReplayTrajectories
  const cmp = simulationControl.compareReplayTrajectories(db, baseline.id, recoveredFinished.id);
  assert.equal(cmp.equivalent, true, `expected equivalent trajectories, got diffs: ${JSON.stringify(cmp.diffs)}`);

  // 5. Verify HTTP POST /replay endpoint produces equivalent replay
  const replayResp = await fetch(`${server.baseUrl}/api/books/${bookId}/simulations/${baseline.id}/replay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wait: true }),
  });
  assert.equal(replayResp.status, 200);
  const replayData = await replayResp.json();
  assert.equal(replayData.simulation.status, 'finished');
  assert.equal(replayData.comparison.equivalent, true, `HTTP /replay must be trajectory-equivalent: ${JSON.stringify(replayData.comparison.diffs)}`);
});

test('Scenario 3 (#78): HTTP author review flow — GET /checkpoints, GET /diff, POST /reject, POST /promote, POST /branch (Zero-Auto-Canon)', async (t) => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const orchestrator = require('../server/simulation/orchestrator');
  const { createApp } = require('../server/app');
  const server = await listen(createApp());
  t.after(async () => {
    orchestrator.clearSessions();
    await server.close();
    cleanup(location);
  });

  const { bookId, chapterId, branchId, alice, bob } = seedLongRunBook('作者审核与分支化测试');

  const runnerWithProposals = async (messages, spec) => {
    const prompt = getPromptText(messages);
    if (spec.role === 'game_master') {
      if (prompt.includes('【角色行动提案】')) {
        // Stage two distinct scratchpad proposals via GM scratchpad
        if (spec.scratchpad) {
          spec.scratchpad.addProposalDelta({
            title: '发现密室入口',
            summary: '林雾在书架后发现了通往地窖的暗门。',
            turn: 1,
            occurred_day: 2,
            occurred_minute: 90,
            participants: [alice.id, bob.id],
            origin: 'simulation_gm',
            changes: [{ change_kind: 'character_state', subject_ref: String(alice.id), field_key: 'location', new_value: '密室入口' }],
          });
          spec.scratchpad.addProposalDelta({
            title: '意外打翻烛台',
            summary: '沈墨慌乱中打翻了书桌上的铜烛台。',
            turn: 1,
            occurred_day: 2,
            occurred_minute: 95,
            participants: [bob.id],
            origin: 'simulation_gm',
            changes: [{ change_kind: 'character_state', subject_ref: String(bob.id), field_key: 'location', new_value: '书桌旁' }],
          });
        }
        const text = `${JSON.stringify({
          action_outcomes: [
            { character_id: alice.id, status: 'succeeded' },
            { character_id: bob.id, status: 'succeeded' },
          ],
        })}\n两项事件均已记录在草稿中。`;
        return { finalContent: text, text, modelName: 'mock-gm', outcome: { status: 'completed' } };
      }
      return { finalContent: '书房内气氛紧张。', text: '书房内气氛紧张。', modelName: 'mock-gm', outcome: { status: 'completed' } };
    }
    return {
      finalContent: JSON.stringify({ inner_monologue: '谨慎行事', public_action: '观察书房四周。' }),
      text: JSON.stringify({ inner_monologue: '谨慎行事', public_action: '观察书房四周。' }),
      modelName: 'mock-char',
      outcome: { status: 'completed' },
    };
  };

  const simResult = await orchestrator.runSimulation({
    bookId,
    chapterId,
    branchId,
    premise: '书房搜查。',
    characterIds: [alice.id, bob.id],
    turns: 1,
    horizonDays: 1,
    daysPerTurn: 1,
    offscreenEnabled: false,
    headlessRunner: runnerWithProposals,
  });
  assert.equal(simResult.status, 'finished');

  const canonCountBefore = db.get('SELECT COUNT(*) AS c FROM story_events WHERE book_id = ? AND branch_id IS NULL', [bookId]).c;

  // 1. GET /checkpoints
  const cpResp = await fetch(`${server.baseUrl}/api/books/${bookId}/simulations/${simResult.id}/checkpoints`);
  assert.equal(cpResp.status, 200);
  const cpData = await cpResp.json();
  assert.ok(Array.isArray(cpData.checkpoints) && cpData.checkpoints.length >= 2, 'must have decided + committed checkpoints');

  // 2. GET /diff
  const diffResp = await fetch(`${server.baseUrl}/api/books/${bookId}/simulations/${simResult.id}/diff`);
  assert.equal(diffResp.status, 200);
  const diffData = await diffResp.json();
  assert.ok(diffData.pending_deltas.length >= 2, `expected >= 2 pending deltas, got ${diffData.pending_deltas.length}`);
  const rejectTarget = diffData.pending_deltas.find(d => d.summary.includes('打翻') || d.title?.includes('烛台')) || diffData.pending_deltas[1];
  const keepTarget = diffData.pending_deltas.find(d => d.id !== rejectTarget.id);

  // 3. POST /reject
  const rejectResp = await fetch(`${server.baseUrl}/api/books/${bookId}/simulations/${simResult.id}/reject`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deltaId: rejectTarget.id, reason: '不符合人物设定' }),
  });
  assert.equal(rejectResp.status, 200);
  const rejectData = await rejectResp.json();
  assert.ok(rejectData.diff.rejected_deltas.some(d => d.id === rejectTarget.id));
  assert.ok(!rejectData.diff.pending_deltas.some(d => d.id === rejectTarget.id));

  // 4. POST /promote — skips rejected delta, promotes kept delta preserving occurred_day/occurred_minute/participants/origin
  const promoteResp = await fetch(`${server.baseUrl}/api/books/${bookId}/simulations/${simResult.id}/promote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(promoteResp.status, 200);
  const promoteData = await promoteResp.json();
  assert.ok(
    promoteData.skipped.some(s => s.scratchpadId === rejectTarget.id && s.reason === 'rejected'),
    'rejected delta must be skipped during /promote'
  );
  const promotedKeep = promoteData.promoted.find(p => p.scratchpadId === keepTarget.id);
  assert.ok(promotedKeep, 'non-rejected delta must be promoted');
  assert.equal(promotedKeep.occurred_day, 2);
  assert.equal(promotedKeep.occurred_minute, 90);
  assert.deepEqual(promotedKeep.participants, [alice.id, bob.id]);
  assert.equal(promotedKeep.origin, 'simulation_gm');

  // 5. POST /branch — creates independent branch without polluting canonical story_events
  const branchResp = await fetch(`${server.baseUrl}/api/books/${bookId}/simulations/${simResult.id}/branch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '书房密室WhatIf分支' }),
  });
  assert.equal(branchResp.status, 201);
  const branchData = await branchResp.json();
  assert.ok(branchData.branch && branchData.branch.id > 0);
  assert.equal(branchData.branch.source_sim_id, simResult.id);
  assert.ok(Array.isArray(branchData.written_events) && branchData.written_events.length >= 1);

  const canonCountAfter = db.get('SELECT COUNT(*) AS c FROM story_events WHERE book_id = ? AND branch_id IS NULL', [bookId]).c;
  assert.equal(canonCountAfter, canonCountBefore, 'Zero-Auto-Canon: main canon story_events must remain completely untouched');
});

test('Scenario 4 (#74): Per-turn presence gate, deceptive transmission via epistemic.recordTransmission, and multi-day salience decay', async (t) => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const orchestrator = require('../server/simulation/orchestrator');
  const ledger = require('../server/domain/storyLedger');
  t.after(() => {
    orchestrator.clearSessions();
    cleanup(location);
  });

  const { bookId, chapterId, branchId, alice, bob, dave } = seedLongRunBook('在场门控与虚假传递测试');

  // Seed a canonical story event to verify salience decay NEVER mutates story_events
  const seededEvent = ledger.commitEvent(bookId, {
    title: '初始正典事件',
    summary: '金库钥匙原本藏于南阁。',
    chapter_id: chapterId,
    story_time_order: 1,
    origin: 'manual',
    changes: [],
  }, 'author', { skipWorldRules: true });

  const daveObsPrompts = [];
  const daveCharPrompts = [];
  let turn1ObsForDave = 0;
  let turn1ActForDave = 0;

  const runner = async (messages, spec) => {
    const prompt = getPromptText(messages);
    if (spec.role === 'game_master') {
      if (prompt.includes('【角色行动提案】')) {
        const isTurn1 = prompt.includes('第 1 回合');
        const header = JSON.stringify({
          action_outcomes: isTurn1
            ? [
              { character_id: alice.id, status: 'succeeded' },
              { character_id: bob.id, status: 'succeeded' },
            ]
            : [
              { character_id: alice.id, status: 'succeeded' },
              { character_id: bob.id, status: 'succeeded' },
              { character_id: dave.id, status: 'succeeded' },
            ],
        });
        const text = isTurn1
          ? `${header}\nTURN1_PRIVATE_SECRET_EVENT_TOKEN：林雾低声告诉沈墨钥匙在北塔。`
          : `${header}\n第二回合众人重新聚首。`;
        return { finalContent: text, text, modelName: 'mock-gm', outcome: { status: 'completed' } };
      }
      if (Number(spec.targetCharacterId) === dave.id) {
        if (prompt.includes('第 1 回合')) turn1ObsForDave += 1;
        daveObsPrompts.push(prompt);
      }
      return { finalContent: '大厅烛火平静。', text: '大厅烛火平静。', modelName: 'mock-gm', outcome: { status: 'completed' } };
    }

    if (spec.role === 'character') {
      const cid = Number(spec.viewerCharacterId);
      if (cid === dave.id) {
        if (prompt.includes('第 1 回合')) turn1ActForDave += 1;
        daveCharPrompts.push(prompt);
      }
      if (cid === alice.id && !prompt.includes('第 2 回合')) {
        // Turn 1: Alice sends a deceptive transmission ('lie') to Bob
        const text = JSON.stringify({
          inner_monologue: '我故意误导沈墨去北塔。',
          public_action: '林雾对沈墨说：金库钥匙藏在北塔顶层。',
          transmissions: [
            {
              to_character_id: bob.id,
              fact_key: 'treasury_key_location',
              claim: '金库钥匙藏在北塔顶层',
              distortion_type: 'lie',
              confidence: 0.85,
            },
          ],
        });
        return { finalContent: text, text, modelName: 'mock-char', outcome: { status: 'completed' } };
      }
      const text = JSON.stringify({
        inner_monologue: '观察局势。',
        public_action: '点头聆听并留意四周动静。',
      });
      return { finalContent: text, text, modelName: 'mock-char', outcome: { status: 'completed' } };
    }
    return { finalContent: 'OK', text: 'OK', modelName: 'mock-other', outcome: { status: 'completed' } };
  };

  // Turn 1: only Alice & Bob are present (Dave is absent).
  // Turn 2: Alice, Bob, and Dave are present.
  // daysPerTurn=3 so salience decay runs across multi-day progression.
  const simRes = await orchestrator.runSimulation({
    bookId,
    chapterId,
    branchId,
    premise: '调查金库钥匙下落。',
    characterIds: [alice.id, bob.id, dave.id],
    presentCharacterIds: {
      1: [alice.id, bob.id],
      2: [alice.id, bob.id, dave.id],
    },
    turns: 2,
    horizonDays: 6,
    daysPerTurn: 3,
    offscreenEnabled: false,
    headlessRunner: runner,
  });

  assert.equal(simRes.status, 'finished');
  assert.equal(simRes.transcript.length, 2);
  // Presence gate assertions
  assert.equal(turn1ObsForDave, 0, 'absent character Dave must receive ZERO GM observations on turn 1');
  assert.equal(turn1ActForDave, 0, 'absent character Dave must execute ZERO actions on turn 1');
  assert.ok(daveObsPrompts.length === 1 && daveCharPrompts.length === 1, 'Dave should participate on turn 2');
  assert.ok(
    !daveObsPrompts[0].includes('TURN1_PRIVATE_SECRET_EVENT_TOKEN'),
    'absent character Dave must NOT receive turn 1 missed-turn historySummary in GM obs prompt'
  );
  assert.ok(
    !daveCharPrompts[0].includes('TURN1_PRIVATE_SECRET_EVENT_TOKEN'),
    'absent character Dave must NOT receive turn 1 missed-turn historySummary in character prompt'
  );

  // Deceptive transmission recorded via epistemic.recordTransmission
  const txRows = db.all(
    'SELECT * FROM epistemic_transmissions WHERE book_id = ? AND speaker_id = ? AND listener_id = ?',
    [bookId, alice.id, bob.id]
  );
  assert.ok(txRows.length >= 1, 'deceptive transmission must be recorded in epistemic_transmissions');
  assert.equal(txRows[0].distortion_type, 'lie');

  // Verify Bob's belief exists and salience decayed over the 6-day progression
  const bobBelief = db.get(
    'SELECT * FROM character_beliefs WHERE book_id = ? AND character_id = ? AND fact_key = ?',
    [bookId, bob.id, 'treasury_key_location']
  );
  assert.ok(bobBelief, 'Bob must hold the transmitted belief in character_beliefs');
  assert.ok(Number(bobBelief.salience) < 1.0, `expected decayed salience < 1.0 after multi-day advance, got ${bobBelief.salience}`);

  // Verify story_events was NOT mutated by salience decay
  const eventAfter = db.get('SELECT title, summary FROM story_events WHERE id = ?', [seededEvent.event.id]);
  assert.equal(eventAfter.title, '初始正典事件');
  assert.equal(eventAfter.summary, '金库钥匙原本藏于南阁。');
});

test('Scenario 5 (#71): In-simulation offscreen evolution A/B comparison (offscreenEnabled true vs false) + protagonist clue discovery', async (t) => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const orchestrator = require('../server/simulation/orchestrator');
  const worldEntities = require('../server/domain/worldEntities');
  const offscreenEngine = require('../server/domain/offscreenEngine');
  t.after(() => {
    orchestrator.clearSessions();
    cleanup(location);
  });

  function setupOffscreenBook(title) {
    const seeded = seedLongRunBook(title);
    const port = worldEntities.createEntity(seeded.bookId, {
      entity_type: 'location',
      name: '临江埠头',
      summary: '漕运与粮盐集散地',
    });
    const guildA = worldEntities.createEntity(seeded.bookId, {
      entity_type: 'faction',
      name: '金鼎商会',
      summary: '头部商帮',
    });
    const garrison = worldEntities.createEntity(seeded.bookId, {
      entity_type: 'faction',
      name: '江防驻军',
      summary: '江岸驻军',
    });
    const watch = worldEntities.createEntity(seeded.bookId, {
      entity_type: 'faction',
      name: '漕帮暗桩',
      summary: '外围盯梢',
    });

    offscreenEngine.upsertActorEvolutionProfile(seeded.bookId, {
      actor_type: 'faction',
      actor_id: guildA.id,
      importance_tier: 'primary',
      goals: ['垄断临江埠头盐运货源'],
      plans: [{ step: '高价收买船主', location_id: port.id }],
      resources: { silver: 1200, cargo_share: 40 },
      offscreen_enabled: 1,
    });
    offscreenEngine.upsertActorEvolutionProfile(seeded.bookId, {
      actor_type: 'faction',
      actor_id: garrison.id,
      importance_tier: 'secondary',
      goals: ['筹足三十日军粮'],
      plans: [{ step: '沿江征购军粮', location_id: port.id }],
      resources: { grain: 500, silver: 600 },
      offscreen_enabled: 1,
    });
    offscreenEngine.upsertActorEvolutionProfile(seeded.bookId, {
      actor_type: 'faction',
      actor_id: watch.id,
      importance_tier: 'background',
      goals: ['巡查码头'],
      plans: [{ step: '记录船只进出', location_id: port.id }],
      resources: { silver: 100 },
      offscreen_enabled: 1,
    });

    return { ...seeded, port };
  }

  // Group A: offscreenEnabled = true
  const bookA = setupOffscreenBook('离屏演化A组-开启');
  const runnerA = makeSimpleDeterministicRunner({ alice: bookA.alice });
  const simA = await orchestrator.runSimulation({
    bookId: bookA.bookId,
    chapterId: bookA.chapterId,
    branchId: bookA.branchId,
    premise: '主角游历六日后返回临江埠头。',
    characterIds: [bookA.alice.id],
    turns: 2,
    horizonDays: 6,
    daysPerTurn: 3,
    offscreenEnabled: true,
    protagonistId: bookA.alice.id,
    protagonistLocationId: bookA.port.id,
    headlessRunner: runnerA,
  });

  // Group B: offscreenEnabled = false
  const bookB = setupOffscreenBook('离屏演化B组-关闭');
  const runnerB = makeSimpleDeterministicRunner({ alice: bookB.alice });
  const simB = await orchestrator.runSimulation({
    bookId: bookB.bookId,
    chapterId: bookB.chapterId,
    branchId: bookB.branchId,
    premise: '主角游历六日后返回临江埠头。',
    characterIds: [bookB.alice.id],
    turns: 2,
    horizonDays: 6,
    daysPerTurn: 3,
    offscreenEnabled: false,
    protagonistId: bookB.alice.id,
    protagonistLocationId: bookB.port.id,
    headlessRunner: runnerB,
  });

  assert.equal(simA.status, 'finished');
  assert.equal(simB.status, 'finished');
  assert.ok(simA.offscreenEvents.length > 0, 'Group A (offscreenEnabled=true) must generate offscreen events');
  assert.equal(simB.offscreenEvents.length, 0, 'Group B (offscreenEnabled=false) must generate 0 offscreen events');
  assert.ok(simA.discoveredClues.length > 0, 'Protagonist in Group A must discover offscreen clues at protagonistLocationId');
  assert.equal(simB.discoveredClues.length, 0, 'Group B must have 0 discovered clues');

  // Verify watermark prevents re-executing the same day window for Group A
  const reRun = offscreenEngine.runOffscreenEvolution(db, {
    bookId: bookA.bookId,
    branchId: bookA.branchId,
    fromDay: 1,
    toDay: 7,
    offscreenEnabled: true,
    scopeKey: `sim:${simA.id}`,
  });
  assert.equal(reRun.skipped_by_watermark, true, 'watermark must prevent re-executing completed offscreen day window');
});

test('Issue #106: HTTP POST /simulations offscreenEnabled (false vs true vs omitted) persists in SQLite across reload, resume, replay, and legacy NULL rows default to true', async (t) => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const { createApp } = require('../server/app');
  const orchestrator = require('../server/simulation/orchestrator');
  const worldEntities = require('../server/domain/worldEntities');
  const offscreenEngine = require('../server/domain/offscreenEngine');

  const app = createApp({ db });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${s.address().port}`,
        close: () => new Promise((r) => s.close(r)),
      });
    });
  });

  // Spy on offscreenEngine.runOffscreenEvolution
  const origRunOffscreen = offscreenEngine.runOffscreenEvolution;
  const offscreenCalls = [];
  offscreenEngine.runOffscreenEvolution = function spyRunOffscreen(...args) {
    offscreenCalls.push(args[1] || {});
    return origRunOffscreen.apply(this, args);
  };

  t.after(async () => {
    offscreenEngine.runOffscreenEvolution = origRunOffscreen;
    await server.close();
    orchestrator.clearSessions();
    cleanup(location);
  });

  function setupBookWithOffscreenActors(title) {
    const seeded = seedLongRunBook(title);
    const port = worldEntities.createEntity(seeded.bookId, {
      entity_type: 'location',
      name: '青石渡',
      summary: '河运码头',
    });
    const guild = worldEntities.createEntity(seeded.bookId, {
      entity_type: 'faction',
      name: '河运总帮',
      summary: '地方商帮',
    });
    offscreenEngine.upsertActorEvolutionProfile(seeded.bookId, {
      actor_type: 'faction',
      actor_id: guild.id,
      importance_tier: 'primary',
      goals: ['扩张河运航线'],
      plans: [{ step: '收买码头管事', location_id: port.id }],
      resources: { silver: 1000 },
      offscreen_enabled: 1,
    });
    return { ...seeded, port };
  }

  // 1. Verify HTTP POST /simulations stores offscreen_enabled = 0 for explicit false, 1 for true, 1 for omitted
  const bookHttp = setupBookWithOffscreenActors('HTTP离场开关测试');
  const postSim = async (extraBody) => {
    const res = await fetch(`${server.baseUrl}/api/books/${bookHttp.bookId}/simulations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        premise: '三日河运推演',
        characterIds: [bookHttp.alice.id],
        turns: 1,
        horizonDays: 3,
        daysPerTurn: 3,
        ...extraBody,
      }),
    });
    assert.equal(res.status, 202);
    return res.json();
  };

  const resFalse = await postSim({ offscreenEnabled: false });
  const resTrue = await postSim({ offscreenEnabled: true });
  const resOmitted = await postSim({});

  assert.equal(resFalse.simulation.offscreenEnabled, false);
  assert.equal(resTrue.simulation.offscreenEnabled, true);
  assert.equal(resOmitted.simulation.offscreenEnabled, true);

  // Wait briefly for in-flight HTTP background runs to settle or abort them cleanly before checking DB rows
  orchestrator.clearSessions();

  const rowFalse = db.get('SELECT offscreen_enabled FROM simulation_sessions WHERE id = ?', [resFalse.simulation.id]);
  const rowTrue = db.get('SELECT offscreen_enabled FROM simulation_sessions WHERE id = ?', [resTrue.simulation.id]);
  const rowOmitted = db.get('SELECT offscreen_enabled FROM simulation_sessions WHERE id = ?', [resOmitted.simulation.id]);
  assert.equal(Number(rowFalse.offscreen_enabled), 0);
  assert.equal(Number(rowTrue.offscreen_enabled), 1);
  assert.equal(Number(rowOmitted.offscreen_enabled), 1);

  // GET /simulations/:simId after clearSessions() hydrates offscreenEnabled accurately from SQLite
  const reloadedFalse = await fetch(`${server.baseUrl}/api/books/${bookHttp.bookId}/simulations/${resFalse.simulation.id}`).then((r) => r.json());
  assert.equal(reloadedFalse.simulation.offscreenEnabled, false);

  // Legacy pre-051 NULL row must hydrate as true (never false)
  db.run('UPDATE simulation_sessions SET offscreen_enabled = NULL WHERE id = ?', [resOmitted.simulation.id]);
  orchestrator.clearSessions();
  const reloadedLegacyNull = await fetch(`${server.baseUrl}/api/books/${bookHttp.bookId}/simulations/${resOmitted.simulation.id}`).then((r) => r.json());
  assert.equal(reloadedLegacyNull.simulation.offscreenEnabled, true);

  // 2. Deterministic execution: offscreenEnabled=false -> reload from SQLite -> resume (omitting offscreenEnabled) -> replay (omitting offscreenEnabled)
  // Must make 0 calls to offscreenEngine.runOffscreenEvolution, produce 0 offscreen events, and incur 0 offscreen LLM cost.
  const bookDet = setupBookWithOffscreenActors('离场持久化全链路');
  offscreenCalls.length = 0;
  const llmCallsBefore = db.get('SELECT COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS cost FROM llm_calls WHERE book_id = ?', [bookDet.bookId]);

  const simFalse = await orchestrator.runSimulation({
    bookId: bookDet.bookId,
    chapterId: bookDet.chapterId,
    branchId: bookDet.branchId,
    premise: '关闭离场演化的六日推演',
    characterIds: [bookDet.alice.id],
    turns: 2,
    horizonDays: 6,
    daysPerTurn: 3,
    maxLlmCalls: 3,
    offscreenEnabled: false,
    replayMode: 'record',
    protagonistId: bookDet.alice.id,
    protagonistLocationId: bookDet.port.id,
    headlessRunner: makeSimpleDeterministicRunner({ alice: bookDet.alice }),
  });
  assert.equal(simFalse.status, 'paused');
  assert.equal(simFalse.offscreenEnabled, false);
  assert.equal(simFalse.offscreenEvents.length, 0);
  assert.equal(offscreenCalls.length, 0);

  // Evict from memory and reload from SQLite, then resume WITHOUT passing offscreenEnabled
  orchestrator.clearSessions();
  const hydratedBeforeResume = orchestrator.getSimulation(simFalse.id);
  assert.equal(hydratedBeforeResume.offscreenEnabled, false);

  const resumed = orchestrator.resumeSimulation(simFalse.id, {
    maxLlmCalls: 30,
    headlessRunner: makeSimpleDeterministicRunner({ alice: bookDet.alice }),
  });
  const resumedDone = await resumed.promise;
  assert.equal(resumedDone.status, 'finished');
  assert.equal(resumedDone.offscreenEnabled, false);
  assert.equal(resumedDone.offscreenEvents.length, 0);
  assert.equal(offscreenCalls.length, 0, 'Resume omitting offscreenEnabled must preserve false and never call runOffscreenEvolution');

  // Evict again and replay from cassette WITHOUT passing offscreenEnabled
  orchestrator.clearSessions();
  const replayed = await orchestrator.replaySimulationFromCassette(simFalse.id, {
    maxLlmCalls: 30,
    headlessRunner: makeSimpleDeterministicRunner({ alice: bookDet.alice }),
  });
  assert.equal(replayed.simulation.status, 'finished');
  assert.equal(replayed.simulation.offscreenEnabled, false);
  assert.equal(replayed.simulation.offscreenEvents.length, 0);
  assert.equal(offscreenCalls.length, 0, 'Replay omitting offscreenEnabled must preserve false and never call runOffscreenEvolution');

  const offscreenEventsInDb = db.get('SELECT COUNT(*) AS n FROM offscreen_events WHERE book_id = ?', [bookDet.bookId]).n;
  assert.equal(offscreenEventsInDb, 0, '0 offscreen_events rows must be written when offscreenEnabled=false');
  const offscreenLlmCalls = db.get(
    "SELECT COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS cost FROM llm_calls WHERE book_id = ? AND LOWER(COALESCE(scope, '')) LIKE '%offscreen%'",
    [bookDet.bookId]
  );
  assert.equal(Number(offscreenLlmCalls.n), 0, '0 offscreen LLM calls when offscreenEnabled=false');
  assert.equal(Number(offscreenLlmCalls.cost), 0, '0 offscreen LLM cost when offscreenEnabled=false');
  assert.ok(Number(llmCallsBefore.n) >= 0);
});

