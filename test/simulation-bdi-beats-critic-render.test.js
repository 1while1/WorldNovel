// Comprehensive tests for Loop 5 Part 1A backend capabilities:
// - Persistent BDI state, Turn 0 epistemic seeding, private monologue isolation & disclosure audit
// - Beat Sheet director state machine (custom beats + read-only sceneId import + GM verdict / maxTurns fallback)
// - Mid-turn structured Critic gate (approve / steer_next_turn / retry_turn with scratchpad rollback / pause_for_author)
// - Live director intervention (/intervene, /director-note) & in-place /resume across memory eviction
// - Style-grounded Prose Renderer (strict POV isolation, Zero-Auto-Canon) & guarded export modes
const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { listen } = require('./helpers/http');

function seedWorld() {
  const { seedBook } = require('../server/migrations/001-character-hub');
  const characters = require('../server/domain/characters');
  const bookId = db.run("INSERT INTO books (title) VALUES ('推演引擎测试书')").lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const chapterId = db.run(
    "INSERT INTO chapters (book_id, title, content, sort_order, revision) VALUES (?, '第一章 雨夜书房', '雨声拍打窗棂。', 1, 1)",
    [bookId]
  ).lastInsertRowid;
  const aliceRes = characters.createCharacter(bookId, {
    name: '林雾',
    role: '侦探',
    intro: '冷静的私家侦探',
    personality: '多疑、敏锐',
  });
  const bobRes = characters.createCharacter(bookId, {
    name: '沈墨',
    role: '管家',
    intro: '古宅的老管家',
    personality: '克制、守口如瓶',
  });
  const alice = aliceRes.character || aliceRes;
  const bob = bobRes.character || bobRes;
  return { bookId, chapterId, alice, bob };
}

test('BDI Turn 0 epistemic seeding, cross-turn injection, monologue isolation, disclosure audit, and SQLite reload API', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const sim = require('../server/simulation/orchestrator');
  const epistemic = require('../server/domain/epistemic');
  const { createApp } = require('../server/app');
  const srv = await listen(createApp());
  t.after(async () => {
    sim.clearSessions();
    await srv.close();
    cleanup(location);
  });

  const { bookId, chapterId, alice, bob } = seedWorld();

  // Seed canonical beliefs for Alice: known, suspected, false_belief, unknown (with secret keyword)
  epistemic.upsertBelief(bookId, {
    character_id: alice.id,
    fact_key: 'fact:broken_window',
    status: 'known',
    belief_claim: '书房窗户从内部反锁却被打碎',
  });
  epistemic.upsertBelief(bookId, {
    character_id: alice.id,
    fact_key: 'fact:butler_alibi',
    status: 'suspected',
    belief_claim: '怀疑沈墨隐瞒了午夜行踪',
  });
  epistemic.upsertBelief(bookId, {
    character_id: alice.id,
    fact_key: 'fact:poison_source',
    status: 'false_belief',
    belief_claim: '误以为毒药来自红茶壶',
  });
  epistemic.upsertBelief(bookId, {
    character_id: alice.id,
    fact_key: 'secret:vault_cipher',
    status: 'unknown',
    belief_claim: '金库暗格密码为青铜铃铛',
    secret_keywords: ['青铜铃铛'],
  });

  const canonicalBeliefCountBefore = db.get('SELECT COUNT(*) AS n FROM character_beliefs WHERE book_id = ?', [bookId]).n;

  const capturedPrompts = [];
  const ALICE_SECRET_THOUGHT_T1 = '我暗中怀疑沈墨偷走了密信，且刚才闪过青铜铃铛的念头';
  const BOB_SECRET_THOUGHT_T1 = '绝不能让林雾发现地下室暗门钥匙在我袖口';

  const result = await sim.runSimulation({
    bookId,
    characterIds: [alice.id, bob.id],
    premise: '雨夜书房对峙',
    turns: 2,
    chapterId,
    disclosureGate: { maxRetries: 1 },
    headlessRunner: async (messages, opts) => {
      const promptText = messages.map(m => m.content).join('\n');
      capturedPrompts.push({
        role: opts.role,
        turn: opts.turn,
        viewerCharacterId: opts.viewerCharacterId || null,
        systemPrompt: opts.systemPrompt || '',
        promptText,
      });

      if (opts.role === 'game_master') {
        if (opts.targetCharacterId) {
          return { finalContent: `第${opts.turn}回合观察：书房灯光摇曳。`, modelName: 'gm-mock' };
        }
        return {
          finalContent: `${JSON.stringify({
            action_outcomes: [
              { character_id: alice.id, status: 'succeeded' },
              { character_id: bob.id, status: 'succeeded' },
            ],
          })}\n第${opts.turn}回合裁决：气氛愈发紧张。`,
          modelName: 'gm-mock',
        };
      }

      if (opts.role === 'character' && opts.viewerCharacterId === alice.id) {
        if (opts.turn === 1 && messages.length === 1) {
          // Attempt 1 leaks secret keyword in public_action -> should be blocked & retried!
          return {
            finalContent: JSON.stringify({
              inner_monologue: ALICE_SECRET_THOUGHT_T1,
              public_action: '我直接质问沈墨关于青铜铃铛的下落！',
              bdi_update: {
                beliefs: ['书房窗户异常', '沈墨神色有异'],
                desires: ['查明失窃真相'],
                intentions: ['试探沈墨的反应'],
                emotional_state: '警觉',
              },
            }),
            modelName: 'actor-mock',
          };
        }
        if (opts.turn === 1 && messages.length > 1) {
          // Retry fixes public_action, keeps private inner_monologue (which still has secret -> non-blocking audit warning)
          return {
            finalContent: '```json\n' + JSON.stringify({
              inner_monologue: ALICE_SECRET_THOUGHT_T1,
              public_action: '我盯着窗台碎玻璃，平静地问沈墨昨晚何时锁的门。',
              bdi_update: {
                beliefs: ['书房窗户异常', '沈墨神色有异'],
                desires: ['查明失窃真相'],
                intentions: ['下一步检查壁炉灰烬'],
                emotional_state: '冷静警觉',
              },
            }) + '\n```',
            modelName: 'actor-mock',
          };
        }
        return {
          finalContent: JSON.stringify({
            inner_monologue: '壁炉里似乎有未烧尽的纸角',
            public_action: '我俯身查看壁炉旁的灰烬。',
            bdi_update: {
              beliefs: ['壁炉中有残纸'],
              desires: ['查明失窃真相'],
              intentions: ['收集残纸证据'],
              emotional_state: '专注',
            },
          }),
          modelName: 'actor-mock',
        };
      }

      if (opts.role === 'character' && opts.viewerCharacterId === bob.id) {
        return {
          finalContent: JSON.stringify({
            inner_monologue: BOB_SECRET_THOUGHT_T1,
            public_action: '我欠身回答：昨晚十点便已锁好门窗。',
            bdi_update: {
              beliefs: ['林雾正在怀疑自己'],
              desires: ['保守古宅秘密'],
              intentions: ['保持镇定并转移话题'],
              emotional_state: '克制紧张',
            },
          }),
          modelName: 'actor-mock',
        };
      }
      return { finalContent: 'ok', modelName: 'mock' };
    },
  });

  assert.equal(result.status, 'finished');

  // 1. Turn 0 BDI seeding: includes known/suspected/false, strictly excludes unknown & secretKeywords
  const aliceStates = sim.getSimulationCharacterStates(result.id, alice.id);
  assert.equal(aliceStates.length, 3, 'Expected Turn 0, Turn 1, and Turn 2 BDI rows');
  const turn0 = aliceStates.find(s => s.turn === 0);
  const turn0Joined = turn0.beliefs.join(' | ');
  assert.ok(turn0Joined.includes('书房窗户从内部反锁却被打碎'), 'Turn 0 must include knownBeliefs');
  assert.ok(turn0Joined.includes('怀疑沈墨隐瞒了午夜行踪'), 'Turn 0 must include suspectedBeliefs');
  assert.ok(turn0Joined.includes('误以为毒药来自红茶壶'), 'Turn 0 must include falseBeliefs');
  assert.ok(!turn0Joined.includes('青铜铃铛'), 'Turn 0 must NEVER include unknownBeliefs or secretKeywords');

  // 2. Turn 1 disclosure gate: blocked & retried public_action, flagged inner_monologue audit warning
  const turn1 = aliceStates.find(s => s.turn === 1);
  assert.equal(turn1.publicAction, '我盯着窗台碎玻璃，平静地问沈墨昨晚何时锁的门。');
  assert.equal(turn1.innerMonologue, ALICE_SECRET_THOUGHT_T1);
  assert.equal(turn1.disclosureMeta.publicAction.passed, true);
  assert.equal(turn1.disclosureMeta.publicAction.attempts, 2);
  assert.equal(turn1.disclosureMeta.innerMonologue.blocked, true, 'inner_monologue audit should flag secret keyword');
  assert.ok(turn1.disclosureMeta.innerMonologue.leakedFactIds.length > 0);

  // Canonical character_beliefs table must remain untouched (Zero-Auto-Canon)
  assert.equal(
    db.get('SELECT COUNT(*) AS n FROM character_beliefs WHERE book_id = ?', [bookId]).n,
    canonicalBeliefCountBefore
  );

  // 3. Cross-turn BDI injection & strict epistemic isolation
  const aliceT2 = capturedPrompts.find(p => p.role === 'character' && p.viewerCharacterId === alice.id && p.turn === 2);
  assert.ok(aliceT2, 'Expected Turn 2 prompt for Alice');
  assert.ok(aliceT2.promptText.includes('下一步检查壁炉灰烬'), 'Turn 2 must inject Alice Turn 1 BDI intentions');
  assert.ok(!aliceT2.promptText.includes(BOB_SECRET_THOUGHT_T1), 'Alice prompt must NEVER include Bob inner_monologue');
  assert.ok(!aliceT2.promptText.includes('保守古宅秘密'), 'Alice prompt must NEVER include Bob private BDI');

  const bobT2 = capturedPrompts.find(p => p.role === 'character' && p.viewerCharacterId === bob.id && p.turn === 2);
  assert.ok(bobT2.promptText.includes('保持镇定并转移话题'), 'Turn 2 must inject Bob Turn 1 BDI intentions');
  assert.ok(!bobT2.promptText.includes(ALICE_SECRET_THOUGHT_T1), 'Bob prompt must NEVER include Alice inner_monologue');

  const gmPrompts = capturedPrompts.filter(p => p.role === 'game_master');
  for (const gp of gmPrompts) {
    assert.ok(!gp.promptText.includes(ALICE_SECRET_THOUGHT_T1), 'GM prompt must NEVER contain Alice inner_monologue');
    assert.ok(!gp.promptText.includes(BOB_SECRET_THOUGHT_T1), 'GM prompt must NEVER contain Bob inner_monologue');
  }

  // 4. SQLite reload after eviction via HTTP API GET /:bookId/simulations/:simId/characters/:characterId/states
  sim.setSessionTtlMs(0);
  sim.evictExpiredSessions(Date.now() + 1000);
  assert.equal(sim.hasInMemorySession(result.id), false);

  const res = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${result.id}/characters/${alice.id}/states`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.states.length, 3);
  assert.equal(body.states[1].emotionalState, '冷静警觉');
  assert.equal(body.states[2].intentions[0], '收集残纸证据');

  const events = sim.listSimulationEvents(result.id, { afterSeq: 0 });
  assert.ok(events.some(e => e.type === 'character_bdi_updated' && e.payload.characterId === alice.id && e.payload.turn === 1));
});

test('Beat Sheet director state machine supports custom beats, read-only sceneId import, GM verdict, and maxTurns fallback', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const sim = require('../server/simulation/orchestrator');
  const scenesDomain = require('../server/domain/scenes');
  t.after(() => {
    sim.clearSessions();
    cleanup(location);
  });

  const { bookId, chapterId, alice, bob } = seedWorld();

  // Part A: Custom beatSheet with beat 1 completing via GM JSON verdict and beat 2 advancing via maxTurns fallback on malformed output
  const gmObsPrompts = [];
  const customRun = await sim.runSimulation({
    bookId,
    characterIds: [alice.id, bob.id],
    premise: '古宅审讯',
    turns: 3,
    chapterId,
    beatSheet: [
      { id: 'b1', title: '试探开场', goal: '侦探抛出第一个疑点', exitCondition: '管家出现破绽', maxTurns: 2 },
      { id: 'b2', title: '正面施压', goal: '逼问午夜行踪', exitCondition: '管家交出线索', maxTurns: 1 },
    ],
    headlessRunner: async (messages, opts) => {
      if (opts.role === 'game_master' && opts.targetCharacterId) {
        gmObsPrompts.push({ turn: opts.turn, text: messages[0].content });
        return { finalContent: `回合${opts.turn}观察`, modelName: 'gm-mock' };
      }
      if (opts.role === 'character') {
        return {
          finalContent: JSON.stringify({
            inner_monologue: `思考回合${opts.turn}`,
            public_action: `角色回应回合${opts.turn}`,
          }),
          modelName: 'actor-mock',
        };
      }
      if (opts.role === 'game_master') {
        if (opts.turn === 1) {
          return {
            finalContent: `${JSON.stringify({
              beat_status: 'completed',
              reason: '管家言辞矛盾',
              action_outcomes: [
                { character_id: alice.id, status: 'succeeded' },
                { character_id: bob.id, status: 'succeeded' },
              ],
            })}\n管家露出了破绽。`,
            modelName: 'gm-mock',
          };
        }
        // Turn 2 returns in_progress -> must advance by maxTurns=1
        return {
          finalContent: `${JSON.stringify({
            beat_status: 'in_progress',
            reason: '管家沉默不语',
            action_outcomes: [
              { character_id: alice.id, status: 'succeeded' },
              { character_id: bob.id, status: 'succeeded' },
            ],
          })}\n管家沉默不语。`,
          modelName: 'gm-mock',
        };
      }
      return { finalContent: 'ok', modelName: 'mock' };
    },
  });

  assert.equal(customRun.status, 'finished');
  assert.ok(gmObsPrompts.some(p => p.turn === 1 && p.text.includes('试探开场')), 'Turn 1 GM obs must include Beat 1');
  assert.ok(gmObsPrompts.some(p => p.turn === 2 && p.text.includes('正面施压')), 'Turn 2 GM obs must include Beat 2');
  assert.equal(customRun.beatState.beats[0].status, 'completed');
  assert.equal(customRun.beatState.beats[0].reason, 'condition_met');
  assert.equal(customRun.beatState.beats[1].status, 'completed');
  assert.equal(customRun.beatState.beats[1].reason, 'max_turns_reached');

  const events = sim.listSimulationEvents(customRun.id, { afterSeq: 0 });
  const beatStarted = events.filter(e => e.type === 'beat_started');
  const beatAdvanced = events.filter(e => e.type === 'beat_advanced');
  assert.equal(beatStarted.length, 2);
  assert.equal(beatAdvanced.length, 2);
  assert.equal(beatAdvanced[0].payload.reason, 'condition_met');
  assert.equal(beatAdvanced[1].payload.reason, 'max_turns_reached');

  // Part B: Read-only sceneId import from scenes.abstract_act
  const scene = scenesDomain.createScene(bookId, {
    chapter_id: chapterId,
    title: '雨夜书房对峙',
    abstract_act: '1. 林雾发现碎玻璃\n2. 沈墨否认进入书房',
    pov_character_id: alice.id,
    location_label: '古宅书房',
  });
  const sceneBefore = db.get('SELECT * FROM scenes WHERE id = ?', [scene.id]);

  const sceneRun = await sim.runSimulation({
    bookId,
    characterIds: [alice.id],
    premise: '按场景节拍推演',
    sceneId: scene.id,
    turns: 1,
    headlessRunner: async (_messages, opts) => {
      if (opts.role === 'character') {
        return { finalContent: JSON.stringify({ inner_monologue: '观察', public_action: '林雾查看现场。' }), modelName: 'mock' };
      }
      if (opts.role === 'game_master' && !opts.targetCharacterId) {
        return {
          finalContent: `${JSON.stringify({ beat_status: 'in_progress', reason: '推进中', action_outcomes: [{ character_id: alice.id, status: 'succeeded' }] })}\n裁决完成。`,
          modelName: 'mock',
        };
      }
      return { finalContent: 'ok', modelName: 'mock' };
    },
  });

  assert.equal(sceneRun.sceneId, scene.id);
  assert.equal(sceneRun.beatSheet.length, 2);
  assert.ok(sceneRun.beatSheet[0].goal.includes('林雾发现碎玻璃'));
  assert.ok(sceneRun.beatSheet[1].goal.includes('沈墨否认进入书房'));

  const sceneAfter = db.get('SELECT * FROM scenes WHERE id = ?', [scene.id]);
  assert.deepEqual(sceneAfter, sceneBefore, 'Simulation must NEVER mutate canonical scenes table');
});

test('Mid-turn Critic gate (retry_turn rollback + retry cap + steer_next_turn + pause_for_author), /intervene, and in-place /resume across eviction', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const sim = require('../server/simulation/orchestrator');
  const runSvc = require('../server/runtime/run-service');
  t.after(() => {
    sim.clearSessions();
    cleanup(location);
  });

  const { bookId, chapterId, alice } = seedWorld();

  let turn1Attempts = 0;
  let turn2GmPrompt = '';
  let turn3GmPrompt = '';

  const paused = await sim.runSimulation({
    bookId,
    characterIds: [alice.id],
    premise: '中场评论员门禁与暂停恢复测试',
    turns: 3,
    chapterId,
    includeCritic: true,
    maxTurnRetries: 1,
    headlessRunner: async (messages, opts) => {
      if (opts.role === 'game_master' && opts.targetCharacterId) {
        if (opts.turn === 2) turn2GmPrompt = messages[0].content;
        return { finalContent: `回合${opts.turn}观察`, modelName: 'gm-mock' };
      }
      if (opts.role === 'character') {
        return {
          finalContent: JSON.stringify({ inner_monologue: `林雾回合${opts.turn}思考`, public_action: `林雾回合${opts.turn}行动` }),
          modelName: 'actor-mock',
        };
      }
      if (opts.role === 'game_master') {
        if (opts.turn === 1) {
          turn1Attempts += 1;
          opts.scratchpad.recordMutation({
            tool: 'propose_story_event',
            turn: 1,
            args: { title: `回合1提案_尝试${turn1Attempts}`, summary: '测试回滚' },
          });
        }
        return {
          finalContent: `${JSON.stringify({ action_outcomes: [{ character_id: alice.id, status: 'succeeded' }] })}\n回合${opts.turn}裁决`,
          modelName: 'gm-mock',
        };
      }
      if (opts.role === 'critic') {
        if (opts.turn === 1 && turn1Attempts === 1) {
          return {
            finalContent: JSON.stringify({
              action: 'retry_turn',
              reason: '动机过于突兀',
              directive: '增加侦探观察细节再发问',
            }),
            modelName: 'critic-mock',
          };
        }
        if (opts.turn === 1 && turn1Attempts === 2) {
          // Request retry_turn again -> retry cap (1) exhausted, must fall back to steer_next_turn!
          return {
            finalContent: JSON.stringify({
              action: 'retry_turn',
              reason: '仍需微调',
              directive: '下一回合加强悬疑氛围',
            }),
            modelName: 'critic-mock',
          };
        }
        if (opts.turn === 2) {
          return {
            finalContent: JSON.stringify({
              action: 'pause_for_author',
              reason: '剧情分岔点需作者定夺',
              directive: '等待作者决定是否揭示密道',
            }),
            modelName: 'critic-mock',
          };
        }
      }
      return { finalContent: '{"action":"approve","reason":"通过","directive":""}', modelName: 'critic-mock' };
    },
  });

  // Turn 1 retried exactly once (total 2 attempts), scratchpad rolled back attempt 1 proposal
  assert.equal(turn1Attempts, 2);
  const t1Proposals = paused.scratchpad.proposals.filter(p => Number(p.turn) === 1);
  assert.equal(t1Proposals.length, 1, 'Rollback must discard attempt 1 scratchpad proposal');
  assert.equal(t1Proposals[0].title, '回合1提案_尝试2');

  // Retry cap fallback injected directive into Turn 2 GM obsPrompt
  assert.ok(turn2GmPrompt.includes('下一回合加强悬疑氛围'), 'Exhausted retry_turn must fall back to steer_next_turn for Turn 2');

  // Turn 2 paused cleanly for author & released locks
  assert.equal(paused.status, 'paused');
  assert.equal(paused.reason, 'critic_pause');
  assert.equal(paused.currentTurn, 2);
  assert.equal(Boolean(runSvc.lockSnapshot()[runSvc.simSessionScope(paused.id)]), false, 'Paused session must release sim lock');

  // Evict from memory to verify SQLite rehydration on intervene + resume!
  sim.setSessionTtlMs(0);
  sim.evictExpiredSessions(Date.now() + 1000);
  assert.equal(sim.hasInMemorySession(paused.id), false);

  // Intervene on paused session
  const { intervention } = sim.interveneSimulation(paused.id, { note: '导演指示：让林雾发现暗门开关' });
  assert.equal(intervention.text, '导演指示：让林雾发现暗门开关');

  // Resume IN PLACE (same simId) while verifying book:write:<bookId> is NEVER locked
  let bookWriteLockedDuringResume = false;
  const { session: resumedInitial, promise: resumePromise } = sim.resumeSimulation(paused.id, {
    headlessRunner: async (messages, opts) => {
      if (runSvc.lockSnapshot()[runSvc.bookWriteScope(bookId)]) {
        bookWriteLockedDuringResume = true;
      }
      if (opts.role === 'game_master' && opts.targetCharacterId) {
        if (opts.turn === 3) turn3GmPrompt = messages[0].content;
        return { finalContent: '第3回合观察：壁炉旁现出机关。', modelName: 'gm-mock' };
      }
      if (opts.role === 'character') {
        return {
          finalContent: JSON.stringify({ inner_monologue: '发现机关', public_action: '我按下暗门开关。' }),
          modelName: 'actor-mock',
        };
      }
      if (opts.role === 'game_master') {
        return {
          finalContent: `${JSON.stringify({ action_outcomes: [{ character_id: alice.id, status: 'succeeded' }] })}\n第3回合裁决：暗门缓缓开启。`,
          modelName: 'gm-mock',
        };
      }
      return { finalContent: '{"action":"approve","reason":"收束完美","directive":""}', modelName: 'critic-mock' };
    },
  });
  assert.equal(resumedInitial.id, paused.id, 'Resume must keep exact same simId');
  const resumedFinal = await resumePromise;

  assert.equal(bookWriteLockedDuringResume, false, 'Resume must NEVER acquire book:write:<bookId>');
  assert.equal(resumedFinal.id, paused.id);
  assert.equal(resumedFinal.status, 'finished');
  assert.equal(resumedFinal.currentTurn, 3);
  assert.equal(resumedFinal.transcript.length, 3);
  assert.ok(turn3GmPrompt.includes('让林雾发现暗门开关'), 'Turn 3 GM prompt must include queued director intervention');
});

test('Prose Renderer enforces style pack injection, strict POV monologue isolation, Zero-Auto-Canon, and guarded export modes', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const sim = require('../server/simulation/orchestrator');
  const proseRenderer = require('../server/simulation/proseRenderer');
  const stylePacks = require('../server/style/packs');
  const { createApp } = require('../server/app');
  const srv = await listen(createApp());
  t.after(async () => {
    sim.clearSessions();
    await srv.close();
    cleanup(location);
  });

  const { bookId, chapterId, alice, bob } = seedWorld();

  // Create a book-owned style pack and rule
  const packId = db.run(
    "INSERT INTO style_packs (name, kind, book_id, persona, profile_json, enabled) VALUES ('冷峻悬疑风', 'imprint', ?, '行文克制冷峻，多用短句与感官细节。', ?, 1)",
    [bookId, JSON.stringify({ stance: '禁止抒情陈词滥调，优先白描动作。' })]
  ).lastInsertRowid;
  db.run(
    "INSERT INTO style_rules (pack_id, title, severity, rule, enabled, sort_order) VALUES (?, '短句收束', 'must', '每段结尾以具体动作或环境声响收束。', 1, 1)",
    [packId]
  );

  const ALICE_MONO = '林雾独白：茶杯边缘有未干水渍。';
  const BOB_MONO = '沈墨独白：钥匙还在我左衣袋里发烫。';

  const simRes = await sim.runSimulation({
    bookId,
    characterIds: [alice.id, bob.id],
    premise: '书房试探',
    turns: 1,
    chapterId,
    headlessRunner: async (messages, opts) => {
      if (opts.role === 'game_master' && opts.targetCharacterId) {
        return { finalContent: '雨夜书房灯火微明。', modelName: 'gm-mock' };
      }
      if (opts.role === 'character' && opts.viewerCharacterId === alice.id) {
        return {
          finalContent: JSON.stringify({
            inner_monologue: ALICE_MONO,
            public_action: '我端起茶杯轻嗅。',
            bdi_update: { emotional_state: '沉静' },
          }),
          modelName: 'actor-mock',
        };
      }
      if (opts.role === 'character' && opts.viewerCharacterId === bob.id) {
        return {
          finalContent: JSON.stringify({
            inner_monologue: BOB_MONO,
            public_action: '我退后半步垂手而立。',
            bdi_update: { emotional_state: '紧张' },
          }),
          modelName: 'actor-mock',
        };
      }
      return {
        finalContent: `${JSON.stringify({
          action_outcomes: [
            { character_id: alice.id, status: 'succeeded' },
            { character_id: bob.id, status: 'succeeded' },
          ],
        })}\n两人陷入短暂沉默。`,
        modelName: 'gm-mock',
      };
    },
  });

  const chaptersBefore = db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n;
  const scenesBefore = db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n;

  let capturedSystem = '';
  let capturedUser = '';
  const render = await proseRenderer.renderSimulationProse(simRes.id, {
    bookId,
    povCharacterId: alice.id,
    turnStart: 1,
    turnEnd: 1,
    proseRunner: async ({ systemPrompt, userPrompt }) => {
      capturedSystem = systemPrompt;
      capturedUser = userPrompt;
      return {
        modelName: 'prose-mock',
        text: JSON.stringify({
          prose: '雨点敲在窗棂上。林雾端起茶杯，指尖掠过温热杯沿，目光落在管家垂下的手背。',
          sceneMetadata: {
            title: '雨夜试探',
            abstract_act: '林雾在书房借茶试探沈墨',
            pov_character_id: alice.id,
            location_label: '古宅书房',
            story_time_label: '雨夜十一点',
          },
        }),
      };
    },
  });

  // Style pack injected & recorded
  assert.ok(capturedSystem.includes('冷峻悬疑风') || capturedSystem.includes('行文克制冷峻'), 'System prompt must include compiled style pack');
  assert.ok(render.stylePacks.some(p => p.name === '冷峻悬疑风'), 'Render must record resolved style pack metadata');

  // Strict POV isolation: Alice monologue included, Bob monologue NEVER included
  assert.ok(capturedUser.includes(ALICE_MONO), 'POV character inner_monologue must be included');
  assert.ok(!capturedUser.includes(BOB_MONO), 'Non-POV character inner_monologue must NEVER be included');

  // Zero-Auto-Canon: chapters & scenes unchanged after render
  assert.equal(db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n, chaptersBefore);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n, scenesBefore);

  // List renders via HTTP route
  const listRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders`);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.renders.length, 1);
  assert.equal(listJson.renders[0].id, render.id);

  // Verify render prose before testing chapter export guards
  const verifyRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(verifyRes.status, 201);
  const verifyJson = await verifyRes.json();
  const confirmedDisputes = (verifyJson.verification.disputes || []).map(d => d.id);

  // Export Mode 1: append_chapter guards
  // 1a. Missing expectedRevision -> 428 CHAPTER_REVISION_REQUIRED
  const missingRevRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'append_chapter', chapterId, confirmedDisputes }),
  });
  assert.equal(missingRevRes.status, 428);
  assert.equal((await missingRevRes.json()).error.code, 'CHAPTER_REVISION_REQUIRED');

  // 1b. Stale expectedRevision -> 409 CHAPTER_CONFLICT
  const staleRevRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'append_chapter', chapterId, expectedRevision: 99, confirmedDisputes }),
  });
  assert.equal(staleRevRes.status, 409);
  assert.equal((await staleRevRes.json()).error.code, 'CHAPTER_CONFLICT');

  // 1c. Locked chapter -> 409 CHAPTER_LOCKED (and remains locked = 1!)
  db.run('UPDATE chapters SET locked = 1 WHERE id = ?', [chapterId]);
  const lockedRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'append_chapter', chapterId, expectedRevision: 1, confirmedDisputes }),
  });
  assert.equal(lockedRes.status, 409);
  assert.equal((await lockedRes.json()).error.code, 'CHAPTER_LOCKED');
  assert.equal(db.get('SELECT locked FROM chapters WHERE id = ?', [chapterId]).locked, 1, 'Locked chapter must NEVER be auto-unlocked');

  // Unlock chapter & test CONSISTENCY_VIOLATION (dead character active in prose)
  db.run('UPDATE chapters SET locked = 0 WHERE id = ?', [chapterId]);
  const deadCharRes = require('../server/domain/characters').createCharacter(bookId, { name: '周伯', role: '旧仆' });
  const deadChar = deadCharRes.character || deadCharRes;
  const deathEventId = db.run(
    `INSERT INTO story_events (book_id, title, narrative_sequence, created_at)
     VALUES (?, '周伯身亡', 1, ?)`,
    [bookId, new Date().toISOString()]
  ).lastInsertRowid;
  db.run(
    `INSERT INTO character_state_values (book_id, character_id, field_key, value_json, source_event_id, last_event_id, updated_at)
     VALUES (?, ?, 'life_status', '"dead"', ?, ?, ?)`,
    [bookId, deadChar.id, deathEventId, deathEventId, new Date().toISOString()]
  );

  const deadContent = '周伯推门走了进来，笑着说道：“我回来了。”';
  const deadVerifyRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: deadContent }),
  });
  assert.equal(deadVerifyRes.status, 201);
  const deadConfirmed = ((await deadVerifyRes.json()).verification.disputes || []).map(d => d.id);

  const violationRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'append_chapter',
      chapterId,
      expectedRevision: 1,
      content: deadContent,
      confirmedDisputes: deadConfirmed,
    }),
  });
  assert.equal(violationRes.status, 409);
  assert.equal((await violationRes.json()).error.code, 'CONSISTENCY_VIOLATION');

  // Re-verify original render content before valid exports (Issue #104 persists edited content on verify)
  const reVerifyRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: render.renderedProse }),
  });
  assert.equal(reVerifyRes.status, 201);
  const reConfirmed = ((await reVerifyRes.json()).verification.disputes || []).map(d => d.id);

  // Valid append_chapter succeeds
  const appendRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'append_chapter', chapterId, expectedRevision: 1, confirmedDisputes: reConfirmed }),
  });
  assert.equal(appendRes.status, 200);
  const appendJson = await appendRes.json();
  assert.ok(appendJson.chapter.content.includes('林雾端起茶杯'));
  assert.equal(appendJson.chapter.revision, 2);

  // Export Mode 2: new_chapter + createScene atomically
  const newChapRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'new_chapter', title: '第二章 暗潮', createScene: true, confirmedDisputes: reConfirmed }),
  });
  assert.equal(newChapRes.status, 200);
  const newChapJson = await newChapRes.json();
  assert.ok(newChapJson.chapter && newChapJson.chapter.id > 0);
  assert.ok(newChapJson.scene && newChapJson.scene.chapter_id === newChapJson.chapter.id);
  assert.equal(newChapJson.render.exportTarget.mode, 'new_chapter');
  assert.equal(newChapJson.render.exportTarget.chapterId, newChapJson.chapter.id);
  assert.equal(newChapJson.render.exportTarget.sceneId, newChapJson.scene.id);

  // Export Mode 3: scene_only
  const sceneOnlyRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'scene_only', chapterId, confirmedDisputes: reConfirmed }),
  });
  assert.equal(sceneOnlyRes.status, 200);
  const sceneOnlyJson = await sceneOnlyRes.json();
  assert.equal(sceneOnlyJson.chapter, null);
  assert.ok(sceneOnlyJson.scene && sceneOnlyJson.scene.chapter_id === chapterId);
});
