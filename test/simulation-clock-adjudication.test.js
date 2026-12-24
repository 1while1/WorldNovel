// Wave 2A integration tests covering #69 (world clock binding, pause/resume API,
// Concordia same-tick isolation & swap-order invariance) and #72 (pre-GM deterministic
// adjudication, anti-GM double-spend guard, per-action rollback, rejection feedback,
// and structured turn persistence).
const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { listen } = require('./helpers/http');

function seedBookWithActors() {
  const { seedBook } = require('../server/migrations/001-character-hub');
  const characters = require('../server/domain/characters');
  const worldClock = require('../server/domain/worldClock');

  const bookId = db.run("INSERT INTO books (title) VALUES ('Wave2A 沙盒测试书')").lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const chapterId = db.run(
    "INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章 暗涌', '山雨欲来风满楼。', 1)",
    [bookId]
  ).lastInsertRowid;

  const mainBranchId = worldClock.getWorldClock(bookId).branch_id;

  const aliceRes = characters.createCharacter(bookId, {
    name: '林雾',
    role: '侦探',
    intro: '冷静的私家侦探',
    personality: '敏锐、克制',
  });
  const bobRes = characters.createCharacter(bookId, {
    name: '沈墨',
    role: '管家',
    intro: '古宅的老管家',
    personality: '谨慎、护主',
  });
  const alice = aliceRes.character || aliceRes;
  const bob = bobRes.character || bobRes;

  return { bookId, chapterId, branchId: mainBranchId, alice, bob };
}

function getPromptText(messages) {
  if (!Array.isArray(messages)) return '';
  return messages.map(m => String(m?.content || '')).join('\n');
}

test('#69 Concordia same-tick isolation & swap-order invariance ([alice, bob] vs [bob, alice])', async (t) => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const orchestrator = require('../server/simulation/orchestrator');
  t.after(() => {
    orchestrator.clearSessions();
    cleanup(location);
  });

  const { bookId, chapterId, branchId, alice, bob } = seedBookWithActors();
  const worldClock = require('../server/domain/worldClock');
  worldClock.setWorldClock(bookId, {
    branch_id: branchId,
    current_story_time: 5,
    story_time_label: '第5日·子夜',
  });

  async function runWithOrder(characterIds) {
    const charSpecs = new Map();
    let resolvePrompt = '';
    const tickSnapshots = [];

    const runner = async (messages, spec) => {
      const prompt = getPromptText(messages);
      if (spec.role === 'game_master') {
        if (prompt.includes('【角色行动提案】')) {
          resolvePrompt = prompt;
          const text = [
            '两人同时伸手探向密信，空气骤然凝固。',
            JSON.stringify({
              action_outcomes: [
                { character_id: alice.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
                { character_id: bob.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
              ],
            }),
          ].join('\n');
          return { finalContent: text, text, modelName: 'test-gm', outcome: { status: 'completed' } };
        }
        const obs = '大厅烛火摇曳，桌上放着一封未拆的密信。';
        return { finalContent: obs, text: obs, modelName: 'test-gm', outcome: { status: 'completed' } };
      }

      if (spec.role === 'character') {
        assert.equal(spec.scratchpad, null, 'character runner must be strictly read-only with scratchpad: null');
        assert.ok(spec.tickSnapshot, 'character runner must receive pinned tickSnapshot');
        assert.equal(Object.isFrozen(spec.tickSnapshot), true, 'tickSnapshot must be deeply frozen');
        tickSnapshots.push(spec.tickSnapshot);
        charSpecs.set(spec.viewerCharacterId, {
          prompt,
          systemPrompt: spec.systemPrompt,
          tickSnapshot: spec.tickSnapshot,
        });

        if (spec.viewerCharacterId === alice.id) {
          const text = JSON.stringify({
            inner_monologue: 'ALICE_SECRET_MONOLOGUE_TOKEN',
            public_action: '林雾缓步上前，指尖按住密信边缘。',
          });
          return { finalContent: text, text, modelName: 'test-actor', outcome: { status: 'completed' } };
        }
        const text = JSON.stringify({
          inner_monologue: 'BOB_SECRET_MONOLOGUE_TOKEN',
          public_action: '沈墨侧身挡在书桌前，目光沉静。',
        });
        return { finalContent: text, text, modelName: 'test-actor', outcome: { status: 'completed' } };
      }

      return { finalContent: '', text: '', modelName: 'test-other', outcome: { status: 'completed' } };
    };

    const { promise } = orchestrator.startSimulation({
      bookId,
      chapterId,
      branchId,
      characterIds,
      premise: '古宅书房里出现一封神秘来信',
      turns: 1,
      headlessRunner: runner,
    });
    const final = await promise;
    assert.equal(final.status, 'finished');
    return { final, charSpecs, resolvePrompt, tickSnapshots };
  }

  const runAB = await runWithOrder([alice.id, bob.id]);
  const runBA = await runWithOrder([bob.id, alice.id]);

  // Same-tick pinned snapshot is identical object for both actors within a tick
  assert.equal(runAB.tickSnapshots.length, 2);
  assert.strictEqual(runAB.tickSnapshots[0], runAB.tickSnapshots[1]);
  assert.equal(runBA.tickSnapshots.length, 2);
  assert.strictEqual(runBA.tickSnapshots[0], runBA.tickSnapshots[1]);

  // Zero peer-action leakage during Step 2
  assert.ok(!runAB.charSpecs.get(alice.id).prompt.includes('沈墨侧身挡在书桌前'));
  assert.ok(!runAB.charSpecs.get(bob.id).prompt.includes('林雾缓步上前'));
  assert.ok(!runBA.charSpecs.get(alice.id).prompt.includes('沈墨侧身挡在书桌前'));
  assert.ok(!runBA.charSpecs.get(bob.id).prompt.includes('林雾缓步上前'));

  // Identical prompts for each character regardless of characterIds ordering
  assert.equal(runAB.charSpecs.get(alice.id).prompt, runBA.charSpecs.get(alice.id).prompt);
  assert.equal(runAB.charSpecs.get(alice.id).systemPrompt, runBA.charSpecs.get(alice.id).systemPrompt);
  assert.equal(runAB.charSpecs.get(bob.id).prompt, runBA.charSpecs.get(bob.id).prompt);
  assert.equal(runAB.charSpecs.get(bob.id).systemPrompt, runBA.charSpecs.get(bob.id).systemPrompt);

  // Canonical Step 3 GM resolvePrompt and turnEntry.actions are identical across swap order
  assert.equal(runAB.resolvePrompt, runBA.resolvePrompt);
  assert.ok(!runAB.resolvePrompt.includes('ALICE_SECRET_MONOLOGUE_TOKEN'));
  assert.ok(!runAB.resolvePrompt.includes('BOB_SECRET_MONOLOGUE_TOKEN'));

  const actionsAB = runAB.final.transcript[0].actions;
  const actionsBA = runBA.final.transcript[0].actions;
  assert.deepEqual(
    actionsAB.map(a => [a.characterId, a.action_id]),
    [[alice.id, `act_t1_c${alice.id}`], [bob.id, `act_t1_c${bob.id}`]]
  );
  assert.deepEqual(
    actionsBA.map(a => [a.characterId, a.action_id]),
    [[alice.id, `act_t1_c${alice.id}`], [bob.id, `act_t1_c${bob.id}`]]
  );
});

test('#69 World clock binding, proposal time forwarding, and explicit HTTP pause/resume API', async (t) => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const orchestrator = require('../server/simulation/orchestrator');
  const worldClock = require('../server/domain/worldClock');
  const { createApp } = require('../server/app');

  const app = createApp();
  const { server, baseUrl } = await listen(app);
  t.after(async () => {
    orchestrator.clearSessions();
    await new Promise(resolve => server.close(resolve));
    cleanup(location);
  });

  const { bookId, chapterId, branchId, alice, bob } = seedBookWithActors();

  // Set authoritative world clock on the branch
  worldClock.setWorldClock(bookId, {
    branch_id: branchId,
    current_story_time: 7,
    story_time_label: '第7日·暮',
  });

  let releaseTurn1Resolve;
  const turn1ResolveGate = new Promise((resolve) => {
    releaseTurn1Resolve = resolve;
  });
  let turn1ResolveEntered;
  const turn1ResolveReady = new Promise((resolve) => {
    turn1ResolveEntered = resolve;
  });

  const executedTurns = [];

  const runner = async (messages, spec, turnContext) => {
    const prompt = getPromptText(messages);
    const turnNum = spec.turn || turnContext?.turn || 1;
    if (spec.role === 'game_master') {
      if (prompt.includes('【角色行动提案】')) {
        executedTurns.push(turnNum);
        assert.equal(turnContext.storyTimeOrder, 7);
        assert.equal(turnContext.storyTimeLabel, '第7日·暮');

        // Record a sandbox proposal on Turn 1 to verify story_time_label forwarding on promote
        if (turnNum === 1 && spec.scratchpad) {
          spec.scratchpad.addProposalDelta({
            turn: 1,
            title: '发现密道线索',
            summary: '两人在壁炉后发现暗格。',
            changes: [{
              change_kind: 'character_state',
              subject_ref: String(alice.id),
              field_key: 'location',
              new_value: '密道入口',
            }],
          });
          turn1ResolveEntered();
          await turn1ResolveGate;
        }
        const text = [
          `第 ${turnNum} 回合结算完成。`,
          JSON.stringify({
            action_outcomes: [
              { character_id: alice.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
              { character_id: bob.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
            ],
          }),
        ].join('\n');
        return { finalContent: text, text, modelName: 'test-gm', outcome: { status: 'completed' } };
      }
      const obs = `第 ${turnNum} 回合：雾色渐浓。`;
      return { finalContent: obs, text: obs, modelName: 'test-gm', outcome: { status: 'completed' } };
    }
    if (spec.role === 'character') {
      const text = JSON.stringify({
        inner_monologue: '保持警惕。',
        public_action: `${spec.viewerCharacterId === alice.id ? '林雾' : '沈墨'}观察四周。`,
      });
      return { finalContent: text, text, modelName: 'test-actor', outcome: { status: 'completed' } };
    }
    return { finalContent: '', text: '', modelName: 'test-other', outcome: { status: 'completed' } };
  };

  // Start 3-turn simulation without explicit storyTimeOrder / storyTimeLabel -> binds from worldClock
  const { session, promise } = orchestrator.startSimulation({
    bookId,
    chapterId,
    branchId,
    characterIds: [alice.id, bob.id],
    premise: '追查古宅密道',
    turns: 3,
    headlessRunner: runner,
  });

  // Wait until Turn 1 GM resolution is in flight, then call HTTP POST /:bookId/simulations/:simId/pause
  await turn1ResolveReady;

  const pauseRes = await fetch(`${baseUrl}/api/books/${bookId}/simulations/${session.id}/pause`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'user_paused' }),
  });
  assert.equal(pauseRes.status, 200);
  const pauseBody = await pauseRes.json();
  assert.ok(pauseBody.simulation);
  assert.equal(pauseBody.simulation.id, session.id);

  // Release Turn 1 resolution so it commits Turn 1 cleanly and pauses before Turn 2
  releaseTurn1Resolve();

  const pausedState = await promise;
  assert.equal(pausedState.status, 'paused');
  assert.equal(pausedState.reason, 'user_paused');
  assert.equal(pausedState.currentTurn, 1);
  assert.equal(pausedState.storyTimeOrder, 7);
  assert.equal(pausedState.storyTimeLabel, '第7日·暮');

  // Verify simulation_paused event was emitted
  const events = orchestrator.listSimulationEvents(session.id);
  assert.ok(events.some(e => e.type === 'simulation_paused' && e.payload?.reason === 'user_paused'));

  // Verify DB persisted story_time_order and story_time_label on session and turn 1
  const dbSession = db.get('SELECT * FROM simulation_sessions WHERE id = ?', [session.id]);
  assert.equal(dbSession.story_time_order, 7);
  assert.equal(dbSession.story_time_label, '第7日·暮');
  const dbTurn1 = db.get('SELECT * FROM simulation_turns WHERE sim_id = ? AND turn = 1', [session.id]);
  assert.equal(dbTurn1.story_time_order, 7);
  assert.equal(dbTurn1.story_time_label, '第7日·暮');

  // Promote sandbox proposal and verify event_proposals carries both story_time_order and story_time_label
  const promoted = orchestrator.promoteSimulationProposals(session.id);
  assert.equal(promoted.promoted.length, 1);
  const promotedId = promoted.promoted[0].proposalId || promoted.promoted[0].id;
  const dbProposal = db.get('SELECT * FROM event_proposals WHERE id = ?', [promotedId]);
  assert.equal(dbProposal.story_time_order, 7);
  assert.equal(dbProposal.story_time_label, '第7日·暮');

  // Resume cleanly from currentTurn + 1 (Turn 2) to completion (Turn 3)
  const resumed = orchestrator.resumeSimulation(session.id, { headlessRunner: runner });
  const finalState = await resumed.promise;
  assert.equal(finalState.status, 'finished');
  assert.equal(finalState.currentTurn, 3);
  assert.deepEqual(executedTurns, [1, 2, 3]);
  assert.deepEqual(finalState.transcript.map(x => x.turn), [1, 2, 3]);
  for (const turnEntry of finalState.transcript) {
    assert.equal(turnEntry.storyTimeOrder, 7);
    assert.equal(turnEntry.storyTimeLabel, '第7日·暮');
  }
});

test('#72 Pre-GM adjudication, anti-GM double-spend guard, per-action rollback, rejection feedback & structured turn persistence', async (t) => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const orchestrator = require('../server/simulation/orchestrator');
  const worldEntities = require('../server/domain/worldEntities');
  const storyLedger = require('../server/domain/storyLedger');
  const { createScratchpad } = require('../server/simulation/scratchpad');

  t.after(() => {
    orchestrator.clearSessions();
    cleanup(location);
  });

  const { bookId, chapterId, branchId, alice, bob } = seedBookWithActors();

  // Create scarce item entity with canonical quantity = 1
  const potion = worldEntities.createEntity(bookId, {
    entity_type: 'item',
    name: '九转还魂丹',
    summary: '仅存一枚的稀缺丹药',
    is_unique: false,
  });
  storyLedger.commitEvent(bookId, {
    title: '初始化丹药库存',
    branch_id: branchId,
    story_time_order: 1,
    changes: [{
      change_kind: 'world_entity_state',
      subject_ref: String(potion.id),
      field_key: 'quantity',
      new_value: 1,
    }],
  });

  let gmResolvePromptTurn1 = '';
  let gmDoubleSpendError = null;
  let turn2AlicePrompt = '';
  let turn2BobPrompt = '';

  const runner = async (messages, spec, turnContext) => {
    const prompt = getPromptText(messages);
    const turnNum = spec.turn || turnContext?.turn || 1;
    if (spec.role === 'game_master') {
      if (prompt.includes('【角色行动提案】')) {
        if (turnNum === 1) {
          gmResolvePromptTurn1 = prompt;

          // Attempt unauthorized GM write to already-adjudicated potion quantity field
          try {
            spec.scratchpad.recordMutation({
              tool: 'propose_story_event',
              args: {
                title: 'GM越权双花扣减',
                changes: [{
                  change_kind: 'world_entity_state',
                  subject_ref: String(potion.id),
                  field_key: 'quantity',
                  new_value: -1,
                }],
              },
              turn: 1,
            });
          } catch (err) {
            gmDoubleSpendError = err;
          }

          // Lying GM claims BOTH Alice and Bob succeeded in drinking the single potion
          const text = [
            '林雾与沈墨似乎都抓住了药瓶。',
            JSON.stringify({
              action_outcomes: [
                { character_id: alice.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
                { character_id: bob.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
              ],
            }),
          ].join('\n');
          return { finalContent: text, text, modelName: 'test-gm', outcome: { status: 'completed' } };
        }
        const text = [
          '第二回合两人暂且停手。',
          JSON.stringify({
            action_outcomes: [
              { character_id: alice.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
              { character_id: bob.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
            ],
          }),
        ].join('\n');
        return { finalContent: text, text, modelName: 'test-gm', outcome: { status: 'completed' } };
      }
      const obs = `第 ${turnNum} 回合：案几上仅剩一枚九转还魂丹。`;
      return { finalContent: obs, text: obs, modelName: 'test-gm', outcome: { status: 'completed' } };
    }

    if (spec.role === 'character') {
      if (turnNum === 1) {
        // Both Alice and Bob contend for the single potion (quantity = 1)
        const text = JSON.stringify({
          inner_monologue: spec.viewerCharacterId === alice.id ? 'ALICE_PRIVATE_T1' : 'BOB_PRIVATE_T1',
          public_action: `${spec.viewerCharacterId === alice.id ? '林雾' : '沈墨'}伸手抢夺并服下九转还魂丹。`,
          action_intent: {
            action_type: 'consume_item',
            title: '服用九转还魂丹',
            resource_claims: [{ entity_id: potion.id, field_key: 'quantity', amount: 1 }],
          },
        });
        return { finalContent: text, text, modelName: 'test-actor', outcome: { status: 'completed' } };
      }
      if (spec.viewerCharacterId === alice.id) {
        turn2AlicePrompt = prompt;
      } else {
        turn2BobPrompt = prompt;
      }
      const text = JSON.stringify({
        inner_monologue: '观察局势。',
        public_action: '原地调息。',
      });
      return { finalContent: text, text, modelName: 'test-actor', outcome: { status: 'completed' } };
    }

    return { finalContent: '', text: '', modelName: 'test-other', outcome: { status: 'completed' } };
  };

  const { session, promise } = orchestrator.startSimulation({
    bookId,
    chapterId,
    branchId,
    storyTimeOrder: 2,
    storyTimeLabel: '第2日·午',
    characterIds: [bob.id, alice.id], // deliberately reversed order; Alice has lower ID -> deterministic winner
    premise: '争夺最后一枚九转还魂丹',
    turns: 2,
    headlessRunner: runner,
  });

  const finalState = await promise;
  assert.equal(finalState.status, 'finished');

  // 1. GM prompt received authoritative adjudication verdicts & preserved epistemic isolation
  assert.ok(gmResolvePromptTurn1.includes('前置确定性裁决结果'));
  assert.ok(gmResolvePromptTurn1.includes('approved'));
  assert.ok(gmResolvePromptTurn1.includes('rejected'));
  assert.ok(!gmResolvePromptTurn1.includes('ALICE_PRIVATE_T1'));
  assert.ok(!gmResolvePromptTurn1.includes('BOB_PRIVATE_T1'));

  // 2. Anti-GM double-spend guard blocked unauthorized GM mutation with ADJUDICATED_FIELD_LOCKED
  assert.ok(gmDoubleSpendError, 'GM write to adjudicated field must throw');
  assert.equal(gmDoubleSpendError.code, 'ADJUDICATED_FIELD_LOCKED');
  assert.equal(gmDoubleSpendError.status, 409);

  // 3. Turn 1 adjudication verdicts & state deltas
  const turn1 = finalState.transcript[0];
  assert.equal(turn1.adjudication_verdicts.length, 2);
  const aliceVerdict = turn1.adjudication_verdicts.find(v => v.character_id === alice.id);
  const bobVerdict = turn1.adjudication_verdicts.find(v => v.character_id === bob.id);
  assert.equal(aliceVerdict.status, 'approved');
  assert.equal(bobVerdict.status, 'rejected');
  assert.equal(bobVerdict.conflict_with, `act_t1_c${alice.id}`);
  assert.ok(bobVerdict.reason_code);

  assert.equal(turn1.state_deltas.length, 1);
  assert.equal(Number(turn1.state_deltas[0].subject_ref), potion.id);
  assert.equal(turn1.state_deltas[0].field_key, 'quantity');
  assert.equal(Number(turn1.state_deltas[0].old_value), 1);
  assert.equal(Number(turn1.state_deltas[0].new_value), 0);

  // Authoritative override: lying GM claimed Bob succeeded, but orchestrator overrode Bob's outcome to failed
  const aliceOutcome = turn1.actionOutcomes.find(o => o.character_id === alice.id);
  const bobOutcome = turn1.actionOutcomes.find(o => o.character_id === bob.id);
  assert.equal(aliceOutcome.status, 'succeeded');
  assert.equal(bobOutcome.status, 'failed');
  assert.equal(bobOutcome.source, 'adjudication');
  assert.equal(bobOutcome.conflict_with, `act_t1_c${alice.id}`);

  // turn_adjudicated event emitted
  const simEvents = orchestrator.listSimulationEvents(session.id);
  const adjEvent = simEvents.find(e => e.type === 'turn_adjudicated' && e.payload?.turn === 1);
  assert.ok(adjEvent, 'turn_adjudicated event must be emitted');
  assert.equal(adjEvent.payload.approvedCount, 1);
  assert.equal(adjEvent.payload.rejectedCount, 1);

  // 4. Zero-auto-canon isolation: canonical entity_state_values remains quantity = 1
  const canonicalRow = db.get(
    `SELECT value_json FROM entity_state_values
      WHERE book_id = ? AND entity_id = ? AND field_key = 'quantity'`,
    [bookId, potion.id]
  );
  assert.equal(JSON.parse(canonicalRow.value_json), 1);

  // 5. Turn 2 rejection feedback delivered to Bob (rejected), NOT to Alice (approved)
  assert.ok(turn2BobPrompt.includes('系统裁决反馈'), 'Bob Turn 2 prompt must include structured rejection feedback');
  assert.ok(!turn2AlicePrompt.includes('系统裁决反馈'), 'Alice Turn 2 prompt must not include rejection feedback');

  // 6. Structured turn persistence & hydration after in-memory eviction
  const simId = session.id;
  orchestrator.clearSessions();
  const loadedTurns = orchestrator.loadTurnsFromDb(simId);
  assert.equal(loadedTurns.length, 2);
  assert.equal(loadedTurns[0].story_time_order, 2);
  assert.equal(loadedTurns[0].story_time_label, '第2日·午');
  assert.equal(loadedTurns[0].action_intents.length, 2);
  assert.equal(loadedTurns[0].adjudication_verdicts.length, 2);
  assert.equal(loadedTurns[0].state_deltas.length, 1);
  const bobTurn2Obs = loadedTurns[1].observations.find(o => Number(o.characterId) === Number(bob.id));
  assert.ok(bobTurn2Obs?.text.includes('系统裁决反馈'));

  // 7. Backward compatibility: legacy simulation_turns row with default/empty Wave 2A columns loads cleanly
  db.run(
    `INSERT INTO simulation_turns (sim_id, turn, observation, actions_json, resolution, created_at)
     VALUES (?, 99, '旧回合', '[]', '旧结算', datetime('now'))`,
    [simId]
  );
  const withLegacy = orchestrator.loadTurnsFromDb(simId);
  const legacyTurn = withLegacy.find(item => item.turn === 99);
  assert.ok(legacyTurn);
  assert.deepEqual(legacyTurn.action_intents, []);
  assert.deepEqual(legacyTurn.adjudication_verdicts, []);
  assert.deepEqual(legacyTurn.state_deltas, []);
  assert.deepEqual(legacyTurn.observations || [], []);

  // 8. Scratchpad per-action rollback & worldRules guard (zero partial deductions)
  const sp = createScratchpad({
    simId: 'sim-rollback-test',
    bookId,
    branchId,
    storyTimeOrder: 2,
    storyTimeLabel: '第2日·午',
  });
  sp.addProposalDelta({
    turn: 1,
    actionId: 'act_keep',
    title: '保留动作',
    changes: [{
      change_kind: 'character_state',
      subject_ref: String(alice.id),
      field_key: 'location',
      new_value: '书房',
    }],
  });
  assert.throws(
    () => sp.stageAction('act_bad', () => {
      sp.addProposalDelta({
        turn: 1,
        actionId: 'act_bad',
        title: '前置无害写入',
        changes: [{
          change_kind: 'character_state',
          subject_ref: String(bob.id),
          field_key: 'location',
          new_value: '庭院',
        }],
      });
      sp.recordMutation({
        tool: 'propose_story_event',
        actionId: 'act_bad',
        turn: 1,
        args: {
          title: '非法扣为负数',
          changes: [{
            change_kind: 'world_entity_state',
            subject_ref: String(potion.id),
            field_key: 'quantity',
            new_value: -5,
          }],
        },
      });
    }),
    (err) => err && (err.code === 'WORLD_RULE_VIOLATION' || err.code === 'VALIDATION_ERROR')
  );
  // Zero partial deductions from act_bad; act_keep remains intact
  assert.equal(sp.snapshot().proposals.length, 1);
  assert.equal(sp.snapshot().proposals[0].actionId, 'act_keep');
});
