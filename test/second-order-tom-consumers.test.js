// Backend runtime consumer tests for Second-Order Theory of Mind (Wave 2A).
// Covers all 7 consumers:
// 1. narrativeScope + historicalStateText
// 2. context/providers/hub.js (POV 2nd-order + omniscient dramatic irony within 2400-char budget)
// 3. advisor/characterAdvisor.js (2nd-order belief:<id> anchors, citations, disclosureGate forwarding)
// 4. simulation/orchestrator.js + simulation/scratchpad.js (GM cues, character isolation, propose_belief_update -> Zero-Auto-Canon)
// 5. domain/consistencyInvariants.js (Tier 1 epistemic_leak + proposal belief_update invariants)
// 6. domain/consistencyVerifier.js (ledger belief/witness loading + Tier 2 epistemic findings)
// 7. tools/registry.js + executor.js + profiles (get_character_beliefs POV redaction, get_epistemic_matrix, propose_belief_update)

const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { installFetchStub, sseStub } = require('./helpers/llm-stub');

const characters = require('../server/domain/characters');
const epistemic = require('../server/domain/epistemic');
const proposals = require('../server/domain/proposals');
const { narrativeScope, historicalStateText } = require('../server/domain/narrativeScope');
const hubProvider = require('../server/context/providers/hub');
const characterAdvisor = require('../server/advisor/characterAdvisor');
const { runSimulation, GM_SYSTEM_PROMPT, clearSessions } = require('../server/simulation/orchestrator');
const { createScratchpad } = require('../server/simulation/scratchpad');
const { checkChapterInvariants, checkProposalInvariants } = require('../server/domain/consistencyInvariants');
const { collectCanonicalLedgerEntries, runTier2Verification } = require('../server/domain/consistencyVerifier');
const anchors = require('../server/evidence/anchors');
const { executeTool } = require('../server/tools/executor');
const { profiles } = require('../server/tools/registry');

function sseText(text, usage = { prompt_tokens: 12, completion_tokens: 8 }) {
  return sseStub([
    { choices: [{ delta: { role: 'assistant', content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage },
  ]);
}

function seedEpistemicFixture() {
  const { seedBook } = require('../server/migrations/001-character-hub');
  const bookId = Number(db.run("INSERT INTO books (title) VALUES ('二阶认知测试书')").lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const volId = Number(
    db.run("INSERT INTO volumes (book_id, title, sort_order) VALUES (?, '第一卷', 1)", [bookId]).lastInsertRowid
  );
  const ch1 = Number(
    db.run(
      "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '第一章 暗室', '雨夜回廊灯影摇曳，林雾与沈墨在茶室对坐。', 1, 1)",
      [bookId, volId]
    ).lastInsertRowid
  );
  const ch2 = Number(
    db.run(
      "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '第二章 密钥', '林雾推门而入，低声提起地下金库暗门密码。', 2, 0)",
      [bookId, volId]
    ).lastInsertRowid
  );

  const alice = characters.createCharacter(bookId, {
    name: '林雾',
    role: '侦探',
    intro: '细致冷静的私家侦探',
    personality: '审慎、善察微末',
  }).character;
  const bob = characters.createCharacter(bookId, {
    name: '沈墨',
    role: '管家',
    intro: '古宅的老管家',
    personality: '克制、守口如瓶',
  }).character;

  // Alice's 1st-order unknown secret (canon hidden from Alice)
  const secretBelief = epistemic.upsertBelief(bookId, {
    character_id: alice.id,
    subject_kind: 'fact',
    fact_key: 'vault_trap_code',
    status: 'unknown',
    belief_claim: '林雾并不知道地下金库暗门密码',
    secret_keywords: ['金库暗门密码', '银狐密匙'],
    effective_chapter_id: ch1,
    story_time_order: 1,
  });

  // Alice's 1st-order known belief
  const aliceKnown = epistemic.upsertBelief(bookId, {
    character_id: alice.id,
    subject_kind: 'fact',
    fact_key: 'poison_vial',
    status: 'known',
    belief_claim: '林雾知道茶杯边曾留下毒药瓶',
    effective_chapter_id: ch1,
    story_time_order: 1,
  });

  // Bob's private 1st-order known belief (Alice does NOT know Bob knows this!)
  const bobPrivateKnown = epistemic.upsertBelief(bookId, {
    character_id: bob.id,
    subject_kind: 'fact',
    fact_key: 'poison_vial',
    status: 'known',
    belief_claim: '沈墨私下早已得知毒药瓶的去向并藏匿了账册残页',
    secret_keywords: ['账册残页'],
    effective_chapter_id: ch1,
    story_time_order: 1,
  });

  // Alice's 2nd-order belief about Bob (FALSE attribution: Alice thinks Bob does NOT know poison_vial)
  const alice2ndRes = epistemic.upsertSecondOrderBelief(bookId, {
    character_id: alice.id,
    about_character_id: bob.id,
    subject_kind: 'fact',
    fact_key: 'poison_vial',
    attributed_status: 'unknown',
    status: 'false_belief',
    belief_claim: '林雾以为沈墨完全不知晓毒药瓶一事',
    effective_chapter_id: ch1,
    story_time_order: 1,
  });
  const alice2ndAboutBob = alice2ndRes.belief || alice2ndRes;

  return {
    bookId,
    volId,
    ch1,
    ch2,
    alice,
    bob,
    secretBelief,
    aliceKnown,
    bobPrivateKnown,
    alice2ndAboutBob,
  };
}

test('Consumer 1: narrativeScope attaches viewer secondOrderBeliefs and historicalStateText formats them without leaking private beliefs', async t => {
  const loc = createTempLocation('wn-tom-c1-');
  await db.init({ filePath: loc.filePath });
  t.after(() => cleanup(loc));

  const { bookId, ch1, alice, bob, alice2ndAboutBob } = seedEpistemicFixture();

  const scope = narrativeScope(bookId, ch1, null, {
    viewerCharacterId: alice.id,
    epistemicMode: 'pov',
  });

  assert.equal(scope.epistemicMode, 'pov');
  assert.equal(scope.viewerCharacterId, alice.id);
  assert.ok(Array.isArray(scope.secondOrderBeliefs), 'narrativeScope must expose secondOrderBeliefs array');
  assert.equal(scope.secondOrderBeliefs.length, 1);
  assert.equal(scope.secondOrderBeliefs[0].id, alice2ndAboutBob.id);
  assert.equal(scope.secondOrderBeliefs[0].about_character_id, bob.id);
  assert.equal(scope.secondOrderBeliefs[0].attributed_status, 'unknown');

  const histText = historicalStateText(bookId, scope);
  assert.match(histText, /林雾认为沈墨不知情/);
  assert.match(histText, /林雾以为沈墨完全不知晓毒药瓶一事/);
  // Must NOT leak Bob's private 1st-order belief or Alice's hidden secret keywords
  assert.ok(!histText.includes('藏匿了账册残页'), 'must not leak target character private 1st-order belief');
  assert.ok(!histText.includes('金库暗门密码'), 'must not leak hidden canon secret keyword');
});

test('Consumer 2: hub.js renders viewer 2nd-order beliefs in POV mode and dramatic irony in omniscient mode within 2400-char budget', async t => {
  const loc = createTempLocation('wn-tom-c2-');
  await db.init({ filePath: loc.filePath });
  t.after(() => cleanup(loc));

  const { bookId, ch2, alice } = seedEpistemicFixture();

  // POV mode (non-historical chapter so hub runs its live snapshot path)
  const povScope = narrativeScope(bookId, ch2, null, {
    viewerCharacterId: alice.id,
    epistemicMode: 'pov',
  });
  const povText = hubProvider.build({
    book: { id: bookId },
    db,
    query: '沈墨',
    chapterId: ch2,
    narrativeScope: povScope,
  });

  assert.ok(povText.length <= hubProvider.budget, `POV hub output must fit within ${hubProvider.budget} chars`);
  assert.match(povText, /视角认知/);
  assert.match(povText, /林雾认为沈墨不知情/);
  assert.match(povText, /林雾以为沈墨完全不知晓毒药瓶一事/);
  assert.ok(!povText.includes('藏匿了账册残页'), 'POV hub must not leak target private 1st-order belief');
  assert.ok(!povText.includes('金库暗门密码'), 'POV hub must not leak viewer unknown secret keyword');

  // Omniscient mode: summarizes dramatic irony / epistemic gaps within budget
  const omniScope = narrativeScope(bookId, ch2, null, { epistemicMode: 'omniscient' });
  const omniText = hubProvider.build({
    book: { id: bookId },
    db,
    query: '毒药瓶',
    chapterId: ch2,
    narrativeScope: omniScope,
  });

  assert.ok(omniText.length <= hubProvider.budget, `Omniscient hub output must fit within ${hubProvider.budget} chars`);
  assert.match(omniText, /认知偏差/);
  assert.match(omniText, /实际为已知晓/);
  assert.match(omniText, /林雾/);
  assert.match(omniText, /沈墨/);
});

test('Consumer 3: characterAdvisor injects 2nd-order belief:<id> anchors, accepts citations, and forwards listener/temporal scope to disclosureGate', async t => {
  const loc = createTempLocation('wn-tom-c3-');
  await db.init({ filePath: loc.filePath });
  t.after(() => cleanup(loc));

  const { bookId, ch1, alice, bob, alice2ndAboutBob } = seedEpistemicFixture();
  const secondOrderAnchor = anchors.belief(alice2ndAboutBob.id);

  // buildContext in POV mode includes 2nd-order belief anchor
  const ctx = await characterAdvisor.buildContext(bookId, alice.id, {
    epistemicMode: 'pov',
    viewerCharacterId: alice.id,
    chapterId: ch1,
    question: '沈墨现在知道毒药瓶吗？',
  });
  assert.equal(ctx.epistemicMode, 'pov');
  assert.equal(ctx.secondOrderBeliefs.length, 1);
  assert.ok(ctx.anchorList.includes(secondOrderAnchor), 'anchorList must contain 2nd-order belief:<id> anchor');
  const hit = ctx.evidence.find((e) => e.anchor === secondOrderAnchor);
  assert.ok(hit, 'evidence must include 2nd-order belief hit');
  assert.match(hit.title, /二阶视角认知/);
  assert.ok(
    !JSON.stringify(ctx.evidence).includes('藏匿了账册残页'),
    'POV advisor context must not leak target private 1st-order belief'
  );

  // parseOutput accepts citations to 2nd-order belief:<id>
  const parsed = characterAdvisor.parseOutput(
    JSON.stringify({
      suggestions: [
        {
          type: 'A',
          title: '试探沈墨',
          conclusion: '林雾以为沈墨还不知道毒药瓶，决定借倒茶试探他。',
          inference: '基于她认为沈墨不知情的前提，先试探反应。',
          anchors: [secondOrderAnchor],
        },
      ],
    }),
    ctx
  );
  assert.equal(parsed.length, 1);
  assert.deepEqual(parsed[0].anchors, [secondOrderAnchor]);

  // sandbox forwards listener_character_ids and temporal scope to disclosureGate and blocks leak of unknown secret
  let capturedPrompt = '';
  const mockClient = {
    model: 'mock-advisor',
    async call(messages) {
      capturedPrompt = JSON.stringify(messages);
      return JSON.stringify({
        suggestions: [
          {
            type: 'B',
            title: '泄露秘密台词',
            conclusion: '她直接说出了金库暗门密码。',
            inference: '“沈墨，我已经知道金库暗门密码了！”',
            anchors: [secondOrderAnchor],
          },
        ],
      });
    },
  };

  await assert.rejects(
    () => characterAdvisor.sandbox(
      bookId,
      alice.id,
      {
        epistemicMode: 'pov',
        viewerCharacterId: alice.id,
        chapterId: ch1,
        listener_character_ids: [bob.id],
        question: '面对沈墨时林雾会说什么？',
        types: ['B'],
      },
      mockClient
    ),
    (err) => err && err.code === 'DISCLOSURE_GATE_BLOCKED' && Array.isArray(err.details?.leakedFactIds) && err.details.leakedFactIds.length >= 1
  );

  assert.match(capturedPrompt, /secondOrderBeliefs/);
  assert.match(capturedPrompt, new RegExp(secondOrderAnchor));
});

test('Consumer 4: orchestrator feeds 2nd-order cues only to GM (never characters) and scratchpad promotes propose_belief_update without mutating canon', async t => {
  const loc = createTempLocation('wn-tom-c4-');
  await db.init({ filePath: loc.filePath });
  t.after(() => {
    clearSessions();
    cleanup(loc);
  });

  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', 'https://api.example.com/v1')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', 'sk-test-tom')");
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', 'mock-sim-model')");

  const { bookId, ch1, alice, bob } = seedEpistemicFixture();

  // GM system prompt explicitly documents 2nd-order ToM and propose_belief_update
  assert.match(GM_SYSTEM_PROMPT, /二阶心智/);
  assert.match(GM_SYSTEM_PROMPT, /propose_belief_update/);

  // Capture all prompts sent during a 1-turn simulation
  const stub = installFetchStub();
  t.after(() => stub.restore());
  stub.responders.push(() => sseText('茶室雾气氤氲，林雾观察着桌上的茶盏。'));
  stub.responders.push(() => sseText('茶室安静无声，沈墨端坐桌旁。'));
  stub.responders.push(() => sseText(JSON.stringify({ inner_monologue: '先试探沈墨。', public_action: '林雾谨慎观察四周，轻声发问。' })));
  stub.responders.push(() => sseText(JSON.stringify({ inner_monologue: '保持镇定。', public_action: '沈墨抬眸回应，神色如常。' })));
  stub.responders.push(() => sseText(`${JSON.stringify({
    action_outcomes: [
      { character_id: alice.id, status: 'succeeded' },
      { character_id: bob.id, status: 'succeeded' },
    ],
  })}\n测试回应：角色谨慎观察四周。`));

  const simResult = await runSimulation({
    bookId,
    chapterId: ch1,
    characterIds: [alice.id, bob.id],
    premise: '茶室试探：林雾怀疑沈墨隐瞒了线索。',
    turns: 1,
    includeCritic: false,
  });

  assert.equal(simResult.status, 'finished', `simulation failed: ${simResult.reason} / ${simResult.error}`);
  const capturedCalls = stub.calls.map((c) => c.body);
  // 1 turn with 2 characters: 2 GM observations + 2 character actions + 1 GM resolution = 5 calls
  assert.ok(capturedCalls.length >= 5, `expected at least 5 LLM calls, got ${capturedCalls.length}`);

  const gmObsCalls = capturedCalls.filter((c) => {
    const sys = c.messages?.[0]?.content || '';
    const usr = c.messages?.[1]?.content || '';
    return sys.includes('Game Master') && usr.includes('【目标视角角色】');
  });
  const gmResolveCalls = capturedCalls.filter((c) => {
    const sys = c.messages?.[0]?.content || '';
    const usr = c.messages?.[1]?.content || '';
    return sys.includes('Game Master') && !usr.includes('【目标视角角色】');
  });
  const charCalls = capturedCalls.filter((c) => {
    const sys = c.messages?.[0]?.content || '';
    return !sys.includes('Game Master');
  });

  assert.equal(gmObsCalls.length, 2, 'must have 2 GM observation calls');
  assert.equal(gmResolveCalls.length, 1, 'must have 1 GM resolution call');
  assert.equal(charCalls.length, 2, 'must have 2 character action calls');

  // GM prompts receive 2nd-order ToM & dramatic irony cues
  assert.match(gmObsCalls[0].messages[1].content, /二阶认知态势（仅主持人可见）/);
  assert.match(gmObsCalls[0].messages[1].content, /戏剧反讽与信息差提示（仅主持人可见/);
  assert.match(gmObsCalls[0].messages[1].content, /不得向其泄露其他角色的私密认知/);
  assert.match(gmResolveCalls[0].messages[1].content, /二阶认知态势（仅主持人可见）/);
  assert.match(gmResolveCalls[0].messages[1].content, /propose_belief_update/);

  // Character agent prompts MUST NOT receive GM dramatic irony cues or peer private beliefs
  for (const call of charCalls) {
    const fullText = JSON.stringify(call.messages || []);
    assert.ok(!fullText.includes('二阶认知态势（仅主持人可见）'), 'character prompt must never receive GM epistemic cues');
    assert.ok(!fullText.includes('戏剧反讽与信息差提示'), 'character prompt must never receive GM dramatic irony block');
  }

  // Scratchpad: recordMutation('propose_belief_update') -> promoteToEventProposals -> Zero-Auto-Canon
  const beliefsBefore = db.get('SELECT COUNT(*) AS cnt FROM character_beliefs WHERE book_id = ?', [bookId]).cnt;
  const scratchpad = createScratchpad({ simId: 'sim-tom-test', bookId });
  scratchpad.recordMutation({
    tool: 'propose_belief_update',
    turn: 1,
    actor: 'game_master',
    args: {
      title: '林雾察觉沈墨知情',
      summary: '沈墨眼神一凛，林雾改判沈墨其实知晓毒药瓶一事。',
      chapter_id: ch1,
      witnesses: [{ character_id: alice.id, mode: 'direct' }],
      belief_updates: [
        {
          character_id: alice.id,
          about_character_id: bob.id,
          belief_order: 2,
          fact_key: 'poison_vial',
          attributed_status: 'known',
          status: 'known',
          belief_claim: '林雾意识到沈墨早就知道毒药瓶一事',
        },
      ],
    },
  });

  // Still Zero-Auto-Canon before promotion
  assert.equal(
    db.get('SELECT COUNT(*) AS cnt FROM character_beliefs WHERE book_id = ?', [bookId]).cnt,
    beliefsBefore,
    'scratchpad staging must not mutate character_beliefs'
  );

  const promoted = scratchpad.promoteToEventProposals({ bookId, sessionId: 'sim:tom-test' });
  assert.equal(promoted.promoted.length, 1);
  assert.equal(promoted.errors.length, 0);

  // Still Zero-Auto-Canon after promotion (pending event_proposal only)
  assert.equal(
    db.get('SELECT COUNT(*) AS cnt FROM character_beliefs WHERE book_id = ?', [bookId]).cnt,
    beliefsBefore,
    'promoteToEventProposals must stage pending proposal without mutating character_beliefs'
  );

  const stagedProposal = proposals.getProposal(bookId, promoted.promoted[0].proposalId);
  assert.equal(stagedProposal.status, 'pending');
  assert.ok(
    stagedProposal.changes.some((c) => c.change_kind === 'belief_update'),
    'promoted proposal must contain belief_update change'
  );
  const stagedWitnesses = stagedProposal.witnesses || stagedProposal.payload?.witnesses || [];
  assert.ok(
    Array.isArray(stagedWitnesses) && stagedWitnesses.length === 1,
    'promoted proposal must preserve witnesses'
  );
});

test('Consumer 5: consistencyInvariants catches Tier 1 POV epistemic_leak and proposal belief_update invariants deterministically', async t => {
  const loc = createTempLocation('wn-tom-c5-');
  await db.init({ filePath: loc.filePath });
  t.after(() => cleanup(loc));

  const { bookId, ch2, alice, bob } = seedEpistemicFixture();

  // Assign Alice as POV of chapter 2 via a scene so checkChapterInvariants auto-resolves POV
  db.run(
    "INSERT INTO scenes (book_id, chapter_id, title, scene_order, pov_character_id, created_at, updated_at) VALUES (?, ?, '审问场', 1, ?, datetime('now'), datetime('now'))",
    [bookId, ch2, alice.id]
  );

  const ch2Row = db.get('SELECT content FROM chapters WHERE id = ?', [ch2]);

  // Tier 1 chapter check: default mode -> non-blocking epistemic_leak warning
  const softCheck = checkChapterInvariants(bookId, { chapterId: ch2, content: ch2Row.content });
  const leakFinding = softCheck.findings.find((f) => f.rule === 'epistemic_leak');
  assert.ok(leakFinding, 'Tier 1 must detect unwitnessed secret keyword leak in POV chapter');
  assert.equal(leakFinding.blocking, false, 'epistemic_leak must be non-blocking by default');
  assert.equal(leakFinding.severity, 'medium');

  // Strict epistemic mode -> blocking
  const strictCheck = checkChapterInvariants(bookId, { chapterId: ch2, content: ch2Row.content, strictEpistemic: true });
  const strictLeak = strictCheck.findings.find((f) => f.rule === 'epistemic_leak');
  assert.ok(strictLeak);
  assert.equal(strictLeak.blocking, true, 'epistemic_leak must be blocking when strictEpistemic is true');
  assert.equal(strictLeak.severity, 'high');

  // Proposal invariants: invalid 2nd-order belief (missing about_character_id)
  const invalidRes = checkProposalInvariants(bookId, {
    chapter_id: ch2,
    changes: [
      {
        change_kind: 'belief_update',
        new_value: {
          character_id: alice.id,
          belief_order: 2,
          fact_key: 'poison_vial',
          attributed_status: 'known',
        },
      },
    ],
  });
  assert.ok(
    invalidRes.findings.some((f) => f.rule === 'epistemic_belief_invalid' && f.blocking),
    'must flag blocking epistemic_belief_invalid when 2nd-order belief lacks about_character_id'
  );

  // Proposal invariants: simultaneous conflicting statuses for same composite key
  const conflictRes = checkProposalInvariants(bookId, {
    chapter_id: ch2,
    changes: [
      {
        change_kind: 'belief_update',
        new_value: {
          character_id: alice.id,
          about_character_id: bob.id,
          belief_order: 2,
          fact_key: 'poison_vial',
          attributed_status: 'known',
        },
      },
      {
        change_kind: 'belief_update',
        new_value: {
          character_id: alice.id,
          about_character_id: bob.id,
          belief_order: 2,
          fact_key: 'poison_vial',
          attributed_status: 'unknown',
        },
      },
    ],
  });
  assert.ok(
    conflictRes.findings.some((f) => f.rule === 'epistemic_belief_conflict' && f.blocking),
    'must flag blocking epistemic_belief_conflict for contradictory statuses in same proposal'
  );

  // Proposal invariants: unreasoned known -> unknown regression (alice knows poison_vial at ch1)
  const regressionRes = checkProposalInvariants(bookId, {
    chapter_id: ch2,
    changes: [
      {
        change_kind: 'belief_update',
        new_value: {
          character_id: alice.id,
          belief_order: 1,
          fact_key: 'poison_vial',
          status: 'unknown',
        },
      },
    ],
  });
  const regFinding = regressionRes.findings.find((f) => f.rule === 'epistemic_belief_regression');
  assert.ok(regFinding, 'must flag epistemic_belief_regression when known regresses to unknown without explanation');
  assert.equal(regFinding.blocking, false, 'epistemic_belief_regression is non-blocking by default');
});

test('Consumer 6: consistencyVerifier loads beliefs/witnesses into ledger evidence and emits anchored epistemic findings', async t => {
  const loc = createTempLocation('wn-tom-c6-');
  await db.init({ filePath: loc.filePath });
  t.after(() => cleanup(loc));

  const { bookId, ch1, ch2, alice, alice2ndAboutBob } = seedEpistemicFixture();

  // Add a story event + witness so event_witnesses loading is also verified
  const evId = Number(
    db.run(
      "INSERT INTO story_events (book_id, title, summary, chapter_id, origin, created_at) VALUES (?, '茶室对峙', '林雾与沈墨在茶室交换试探。', ?, 'manual', datetime('now'))",
      [bookId, ch1]
    ).lastInsertRowid
  );
  db.run(
    "INSERT INTO event_witnesses (book_id, event_id, character_id, witness_role, created_at, updated_at) VALUES (?, ?, ?, 'direct', datetime('now'), datetime('now'))",
    [bookId, evId, alice.id]
  );

  const ledgerEntries = collectCanonicalLedgerEntries(bookId, { chapterId: ch2 });
  const secondOrderAnchor = anchors.belief(alice2ndAboutBob.id);
  const witnessEventAnchor = anchors.event(evId);

  assert.ok(
    ledgerEntries.some((e) => e.anchor === secondOrderAnchor && e.title.includes('二阶认知')),
    'collectCanonicalLedgerEntries must include 2nd-order belief:<id> entry'
  );
  assert.ok(
    ledgerEntries.some((e) => e.anchor === witnessEventAnchor && e.title.includes('事件见证')),
    'collectCanonicalLedgerEntries must include event_witnesses entry anchored to event:<id>'
  );

  // Run Tier 2 verification with a mock llmCall that emits an epistemic contradiction anchored to belief:<id>
  let callIdx = 0;
  const mockLlmCall = async (messages) => {
    callIdx += 1;
    const text = JSON.stringify(messages);
    if (callIdx === 1) {
      assert.match(text, /epistemic/, 'decomposeAtomicClaims prompt must include epistemic category');
      return JSON.stringify({
        claims: [
          {
            id: 'C1',
            category: 'epistemic',
            claim: '林雾断言沈墨已经掌握了毒药瓶的去向',
            quote: '林雾推门而入，低声提起地下金库暗门密码。',
            entities: ['林雾', '沈墨'],
          },
        ],
      });
    }
    assert.match(text, new RegExp(secondOrderAnchor), 'Tier 2 verifier prompt must supply belief:<id> ledger entry');
    return JSON.stringify({
      findings: [
        {
          claim_id: 'C1',
          category: 'epistemic',
          severity: 'high',
          message: '正典台账记录林雾以为沈墨不知晓毒药瓶，与本章断言矛盾。',
          conflicting_quote: '林雾推门而入，低声提起地下金库暗门密码。',
          source_anchor: secondOrderAnchor,
          suggestion: '补充林雾得知沈墨知情的过渡桥段。',
        },
      ],
    });
  };

  const ch2Row = db.get('SELECT content FROM chapters WHERE id = ?', [ch2]);
  const tier2 = await runTier2Verification(bookId, {
    chapterId: ch2,
    content: ch2Row.content,
    llmCall: mockLlmCall,
  });
  assert.equal(tier2.findings.length, 1);
  assert.equal(tier2.findings[0].category, 'epistemic');
  assert.equal(tier2.findings[0].source_anchor, secondOrderAnchor);
  assert.equal(tier2.findings[0].blocking, true);
  const parsedAnchor = anchors.parseAnchor(tier2.findings[0].source_anchor);
  assert.equal(parsedAnchor.type, 'belief');
  assert.equal(parsedAnchor.id, alice2ndAboutBob.id);
});

test('Consumer 7: epistemic tools enforce POV redaction, profile boundaries, and confirmation-gated Zero-Auto-Canon', async t => {
  const loc = createTempLocation('wn-tom-c7-');
  await db.init({ filePath: loc.filePath });
  t.after(() => cleanup(loc));

  const { bookId, ch1, alice, bob } = seedEpistemicFixture();

  // Profile reachability checks
  assert.ok(profiles.character.has('get_character_beliefs'));
  assert.ok(!profiles.character.has('get_epistemic_matrix'));
  assert.ok(!profiles.character.has('propose_belief_update'));
  assert.ok(profiles.agent.has('get_character_beliefs'));
  assert.ok(profiles.agent.has('get_epistemic_matrix'));
  assert.ok(profiles.agent.has('propose_belief_update'));
  assert.ok(profiles['agent-discuss'].has('get_epistemic_matrix'));
  assert.ok(!profiles['agent-discuss'].has('propose_belief_update'));

  // 1) get_character_beliefs in character POV profile: own beliefs redacted of unknownBeliefs & secret_keywords
  const selfBeliefs = await executeTool(
    { profile: 'character', bookId, viewerCharacterId: alice.id, epistemicMode: 'pov' },
    'get_character_beliefs',
    { character_id: alice.id }
  );
  assert.equal(selfBeliefs.redacted, false);
  assert.equal(selfBeliefs.viewer_character_id, alice.id);
  assert.ok(selfBeliefs.first_order_beliefs.length >= 1);
  assert.ok(selfBeliefs.second_order_beliefs.length === 1);
  assert.ok(!JSON.stringify(selfBeliefs).includes('金库暗门密码'), 'must strip secret_keywords and unknownBeliefs');

  // 2) get_character_beliefs cross-character query in character POV profile: redacted=true, only viewer's 2nd-order attributions
  const crossBeliefs = await executeTool(
    { profile: 'character', bookId, viewerCharacterId: alice.id, epistemicMode: 'pov' },
    'get_character_beliefs',
    { character_id: bob.id }
  );
  assert.equal(crossBeliefs.redacted, true);
  assert.equal(crossBeliefs.first_order_beliefs.length, 0, 'cross-character POV query must not return target 1st-order beliefs');
  assert.equal(crossBeliefs.second_order_beliefs.length, 1);
  assert.equal(crossBeliefs.second_order_beliefs[0].about_character_id, bob.id);
  assert.ok(!JSON.stringify(crossBeliefs).includes('藏匿了账册残页'), 'must never leak target private 1st-order belief');

  // 3) get_epistemic_matrix: works in agent, forbidden in character
  const matrixRes = await executeTool(
    { profile: 'agent', bookId },
    'get_epistemic_matrix',
    { include_second_order: true, include_gaps: true }
  );
  assert.ok(Array.isArray(matrixRes.characters) && matrixRes.characters.length >= 2);
  assert.ok(Array.isArray(matrixRes.second_order_beliefs) && matrixRes.second_order_beliefs.length >= 1);
  const ironyItems = Array.isArray(matrixRes.dramatic_irony)
    ? matrixRes.dramatic_irony
    : (matrixRes.dramatic_irony?.items || matrixRes.epistemic_gaps?.items || []);
  assert.ok(ironyItems.length >= 1, 'get_epistemic_matrix with include_gaps must return dramatic irony / gap items');

  await assert.rejects(
    () => executeTool({ profile: 'character', bookId, viewerCharacterId: alice.id }, 'get_epistemic_matrix', {}),
    (err) => err && err.code === 'TOOL_FORBIDDEN'
  );

  // 4) propose_belief_update: forbidden in character & agent-discuss; confirmation-gated in agent; Zero-Auto-Canon
  await assert.rejects(
    () => executeTool(
      { profile: 'character', bookId, viewerCharacterId: alice.id },
      'propose_belief_update',
      { title: '非法更新', belief_updates: [{ character_id: alice.id, fact_key: 'poison_vial', status: 'known' }] }
    ),
    (err) => err && err.code === 'TOOL_FORBIDDEN'
  );
  await assert.rejects(
    () => executeTool(
      { profile: 'agent-discuss', bookId },
      'propose_belief_update',
      { title: '讨论模式更新', belief_updates: [{ character_id: alice.id, fact_key: 'poison_vial', status: 'known' }] }
    ),
    (err) => err && err.code === 'TOOL_NOT_ALLOWED'
  );

  const beliefsBefore = db.get('SELECT COUNT(*) AS cnt FROM character_beliefs WHERE book_id = ?', [bookId]).cnt;
  const proposeArgs = {
    title: '林雾重新判断沈墨的知情状态',
    summary: '林雾怀疑沈墨早就知晓毒药瓶。',
    chapter_id: ch1,
    belief_updates: [
      {
        character_id: alice.id,
        about_character_id: bob.id,
        belief_order: 2,
        fact_key: 'poison_vial',
        attributed_status: 'suspected',
        status: 'suspected',
        belief_claim: '林雾开始怀疑沈墨知晓毒药瓶',
      },
    ],
  };

  // Without confirmation -> returns confirmation envelope
  const pendingConfirm = await executeTool(
    { profile: 'agent', bookId, sessionId: 'agent:tom-test' },
    'propose_belief_update',
    proposeArgs
  );
  assert.equal(pendingConfirm.status, 'confirmation_required');
  assert.ok(pendingConfirm.confirmation?.id);

  // With confirmation -> creates pending event_proposal, does NOT mutate character_beliefs directly
  const confirmed = await executeTool(
    { profile: 'agent', bookId, sessionId: 'agent:tom-test' },
    'propose_belief_update',
    proposeArgs,
    pendingConfirm.confirmation.id
  );
  assert.equal(confirmed.status, 'pending');
  assert.ok(confirmed.id > 0);
  assert.ok(
    Array.isArray(confirmed.changes) && confirmed.changes.some((c) => c.change_kind === 'belief_update'),
    'propose_belief_update must create pending event_proposal with belief_update change'
  );
  assert.equal(
    db.get('SELECT COUNT(*) AS cnt FROM character_beliefs WHERE book_id = ?', [bookId]).cnt,
    beliefsBefore,
    'propose_belief_update must never mutate character_beliefs directly'
  );
});
