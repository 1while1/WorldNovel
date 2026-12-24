const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const storyLedger = require('../server/domain/storyLedger');
const worldEntities = require('../server/domain/worldEntities');
const worldRules = require('../server/domain/worldRules');
const causalPropagation = require('../server/domain/causalPropagation');
const branches = require('../server/domain/branches');

async function setupBook(t) {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['级联因果测试书']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));

  const cityA = worldEntities.createEntity(bookId, { entity_type: 'location', name: '上游水坝' });
  const cityB = worldEntities.createEntity(bookId, { entity_type: 'location', name: '下游粮仓' });
  const cityC = worldEntities.createEntity(bookId, { entity_type: 'location', name: '边关军营' });

  worldEntities.createEntityLink(bookId, {
    source_entity_id: cityA.id,
    target_entity_id: cityB.id,
    link_type: 'supplies',
  });
  worldEntities.createEntityLink(bookId, {
    source_entity_id: cityB.id,
    target_entity_id: cityC.id,
    link_type: 'supplies',
  });

  // Add 'status' field on location entities
  worldEntities.createEntityField(bookId, {
    entity_type: 'location',
    field_key: 'supply_status',
    label: '补给状态',
    value_type: 'text',
  });

  return { location, bookId, cityA, cityB, cityC };
}

test('#73 deterministic consequence_rule cascade, optional_reaction proposal staging, and IPOCL provenance', async (t) => {
  const { bookId, cityA, cityB, cityC } = await setupBook(t);

  // Rule 1 (deterministic): when a location's supply_status becomes 'disrupted', traverse 'supplies' and mark downstream 'disrupted'
  worldRules.createRule(bookId, {
    rule_key: 'supply_chain_collapse',
    name: '补给链断裂级联',
    rule_type: 'consequence_rule',
    config: {
      version: 1,
      consequence_kind: 'deterministic',
      target: { change_kinds: ['world_entity_state'], field_keys: ['supply_status'] },
      when: { op: 'eq', path: 'change.new_value', value: 'disrupted' },
      traverse: { link_type: 'supplies', direction: 'outgoing', max_hops: 1 },
      // biome-ignore lint/suspicious/noThenProperty: consequence_rule schema uses 'then' key
      then: {
        title_template: '{{target.name}}补给断绝',
        summary_template: '因{{source.name}}补给中断导致{{target.name}}断供',
        event_agency: 'system_consequence',
        change_template: {
          change_kind: 'world_entity_state',
          field_key: 'supply_status',
          new_value: 'disrupted',
        },
      },
    },
  });

  // Rule 2 (optional_reaction): when a location becomes 'disrupted', stage a pending proposal for local reaction
  worldRules.createRule(bookId, {
    rule_key: 'supply_crisis_reaction',
    name: '断供危机应对提案',
    rule_type: 'consequence_rule',
    config: {
      version: 1,
      consequence_kind: 'optional_reaction',
      target: { change_kinds: ['world_entity_state'], field_keys: ['supply_status'] },
      when: { op: 'eq', path: 'change.new_value', value: 'disrupted' },
      // biome-ignore lint/suspicious/noThenProperty: consequence_rule schema uses 'then' key
      then: {
        title_template: '建议响应：{{source.name}}启动应急配给',
        summary_template: '针对{{source.name}}断供的可选应对方案',
        event_agency: 'intentional_action',
      },
    },
  });

  // Trigger natural_event with null actor_intentions (IPOCL)
  const committed = storyLedger.commitEvent(bookId, {
    title: '山洪冲毁上游水坝',
    story_time_order: 10,
    event_agency: 'natural_event',
    actor_intentions: null,
    changes: [{
      change_kind: 'world_entity_state',
      subject_ref: String(cityA.id),
      field_key: 'supply_status',
      new_value: 'disrupted',
    }],
  });

  assert.equal(committed.event.event_agency, 'natural_event');
  assert.equal(committed.event.actor_intentions, null);
  assert.ok(committed.propagation);
  assert.equal(committed.propagation.run.status, 'completed');
  // 2 deterministic cascade events: cityB, then cityC
  assert.equal(committed.propagation.cascade_events.length, 2);
  assert.equal(committed.propagation.cascade_events[0].origin, 'cascade');
  assert.equal(committed.propagation.cascade_events[0].event_agency, 'system_consequence');

  // Verify entity states propagated across 2 hops
  assert.equal(worldEntities.entityStateProjection(bookId, cityB.id, 'supply_status').value, 'disrupted');
  assert.equal(worldEntities.entityStateProjection(bookId, cityC.id, 'supply_status').value, 'disrupted');

  // Verify optional_reaction staged pending proposals (never auto-committed!)
  assert.ok(committed.propagation.proposals.length >= 1);
  assert.equal(committed.propagation.proposals[0].status, 'pending');

  // Re-running propagation on the same trigger event is idempotent (creates 0 duplicate cascade events)
  const rerun = causalPropagation.propagateFromEvent(bookId, committed.event.id);
  assert.equal(rerun.cascade_events.length, 0);
});

test('#73 cross-rule cycle detection (stopped_cycle) and budget pause/resume', async (t) => {
  const { bookId, cityA, cityB } = await setupBook(t);

  // Add a reverse link cityB -> cityA so a cycle can form
  worldEntities.createEntityLink(bookId, {
    source_entity_id: cityB.id,
    target_entity_id: cityA.id,
    link_type: 'supplies',
  });

  worldRules.createRule(bookId, {
    rule_key: 'cycle_rule',
    name: '循环传播规则',
    rule_type: 'consequence_rule',
    config: {
      version: 1,
      consequence_kind: 'deterministic',
      target: { change_kinds: ['world_entity_state'], field_keys: ['supply_status'] },
      when: { op: 'eq', path: 'change.new_value', value: 'alert' },
      traverse: { link_type: 'supplies', direction: 'outgoing', max_hops: 1 },
      // biome-ignore lint/suspicious/noThenProperty: consequence_rule schema uses 'then' key
      then: {
        title_template: '{{target.name}}警报',
        change_template: {
          change_kind: 'world_entity_state',
          field_key: 'supply_status',
          new_value: 'alert',
        },
      },
    },
  });

  // First commit without auto-propagation so we can test explicit budget pause & cycle stop
  const root = storyLedger.commitEvent(
    bookId,
    {
      title: '水坝拉响警报',
      changes: [{
        change_kind: 'world_entity_state',
        subject_ref: String(cityA.id),
        field_key: 'supply_status',
        new_value: 'alert',
      }],
    },
    'author',
    { triggerPropagation: false }
  );

  // Run with budget_max_steps = 1 -> pauses with status = 'paused_budget'
  const paused = causalPropagation.propagateFromEvent(bookId, root.event.id, {
    budget_max_steps: 1,
    budget_max_depth: 5,
  });
  assert.equal(paused.run.status, 'paused_budget');
  assert.equal(paused.run.steps_executed, 1);
  assert.ok(paused.run.frontier.length > 0);

  // Resume with higher budget -> hits cycle and stops cleanly with 'stopped_cycle'
  const resumed = causalPropagation.resumePropagationRun(bookId, paused.run.id, {
    budget_max_steps: 10,
    budget_max_depth: 10,
  });
  assert.equal(resumed.run.status, 'stopped_cycle');
  assert.match(resumed.run.error_message, /循环/);
});

test('#73 branch causal invalidation overlay, alternative sufficient causes, and Zero-Auto-Canon', async (t) => {
  const { bookId } = await setupBook(t);

  // Canonical events:
  // C1 -> C2 (caused_by) -> C3 (enables)
  // C4 -> C5 (caused_by, support_group: 'cause_a') AND C6 -> C5 (caused_by, support_group: 'cause_b')
  // C1 -> C7 (prevents) — prevents edge must NOT invalidate C7!
  const c1 = storyLedger.commitEvent(bookId, { title: '事件C1：密信寄出', changes: [] }).event;
  const c2 = storyLedger.commitEvent(bookId, {
    title: '事件C2：密信送达',
    changes: [],
    causal_edges: [{ source_event_id: c1.id, target_event_id: 'self', edge_type: 'caused_by' }],
  }).event;
  const c3 = storyLedger.commitEvent(bookId, {
    title: '事件C3：伏兵出动',
    changes: [],
    causal_edges: [{ source_event_id: c2.id, target_event_id: 'self', edge_type: 'enables' }],
  }).event;
  const c7 = storyLedger.commitEvent(bookId, {
    title: '事件C7：和平谈判',
    changes: [],
    causal_edges: [{ source_event_id: c1.id, target_event_id: 'self', edge_type: 'prevents' }],
  }).event;

  const c4 = storyLedger.commitEvent(bookId, { title: '事件C4：渠道A泄密', changes: [] }).event;
  const c6 = storyLedger.commitEvent(bookId, { title: '事件C6：渠道B泄密', changes: [] }).event;
  const c5 = storyLedger.commitEvent(bookId, {
    title: '事件C5：机密曝光',
    changes: [],
    causal_edges: [
      { source_event_id: c4.id, target_event_id: 'self', edge_type: 'caused_by', support_group: 'channel_a' },
      { source_event_id: c6.id, target_event_id: 'self', edge_type: 'caused_by', support_group: 'channel_b' },
    ],
  }).event;

  const branch = branches.createBranch(bookId, { name: '反事实推演分支' });

  // Tombstone C1 in branch -> C2 & C3 invalidated in branch overlay; C7 NOT invalidated (prevents edge)
  const tomb1 = branches.tombstoneCanonicalEvent(bookId, branch.id, c1.id, '分支中截获密信');
  assert.deepEqual(tomb1.causal_invalidation.invalidated_event_ids, [c2.id, c3.id]);
  assert.ok(!tomb1.causal_invalidation.invalidated_event_ids.includes(c7.id));

  // Canonical story_events must be completely untouched (Zero-Auto-Canon)
  const canonC2 = db.get('SELECT causal_review_needed FROM story_events WHERE id = ?', [c2.id]);
  assert.equal(canonC2.causal_review_needed, 0);

  // Tombstone C4 in branch -> C5 still has alternative sufficient cause C6 -> supported_by_alternative_cause
  const tomb2 = branches.tombstoneCanonicalEvent(bookId, branch.id, c4.id, '分支中封锁渠道A');
  assert.ok(tomb2.causal_invalidation.alternative_supported_event_ids.includes(c5.id));
  assert.ok(!tomb2.causal_invalidation.invalidated_event_ids.includes(c5.id));

  // Verify diffBranchAgainstCanon exposes both lists
  const diff = branches.diffBranchAgainstCanon(bookId, branch.id);
  assert.equal(diff.causal_invalidations.length, 2);
  assert.equal(diff.alternative_cause_supports.length, 1);
  assert.equal(diff.alternative_cause_supports[0].target_event_id, c5.id);
  assert.deepEqual(diff.alternative_cause_supports[0].alternative_cause_event_ids, [c6.id]);

  // Verify REST endpoints for listing & resolving branch causal invalidations
  const app = createApp();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const listRes = await fetch(`${baseUrl}/api/books/${bookId}/branches/${branch.id}/causal-invalidations`);
  const listData = await listRes.json();
  assert.equal(listRes.status, 200);
  assert.equal(listData.items.length, 3);

  const resolveRes = await fetch(
    `${baseUrl}/api/books/${bookId}/branches/${branch.id}/causal-invalidations/${c2.id}/resolve`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: '已由新分支事件替代' }),
    }
  );
  const resolveData = await resolveRes.json();
  assert.equal(resolveRes.status, 200);
  assert.equal(resolveData.invalidation.status, 'resolved');
});
