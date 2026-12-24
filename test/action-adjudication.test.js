const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const storyLedger = require('../server/domain/storyLedger');
const worldEntities = require('../server/domain/worldEntities');
const worldRules = require('../server/domain/worldRules');
const worldClock = require('../server/domain/worldClock');
const actionAdjudicator = require('../server/domain/actionAdjudicator');
const { evaluateCustomGuard, validateCustomGuardConfig } = require('../server/domain/customGuardEvaluator');

async function setupBook(t) {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['动作裁决测试书']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));

  const charA = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [bookId, '林舟', '主角']).lastInsertRowid;
  const charB = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [bookId, '周策', '对手']).lastInsertRowid;

  const potion = worldEntities.createEntity(bookId, {
    entity_type: 'item',
    name: '九转还魂丹',
    summary: '稀缺丹药',
    is_unique: false,
  });
  const locA = worldEntities.createEntity(bookId, { entity_type: 'location', name: '长安城' });
  const locB = worldEntities.createEntity(bookId, { entity_type: 'location', name: '函谷关' });
  const locC = worldEntities.createEntity(bookId, { entity_type: 'location', name: '洛阳城' });
  const locIsland = worldEntities.createEntity(bookId, { entity_type: 'location', name: '孤岛' });

  worldEntities.createEntityLink(bookId, {
    source_entity_id: locA.id,
    target_entity_id: locB.id,
    link_type: 'road',
    symmetric: true,
    metadata: { travel_duration: 3, passable: true },
  });
  worldEntities.createEntityLink(bookId, {
    source_entity_id: locB.id,
    target_entity_id: locC.id,
    link_type: 'road',
    symmetric: true,
    metadata: { travel_duration: 4, passable: true },
  });
  worldEntities.createEntityLink(bookId, {
    source_entity_id: locA.id,
    target_entity_id: locIsland.id,
    link_type: 'sea_route',
    symmetric: true,
    metadata: { travel_duration: 2, passable: false },
  });

  // Add resource field 'stamina' on characters for multi-effect rollback test
  storyLedger.createStateField(bookId, {
    field_key: 'stamina',
    label: '体力',
    value_type: 'resource',
  });

  return { location, bookId, charA, charB, potion, locA, locB, locC, locIsland };
}

test('#72 resource non-negative enforcement, contention arbitration, and deterministic ordering', async (t) => {
  const { bookId, charA, charB, potion } = await setupBook(t);

  // Set potion quantity to 1
  storyLedger.commitEvent(bookId, {
    title: '初始化丹药库存',
    story_time_order: 1,
    changes: [{
      change_kind: 'world_entity_state',
      subject_ref: String(potion.id),
      field_key: 'quantity',
      new_value: 1,
    }],
  });

  // Direct negative resource value is rejected
  assert.throws(
    () => storyLedger.commitEvent(bookId, {
      title: '非法扣减为负',
      changes: [{
        change_kind: 'world_entity_state',
        subject_ref: String(potion.id),
        field_key: 'quantity',
        new_value: -1,
      }],
    }),
    err => err.code === 'VALIDATION_ERROR' && err.details?.rule_key === 'resource_non_negative'
  );

  // Two characters contend for the last potion; charB has higher initiative so charB wins deterministically
  const res = actionAdjudicator.adjudicateTurnActions(bookId, {
    story_time_order: 2,
    intents: [
      {
        action_id: 'claim_a',
        character_id: charA,
        priority: 10,
        initiative: 5,
        title: '林舟服用还魂丹',
        resource_claims: [{ entity_id: potion.id, field_key: 'quantity', amount: 1 }],
      },
      {
        action_id: 'claim_b',
        character_id: charB,
        priority: 10,
        initiative: 20,
        title: '周策抢先服用还魂丹',
        resource_claims: [{ entity_id: potion.id, field_key: 'quantity', amount: 1 }],
      },
    ],
  });

  assert.equal(res.approved_count, 1);
  assert.equal(res.rejected_count, 1);
  assert.equal(res.adjudication_verdicts[0].action_id, 'claim_b');
  assert.equal(res.adjudication_verdicts[0].status, 'approved');
  assert.equal(res.adjudication_verdicts[1].action_id, 'claim_a');
  assert.equal(res.adjudication_verdicts[1].status, 'rejected');
  assert.equal(res.adjudication_verdicts[1].conflict_with, 'claim_b');
  assert.equal(res.adjudication_verdicts[1].rule_key, 'resource_non_negative');

  // Verify final stock is exactly 0
  const qty = worldEntities.entityStateProjection(bookId, potion.id, 'quantity');
  assert.equal(qty.value, 0);
});

test('#72 multi-effect SAVEPOINT atomic rollback leaves zero partial deduction', async (t) => {
  const { bookId, charA, potion } = await setupBook(t);

  storyLedger.commitEvent(bookId, {
    title: '初始化体力与丹药',
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'stamina', new_value: 10 },
      { change_kind: 'world_entity_state', subject_ref: String(potion.id), field_key: 'quantity', new_value: 0 },
    ],
  });

  // Action tries to spend 3 stamina (valid: 10 -> 7) AND consume 1 potion (invalid: 0 -> -1)
  const res = actionAdjudicator.adjudicateTurnActions(bookId, {
    intents: [{
      action_id: 'compound_fail',
      character_id: charA,
      title: '强行炼丹',
      changes: [
        { change_kind: 'character_state', subject_ref: String(charA), field_key: 'stamina', delta: -3 },
        { change_kind: 'world_entity_state', subject_ref: String(potion.id), field_key: 'quantity', delta: -1 },
      ],
    }],
  });

  assert.equal(res.approved_count, 0);
  assert.equal(res.rejected_count, 1);
  assert.equal(res.adjudication_verdicts[0].status, 'rejected');

  // Stamina must still be 10 (zero partial deduction!)
  const staminaRow = db.get(
    "SELECT value_json FROM character_state_values WHERE book_id = ? AND character_id = ? AND field_key = 'stamina'",
    [bookId, charA]
  );
  assert.equal(JSON.parse(staminaRow.value_json), 10);
});

test('#72 topology travel validator & customGuardEvaluator arithmetic/path operators', async (t) => {
  const { bookId, charA, locA, locB, locC, locIsland } = await setupBook(t);

  // Shortest passable path locA -> locC = 3 + 4 = 7
  const okTravel = worldRules.validateTravelAction(bookId, {
    fromLocationId: locA.id,
    toLocationId: locC.id,
    availableTimeBudget: 8,
  });
  assert.equal(okTravel.valid, true);
  assert.equal(okTravel.duration, 7);
  assert.deepEqual(okTravel.path, [locA.id, locB.id, locC.id]);

  // Budget too small (5 < 7)
  const overBudget = worldRules.validateTravelAction(bookId, {
    fromLocationId: locA.id,
    toLocationId: locC.id,
    availableTimeBudget: 5,
  });
  assert.equal(overBudget.valid, false);
  assert.equal(overBudget.violations[0].rule_key, 'travel_time_budget_exceeded');

  // Impassable sea route blocked
  const unreachable = worldRules.validateTravelAction(bookId, {
    fromLocationId: locA.id,
    toLocationId: locIsland.id,
    availableTimeBudget: 100,
  });
  assert.equal(unreachable.valid, false);
  assert.equal(unreachable.violations[0].rule_key, 'travel_topology_unreachable');

  // Custom guard arithmetic & travel_duration_lte operators
  const cfgCheck = validateCustomGuardConfig({
    version: 1,
    scope: 'event',
    assert: {
      op: 'all',
      conditions: [
        { op: 'post_delta_gte', path: 'state.stamina', delta: -3, value: 0 },
        { op: 'travel_duration_lte', from_entity_id: locA.id, to_entity_id: locC.id, max_duration: 7 },
      ],
    },
  });
  assert.equal(cfgCheck.valid, true);
  const links = worldRules.loadActiveBookLinks(bookId);
  const evalOk = evaluateCustomGuard(cfgCheck.normalized, {
    state: { stamina: 5 },
    links,
  });
  assert.equal(evalOk.violated, false);
  const evalFail = evaluateCustomGuard(cfgCheck.normalized, {
    state: { stamina: 2 },
    links,
  });
  assert.equal(evalFail.violated, true);

  // Travel rejection inside adjudicateTurnActions
  storyLedger.commitEvent(bookId, {
    title: '初始位置长安',
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: locA.id }],
  });
  const adjRes = actionAdjudicator.adjudicateTurnActions(bookId, {
    intents: [
      {
        action_id: 'bad_travel',
        character_id: charA,
        title: '强渡孤岛',
        travel: { to_location_id: locIsland.id, available_time_budget: 10 },
      },
      {
        action_id: 'good_travel',
        character_id: charA,
        title: '驰援洛阳',
        travel: { to_location_id: locC.id, available_time_budget: 7 },
      },
    ],
  });
  assert.equal(adjRes.approved_count, 1);
  assert.equal(adjRes.rejected_count, 1);
  assert.equal(adjRes.adjudication_verdicts[0].status, 'rejected');
  assert.equal(adjRes.adjudication_verdicts[1].status, 'approved');
});

test('#72 LLM-free deterministic replay from snapshot verifies full state parity & REST API', async (t) => {
  const { bookId, charA, potion, locA, locB } = await setupBook(t);
  worldClock.setWorldClock(bookId, { current_story_time: 10, time_unit: 'day' });
  storyLedger.commitEvent(bookId, {
    title: '初始化状态',
    story_time_order: 10,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'stamina', new_value: 20 },
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: locA.id },
      { change_kind: 'world_entity_state', subject_ref: String(potion.id), field_key: 'quantity', new_value: 5 },
    ],
  });

  const app = createApp();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const adjHttp = await fetch(`${baseUrl}/api/books/${bookId}/adjudicate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      story_time_order: 13,
      capture_snapshot: true,
      intents: [
        {
          action_id: 'move_and_drink',
          character_id: charA,
          title: '赶赴函谷关并服药',
          travel: { to_location_id: locB.id, available_time_budget: 3 },
          changes: [
            { change_kind: 'character_state', subject_ref: String(charA), field_key: 'stamina', delta: -5 },
            { change_kind: 'world_entity_state', subject_ref: String(potion.id), field_key: 'quantity', delta: -2 },
          ],
        },
      ],
    }),
  });
  const adjData = await adjHttp.json();
  assert.equal(adjHttp.status, 200);
  assert.equal(adjData.approved_count, 1);
  assert.ok(adjData.snapshot?.id);

  // Replay deterministically with zero LLM calls
  const replayHttp = await fetch(`${baseUrl}/api/books/${bookId}/adjudicate/replay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshot_id: adjData.snapshot.id }),
  });
  const replayData = await replayHttp.json();
  assert.equal(replayHttp.status, 200);
  assert.equal(replayData.llm_calls, 0);
  assert.equal(replayData.matched, true);
  assert.equal(replayData.parity.state_hash_match, true);
  assert.equal(replayData.parity.character_states_match, true);
  assert.equal(replayData.parity.entity_states_match, true);
  assert.equal(replayData.parity.world_clock_match, true);
});
