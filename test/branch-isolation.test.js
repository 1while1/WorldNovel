const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const ledger = require('../server/domain/storyLedger');
const branches = require('../server/domain/branches');
const causalGraph = require('../server/domain/causalGraph');
const worldEntities = require('../server/domain/worldEntities');
const worldRules = require('../server/domain/worldRules');
const stateAudit = require('../server/domain/stateAudit');
const temporalState = require('../server/domain/temporalState');
const threads = require('../server/domain/threads');
const proposals = require('../server/domain/proposals');

async function setupBook(t) {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['分支隔离测试书']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));

  const vol1 = db.run('INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 1)', [
    bookId,
    '第一卷',
  ]).lastInsertRowid;
  const ch1 = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, 1)',
    [bookId, vol1, '第一章', '第一章正文']
  ).lastInsertRowid;
  const ch5 = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, 5)',
    [bookId, vol1, '第五章', '第五章正文']
  ).lastInsertRowid;

  const charA = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [
    bookId,
    '叶青',
    '主角',
  ]).lastInsertRowid;
  const charB = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [
    bookId,
    '顾沉',
    '同伴',
  ]).lastInsertRowid;

  const item = worldEntities.createEntity(bookId, {
    entity_type: 'item',
    name: '玄铁令牌',
    summary: '唯一信物',
    is_unique: true,
  });

  return { location, bookId, vol1, ch1, ch5, charA, charB, item };
}

async function startServer(t) {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

test('Requirement 1: correctEvent and retractEvent on branch events preserve branch_id, skip canon projections, and do not flag canon', async t => {
  const { bookId, ch1, ch5, charA, item } = await setupBook(t);

  const canonEv = ledger.commitEvent(bookId, {
    title: '正典初始状态',
    chapter_id: ch1,
    story_time_order: 10,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '青云城' },
      { change_kind: 'world_entity_state', subject_ref: String(item.id), field_key: 'status', new_value: '完好' },
    ],
  }).event;

  const canonDownstream = ledger.commitEvent(bookId, {
    title: '正典后续事件',
    chapter_id: ch5,
    story_time_order: 50,
    changes: [],
  }).event;

  const branch = branches.createBranch(bookId, {
    name: '假设分支一',
    fork_chapter_id: ch1,
    fork_story_time_order: 10,
  });

  const branchEv1 = branches.commitBranchEvent(bookId, branch.id, {
    title: '分支探险',
    chapter_id: ch1,
    story_time_order: 20,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '北漠' },
      { change_kind: 'world_entity_state', subject_ref: String(item.id), field_key: 'status', new_value: '受损' },
    ],
  }).event;

  const branchEv2 = branches.commitBranchEvent(bookId, branch.id, {
    title: '分支后续',
    chapter_id: ch5,
    story_time_order: 30,
    causal_edges: [{ source_event_id: branchEv1.id, edge_type: 'caused_by' }],
    changes: [],
  }).event;

  // Even if a branch-scoped edge points from branchEv1 to canonDownstream, canonDownstream must never be flagged.
  causalGraph.createCausalEdge(bookId, {
    source_event_id: branchEv1.id,
    target_event_id: canonDownstream.id,
    edge_type: 'enables',
    branch_id: branch.id,
  });

  const wmBefore = db.all('SELECT projection_name, rebuilt_at, checksum FROM projection_watermarks WHERE book_id = ? ORDER BY projection_name', [bookId]);

  const corrected = ledger.correctEvent(bookId, branchEv1.id, {
    title: '分支探险（修正）',
    chapter_id: ch1,
    story_time_order: 20,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '南海' },
      { change_kind: 'world_entity_state', subject_ref: String(item.id), field_key: 'status', new_value: '遗失' },
    ],
  });

  assert.equal(corrected.event.branch_id, branch.id);
  assert.equal(corrected.projection, null);
  assert.deepEqual(corrected.flagged_downstream_event_ids, [branchEv2.id]);

  // Main canon projections must remain untouched
  const charStates = ledger.getCurrentStates(bookId, charA);
  assert.equal(charStates.find(s => s.field_key === 'location').value, '青云城');
  const entStates = worldEntities.getEntityCurrentStates(bookId, item.id);
  assert.equal(entStates.find(s => s.field_key === 'status').value, '完好');

  // Canon downstream must NOT be flagged, while branch downstream IS flagged
  assert.equal(ledger.getEvent(bookId, canonDownstream.id).causal_review_needed, 0);
  assert.equal(ledger.getEvent(bookId, branchEv2.id).causal_review_needed, 1);

  // Watermarks were not rebuilt for main canon
  const wmAfterCorrect = db.all('SELECT projection_name, rebuilt_at, checksum FROM projection_watermarks WHERE book_id = ? ORDER BY projection_name', [bookId]);
  assert.deepEqual(wmAfterCorrect, wmBefore);

  // Now retract the corrected branch event
  const retracted = ledger.retractEvent(bookId, corrected.event.id, { reason: '分支内撤销' });
  assert.equal(retracted.event.branch_id, branch.id);
  assert.equal(retracted.projection, null);
  assert.equal(ledger.getEvent(bookId, canonEv.id).branch_id, null);
  assert.equal(ledger.getEvent(bookId, canonDownstream.id).causal_review_needed, 0);

  const wmAfterRetract = db.all('SELECT projection_name, rebuilt_at, checksum FROM projection_watermarks WHERE book_id = ? ORDER BY projection_name', [bookId]);
  assert.deepEqual(wmAfterRetract, wmBefore);
});

test('Requirement 2: causalGraph createsCycle, getDownstreamImpact, and flagDownstreamEvents are branch-scoped and respect tombstones', async t => {
  const { bookId, ch1, ch5 } = await setupBook(t);

  const c1 = ledger.commitEvent(bookId, { title: '正典A', chapter_id: ch1, story_time_order: 10, changes: [] }).event;
  const c2 = ledger.commitEvent(bookId, { title: '正典B', chapter_id: ch5, story_time_order: 20, changes: [] }).event;
  const c3 = ledger.commitEvent(bookId, { title: '正典C', chapter_id: ch5, story_time_order: 30, changes: [] }).event;

  // Canonical edge c1 -> c2
  causalGraph.createCausalEdge(bookId, { source_event_id: c1.id, target_event_id: c2.id, edge_type: 'caused_by' });

  const branchA = branches.createBranch(bookId, { name: '分支A' });
  const branchB = branches.createBranch(bookId, { name: '分支B' });

  // Branch A adds edge c2 -> c3
  causalGraph.createCausalEdge(bookId, {
    source_event_id: c2.id,
    target_event_id: c3.id,
    edge_type: 'enables',
    branch_id: branchA.id,
  });

  // Branch B can add reverse edge c3 -> c2 without CAUSAL_CYCLE_DETECTED against branch A's exclusive edge
  const reverseEdgeInB = causalGraph.createCausalEdge(bookId, {
    source_event_id: c3.id,
    target_event_id: c2.id,
    edge_type: 'caused_by',
    branch_id: branchB.id,
  });
  assert.equal(reverseEdgeInB.branch_id, branchB.id);

  // Canonical cycle check ignores branch A's edge c2 -> c3, so canonical c3 -> c2 is allowed
  const canonReverse = causalGraph.createCausalEdge(bookId, {
    source_event_id: c3.id,
    target_event_id: c2.id,
    edge_type: 'enables',
  });
  assert.equal(canonReverse.branch_id, null);

  // Within branch A, c2 -> c3 exists, so adding c3 -> c2 in branch A MUST fail with CAUSAL_CYCLE_DETECTED
  // (First delete canonReverse so only branch A's c2 -> c3 is in play)
  causalGraph.deleteCausalEdge(bookId, canonReverse.id);
  assert.throws(
    () => causalGraph.createCausalEdge(bookId, {
      source_event_id: c3.id,
      target_event_id: c2.id,
      edge_type: 'caused_by',
      branch_id: branchA.id,
    }),
    err => err.code === 'CAUSAL_CYCLE_DETECTED'
  );

  // Tombstoning c2 in branch B excludes inherited canonical edge c1 -> c2 from branch B's impact & cycle check
  branches.tombstoneCanonicalEvent(bookId, branchB.id, c2.id, '分支B中移除正典B');
  const impactInB = causalGraph.getDownstreamImpact(bookId, c1.id, { branch_id: branchB.id });
  assert.deepEqual(impactInB.downstream_event_ids, []);

  // In canonical view, c1 -> c2 is still intact and ignores branch A's c2 -> c3
  const impactInCanon = causalGraph.getDownstreamImpact(bookId, c1.id);
  assert.deepEqual(impactInCanon.downstream_event_ids, [c2.id]);
});

test('Requirement 3: auditCharacterStates reports zero false entity_projection_mismatch when active branches mutate entities', async t => {
  const { bookId, ch1, ch5, item } = await setupBook(t);

  // Canonical entity state at story_time 200 (ch1) and flashback at story_time 50 (ch5)
  ledger.commitEvent(bookId, {
    title: '正典令牌现世',
    chapter_id: ch1,
    story_time_order: 200,
    changes: [
      { change_kind: 'world_entity_state', subject_ref: String(item.id), field_key: 'status', new_value: '完好' },
    ],
  });
  ledger.commitEvent(bookId, {
    title: '回忆：十年前锻造中',
    chapter_id: ch5,
    story_time_order: 50,
    changes: [
      { change_kind: 'world_entity_state', subject_ref: String(item.id), field_key: 'status', new_value: '封印' },
    ],
  });

  // Active branch mutates the same entity
  const branch = branches.createBranch(bookId, { name: '令牌破碎分支' });
  branches.commitBranchEvent(bookId, branch.id, {
    title: '分支令牌损毁',
    chapter_id: ch5,
    story_time_order: 300,
    changes: [
      { change_kind: 'world_entity_state', subject_ref: String(item.id), field_key: 'status', new_value: '损毁' },
    ],
  });

  const audit = stateAudit.auditCharacterStates(bookId);
  const entityMismatches = audit.items.filter(i => i.kind === 'entity_projection_mismatch');
  assert.equal(entityMismatches.length, 0);
});

test('Requirement 4: diffBranchAgainstCanon and promoteBranchEvents preserve >200 delta events and emit tombstone retraction proposals', async t => {
  const { bookId, ch1, ch5, charA } = await setupBook(t);

  const c1 = ledger.commitEvent(bookId, {
    title: '正典事件一',
    chapter_id: ch1,
    story_time_order: 10,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '旧都' },
    ],
  }).event;
  const c2 = ledger.commitEvent(bookId, {
    title: '正典事件二',
    chapter_id: ch1,
    story_time_order: 20,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'health', new_value: '轻伤' },
    ],
  }).event;

  const branch = branches.createBranch(bookId, { name: '大规模分支' });
  branches.tombstoneCanonicalEvent(bookId, branch.id, c1.id, '分支中未曾前往旧都');
  branches.tombstoneCanonicalEvent(bookId, branch.id, c2.id, '分支中未曾受伤');

  for (let i = 1; i <= 250; i++) {
    branches.commitBranchEvent(bookId, branch.id, {
      title: `分支事件 #${i}`,
      chapter_id: ch5,
      story_time_order: 100 + i,
      narrative_sequence: i,
      changes: [],
    });
  }

  const diff = branches.diffBranchAgainstCanon(bookId, branch.id);
  assert.equal(diff.delta_events.length, 250);
  assert.deepEqual(diff.tombstoned_event_ids, [c1.id, c2.id]);

  const promoted = branches.promoteBranchEvents(bookId, branch.id);
  assert.equal(promoted.retraction_proposals.length, 2);
  assert.equal(promoted.proposals.length, 252);

  // Zero-auto-canon: canonical projections still reflect c1 and c2 before acceptance
  assert.equal(ledger.getCurrentStates(bookId, charA).find(s => s.field_key === 'location').value, '旧都');
  assert.equal(ledger.getCurrentStates(bookId, charA).find(s => s.field_key === 'health').value, '轻伤');

  // Retraction proposals are pending and supersede c1 and c2
  const supersededIds = promoted.retraction_proposals.map(p => p.supersedes_event_id).sort((a, b) => a - b);
  assert.deepEqual(supersededIds, [c1.id, c2.id]);
  for (const rp of promoted.retraction_proposals) {
    assert.equal(rp.status, 'pending');
    assert.equal(rp.changes.length, 0);
    assert.equal(rp.source_branch_id, branch.id);
  }

  // Accepting the retraction proposal for c2 retracts c2 through standard proposal acceptance
  const retractC2Proposal = promoted.retraction_proposals.find(p => p.supersedes_event_id === c2.id);
  const accepted = proposals.acceptProposal(bookId, retractC2Proposal.id);
  assert.equal(accepted.proposal.status, 'accepted');
  assert.equal(accepted.event.supersedes_event_id, c2.id);
  assert.equal(accepted.event.branch_id, null);
  assert.equal(ledger.getCurrentStates(bookId, charA).find(s => s.field_key === 'health').value, null);
});

test('Requirement 5: commitBranchEvent with validate_world_rules: true enforces active world_rules', async t => {
  const { bookId, ch1, charA } = await setupBook(t);

  // Mark character as dead in main canon
  ledger.commitEvent(bookId, {
    title: '叶青战死',
    chapter_id: ch1,
    story_time_order: 10,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'life_status', new_value: '死亡' },
    ],
  });

  const branch = branches.createBranch(bookId, { name: '规则校验分支' });

  // Without validate_world_rules, branch skips world rules by default
  const skipped = branches.commitBranchEvent(bookId, branch.id, {
    title: '分支忽略规则移动',
    chapter_id: ch1,
    story_time_order: 20,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '北境' },
    ],
  });
  assert.equal(skipped.event.branch_id, branch.id);

  // With validate_world_rules: true, active life_status_guard blocks dead character moving
  assert.throws(
    () => branches.commitBranchEvent(bookId, branch.id, {
      title: '分支开启规则校验移动',
      chapter_id: ch1,
      story_time_order: 30,
      validate_world_rules: true,
      changes: [
        { change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '南荒' },
      ],
    }),
    err => err.code === 'WORLD_RULE_VIOLATION'
  );
});

test('Requirement 6: getAsOfState replays thread state at cutoff without future resolution leakage in narrative and story_time modes', async t => {
  const { bookId, ch1, ch5, charA } = await setupBook(t);

  const threadCh1 = threads.createThread(bookId, {
    type: 'mystery',
    title: '玉佩之谜',
    status: 'open',
    opened_chapter_id: ch1,
    character_ids: [charA],
  });
  const threadCh5 = threads.createThread(bookId, {
    type: 'foreshadow',
    title: '第五章新伏笔',
    status: 'open',
    opened_chapter_id: ch5,
    character_ids: [charA],
  });

  ledger.commitEvent(bookId, {
    title: '第一章发现玉佩',
    chapter_id: ch1,
    story_time_order: 100,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '青云城' },
    ],
  });

  // Resolve threadCh1 in chapter 5 (story_time_order = 500)
  const resolveEv = ledger.commitEvent(bookId, {
    title: '第五章揭晓玉佩身世',
    chapter_id: ch5,
    story_time_order: 500,
    changes: [
      { change_kind: 'thread_transition', subject_ref: String(threadCh1.id), field_key: 'status', new_value: 'resolved' },
    ],
  }).event;

  // Latest story_threads row is now resolved
  const latestThread = threads.getThread(bookId, threadCh1.id);
  assert.equal(latestThread.status, 'resolved');
  assert.equal(latestThread.resolved_event_id, resolveEv.id);

  // At chapter 1 (narrative mode): threadCh1 must be open with resolved_event_id: null, and threadCh5 excluded
  const asOfCh1Narrative = temporalState.getAsOfState(bookId, { as_of_chapter: ch1, mode: 'narrative' });
  const t1Narr = asOfCh1Narrative.threads.find(th => th.id === threadCh1.id);
  assert.ok(t1Narr);
  assert.equal(t1Narr.status, 'open');
  assert.equal(t1Narr.resolved_event_id, null);
  assert.equal(asOfCh1Narrative.threads.find(th => th.id === threadCh5.id), undefined);

  // At chapter 1 (story_time mode by chapter): same isolation
  const asOfCh1StoryTime = temporalState.getAsOfState(bookId, { as_of_chapter: ch1, mode: 'story_time' });
  const t1StChap = asOfCh1StoryTime.threads.find(th => th.id === threadCh1.id);
  assert.ok(t1StChap);
  assert.equal(t1StChap.status, 'open');
  assert.equal(t1StChap.resolved_event_id, null);
  assert.equal(asOfCh1StoryTime.threads.find(th => th.id === threadCh5.id), undefined);

  // At story_time 100 (story_time mode): threadCh1 must be open with resolved_event_id: null, threadCh5 excluded
  const asOfTime100 = temporalState.getAsOfState(bookId, { as_of_story_time: 100, mode: 'story_time' });
  const t1Time = asOfTime100.threads.find(th => th.id === threadCh1.id);
  assert.ok(t1Time);
  assert.equal(t1Time.status, 'open');
  assert.equal(t1Time.resolved_event_id, null);
  assert.equal(asOfTime100.threads.find(th => th.id === threadCh5.id), undefined);

  // At chapter 5 / story_time 500: threadCh1 is resolved and threadCh5 is present
  const asOfTime500 = temporalState.getAsOfState(bookId, { as_of_story_time: 500, mode: 'story_time' });
  const t1Resolved = asOfTime500.threads.find(th => th.id === threadCh1.id);
  assert.equal(t1Resolved.status, 'resolved');
  assert.equal(t1Resolved.resolved_event_id, resolveEv.id);
  assert.ok(asOfTime500.threads.find(th => th.id === threadCh5.id));
});

test('Requirement 7: worldRules.listRules and GET /:bookId/world/rules?enabled=false parse false and 0 explicitly', async t => {
  const { bookId } = await setupBook(t);
  const baseUrl = await startServer(t);

  const validGuardConfig = {
    when: { op: 'exists', path: 'change.field_key' },
    assert: { op: 'exists', path: 'change.field_key' },
  };
  const disabledRule = worldRules.createRule(bookId, {
    rule_key: 'disabled_custom_rule',
    name: '已禁用规则',
    rule_type: 'custom_guard',
    config: validGuardConfig,
    enabled: false,
  });
  const enabledRule = worldRules.createRule(bookId, {
    rule_key: 'enabled_custom_rule',
    name: '已启用规则',
    rule_type: 'custom_guard',
    config: validGuardConfig,
    enabled: true,
  });

  // Direct domain calls with string 'false', '0', boolean false
  for (const val of ['false', '0', false, 0]) {
    const rows = worldRules.listRules(bookId, { enabled: val });
    assert.ok(rows.length >= 1);
    assert.ok(rows.every(r => r.enabled === false));
    assert.ok(rows.some(r => r.id === disabledRule.id));
    assert.ok(!rows.some(r => r.id === enabledRule.id));
  }

  // HTTP GET /:bookId/world/rules?enabled=false
  const resFalse = await fetch(`${baseUrl}/api/books/${bookId}/world/rules?enabled=false`);
  assert.equal(resFalse.status, 200);
  const bodyFalse = await resFalse.json();
  assert.ok(bodyFalse.items.length >= 1);
  assert.ok(bodyFalse.items.every(r => r.enabled === false));
  assert.ok(bodyFalse.items.some(r => r.id === disabledRule.id));
  assert.ok(!bodyFalse.items.some(r => r.id === enabledRule.id));

  // HTTP GET /:bookId/world/rules?enabled=0
  const resZero = await fetch(`${baseUrl}/api/books/${bookId}/world/rules?enabled=0`);
  assert.equal(resZero.status, 200);
  const bodyZero = await resZero.json();
  assert.ok(bodyZero.items.every(r => r.enabled === false));
  assert.ok(bodyZero.items.some(r => r.id === disabledRule.id));

  // HTTP GET /:bookId/world/rules?enabled=true
  const resTrue = await fetch(`${baseUrl}/api/books/${bookId}/world/rules?enabled=true`);
  assert.equal(resTrue.status, 200);
  const bodyTrue = await resTrue.json();
  assert.ok(bodyTrue.items.every(r => r.enabled === true));
  assert.ok(bodyTrue.items.some(r => r.id === enabledRule.id));
  assert.ok(!bodyTrue.items.some(r => r.id === disabledRule.id));
});
