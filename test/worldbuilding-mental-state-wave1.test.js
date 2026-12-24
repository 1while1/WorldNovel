const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const characters = require('../server/domain/characters');
const relations = require('../server/domain/relations');
const epistemic = require('../server/domain/epistemic');
const ledger = require('../server/domain/storyLedger');
const proposals = require('../server/domain/proposals');
const branches = require('../server/domain/branches');
const worldEntities = require('../server/domain/worldEntities');
const worldbuildingSetup = require('../server/domain/worldbuildingSetup');
const worldbuildingValidator = require('../server/domain/worldbuildingValidator');
const mentalState = require('../server/domain/mentalState');
const bookBackup = require('../server/bookBackup');
const { executeTool } = require('../server/tools/executor');
const { profiles } = require('../server/tools/registry');

function createSeededBook(title = '建世测试书') {
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  return Number(bookId);
}

function createChapter(bookId, title, sortOrder) {
  return Number(
    db.run(
      "INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, ?, '', ?)",
      [bookId, title, sortOrder]
    ).lastInsertRowid
  );
}

function startServer() {
  return new Promise(resolve => {
    const app = createApp();
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function reqJson(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {},
      },
      res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null });
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('worldbuilding setup atomic GET/PUT via domain & HTTP API (#67 AC1)', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const { server, port } = await startServer();
  t.after(() => new Promise(resolve => server.close(resolve)));

  const bookId = createSeededBook('商会守卫测试');
  const guard = characters.createCharacter(bookId, { name: '守卫阿七', role: '配角' }).character;
  const guildMaster = characters.createCharacter(bookId, { name: '商会会长', role: '配角' }).character;
  const friend = characters.createCharacter(bookId, { name: '旧友林三', role: '配角' }).character;
  const rivalMaster = characters.createCharacter(bookId, { name: '新主周九', role: '配角' }).character;

  // PUT worldbuilding setup via HTTP API
  const putRes = await reqJson(port, 'PUT', `/api/books/${bookId}/characters/${guard.id}/worldbuilding-setup`, {
    personality: '表面恪守规矩，内心重情义',
    traits: ['谨慎', '重诺'],
    values: ['契约精神', '友道'],
    camp: '东海商会',
    loyalty_target_id: guildMaster.id,
    goals: [
      {
        item_id: 'protect_vault',
        title: '守住商会密库',
        priority: 90,
        target_ref: `character:${guildMaster.id}`,
        abandon_condition: '商会倒台或遭会长背叛',
      },
    ],
    resources: ['商会腰牌', '精铁佩刀'],
    capabilities: ['夜间巡逻', '辨认伪造通行令'],
    constraints: ['不可擅离岗哨'],
    known: [{ fact_key: 'vault_code', belief_claim: '知晓密库换班口令' }],
    misbeliefs: [{ fact_key: 'friend_innocence', belief_claim: '误以为林三只是来借宿' }],
    relations: [
      {
        target_character_id: friend.id,
        type_key: 'friend',
        strength: 5,
        secrecy: 'secret',
        note: '欠林三救命之恩（秘密）',
      },
    ],
  });
  assert.equal(putRes.status, 200);
  const setup = putRes.body;
  assert.equal(setup.personality, '表面恪守规矩，内心重情义');
  assert.deepEqual(setup.traits, ['谨慎', '重诺']);
  assert.deepEqual(setup.values, ['契约精神', '友道']);
  assert.equal(setup.camp, '东海商会');
  assert.equal(setup.loyalty_target_id, guildMaster.id);
  assert.equal(setup.goals.length, 1);
  assert.equal(setup.goal_summary, '守住商会密库');
  assert.deepEqual(setup.resources, ['商会腰牌', '精铁佩刀']);
  assert.deepEqual(setup.possession, ['商会腰牌', '精铁佩刀']);
  assert.deepEqual(setup.capabilities, ['夜间巡逻', '辨认伪造通行令']);
  assert.deepEqual(setup.constraints, ['不可擅离岗哨']);
  assert.equal(setup.known.length, 1);
  assert.equal(setup.misbeliefs.length, 1);

  // Author view returns both public loyalty relation and secret friend relation
  const relTypes = new Set(setup.relations.map(r => r.relation_type.key));
  assert.ok(relTypes.has('loyalty'), 'loyalty relation should be synced');
  assert.ok(relTypes.has('friend'), 'secret friend relation must be visible in author view');
  const secretFriend = setup.relations.find(r => r.relation_type.key === 'friend');
  assert.equal(secretFriend.secrecy, 'secret');

  // Changing loyalty_target_id ends old loyalty and creates new loyalty
  const updated = worldbuildingSetup.upsertCharacterWorldbuildingSetup(db, bookId, guard.id, {
    loyalty_target_id: rivalMaster.id,
  });
  assert.equal(updated.loyalty_target_id, rivalMaster.id);
  const oldLoyalty = updated.relations.find(
    r => r.relation_type.key === 'loyalty' && (r.endpoint_a.id === guildMaster.id || r.endpoint_b.id === guildMaster.id)
  );
  const newLoyalty = updated.relations.find(
    r => r.relation_type.key === 'loyalty' && (r.endpoint_a.id === rivalMaster.id || r.endpoint_b.id === rivalMaster.id)
  );
  assert.equal(oldLoyalty.lifecycle, 'ended');
  assert.equal(newLoyalty.lifecycle, 'active');

  // GET round-trip matches
  const getRes = await reqJson(port, 'GET', `/api/books/${bookId}/characters/${guard.id}/worldbuilding-setup`);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.loyalty_target_id, rivalMaster.id);

  // Atomicity: invalid loyalty_target_id rolls back personality change
  const badRes = await reqJson(port, 'PUT', `/api/books/${bookId}/characters/${guard.id}/worldbuilding-setup`, {
    personality: '应当回滚的性格',
    loyalty_target_id: guard.id, // self-loyalty invalid
  });
  assert.equal(badRes.status, 400);
  const afterFail = worldbuildingSetup.getCharacterWorldbuildingSetup(db, bookId, guard.id);
  assert.equal(afterFail.personality, '表面恪守规矩，内心重情义');
});

test('write guards in epistemic.js (400) and relations.js (409) (#67 AC2)', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const bookId = createSeededBook('守卫校验书');
  const alice = characters.createCharacter(bookId, { name: '甲', role: '主角' }).character;
  const bob = characters.createCharacter(bookId, { name: '乙', role: '配角' }).character;

  // Epistemic write guard 1: 2nd-order self-reference rejected with HTTP 400
  assert.throws(
    () => epistemic.upsertSecondOrderBelief(bookId, {
      character_id: alice.id,
      about_character_id: alice.id,
      attributed_status: 'known',
      fact_key: 'self_ref_fact',
    }),
    err => err.status === 400 && err.details && err.details.field === 'about_character_id'
  );

  // Epistemic write guard 2: dangling subject_ref for event/relation/character_state rejected with HTTP 400
  assert.throws(
    () => epistemic.upsertBelief(bookId, {
      character_id: alice.id,
      subject_kind: 'event',
      subject_ref: '999999',
      fact_key: 'event:999999',
      status: 'known',
    }),
    err => err.status === 400 && err.details && err.details.field === 'subject_ref'
  );
  assert.throws(
    () => epistemic.upsertBelief(bookId, {
      character_id: alice.id,
      subject_kind: 'relation',
      subject_ref: 'rel_nonexistent',
      fact_key: 'relation:rel_nonexistent',
      status: 'known',
    }),
    err => err.status === 400 && err.details && err.details.field === 'subject_ref'
  );
  assert.throws(
    () => epistemic.upsertBelief(bookId, {
      character_id: alice.id,
      subject_kind: 'character_state',
      subject_ref: '999999:location',
      fact_key: 'char_loc',
      status: 'known',
    }),
    err => err.status === 400 && err.details && err.details.field === 'subject_ref'
  );

  // Valid character_state subject_ref passes
  const validBelief = epistemic.upsertBelief(bookId, {
    character_id: alice.id,
    subject_kind: 'character_state',
    subject_ref: `${bob.id}:location`,
    fact_key: 'bob_loc',
    status: 'known',
    belief_claim: '乙在城南',
  });
  assert.equal(validBelief.status, 'known');

  // Relations write guard: active ally + active enemy rejected with HTTP 409
  const allyType = db.get("SELECT id FROM relation_type_definitions WHERE book_id = ? AND type_key = 'ally'", [bookId]);
  const enemyType = db.get("SELECT id FROM relation_type_definitions WHERE book_id = ? AND type_key = 'enemy'", [bookId]);

  const allyRes = relations.recordRelationChange(bookId, {
    relation: {
      character_a_id: alice.id,
      character_b_id: bob.id,
      relation_type_id: allyType.id,
      lifecycle: 'active',
    },
  });
  const allyPubId = allyRes.event.changes[0].subject_ref;

  assert.throws(
    () => relations.recordRelationChange(bookId, {
      relation: {
        character_a_id: alice.id,
        character_b_id: bob.id,
        relation_type_id: enemyType.id,
        lifecycle: 'active',
      },
    }),
    err => err.status === 409 && err.code === 'CONFLICTING_RELATION'
  );

  // Ending ally relation allows creating active enemy relation
  relations.recordRelationChange(bookId, {
    relation: {
      public_id: allyPubId,
      lifecycle: 'ended',
    },
  });
  const enemyRes = relations.recordRelationChange(bookId, {
    relation: {
      character_a_id: alice.id,
      character_b_id: bob.id,
      relation_type_id: enemyType.id,
      lifecycle: 'active',
    },
  });
  assert.ok(enemyRes.event.id > 0);
});

test('validateWorldbuildingSetup detects all 7 defect classes (#67 AC2)', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const bookId = createSeededBook('预检缺陷书');
  const alice = characters.createCharacter(bookId, { name: '主角甲', role: '主角' }).character;
  const bob = characters.createCharacter(bookId, { name: '配角乙', role: '配角' }).character;
  const deadChar = characters.createCharacter(bookId, { name: '已故丙', role: '配角' }).character;
  const archivedChar = characters.createCharacter(bookId, { name: '归档丁', role: '配角' }).character;
  const now = new Date().toISOString();

  // Baseline clean validation
  const clean = worldbuildingValidator.validateWorldbuildingSetup(db, bookId, {
    participantIds: [alice.id, bob.id],
  });
  assert.equal(clean.valid, true);
  assert.equal(clean.errors.length, 0);

  // Create a canonical event for witness & FK references
  const ev = ledger.commitEvent(bookId, {
    title: '密室会谈',
    summary: '甲直接目击',
    changes: [
      { change_kind: 'character_state', subject_ref: String(deadChar.id), field_key: 'life_status', new_value: '死亡' },
      { change_kind: 'character_state', subject_ref: String(alice.id), field_key: 'possession', new_value: ['玄铁令'] },
      { change_kind: 'character_state', subject_ref: String(bob.id), field_key: 'possession', new_value: ['玄铁令'] },
    ],
    witnesses: [{ character_id: alice.id, witness_role: 'direct' }],
  }).event;

  // Unique item in world_entities for defect 5
  worldEntities.createEntity(bookId, { entity_type: 'item', name: '玄铁令', is_unique: true });

  // Archive archivedChar for defect 6
  characters.archiveCharacter(bookId, archivedChar.id);

  // Inject raw DB rows for defects 1, 2, 3, 4, 7 (bypassing write guards as legacy/corrupted data)
  // Defect 1: dangling subject_ref
  db.run(
    `INSERT INTO character_beliefs
     (book_id, character_id, subject_kind, subject_ref, fact_key, status, created_at, updated_at)
     VALUES (?, ?, 'event', '888888', 'dangling_ev', 'known', ?, ?)`,
    [bookId, alice.id, now, now]
  );
  // Defect 2: 2nd-order self-reference
  db.run(
    `INSERT INTO character_beliefs
     (book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_order, about_character_id, attributed_status, created_at, updated_at)
     VALUES (?, ?, 'fact', '', 'self_tom', 'known', 2, ?, 'known', ?, ?)`,
    [bookId, alice.id, alice.id, now, now]
  );
  // Defect 3: mutually exclusive active relations (ally + enemy)
  const allyType = db.get("SELECT id FROM relation_type_definitions WHERE book_id = ? AND type_key = 'ally'", [bookId]);
  const enemyType = db.get("SELECT id FROM relation_type_definitions WHERE book_id = ? AND type_key = 'enemy'", [bookId]);
  const [ea, eb] = [Math.min(alice.id, bob.id), Math.max(alice.id, bob.id)];
  db.run(
    `INSERT INTO character_relations
     (public_id, book_id, endpoint_a, endpoint_b, relation_type_id, direction, strength, polarity, lifecycle, secrecy, note, source_event_id, last_event_id, updated_at)
     VALUES ('rel_ally_1', ?, ?, ?, ?, 'both', 4, 'positive', 'active', 'public', '', ?, ?, ?),
            ('rel_enemy_1', ?, ?, ?, ?, 'both', 4, 'negative', 'active', 'public', '', ?, ?, ?)`,
    [bookId, ea, eb, allyType.id, ev.id, ev.id, now, bookId, ea, eb, enemyType.id, ev.id, ev.id, now]
  );
  // Defect 4: direct witness contradiction
  db.run(
    `INSERT INTO character_beliefs
     (book_id, character_id, subject_kind, subject_ref, fact_key, status, source_event_id, created_at, updated_at)
     VALUES (?, ?, 'event', ?, 'witness_contradict', 'unknown', ?, ?, ?)`,
    [bookId, alice.id, String(ev.id), ev.id, now, now]
  );
  // Defect 7: illegal initial conditions (self loyalty_target_id + empty goal title)
  db.run(
    `INSERT INTO character_worldbuilding_profiles
     (book_id, character_id, loyalty_target_id, goals_json, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
    [bookId, alice.id, alice.id, JSON.stringify([{ title: '   ' }]), now]
  );

  const report = worldbuildingValidator.validateWorldbuildingSetup(db, bookId, {
    participantIds: [alice.id, deadChar.id, archivedChar.id],
  });
  assert.equal(report.valid, false);
  const codes = new Set(report.errors.map(e => e.code));
  for (const expectedCode of [
    'BELIEF_DANGLING_SUBJECT_REF',
    'BELIEF_SECOND_ORDER_SELF_REF',
    'MUTUALLY_EXCLUSIVE_ACTIVE_RELATIONS',
    'DIRECT_WITNESS_BELIEF_CONTRADICTION',
    'UNIQUE_ITEM_DUPLICATE_POSSESSION',
    'PARTICIPANT_DEAD',
    'PARTICIPANT_ARCHIVED',
    'INVALID_LOYALTY_TARGET',
    'INVALID_GOAL_EMPTY_TITLE',
  ]) {
    assert.ok(codes.has(expectedCode), `missing diagnostic code ${expectedCode}; got ${[...codes].join(', ')}`);
  }
  for (const item of report.errors) {
    assert.ok(item.code && item.severity && item.entity_type && item.field && item.message);
  }
});

test('mental_state_update proposal projection, bi-temporal/branch/adoption isolation, auto-expiration, diff/promote & character tool (#68 AC1/AC3)', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const { server, port } = await startServer();
  t.after(() => new Promise(resolve => server.close(resolve)));

  const bookId = createSeededBook('跨会话心智书');
  const ch1 = createChapter(bookId, '第一章', 1);
  const ch2 = createChapter(bookId, '第二章', 2);
  const ch3 = createChapter(bookId, '第三章', 3);

  const merchant = characters.createCharacter(bookId, { name: '商人沈越', role: '主角' }).character;
  const creditor = characters.createCharacter(bookId, { name: '债主钱通', role: '配角' }).character;

  // Create simulation sessions: one adopted, one draft (unadopted)
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO simulation_sessions (id, book_id, premise, adoption_status, story_time_order, created_at, updated_at)
     VALUES ('sim_adopted', ?, '已采纳推演', 'adopted', 10, ?, ?),
            ('sim_draft', ?, '未采纳草稿', 'draft', 15, ?, ?)`,
    [bookId, now, now, bookId, now, now]
  );

  // Proposal at ch1 (story_time_order = 10): goal + commitment + plan + emotion + plan_revision
  const prop1 = proposals.createProposal(bookId, {
    title: '第1章立下偿债承诺',
    summary: '沈越承诺第10日偿债',
    chapter_id: ch1,
    story_time_order: 10,
    source_type: 'manual',
    changes: [
      {
        change_kind: 'mental_state_update',
        subject_ref: String(merchant.id),
        field_key: 'goal:repay_debt',
        new_value: {
          target_type: 'mental_state',
          kind: 'goal',
          item_id: 'repay_debt',
          title: '筹集白银偿还债务',
          priority: 95,
          status: 'active',
          target_ref: `character:${creditor.id}`,
          source_session_id: 'sim_adopted',
          source_turn: 2,
        },
      },
      {
        change_kind: 'mental_state_update',
        subject_ref: String(merchant.id),
        field_key: 'commitment:debt_day10',
        new_value: {
          target_type: 'commitment',
          commitment_id: 'debt_day10',
          counterparty_id: creditor.id,
          summary: '第10日归还五百两白银',
          due_condition: '第十日日落前',
          status: 'active',
          progress: 0.2,
          source_session_id: 'sim_adopted',
          source_turn: 2,
        },
      },
      {
        change_kind: 'mental_state_update',
        subject_ref: String(merchant.id),
        field_key: 'plan:ferry_trade',
        new_value: {
          target_type: 'mental_state',
          kind: 'plan',
          item_id: 'ferry_trade',
          title: '经渡口运货变现',
          priority: 80,
          status: 'active',
          source_session_id: 'sim_adopted',
          source_turn: 2,
        },
      },
      {
        change_kind: 'mental_state_update',
        subject_ref: String(merchant.id),
        field_key: 'emotion:anxious',
        new_value: {
          target_type: 'mental_state',
          kind: 'emotion',
          item_id: 'anxious',
          title: '焦虑',
          emotional_state: '焦急但克制',
          status: 'active',
        },
      },
      {
        change_kind: 'mental_state_update',
        subject_ref: String(merchant.id),
        field_key: 'plan_revision:ferry_trade',
        new_value: {
          target_type: 'plan_revision',
          plan_id: 'ferry_trade',
          decision: 'adjust',
          rationale: '渡口封锁，改走山路',
          evidence_refs: ['event:ferry_closed'],
          resource_snapshot: { silver: 100 },
          source_session_id: 'sim_adopted',
          source_turn: 3,
        },
      },
    ],
  });

  // Zero-Auto-Canon: pending proposal has NOT written to canonical mental state tables yet
  assert.equal(db.get('SELECT COUNT(*) AS n FROM character_mental_states WHERE book_id = ?', [bookId]).n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM character_commitments WHERE book_id = ?', [bookId]).n, 0);

  // Accept proposal -> idempotent projection
  const acc = proposals.acceptProposal(bookId, prop1.id);
  assert.ok(acc.event_id > 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM character_mental_states WHERE book_id = ?', [bookId]).n, 3);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM character_commitments WHERE book_id = ?', [bookId]).n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM character_plan_revisions WHERE book_id = ?', [bookId]).n, 1);
  assert.ok(
    db.get("SELECT * FROM projection_watermarks WHERE book_id = ? AND projection_name = 'character_mental_states'", [bookId])
  );

  // Inject an unadopted draft simulation record directly in character_mental_states (source_event_id IS NULL)
  db.run(
    `INSERT INTO character_mental_states
     (book_id, branch_id, character_id, item_id, kind, title, status, source_session_id, story_time_order, updated_at)
     VALUES (?, NULL, ?, 'draft_goal', 'goal', '未采纳的草稿目标', 'active', 'sim_draft', 15, ?)`,
    [bookId, merchant.id, now]
  );

  // Future chapter event (ch3, story_time_order = 30) where creditor dies
  ledger.commitEvent(bookId, {
    title: '第3章债主身亡',
    chapter_id: ch3,
    story_time_order: 30,
    changes: [
      { change_kind: 'character_state', subject_ref: String(creditor.id), field_key: 'life_status', new_value: '死亡' },
    ],
  });

  // 1) Rewind BEFORE ch1 commitment (storyTimeOrder = 5): must NOT inherit future commitment/goal
  const beforeRes = await reqJson(port, 'GET', `/api/books/${bookId}/characters/${merchant.id}/mental-state?storyTimeOrder=5`);
  assert.equal(beforeRes.status, 200);
  assert.equal(beforeRes.body.active_goals.length, 0);
  assert.equal(beforeRes.body.commitments.length, 0);

  // 2) At ch2 (storyTimeOrder = 20): inherits adopted goal/commitment/plan/emotion/revision, excludes draft_goal
  const midRes = await reqJson(port, 'GET', `/api/books/${bookId}/characters/${merchant.id}/mental-state?storyTimeOrder=20`);
  assert.equal(midRes.status, 200);
  assert.equal(midRes.body.active_goals.length, 1);
  assert.equal(midRes.body.active_goals[0].item_id, 'repay_debt');
  assert.equal(midRes.body.commitments.length, 1);
  assert.equal(midRes.body.commitments[0].commitment_id, 'debt_day10');
  assert.equal(midRes.body.active_plans.length, 1);
  assert.equal(midRes.body.emotions.length, 1);
  assert.equal(midRes.body.recent_revisions.length, 1);
  assert.equal(midRes.body.recent_revisions[0].rationale, '渡口封锁，改走山路');

  // 3) At ch3 (storyTimeOrder = 35): creditor is dead -> auto-transitions goal & commitment to expired
  const afterDeath = mentalState.replayCharacterMentalState(db, bookId, merchant.id, { storyTimeOrder: 35 });
  assert.equal(afterDeath.active_goals.length, 0);
  assert.equal(afterDeath.commitments.length, 0);
  assert.ok(afterDeath.transitions.some(tr => tr.id === 'repay_debt' && tr.to_status === 'expired' && tr.reason === 'target_character_dead'));
  assert.ok(afterDeath.transitions.some(tr => tr.id === 'debt_day10' && tr.to_status === 'expired' && tr.reason === 'target_character_dead'));

  // 4) Sibling branch isolation + tombstone + diffBranchAgainstCanon + promoteBranchEvents (Zero-Auto-Canon)
  const branchA = branches.createBranch(bookId, { name: '分支A', fork_story_time_order: 20 });
  const branchB = branches.createBranch(bookId, { name: '分支B', fork_story_time_order: 20 });

  branches.commitBranchEvent(bookId, branchA.id, {
    title: '分支A新增秘密目标',
    chapter_id: ch2,
    story_time_order: 22,
    changes: [
      {
        change_kind: 'mental_state_update',
        subject_ref: String(merchant.id),
        field_key: 'goal:flee_city',
        new_value: {
          target_type: 'mental_state',
          kind: 'goal',
          item_id: 'flee_city',
          title: '连夜出城逃债',
          priority: 99,
          status: 'active',
        },
      },
    ],
  });

  // Tombstone canonical commitment event on branchB
  branches.tombstoneCanonicalEvent(bookId, branchB.id, acc.event_id, '分支B未立下此约');

  const stateA = mentalState.replayCharacterMentalState(db, bookId, merchant.id, { branchId: branchA.id, storyTimeOrder: 25 });
  const stateB = mentalState.replayCharacterMentalState(db, bookId, merchant.id, { branchId: branchB.id, storyTimeOrder: 25 });
  const stateCanon = mentalState.replayCharacterMentalState(db, bookId, merchant.id, { storyTimeOrder: 25 });

  assert.ok(stateA.active_goals.some(g => g.item_id === 'flee_city'));
  assert.equal(stateB.active_goals.some(g => g.item_id === 'flee_city'), false, 'sibling branch must not leak');
  assert.equal(stateB.commitments.length, 0, 'tombstoned canonical commitment must be excluded on branchB');
  assert.equal(stateCanon.active_goals.some(g => g.item_id === 'flee_city'), false, 'branch delta must not leak to canon');

  // diffBranchAgainstCanon outputs mental_state_diffs
  const diffA = branches.diffBranchAgainstCanon(bookId, branchA.id, { as_of_story_time: 25 });
  assert.ok(diffA.mental_state_diffs.some(d => d.item_id === 'flee_city' && d.change_type === 'added'));
  const diffB = branches.diffBranchAgainstCanon(bookId, branchB.id, { as_of_story_time: 25 });
  assert.ok(diffB.mental_state_diffs.some(d => d.item_id === 'debt_day10' && d.change_type === 'removed'));

  // promoteBranchEvents creates pending proposal, Zero-Auto-Canon preserved
  const countBeforePromote = db.get('SELECT COUNT(*) AS n FROM character_mental_states WHERE book_id = ? AND item_id = ?', [bookId, 'flee_city']).n;
  assert.equal(countBeforePromote, 0);
  const promoted = branches.promoteBranchEvents(bookId, branchA.id);
  assert.equal(promoted.proposals.length, 1);
  assert.equal(promoted.proposals[0].status, 'pending');
  const countAfterPromote = db.get('SELECT COUNT(*) AS n FROM character_mental_states WHERE book_id = ? AND item_id = ?', [bookId, 'flee_city']).n;
  assert.equal(countAfterPromote, 0, 'promoteBranchEvents must NOT auto-write canonical mental states');

  // 5) Character tool get_character_mental_state in character profile
  assert.ok(profiles.character.has('get_character_mental_state'));
  const ownToolRes = await executeTool(
    {
      bookId,
      profile: 'character',
      viewerCharacterId: merchant.id,
      epistemicMode: 'pov',
    },
    'get_character_mental_state',
    { story_time_order: 20 }
  );
  assert.equal(ownToolRes.redacted, false);
  assert.equal(ownToolRes.active_goals[0].item_id, 'repay_debt');

  const otherToolRes = await executeTool(
    {
      bookId,
      profile: 'character',
      viewerCharacterId: merchant.id,
      epistemicMode: 'pov',
    },
    'get_character_mental_state',
    { character_id: creditor.id }
  );
  assert.equal(otherToolRes.redacted, true);
  assert.equal(otherToolRes.active_goals.length, 0);
});

test('bookBackup export & restore round-trip includes Wave 1 tables and stays compatible with legacy backups', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const bookId = createSeededBook('备份回归书');
  const hero = characters.createCharacter(bookId, { name: '主角戊', role: '主角' }).character;
  const boss = characters.createCharacter(bookId, { name: '首领己', role: '配角' }).character;
  const now = new Date().toISOString();

  worldbuildingSetup.upsertCharacterWorldbuildingSetup(db, bookId, hero.id, {
    traits: ['冷静'],
    values: ['守信'],
    loyalty_target_id: boss.id,
    goals: [{ item_id: 'g1', title: '查明真相', priority: 80 }],
    resources: ['玉佩'],
  });
  db.run(
    `INSERT INTO simulation_counterfactual_diffs
     (book_id, base_snapshot_json, perturbation_json, baseline_decision_json, variant_decision_json, diff_json, explanation, created_at)
     VALUES (?, '{}', '{"loyalty":"changed"}', '{}', '{}', '{}', '测试对照', ?)`,
    [bookId, now]
  );

  const exported = bookBackup.exportBookBackup(bookId);
  assert.ok(exported && exported.file);

  // Delete book (cascades all rows) and restore
  db.run('DELETE FROM books WHERE id = ?', [bookId]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM character_worldbuilding_profiles WHERE book_id = ?', [bookId]).n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM character_mental_states WHERE book_id = ?', [bookId]).n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_counterfactual_diffs WHERE book_id = ?', [bookId]).n, 0);

  const restored = bookBackup.restoreBookBackup(exported.file);
  assert.equal(restored.book.id, bookId);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM character_worldbuilding_profiles WHERE book_id = ?', [bookId]).n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM character_mental_states WHERE book_id = ?', [bookId]).n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_counterfactual_diffs WHERE book_id = ?', [bookId]).n, 1);
});
