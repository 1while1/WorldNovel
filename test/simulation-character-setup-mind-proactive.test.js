const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const characters = require('../server/domain/characters');
const branches = require('../server/domain/branches');
const worldEntities = require('../server/domain/worldEntities');
const worldbuildingSetup = require('../server/domain/worldbuildingSetup');
const epistemic = require('../server/domain/epistemic');
const ledger = require('../server/domain/storyLedger');
const proposals = require('../server/domain/proposals');
const runSvc = require('../server/runtime/run-service');
const sim = require('../server/simulation/orchestrator');

let tempLocation = null;

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer(createApp());
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function jsonReq(baseUrl, method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {
    json = { raw: text };
  }
  return { status: res.status, json };
}

function setCharState(bookId, charId, fieldKey, value) {
  ledger.commitEvent(bookId, {
    title: `设定状态:${fieldKey}`,
    changes: [{
      change_kind: 'character_state',
      subject_ref: String(charId),
      field_key: fieldKey,
      new_value: value,
    }],
  });
}

function createBaseBook(title = 'Wave2A 测试书') {
  const bookId = Number(db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const book = { id: bookId, title };
  const c1 = characters.createCharacter(book.id, {
    name: '林砚',
    role: '主角',
    personality: '冷静、多疑、重诺',
    note: '曾在边关担任暗探',
  }).character;
  const c2 = characters.createCharacter(book.id, {
    name: '沈墨',
    role: '同盟',
    personality: '果断、务实',
    note: '城防司副尉',
  }).character;
  return { book, c1, c2 };
}

test.before(async () => {
  tempLocation = createTempLocation();
  await db.init({ filePath: tempLocation.filePath });
});

test.after(() => {
  sim.clearSessions();
  if (tempLocation) cleanup(tempLocation);
});

test('#67 AC2: validate-setup and POST /simulations 422 pre-flight gate before locks or LLM', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const { book, c1, c2 } = createBaseBook('PreFlight 预检测试');

    // Valid baseline passes
    const validRes = await jsonReq(baseUrl, 'POST', `/api/books/${book.id}/simulations/validate-setup`, {
      participantIds: [c1.id, c2.id],
    });
    assert.equal(validRes.status, 200);
    assert.equal(validRes.json.valid, true);
    assert.deepEqual(validRes.json.errors, []);

    // Create a dead character and try to include them as participant
    const cDead = characters.createCharacter(book.id, { name: '周伯', role: '配角' }).character;
    setCharState(book.id, cDead.id, 'life_status', '死亡');

    const invalidRes = await jsonReq(baseUrl, 'POST', `/api/books/${book.id}/simulations/validate-setup`, {
      participantIds: [c1.id, cDead.id],
    });
    assert.equal(invalidRes.status, 200);
    assert.equal(invalidRes.json.valid, false);
    assert.ok(invalidRes.json.errors.some(e => e.code === 'PARTICIPANT_DEAD'));

    // POST /simulations must return 422 with { error, validation }
    const startHttp = await jsonReq(baseUrl, 'POST', `/api/books/${book.id}/simulations`, {
      premise: '城门对峙',
      participantIds: [c1.id, cDead.id],
      turns: 1,
    });
    assert.equal(startHttp.status, 422);
    assert.equal(startHttp.json.error.code, 'WORLDBUILDING_VALIDATION_FAILED');
    assert.equal(startHttp.json.validation.valid, false);
    assert.ok(startHttp.json.validation.errors.some(e => e.code === 'PARTICIPANT_DEAD'));

    // Domain call must throw 422 before calling headlessRunner or acquiring any lock
    let runnerCalls = 0;
    assert.throws(
      () => sim.startSimulation({
        bookId: book.id,
        premise: '城门对峙',
        participantIds: [c1.id, cDead.id],
        turns: 1,
        headlessRunner: async () => {
          runnerCalls += 1;
          return { finalContent: 'ok', modelName: 'mock', outcome: { status: 'completed' } };
        },
      }),
      (err) => err.code === 'WORLDBUILDING_VALIDATION_FAILED' && err.status === 422
    );
    assert.equal(runnerCalls, 0);
  } finally {
    server.close();
  }
});

test('#67 AC3 & #68 AC1: decisionInput compilation, preview-input, decision-inputs, diff-inputs & secret isolation', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const { book, c1, c2 } = createBaseBook('决策输入与保密隔离测试');

    // Hydrate profile, states, world_entity, relations, beliefs (known + unknown secret)
    worldbuildingSetup.upsertCharacterWorldbuildingSetup(book.id, c1.id, {
      traits: ['警觉', '重义'],
      values: ['守护边城', '查明真相'],
      camp: '镇北军',
      capabilities: ['潜行', '密文破译'],
      constraints: ['左臂有旧伤', '不可暴露暗探身份'],
      goals: [{ item_id: 'intercept_letter', title: '截获玄铁密函', priority: 90 }],
      relations: [{
        target_character_id: c2.id,
        type_key: 'friend',
        strength: 5,
        secrecy: 'public',
        note: '生死与共的同僚',
      }],
    });
    setCharState(book.id, c1.id, 'location', '北城驿站');

    const keyEntity = worldEntities.createEntity(book.id, {
      entity_type: 'item',
      name: '青铜密匙',
      summary: '可开启驿站暗格',
    });
    ledger.commitEvent(book.id, {
      title: '持有青铜密匙',
      changes: [{
        change_kind: 'world_entity_state',
        subject_ref: String(keyEntity.id),
        field_key: 'holder',
        new_value: c1.id,
      }],
    });

    // Public known belief for c1
    epistemic.upsertBelief(book.id, {
      character_id: c1.id,
      fact_key: 'fact:curfew',
      status: 'known',
      belief_claim: '今晚子时起北城实行宵禁',
      source_type: 'witnessed',
    });
    // Secret belief ONLY known to c2, UNKNOWN to c1
    epistemic.upsertBelief(book.id, {
      character_id: c2.id,
      fact_key: 'secret:obsidian_vault',
      status: 'known',
      belief_claim: '密室暗语是紫微星陨落',
      source_type: 'witnessed',
      secret_keywords: ['紫微星陨落'],
    });
    epistemic.upsertBelief(book.id, {
      character_id: c1.id,
      fact_key: 'secret:obsidian_vault',
      status: 'unknown',
      belief_claim: '林砚尚不知晓紫微星陨落暗语',
      source_type: 'inferred',
      secret_keywords: ['紫微星陨落'],
    });

    // 1. Preview input via HTTP
    const previewRes = await jsonReq(baseUrl, 'POST', `/api/books/${book.id}/simulations/preview-input`, {
      participantIds: [c1.id],
      premise: '北城驿站雨夜截函',
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.json.characters.length, 1);
    const p1 = previewRes.json.characters[0];
    assert.equal(p1.characterId, c1.id);
    assert.ok(p1.compiledInput.traits.includes('警觉'));
    assert.ok(p1.compiledInput.capabilities.includes('潜行'));
    assert.ok(p1.compiledInput.constraints.includes('左臂有旧伤'));
    assert.ok(p1.compiledInput.goals.some(g => g.title === '截获玄铁密函'));
    assert.ok(p1.compiledInput.heldEntities.some(r => String(r.name || r).includes('青铜密匙')));
    assert.equal(p1.compiledInput.states.camp, '镇北军');
    assert.equal(p1.secretLeakCheck.passed, true);
    assert.ok(p1.secretBoundaries.gatedSecretCount >= 1);
    // Unknown secret keyword MUST NOT appear in compiledInput or systemPrompt
    assert.ok(!JSON.stringify(p1.compiledInput).includes('紫微星陨落'));
    assert.ok(!p1.systemPrompt.includes('紫微星陨落'));

    // 2. Run 1-turn simulation and verify /decision-inputs & /diff-inputs
    const simResult = await sim.runSimulation({
      bookId: book.id,
      participantIds: [c1.id, c2.id],
      premise: '北城驿站雨夜截函',
      turns: 1,
      headlessRunner: async (_msgs, opts) => {
        if (opts.role === 'game_master') {
          if (opts.toolProfile === 'agent-discuss') {
            return { finalContent: '细雨打湿了驿站檐角，灯火微明。', modelName: 'mock', outcome: { status: 'completed' } };
          }
          return {
            finalContent: `两人各自试探后暂未暴露行踪。{"action_outcomes":[{"character_id":${c1.id},"status":"succeeded"},{"character_id":${c2.id},"status":"succeeded"}]}`,
            modelName: 'mock',
            outcome: { status: 'completed' },
          };
        }
        return {
          finalContent: JSON.stringify({
            inner_monologue: '先观察驿站动静再动手。',
            public_action: '压低斗笠，借着廊柱阴影悄然靠近偏厅。',
            action_type: 'act',
            provenance: {
              goal_id: 'intercept_letter',
              epistemic_refs: ['fact:curfew'],
              trait_refs: ['警觉'],
            },
          }),
          modelName: 'mock',
          outcome: { status: 'completed' },
        };
      },
    });
    assert.equal(simResult.status, 'finished');

    const diRes = await jsonReq(
      baseUrl,
      'GET',
      `/api/books/${book.id}/simulations/${simResult.id}/decision-inputs?characterId=${c1.id}`
    );
    assert.equal(diRes.status, 200);
    assert.equal(diRes.json.simId, simResult.id);
    assert.ok(diRes.json.items.length >= 2); // Turn 0 + Turn 1
    const turn1Item = diRes.json.items.find(i => i.turn === 1);
    assert.ok(turn1Item.decisionInput);
    assert.ok(turn1Item.planState);
    assert.ok(turn1Item.provenance);
    assert.equal(turn1Item.provenance.goal_id, 'intercept_letter');
    assert.deepEqual(turn1Item.provenance.epistemic_refs, ['fact:curfew']);

    // 3. Diff inputs via HTTP (simId reference vs modified inline snapshot)
    const modifiedPreview = await jsonReq(baseUrl, 'POST', `/api/books/${book.id}/simulations/preview-input`, {
      participantIds: [c1.id],
      premise: '北城驿站雨夜截函',
      overrides: {
        camp: '北狄暗阁',
        goals: [{ item_id: 'destroy_letter', title: '毁掉玄铁密函', priority: 95 }],
      },
    });
    const diffRes = await jsonReq(baseUrl, 'POST', `/api/books/${book.id}/simulations/diff-inputs`, {
      snapshotA: { simId: simResult.id, characterId: c1.id, turn: 1 },
      snapshotB: modifiedPreview.json.characters[0].compiledInput,
    });
    assert.equal(diffRes.status, 200);
    assert.ok(diffRes.json.changedFields.includes('loyalty'));
    assert.ok(diffRes.json.changedFields.includes('goals'));
  } finally {
    server.close();
  }
});

test('#68 AC2: counterfactual-diff compares baseline vs perturbation with Zero-Auto-Canon & secret isolation', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const { book, c1, c2 } = createBaseBook('反事实对比测试');
    setCharState(book.id, c1.id, 'goal', '护送密使出城');
    setCharState(book.id, c1.id, 'camp', '镇北军');
    epistemic.upsertBelief(book.id, {
      character_id: c2.id,
      fact_key: 'secret:royal_seal',
      status: 'known',
      belief_claim: '玉玺藏在暗渠玄武石下',
      source_type: 'witnessed',
      secret_keywords: ['玄武石下'],
    });
    epistemic.upsertBelief(book.id, {
      character_id: c1.id,
      fact_key: 'secret:royal_seal',
      status: 'unknown',
      belief_claim: '未知玉玺下落',
      source_type: 'inferred',
      secret_keywords: ['玄武石下'],
    });

    const beforeStates = db.all('SELECT * FROM character_state_values WHERE book_id = ? ORDER BY character_id, field_key', [book.id]);

    const cfRes = await jsonReq(baseUrl, 'POST', `/api/books/${book.id}/simulations/counterfactual-diff`, {
      targetCharacterId: c1.id,
      premise: '城门查验通行文书',
      perturbation: {
        camp: '靖安司',
        goals: [{ item_id: 'detain_envoy', title: '扣押密使并上报靖安司', priority: 95 }],
      },
    });
    assert.equal(cfRes.status, 200);
    assert.ok(cfRes.json.diffId);
    assert.equal(cfRes.json.targetCharacterId, c1.id);
    assert.ok(cfRes.json.inputDiff.changedFields.includes('loyalty'));
    assert.ok(cfRes.json.inputDiff.changedFields.includes('goals'));
    assert.equal(cfRes.json.decisionDiff.changed, true);
    assert.ok(cfRes.json.explanation.length > 0);
    assert.equal(cfRes.json.secretLeakCheck.passed, true);
    assert.ok(!JSON.stringify(cfRes.json).includes('玄武石下'));

    // Persisted to simulation_counterfactual_diffs
    const persisted = db.get('SELECT * FROM simulation_counterfactual_diffs WHERE id = ?', [cfRes.json.diffId]);
    assert.ok(persisted);
    assert.equal(Number(persisted.book_id), book.id);
    assert.equal(JSON.parse(persisted.base_snapshot_json).compiledInput.characterId, c1.id);

    // Zero-Auto-Canon: canonical character_state_values unchanged
    const afterStates = db.all('SELECT * FROM character_state_values WHERE book_id = ? ORDER BY character_id, field_key', [book.id]);
    assert.deepEqual(afterStates, beforeStates);
  } finally {
    server.close();
  }
});

test('#68 AC3: cross-simulation mental state inheritance requires explicit adoption & respects branch/story_time_order', async () => {
  const { book, c1 } = createBaseBook('跨推演心智继承测试');
  const mainBranch = branches.createBranch(book.id, { name: '主线' });
  const altBranch = branches.createBranch(book.id, { name: '支线' });

  // Sim A emits a mental_state_update in Turn 1 (staged in scratchpad, NOT canonical)
  const simA = await sim.runSimulation({
    bookId: book.id,
    participantIds: [c1.id],
    branchId: mainBranch.id,
    storyTimeOrder: 10,
    premise: '暗探收到密令',
    turns: 1,
    headlessRunner: async (_msgs, opts) => {
      if (opts.role === 'game_master') {
        return { finalContent: `密信落入林砚手中。{"action_outcomes":[{"character_id":${c1.id},"status":"succeeded"}]}`, modelName: 'mock', outcome: { status: 'completed' } };
      }
      return {
        finalContent: JSON.stringify({
          inner_monologue: '必须立下誓言，追查内鬼。',
          public_action: '将密信收入怀中，转身赴约。',
          action_type: 'act',
          mental_state_updates: [{
            item_type: 'goal',
            item_id: 'find_mole',
            op: 'upsert',
            title: '查出镇北军内部泄密者',
            priority: 90,
            status: 'active',
          }],
        }),
        modelName: 'mock',
        outcome: { status: 'completed' },
      };
    },
  });
  assert.equal(simA.status, 'finished');
  assert.equal(simA.adoptionStatus, 'draft');
  assert.ok(simA.scratchpad.proposals.some(p => p.tool === 'propose_mental_state_update'));

  // Before promote/accept: Sim B MUST NOT inherit Sim A's unadopted mental state
  const previewBefore = sim.previewSimulationInputs(book.id, {
    participantIds: [c1.id],
    branchId: mainBranch.id,
    storyTimeOrder: 20,
  });
  assert.equal(previewBefore.characters[0].compiledInput.goals.length, 0);

  // Promote Sim A proposals -> adoption_status = 'proposed', still NOT accepted
  const promoted = sim.promoteSimulationProposals(simA.id);
  assert.equal(promoted.promoted.length, 1);
  assert.equal(sim.getSimulation(simA.id).adoptionStatus, 'proposed');

  const previewProposed = sim.previewSimulationInputs(book.id, {
    participantIds: [c1.id],
    branchId: mainBranch.id,
    storyTimeOrder: 20,
  });
  assert.equal(previewProposed.characters[0].compiledInput.goals.length, 0);

  // Author explicitly accepts the promoted proposal
  proposals.acceptProposal(book.id, promoted.promoted[0].proposalId);

  // Now Sim A adoptionStatus reconciles to 'adopted' and Sim B on mainBranch @ t=20 inherits it!
  assert.equal(sim.getSimulation(simA.id).adoptionStatus, 'adopted');
  const previewAdopted = sim.previewSimulationInputs(book.id, {
    participantIds: [c1.id],
    branchId: mainBranch.id,
    storyTimeOrder: 20,
  });
  assert.ok(
    previewAdopted.characters[0].compiledInput.goals.some(g => g.item_id === 'find_mole')
  );

  // Temporal isolation: earlier storyTimeOrder=5 MUST NOT see it
  const previewEarlier = sim.previewSimulationInputs(book.id, {
    participantIds: [c1.id],
    branchId: mainBranch.id,
    storyTimeOrder: 5,
  });
  assert.equal(previewEarlier.characters[0].compiledInput.goals.length, 0);

  // Branch isolation: a branch-only mental state committed to mainBranch is invisible on altBranch
  branches.commitBranchEvent(book.id, mainBranch.id, {
    title: '主线分支独有计划',
    story_time_order: 15,
    changes: [{
      change_kind: 'mental_state_update',
      subject_ref: String(c1.id),
      field_key: 'plan:branch_secret_plan',
      new_value: {
        target_type: 'mental_state',
        character_id: c1.id,
        kind: 'plan',
        item_id: 'branch_secret_plan',
        title: '主线独有伏击计划',
        priority: 85,
        status: 'active',
        story_time_order: 15,
      },
    }],
  });
  const previewMainPlans = sim.previewSimulationInputs(book.id, {
    participantIds: [c1.id],
    branchId: mainBranch.id,
    storyTimeOrder: 20,
  });
  assert.ok(previewMainPlans.characters[0].compiledInput.plans.some(p => p.item_id === 'branch_secret_plan'));
  const previewAltPlans = sim.previewSimulationInputs(book.id, {
    participantIds: [c1.id],
    branchId: altBranch.id,
    storyTimeOrder: 20,
  });
  assert.equal(previewAltPlans.characters[0].compiledInput.plans.some(p => p.item_id === 'branch_secret_plan'), false);
});

test('#70 AC1: proactiveMode allows empty premise with active goals, schedules dynamically, and tracks action_type transitions', async () => {
  const { book, c1, c2 } = createBaseBook('主动议程测试');

  // Empty premise without active goal fails even in proactiveMode
  assert.throws(
    () => sim.startSimulation({
      bookId: book.id,
      participantIds: [c1.id, c2.id],
      premise: '',
      proactiveMode: true,
      turns: 1,
    }),
    (err) => err.code === 'VALIDATION_ERROR' && err.status === 400
  );

  // Give c2 a high-priority active goal, c1 has no goal -> c2 should be scheduled BEFORE c1
  setCharState(book.id, c2.id, 'goal', '抢先控制北城烽火台');

  const actorCallOrder = [];
  const result = await sim.runSimulation({
    bookId: book.id,
    participantIds: [c1.id, c2.id],
    premise: '',
    proactiveMode: true,
    turns: 1,
    headlessRunner: async (_msgs, opts) => {
      if (opts.role === 'game_master') {
        return {
          finalContent: `夜色沉沉。{"action_outcomes":[{"character_id":${c2.id},"status":"succeeded"},{"character_id":${c1.id},"status":"succeeded"}]}`,
          modelName: 'mock',
          outcome: { status: 'completed' },
        };
      }
      actorCallOrder.push(opts.viewerCharacterId);
      if (opts.viewerCharacterId === c2.id) {
        return {
          finalContent: JSON.stringify({
            inner_monologue: '必须先发制人。',
            public_action: '纵身跃上城垛，直奔烽火台。',
            action_type: 'act',
            provenance: { goal_refs: ['抢先控制北城烽火台'] },
          }),
          modelName: 'mock',
          outcome: { status: 'completed' },
        };
      }
      return {
        finalContent: JSON.stringify({
          inner_monologue: '暂且按兵不动。',
          public_action: '静立檐下观察局势变化。',
          action_type: 'wait',
        }),
        modelName: 'mock',
        outcome: { status: 'completed' },
      };
    },
  });

  assert.equal(result.status, 'finished');
  assert.equal(result.proactiveMode, true);
  assert.deepEqual(actorCallOrder, [c2.id, c1.id]);

  const events = sim.listSimulationEvents(result.id, { limit: 200 });
  const schedEvt = events.find(e => e.type === 'proactive_schedule');
  assert.ok(schedEvt);
  assert.deepEqual(schedEvt.payload.order.map(o => o.characterId), [c2.id, c1.id]);

  // c1 chose wait -> planState.status === 'waiting'
  const c1States = sim.getSimulationCharacterStates(result.id, c1.id);
  const c1Turn1 = c1States.find(s => s.turn === 1);
  assert.equal(c1Turn1.planState.status, 'waiting');
});

test('#70 AC2 & AC3: blocked feedback isolation, repetition guard + disclosureGate, Critic retry rollback, GM observation redaction, provenance stripping & lock isolation', async () => {
  const { book, c1, c2 } = createBaseBook('受阻重试与安全边界测试');
  setCharState(book.id, c1.id, 'goal', '潜入城主府书房');

  // Secret unknown to c1
  epistemic.upsertBelief(book.id, {
    character_id: c2.id,
    fact_key: 'secret:dragon_key',
    status: 'known',
    belief_claim: '龙纹暗锁密码是霜降三更',
    source_type: 'witnessed',
    secret_keywords: ['霜降三更'],
  });
  epistemic.upsertBelief(book.id, {
    character_id: c1.id,
    fact_key: 'secret:dragon_key',
    status: 'unknown',
    belief_claim: '不知龙纹暗锁密码',
    source_type: 'inferred',
    secret_keywords: ['霜降三更'],
  });

  let c1Turn2Prompt = '';
  let c2Turn2Prompt = '';
  let turn1CriticCount = 0;
  let bookWriteLockObserved = false;

  const result = await sim.runSimulation({
    bookId: book.id,
    participantIds: [c1.id, c2.id],
    premise: '深夜潜入城主府',
    turns: 2,
    maxBlockedRetries: 1,
    includeCritic: true,
    maxTurnRetries: 1,
    headlessRunner: async (msgs, opts) => {
      // Verify book:write:<bookId> is NEVER held during simulation
      const probe = runSvc.acquireScopes([runSvc.bookWriteScope(book.id)], 'probe_test');
      if (!probe.ok) {
        bookWriteLockObserved = true;
      } else {
        runSvc.releaseScopes([runSvc.bookWriteScope(book.id)], 'probe_test');
      }

      if (opts.role === 'game_master') {
        if (opts.targetCharacterId != null) {
          // Deliberately include c1's unknown secret in Turn 1 observation to test GM observation gate
          if (opts.turn === 1) {
            return {
              finalContent: '城主府门前戒备森严，有人低语霜降三更。',
              modelName: 'mock',
              outcome: { status: 'completed' },
            };
          }
          return { finalContent: '夜风呼啸，巡逻队刚走过西侧围墙。', modelName: 'mock', outcome: { status: 'completed' } };
        }
        return {
          finalContent: `林砚强闯正门被铁闸拦下。{"action_outcomes":[{"character_id":${c1.id},"status":"blocked","blocker_reason":"铁闸已落锁","world_constraint":"正门宵禁"},{"character_id":${c2.id},"status":"succeeded"}]}`,
          modelName: 'mock',
          outcome: { status: 'completed' },
        };
      }

      if (opts.role === 'critic') {
        if (opts.turn === 1 && turn1CriticCount === 0) {
          turn1CriticCount += 1;
          return {
            finalContent: JSON.stringify({ action: 'retry_turn', reason: '重演以验证回滚不重复计数', directive: '保持节奏' }),
            modelName: 'mock',
            outcome: { status: 'completed' },
          };
        }
        return {
          finalContent: JSON.stringify({ action: 'approve', reason: '通过' }),
          modelName: 'mock',
          outcome: { status: 'completed' },
        };
      }

      const promptText = msgs.map(m => m.content).join('\n');
      if (opts.turn === 2 && opts.viewerCharacterId === c1.id) c1Turn2Prompt = promptText;
      if (opts.turn === 2 && opts.viewerCharacterId === c2.id) c2Turn2Prompt = promptText;

      if (opts.viewerCharacterId === c1.id) {
        if (promptText.includes('请立即重新规划替代方案')) {
          return {
            finalContent: JSON.stringify({
              inner_monologue: '正门不通，改走西墙排水渠。',
              public_action: '放弃强闯正门，绕行西墙暗渠潜入。',
              action_type: 'replan',
              provenance: { goal_id: 'infiltrate_study', epistemic_refs: ['secret:dragon_key'] },
            }),
            modelName: 'mock',
            outcome: { status: 'completed' },
          };
        }
        return {
          finalContent: JSON.stringify({
            inner_monologue: '再试一次撞开正门。',
            public_action: '冲向正门试图撬开铁闸。',
            action_type: 'act',
            provenance: { goal_id: 'infiltrate_study', epistemic_refs: ['secret:dragon_key'] },
          }),
          modelName: 'mock',
          outcome: { status: 'completed' },
        };
      }

      return {
        finalContent: JSON.stringify({
          inner_monologue: '在暗处接应。',
          public_action: '守在街角望风。',
          action_type: 'wait',
        }),
        modelName: 'mock',
        outcome: { status: 'completed' },
      };
    },
  });

  assert.equal(result.status, 'finished');
  assert.equal(bookWriteLockObserved, false);

  // 1. GM observation gate intercepted unknown secret for c1
  const events = sim.listSimulationEvents(result.id, { limit: 300 });
  assert.ok(events.some(e => e.type === 'disclosure_gate' && e.payload?.phase === 'gm_observation' && e.payload?.characterId === c1.id));

  // 2. Critic retry_turn did NOT double-count failed_attempts on Turn 1!
  const c1States = sim.getSimulationCharacterStates(result.id, c1.id);
  const c1T1 = c1States.find(s => s.turn === 1);
  assert.equal(c1T1.planState.status, 'blocked');
  assert.equal(c1T1.planState.failed_attempts, 1);

  // 3. Private pendingFeedback injected ONLY into c1's Turn 2 prompt, NOT c2's
  assert.ok(c1Turn2Prompt.includes('铁闸已落锁'));
  assert.ok(!c2Turn2Prompt.includes('铁闸已落锁'));

  // 4. Repetition guard triggered on Turn 2 and forced replan
  assert.ok(events.some(e => e.type === 'repetition_guard_triggered' && e.payload?.characterId === c1.id && e.payload?.turn === 2));
  const c1T2 = c1States.find(s => s.turn === 2);
  assert.ok(c1T2.publicAction.includes('西墙暗渠'));

  // 5. Provenance stripped fabricated unknown secret epistemic_ref
  assert.ok(!c1T2.provenance.epistemic_refs.includes('secret:dragon_key'));
  assert.ok(c1T2.provenance.validation.invalidEpistemicRefs.includes('secret:dragon_key'));
});
