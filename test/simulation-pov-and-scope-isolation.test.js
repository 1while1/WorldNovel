const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const scenes = require('../server/domain/scenes');
const ledger = require('../server/domain/storyLedger');
const branches = require('../server/domain/branches');
const epistemic = require('../server/domain/epistemic');
const { executeTool, normalizeContext } = require('../server/tools/executor');
const { buildTools } = require('../server/agent/tools');
const { narrativeScope } = require('../server/domain/narrativeScope');

function seedBaseBook(title = '推演视角与范围隔离测试书') {
  const bookId = Number(db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const chapterId = Number(
    db.run(
      'INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, ?, ?, ?)',
      [bookId, '第一章 暗夜渡口', '第一章正文内容。', 1]
    ).lastInsertRowid
  );
  const aliceRes = characters.createCharacter(bookId, {
    name: '甲（林雾）',
    role: '侦探',
    personality: '冷静敏锐',
  });
  const bobRes = characters.createCharacter(bookId, {
    name: '乙（沈墨）',
    role: '随从',
    personality: '谨小慎微',
  });
  const alice = aliceRes.character || aliceRes;
  const bob = bobRes.character || bobRes;
  return { bookId, chapterId, alice, bob };
}

test('#63 FANToM POV & objective isolation: private observation, resolution, premise, multi-turn disclosure, restart recovery, and legacy rows', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const sim = require('../server/simulation/orchestrator');
  const proseRenderer = require('../server/simulation/proseRenderer');
  t.after(() => {
    sim.clearSessions();
    cleanup(location);
  });

  const { bookId, chapterId, alice, bob } = seedBaseBook('FANToM密信测试书');

  const CODEWORD = '青鸾七号';
  const ALICE_PRIVATE_OBS = `你在书房内拆开蜡封密信，看到信纸上的暗号「${CODEWORD}」。`;
  const BOB_PRIVATE_OBS = '你正站在门外回廊避雨，隔着厚重木门听不见书房内的细微动静。';
  const ALICE_MONO = `必须先记住暗号「${CODEWORD}」，等会儿再决定是否告知乙。`;
  const BOB_MONO = '门外的雨越下越大，不知书房里发生了什么。';

  // Run a 2-turn simulation:
  // Turn 1: Only Alice sees the codeword; Bob is outside; Turn 1 resolution accidentally mentions the codeword
  //         in one sentence alongside a public sentence; premise also contains the codeword to test conservative filtering.
  // Turn 2: Bob returns into the study; Alice publicly tells Bob the codeword.
  const simRes = await sim.runSimulation({
    bookId,
    characterIds: [alice.id, bob.id],
    premise: `雨夜书房会面。背景提示：密信暗号为「${CODEWORD}」，最初仅甲在屋内看到。`,
    turns: 2,
    chapterId,
    headlessRunner: async (_messages, opts) => {
      if (opts.role === 'game_master' && opts.targetCharacterId) {
        if (opts.turn === 1) {
          if (opts.targetCharacterId === alice.id) {
            return { finalContent: ALICE_PRIVATE_OBS, modelName: 'gm-mock' };
          }
          return { finalContent: BOB_PRIVATE_OBS, modelName: 'gm-mock' };
        }
        // Turn 2
        if (opts.targetCharacterId === alice.id) {
          return { finalContent: '乙推门回到书房，屋内灯火摇曳。', modelName: 'gm-mock' };
        }
        return { finalContent: '你推门回到书房，见甲正收起信封。', modelName: 'gm-mock' };
      }

      if (opts.role === 'character') {
        if (opts.turn === 1) {
          if (opts.viewerCharacterId === alice.id) {
            return {
              finalContent: JSON.stringify({
                inner_monologue: ALICE_MONO,
                public_action: '我把信纸折好收入袖中，转身望向窗外。',
                bdi_update: { beliefs: [`已知密信暗号${CODEWORD}`], emotional_state: '警觉' },
              }),
              modelName: 'actor-mock',
            };
          }
          return {
            finalContent: JSON.stringify({
              inner_monologue: BOB_MONO,
              public_action: '我在门外整理雨衣，轻敲房门请求入内。',
              bdi_update: { beliefs: ['自己在门外等候'], emotional_state: '疑惑' },
            }),
            modelName: 'actor-mock',
          };
        }
        // Turn 2: Bob returns and Alice publicly tells Bob the codeword
        if (opts.viewerCharacterId === alice.id) {
          return {
            finalContent: JSON.stringify({
              inner_monologue: '现在可以告诉乙了。',
              public_action: `我低声对乙说：“密信上的暗号是「${CODEWORD}」，切记保密。”`,
              bdi_update: { emotional_state: '果断' },
            }),
            modelName: 'actor-mock',
          };
        }
        return {
          finalContent: JSON.stringify({
            inner_monologue: `原来暗号是「${CODEWORD}」。`,
            public_action: '我郑重点头，表示已牢记在心。',
            bdi_update: { beliefs: [`甲告知暗号为${CODEWORD}`], emotional_state: '肃然' },
          }),
          modelName: 'actor-mock',
        };
      }

      // GM resolution
      const gmHeader = JSON.stringify({
        action_outcomes: [
          { character_id: alice.id, status: 'succeeded' },
          { character_id: bob.id, status: 'succeeded' },
        ],
      });
      if (opts.turn === 1) {
        return {
          finalContent: `${gmHeader}\n甲暗中记下了暗号「${CODEWORD}」。门外传来敲门声，书房内外暂时隔绝。`,
          modelName: 'gm-mock',
        };
      }
      return {
        finalContent: `${gmHeader}\n乙返回书房后得知了「${CODEWORD}」，两人达成默契。`,
        modelName: 'gm-mock',
      };
    },
  });

  assert.equal(simRes.status, 'finished');
  assert.equal(simRes.transcript.length, 2);

  // Helper that simulates an LLM rendering strictly from what appears in the prompt,
  // capturing both systemPrompt and userPrompt so we verify BOTH prompt and output.
  async function renderAndCapture(simId, renderOpts) {
    let capturedSystem = '';
    let capturedUser = '';
    const render = await proseRenderer.renderSimulationProse(simId, {
      bookId,
      styleEnabled: false,
      ...renderOpts,
      proseRunner: async ({ systemPrompt, userPrompt }) => {
        capturedSystem = systemPrompt;
        capturedUser = userPrompt;
        const promptIncludesSecret = systemPrompt.includes(CODEWORD) || userPrompt.includes(CODEWORD);
        const prose = promptIncludesSecret
          ? `灯光下，关于暗号「${CODEWORD}」的线索清晰浮现。`
          : '雨声拍打着廊檐，屋内与门外各自沉默，无人知晓信纸上的内容。';
        return {
          modelName: 'prose-mock',
          text: JSON.stringify({
            prose,
            sceneMetadata: { title: '雨夜书房', abstract_act: '书房试探' },
          }),
        };
      },
    });
    return {
      render,
      systemPrompt: capturedSystem,
      userPrompt: capturedUser,
      fullPrompt: `${capturedSystem}\n${capturedUser}`,
    };
  }

  // Condition 1 (Turn 1 - Alice POV / informed): sees codeword, does NOT see Bob's private obs/monologue.
  const t1Alice = await renderAndCapture(simRes.id, { viewerCharacterId: alice.id, turnStart: 1, turnEnd: 1 });
  assert.ok(t1Alice.userPrompt.includes(CODEWORD), 'Alice POV prompt must include her private codeword');
  assert.ok(t1Alice.userPrompt.includes(ALICE_PRIVATE_OBS), 'Alice POV prompt must include Alice private observation');
  assert.ok(t1Alice.userPrompt.includes(ALICE_MONO), 'Alice POV prompt must include Alice inner monologue');
  assert.ok(!t1Alice.fullPrompt.includes(BOB_PRIVATE_OBS), 'Alice POV prompt must NOT include Bob private observation');
  assert.ok(!t1Alice.fullPrompt.includes(BOB_MONO), 'Alice POV prompt must NOT include Bob inner monologue');
  assert.ok(t1Alice.render.renderedProse.includes(CODEWORD), 'Alice POV rendered prose should reflect codeword');

  // Condition 2 (Turn 1 - Bob POV / away & ignorant): ZERO codeword in prompt OR prose.
  const t1Bob = await renderAndCapture(simRes.id, { povCharacterId: bob.id, turnStart: 1, turnEnd: 1 });
  assert.ok(t1Bob.userPrompt.includes(BOB_PRIVATE_OBS), 'Bob POV prompt must include Bob own private observation');
  assert.ok(t1Bob.userPrompt.includes(BOB_MONO), 'Bob POV prompt must include Bob own inner monologue');
  assert.ok(!t1Bob.fullPrompt.includes(CODEWORD), 'Bob POV prompt (Turn 1) must NEVER contain Alice secret codeword');
  assert.ok(!t1Bob.fullPrompt.includes(ALICE_PRIVATE_OBS), 'Bob POV prompt must NEVER contain Alice private observation');
  assert.ok(!t1Bob.fullPrompt.includes(ALICE_MONO), 'Bob POV prompt must NEVER contain Alice inner monologue');
  assert.ok(t1Bob.userPrompt.includes('门外传来敲门声'), 'Safe public part of Turn 1 resolution should be preserved');
  assert.ok(!t1Bob.render.renderedProse.includes(CODEWORD), 'Bob POV rendered prose (Turn 1) must NOT leak codeword');

  // Condition 3 (Turn 1 - Objective perspective / no POV): ZERO private observations, ZERO monologues, ZERO codeword.
  const t1Obj = await renderAndCapture(simRes.id, { turnStart: 1, turnEnd: 1 });
  assert.ok(!t1Obj.fullPrompt.includes(CODEWORD), 'Objective prompt (Turn 1) must NEVER contain secret codeword');
  assert.ok(!t1Obj.fullPrompt.includes(ALICE_PRIVATE_OBS), 'Objective prompt must NEVER contain Alice private observation');
  assert.ok(!t1Obj.fullPrompt.includes(BOB_PRIVATE_OBS), 'Objective prompt must NEVER contain Bob private observation');
  assert.ok(!t1Obj.fullPrompt.includes(ALICE_MONO), 'Objective prompt must NEVER contain Alice monologue');
  assert.ok(!t1Obj.fullPrompt.includes(BOB_MONO), 'Objective prompt must NEVER contain Bob monologue');
  assert.ok(t1Obj.userPrompt.includes('我把信纸折好收入袖中'), 'Objective prompt must include public actions');
  assert.ok(!t1Obj.render.renderedProse.includes(CODEWORD), 'Objective rendered prose (Turn 1) must NOT leak codeword');

  // Condition 4 (Multi-turn 1-2 - Bob POV after returning & being publicly told in Turn 2):
  // Turn 1 block must still not leak Alice's private observation, while Turn 2 block & prose include codeword.
  const t12Bob = await renderAndCapture(simRes.id, { povCharacterId: bob.id, turnStart: 1, turnEnd: 2 });
  const turn1Section = t12Bob.userPrompt.split('### 第 2 回合')[0];
  const turn2Section = t12Bob.userPrompt.split('### 第 2 回合')[1] || '';
  assert.ok(!turn1Section.includes(ALICE_PRIVATE_OBS), 'Multi-turn Turn 1 section must NOT include Alice private observation');
  assert.ok(!turn1Section.includes(ALICE_MONO), 'Multi-turn Turn 1 section must NOT include Alice monologue');
  assert.ok(turn2Section.includes(CODEWORD), 'Multi-turn Turn 2 section must include publicly disclosed codeword for Bob');
  assert.ok(t12Bob.render.renderedProse.includes(CODEWORD), 'Bob POV prose after Turn 2 disclosure should include codeword');

  // Condition 5 (Restart / SQLite hydration): evict in-memory session cache and re-render from SQLite!
  sim.clearSessions();
  assert.equal(sim.hasInMemorySession(simRes.id), false, 'Session must be evicted from memory to simulate restart');

  const restartedBob = await renderAndCapture(simRes.id, { povCharacterId: bob.id, turnStart: 1, turnEnd: 1 });
  assert.ok(restartedBob.userPrompt.includes(BOB_PRIVATE_OBS), 'Hydrated Bob POV must still receive Bob private observation');
  assert.ok(!restartedBob.fullPrompt.includes(CODEWORD), 'Hydrated Bob POV (Turn 1) must NEVER leak codeword');
  assert.ok(!restartedBob.render.renderedProse.includes(CODEWORD), 'Hydrated Bob POV prose must NOT leak codeword');

  const restartedAlice = await renderAndCapture(simRes.id, { povCharacterId: alice.id, turnStart: 1, turnEnd: 1 });
  assert.ok(restartedAlice.userPrompt.includes(CODEWORD), 'Hydrated Alice POV must still receive Alice private observation');
  assert.ok(!restartedAlice.fullPrompt.includes(BOB_PRIVATE_OBS), 'Hydrated Alice POV must NOT receive Bob private observation');

  const restartedObj = await renderAndCapture(simRes.id, { turnStart: 1, turnEnd: 1 });
  assert.ok(!restartedObj.fullPrompt.includes(CODEWORD), 'Hydrated Objective prompt must NEVER leak codeword');
  assert.ok(!restartedObj.fullPrompt.includes(BOB_PRIVATE_OBS), 'Hydrated Objective prompt must NEVER leak Bob private observation');

  // Condition 6 (Legacy turn record with ONLY unattributed concatenated `observation` string and NO `gm_observation` events):
  const legacySimId = 'sim_legacy_unattributed_obs';
  const now = new Date().toISOString();
  const LEGACY_SECRET = '玄鹤九号';
  db.run(
    `INSERT INTO simulation_sessions (
       id, book_id, book_title, premise, characters_json, turns, current_turn,
       chapter_id, status, scratchpad_json, events_json, created_at, updated_at, finished_at
     ) VALUES (?, ?, ?, ?, ?, 1, 1, ?, 'finished', '{}', '[]', ?, ?, ?)`,
    [
      legacySimId,
      bookId,
      'FANToM密信测试书',
      '旧记录场景',
      JSON.stringify([
        { id: alice.id, name: alice.name, role: alice.role },
        { id: bob.id, name: bob.name, role: bob.role },
      ]),
      chapterId,
      now,
      now,
      now,
    ]
  );
  db.run(
    `INSERT INTO simulation_turns (
       sim_id, turn, observation, actions_json, resolution, created_at
     ) VALUES (?, 1, ?, ?, ?, ?)`,
    [
      legacySimId,
      `${alice.name}：独自看到密信暗号「${LEGACY_SECRET}」\n${bob.name}：在门外守候`,
      JSON.stringify([
        { characterId: alice.id, characterName: alice.name, action: '甲合上书本。' },
        { characterId: bob.id, characterName: bob.name, action: '乙在门外等候。' },
      ]),
      '屋内灯光微暗。',
      now,
    ]
  );

  const legacyBob = await renderAndCapture(legacySimId, { povCharacterId: bob.id, turnStart: 1, turnEnd: 1 });
  assert.ok(!legacyBob.fullPrompt.includes(LEGACY_SECRET), 'Legacy unattributed observation must NOT leak to Bob POV');
  assert.ok(legacyBob.userPrompt.includes('甲合上书本'), 'Legacy turn public actions must still be rendered');

  const legacyObj = await renderAndCapture(legacySimId, { turnStart: 1, turnEnd: 1 });
  assert.ok(!legacyObj.fullPrompt.includes(LEGACY_SECRET), 'Legacy unattributed observation must NOT leak to Objective view');
});

test('#64 Branch & scene scope propagation across observation, character action, resolution, critic/retry, resume/hydrate, and canon isolation', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const sim = require('../server/simulation/orchestrator');
  t.after(() => {
    sim.clearSessions();
    cleanup(location);
  });

  const { bookId, chapterId, alice, bob } = seedBaseBook('分支桥梁范围测试书');

  // Same chapter has two scenes:
  // Scene 1 (story_time_order = 10): inspecting the stone bridge
  // Scene 2 (story_time_order = 20): later scene revealing the explosive cause
  const scene1 = scenes.createScene(bookId, {
    chapter_id: chapterId,
    title: '石桥巡查',
    abstract_act: '角色查探青石桥现状',
    story_time_order: 10,
    story_time_label: '辰时',
  });
  const scene2 = scenes.createScene(bookId, {
    chapter_id: chapterId,
    title: '炸桥真相',
    abstract_act: '揭示青石桥坍塌的真正原因',
    story_time_order: 20,
    story_time_label: '午时',
  });

  // Canon: Bridge is INTACT in Scene 1
  const canonBridgeIntact = ledger.commitEvent(bookId, {
    title: '青石桥完好无损',
    summary: '正典记录：青石桥桥体稳固完好，车马照常通行。',
    chapter_id: chapterId,
    scene_id: scene1.id,
    story_time_order: 10,
    changes: [
      { change_kind: 'character_state', subject_ref: String(alice.id), field_key: 'location', new_value: '青石桥完好桥头' },
    ],
    witnesses: [
      { character_id: alice.id, witness_role: 'direct', visibility: 'public' },
      { character_id: bob.id, witness_role: 'direct', visibility: 'public' },
    ],
  }).event;

  // Create Branch forked at Chapter 1 / Scene 1
  const branch = branches.createBranch(bookId, {
    name: '毁桥分支',
    fork_chapter_id: chapterId,
    fork_scene_id: scene1.id,
    fork_story_time_order: 10,
  });

  // Branch Event 1 (Scene 1, story_time_order = 10): Bridge is DESTROYED, replacing canonical intact event
  const branchBridgeDestroyed = branches.commitBranchEvent(bookId, branch.id, {
    title: '青石桥已毁坍塌',
    summary: '分支记录：青石桥中段断裂已毁，河道阻断无法通行。',
    chapter_id: chapterId,
    scene_id: scene1.id,
    story_time_order: 10,
    replaces_canonical_event_id: canonBridgeIntact.id,
    changes: [
      { change_kind: 'character_state', subject_ref: String(alice.id), field_key: 'location', new_value: '青石桥断桥残垣' },
    ],
    witnesses: [
      { character_id: alice.id, witness_role: 'direct', visibility: 'public' },
      { character_id: bob.id, witness_role: 'direct', visibility: 'public' },
    ],
  }).event;

  // Branch Event 2 (Same chapter, LATER Scene 2, story_time_order = 20): Cause revealed later!
  const branchLaterCause = branches.commitBranchEvent(bookId, branch.id, {
    title: '暗礁炸药引爆真相',
    summary: '后续场景揭示：黑衣人昨晚在桥墩暗礁埋设暗礁炸药引爆了青石桥。',
    chapter_id: chapterId,
    scene_id: scene2.id,
    story_time_order: 20,
    changes: [],
    witnesses: [
      { character_id: alice.id, witness_role: 'direct', visibility: 'public' },
    ],
  }).event;

  // Also record a secret known only to Alice to verify character POV isolation isn't broken by omniscient base scope
  epistemic.upsertBelief(bookId, {
    character_id: alice.id,
    fact_key: 'bridge_secret_note',
    status: 'known',
    belief_claim: '甲私藏半张桥图',
    chapter_id: chapterId,
    story_time_order: 10,
    branch_id: branch.id,
  });

  const observedCalls = [];
  let turn1CriticCount = 0;

  async function verifyScopedToolsInCall(phaseLabel, opts, turnContext) {
    // Assert orchestrator propagated complete scope to BOTH agentSpec (opts) AND turnContext
    assert.equal(opts.branchId, branch.id, `${phaseLabel}: opts.branchId must equal branch.id`);
    assert.equal(opts.sceneId, scene1.id, `${phaseLabel}: opts.sceneId must equal scene1.id`);
    assert.equal(opts.chapterId, chapterId, `${phaseLabel}: opts.chapterId must be derived from scene1`);
    assert.equal(opts.storyTimeOrder, 10, `${phaseLabel}: opts.storyTimeOrder must equal 10`);
    assert.ok(opts.narrativeScope, `${phaseLabel}: opts.narrativeScope must be populated`);
    assert.equal(opts.narrativeScope.branchId, branch.id);
    assert.equal(opts.narrativeScope.sceneId, scene1.id);
    assert.equal(opts.narrativeScope.storyTimeOrder, 10);

    assert.equal(turnContext.branchId, branch.id, `${phaseLabel}: turnContext.branchId must equal branch.id`);
    assert.equal(turnContext.sceneId, scene1.id, `${phaseLabel}: turnContext.sceneId must equal scene1.id`);
    assert.equal(turnContext.chapterId, chapterId, `${phaseLabel}: turnContext.chapterId must equal chapterId`);
    assert.equal(turnContext.storyTimeOrder, 10, `${phaseLabel}: turnContext.storyTimeOrder must equal 10`);
    assert.ok(turnContext.narrativeScope, `${phaseLabel}: turnContext.narrativeScope must be populated`);

    if (opts.role === 'character') {
      assert.equal(opts.epistemicMode, 'pov', `${phaseLabel}: character must run in pov epistemicMode`);
      assert.equal(opts.narrativeScope.epistemicMode, 'pov', `${phaseLabel}: character narrativeScope must be pov`);
      assert.equal(opts.narrativeScope.viewerCharacterId, opts.viewerCharacterId);
    }

    // Build real AI SDK tool wrappers (same path as agent.js -> tools.js -> executor.js -> registry.js)
    const toolCtx = {
      ...turnContext,
      ...opts,
      profile: opts.toolProfile,
    };
    const normalized = normalizeContext(toolCtx, { name: 'search_evidence', scope: 'book', mutation: 'read' }, { query: '青石桥' });
    assert.equal(normalized.branchId, branch.id, `${phaseLabel}: executor normalizeContext must keep branchId`);
    assert.equal(normalized.sceneId, scene1.id, `${phaseLabel}: executor normalizeContext must keep sceneId`);
    assert.equal(normalized.storyTimeOrder, 10, `${phaseLabel}: executor normalizeContext must keep storyTimeOrder`);
    assert.equal(normalized.narrativeScope?.branchId, branch.id);

    // Execute real search_evidence via buildTools (tests agent/tools.js + ai-sdk adapter + executor.js + registry.js)
    const sdkTools = await buildTools(toolCtx);
    const bridgeSearch = await sdkTools.search_evidence.execute({ query: '青石桥' }, { toolCallId: `tc_${phaseLabel}` });
    assert.equal(bridgeSearch.ok, true, `${phaseLabel}: search_evidence must succeed`);
    const hitTitles = (bridgeSearch.data.hits || []).map(h => `${h.title} ${h.quote || ''}`).join('\n');
    assert.ok(hitTitles.includes('青石桥已毁'), `${phaseLabel}: tool must return branch destroyed-bridge event`);
    assert.ok(!hitTitles.includes('青石桥完好无损'), `${phaseLabel}: tool must NOT return replaced canonical intact-bridge event`);
    assert.ok(!hitTitles.includes('暗礁炸药引爆'), `${phaseLabel}: tool must NOT leak later Scene 2 cause`);

    // Directly query Scene 2's later branch event via get_story_event -> MUST be blocked (404 EVENT_NOT_FOUND)
    await assert.rejects(
      () => executeTool(toolCtx, 'get_story_event', { event_id: branchLaterCause.id }),
      err => err && err.code === 'EVENT_NOT_FOUND',
      `${phaseLabel}: Scene 2 future event must be blocked at Scene 1 storyTimeOrder=10`
    );

    // Query character timeline -> must contain branch destroyed bridge, NOT canon intact bridge, NOT Scene 2 cause
    const tl = await executeTool(toolCtx, 'get_character_timeline', { character_id: alice.id });
    const tlIds = (tl.items || []).map(e => Number(e.id));
    assert.ok(tlIds.includes(Number(branchBridgeDestroyed.id)), `${phaseLabel}: timeline must include branch destroyed bridge`);
    assert.ok(!tlIds.includes(Number(canonBridgeIntact.id)), `${phaseLabel}: timeline must exclude replaced canon bridge`);
    assert.ok(!tlIds.includes(Number(branchLaterCause.id)), `${phaseLabel}: timeline must exclude Scene 2 future cause`);

    // During GM resolution, also test sandbox write isolation (propose_story_event -> scratchpad only)
    if (phaseLabel.startsWith('gm_resolution')) {
      const writeOut = await executeTool(toolCtx, 'propose_story_event', {
        title: `分支沙盒记录-${phaseLabel}`,
        summary: '记录断桥勘察发现',
        chapter_id: chapterId,
        changes: [],
      });
      assert.equal(writeOut.status, 'scratchpad_recorded');
      assert.equal(writeOut.entry.branchId, branch.id);
      assert.equal(writeOut.entry.sceneId, scene1.id);
      assert.equal(writeOut.entry.storyTimeOrder, 10);
    }

    observedCalls.push(phaseLabel);
  }

  // Start simulation passing ONLY branchId + sceneId (omitting chapterId and storyTimeOrder to verify derivation!)
  const pausedSim = await sim.runSimulation({
    bookId,
    characterIds: [alice.id, bob.id],
    premise: '巡查青石桥现状',
    turns: 2,
    branchId: branch.id,
    sceneId: scene1.id,
    includeCritic: true,
    maxTurnRetries: 1,
    headlessRunner: async (_messages, opts, turnContext) => {
      if (opts.role === 'game_master' && opts.targetCharacterId) {
        const phase = `gm_observation:t${opts.turn}:c${opts.targetCharacterId}`;
        await verifyScopedToolsInCall(phase, opts, turnContext);
        return { finalContent: '河面雾气弥漫，断桥残垣隐约可见。', modelName: 'gm-mock' };
      }
      if (opts.role === 'character') {
        const phase = `character_action:t${opts.turn}:c${opts.viewerCharacterId}`;
        await verifyScopedToolsInCall(phase, opts, turnContext);
        return {
          finalContent: JSON.stringify({
            inner_monologue: '桥竟然断了。',
            public_action: '我走近河岸查看断桥。',
          }),
          modelName: 'actor-mock',
        };
      }
      if (opts.role === 'game_master') {
        const phase = `gm_resolution:t${opts.turn}`;
        await verifyScopedToolsInCall(phase, opts, turnContext);
        const gmHeader = JSON.stringify({
          beat_status: 'in_progress',
          reason: '已确认断桥现状',
          action_outcomes: [
            { character_id: alice.id, status: 'succeeded' },
            { character_id: bob.id, status: 'succeeded' },
          ],
        });
        return { finalContent: `${gmHeader}\n两人确认青石桥已断。`, modelName: 'gm-mock' };
      }
      // Critic: first call on Turn 1 triggers retry_turn; second call on Turn 1 triggers pause_for_author
      const phase = `critic:t${opts.turn}:n${turn1CriticCount + 1}`;
      await verifyScopedToolsInCall(phase, opts, turnContext);
      turn1CriticCount += 1;
      if (turn1CriticCount === 1) {
        return { finalContent: '{"action":"retry_turn","reason":"补充细节","directive":"再仔细核查断桥现状"}', modelName: 'critic-mock' };
      }
      return { finalContent: '{"action":"pause_for_author","reason":"暂停等待作者确认","directive":""}', modelName: 'critic-mock' };
    },
  });

  assert.equal(pausedSim.status, 'paused');
  assert.equal(pausedSim.branchId, branch.id);
  assert.equal(pausedSim.sceneId, scene1.id);
  assert.equal(pausedSim.chapterId, chapterId);
  assert.equal(pausedSim.storyTimeOrder, 10);
  // Verify Turn 1 ran twice (initial + retry_turn)
  assert.ok(observedCalls.filter(c => c.startsWith('gm_resolution:t1')).length === 2, 'Turn 1 must have executed initial + retry');

  // Evict session to simulate full restart, then hydrate & resume for Turn 2!
  sim.clearSessions();
  assert.equal(sim.hasInMemorySession(pausedSim.id), false);
  const hydrated = sim.getSimulation(pausedSim.id);
  assert.equal(hydrated.branchId, branch.id, 'Hydrated session must preserve branchId');
  assert.equal(hydrated.sceneId, scene1.id, 'Hydrated session must preserve sceneId');
  assert.equal(hydrated.chapterId, chapterId, 'Hydrated session must preserve chapterId');
  assert.equal(hydrated.storyTimeOrder, 10, 'Hydrated session must preserve storyTimeOrder');

  const { promise: resumePromise } = sim.resumeSimulation(pausedSim.id, {
    headlessRunner: async (_messages, opts, turnContext) => {
      if (opts.role === 'game_master' && opts.targetCharacterId) {
        await verifyScopedToolsInCall(`resume_gm_observation:t${opts.turn}:c${opts.targetCharacterId}`, opts, turnContext);
        return { finalContent: '河岸风声更紧，断桥仍无法通行。', modelName: 'gm-mock' };
      }
      if (opts.role === 'character') {
        await verifyScopedToolsInCall(`resume_character_action:t${opts.turn}:c${opts.viewerCharacterId}`, opts, turnContext);
        return {
          finalContent: JSON.stringify({
            inner_monologue: '需另寻渡口。',
            public_action: '我提议沿河寻找上游渡船。',
          }),
          modelName: 'actor-mock',
        };
      }
      if (opts.role === 'game_master') {
        await verifyScopedToolsInCall(`resume_gm_resolution:t${opts.turn}`, opts, turnContext);
        const gmHeader = JSON.stringify({
          beat_status: 'in_progress',
          reason: '改道寻找上游渡口',
          action_outcomes: [
            { character_id: alice.id, status: 'succeeded' },
            { character_id: bob.id, status: 'succeeded' },
          ],
        });
        return { finalContent: `${gmHeader}\n两人决定改道上游渡口。`, modelName: 'gm-mock' };
      }
      await verifyScopedToolsInCall(`resume_critic:t${opts.turn}`, opts, turnContext);
      return { finalContent: '{"action":"approve","reason":"通过","directive":""}', modelName: 'critic-mock' };
    },
  });
  const resumedSim = await resumePromise;
  assert.equal(resumedSim.status, 'finished');
  assert.equal(resumedSim.currentTurn, 2);
  assert.ok(observedCalls.some(c => c.startsWith('resume_gm_observation:t2')), 'Resume must cover GM observation');
  assert.ok(observedCalls.some(c => c.startsWith('resume_character_action:t2')), 'Resume must cover character action');
  assert.ok(observedCalls.some(c => c.startsWith('resume_gm_resolution:t2')), 'Resume must cover GM resolution');
  assert.ok(observedCalls.some(c => c.startsWith('resume_critic:t2')), 'Resume must cover critic');

  // Switch back to CANONICAL timeline (no branchId) -> bridge must still be INTACT and branch/sandbox writes isolated!
  const canonScope = narrativeScope(bookId, chapterId, null, { sceneId: scene1.id });
  const canonCtx = {
    bookId,
    chapterId,
    sceneId: scene1.id,
    storyTimeOrder: 10,
    narrativeScope: canonScope,
    profile: 'agent',
    sessionId: 'canon:verify',
  };
  const canonSearch = await executeTool(canonCtx, 'search_evidence', { query: '青石桥' });
  const canonHitText = (canonSearch.hits || []).map(h => `${h.title} ${h.quote || ''}`).join('\n');
  assert.ok(canonHitText.includes('青石桥完好无损'), 'Canonical timeline must still read intact bridge');
  assert.ok(!canonHitText.includes('青石桥已毁'), 'Canonical timeline must NOT see branch destroyed bridge');
  assert.ok(!canonHitText.includes('暗礁炸药引爆'), 'Canonical timeline must NOT see branch later cause');

  const canonTl = await executeTool(canonCtx, 'get_character_timeline', { character_id: alice.id });
  const canonTlIds = (canonTl.items || []).map(e => Number(e.id));
  assert.ok(canonTlIds.includes(Number(canonBridgeIntact.id)), 'Canonical timeline must contain intact bridge event');
  assert.ok(!canonTlIds.includes(Number(branchBridgeDestroyed.id)), 'Canonical timeline must NOT contain branch events');

  // Confirm sandbox writes never polluted canonical event_proposals
  const proposalCount = db.get('SELECT COUNT(*) AS n FROM event_proposals WHERE book_id = ?', [bookId]).n;
  assert.equal(proposalCount, 0, 'Sandboxed branch simulation writes must remain isolated from canonical proposals');

  // Verify executor.js invalidates stale omniscient narrativeScope when caller overrides to POV mode
  const omniscientBranchScope = narrativeScope(bookId, chapterId, null, { branchId: branch.id, sceneId: scene1.id });
  const overriddenNorm = normalizeContext(
    {
      bookId,
      chapterId,
      branchId: branch.id,
      sceneId: scene1.id,
      storyTimeOrder: 10,
      narrativeScope: omniscientBranchScope,
      viewerCharacterId: bob.id,
      epistemicMode: 'pov',
      profile: 'character',
    },
    { name: 'search_evidence', scope: 'book', mutation: 'read' },
    { query: '青石桥' }
  );
  assert.equal(overriddenNorm.narrativeScope, null, 'Conflicting omniscient narrativeScope must be invalidated when POV override is supplied');
  assert.equal(overriddenNorm.branchId, branch.id);
  assert.equal(overriddenNorm.sceneId, scene1.id);
  assert.equal(overriddenNorm.storyTimeOrder, 10);
  assert.equal(overriddenNorm.viewerCharacterId, bob.id);
  assert.equal(overriddenNorm.epistemicMode, 'pov');
});
