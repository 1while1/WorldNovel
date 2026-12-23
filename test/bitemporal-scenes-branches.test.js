const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const ledger = require('../server/domain/storyLedger');
const scenes = require('../server/domain/scenes');
const causalGraph = require('../server/domain/causalGraph');
const temporalState = require('../server/domain/temporalState');
const branches = require('../server/domain/branches');
const relations = require('../server/domain/relations');
const proposals = require('../server/domain/proposals');
const threads = require('../server/domain/threads');
const worldEntities = require('../server/domain/worldEntities');
const stateAudit = require('../server/domain/stateAudit');
const backup = require('../server/bookBackup');

async function setupBook(t) {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['双时态测试书']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const vol1 = db.run('INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 1)', [bookId, '第一卷']).lastInsertRowid;
  const vol2 = db.run('INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 2)', [bookId, '第二卷']).lastInsertRowid;
  const ch1 = db.run('INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, 1)', [bookId, vol1, '第一章', '正文一']).lastInsertRowid;
  const ch10 = db.run('INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, 10)', [bookId, vol1, '第十章', '正文十']).lastInsertRowid;
  const ch20 = db.run('INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, 20)', [bookId, vol1, '第二十章·回忆', '正文二十']).lastInsertRowid;
  const v2Ch1 = db.run('INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, 1)', [bookId, vol2, '二卷第一章', '二卷正文一']).lastInsertRowid;
  const v2Ch2 = db.run('INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, 2)', [bookId, vol2, '二卷第二章', '二卷正文二']).lastInsertRowid;

  const charA = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [bookId, '林青', '主角']).lastInsertRowid;
  const charB = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [bookId, '沈默', '同伴']).lastInsertRowid;
  const loc1 = worldEntities.createEntity(bookId, { entity_type: 'location', name: '北境关隘', summary: '边关要塞' }).id;
  const loc2 = worldEntities.createEntity(bookId, { entity_type: 'location', name: '南城暗巷', summary: '秘密据点' }).id;
  const relType = relations.listRelationTypes(bookId)[0];

  return { location, bookId, vol1, vol2, ch1, ch10, ch20, v2Ch1, v2Ch2, charA, charB, loc1, loc2, relType };
}

test('flashback in later chapter with earlier story_time_order preserves newer chronological character and relation state', async t => {
  const { bookId, ch1, ch10, ch20, charA, charB, relType } = await setupBook(t);
  const relId = relations.generatePublicId();

  // Ch 1 at story_time = 100
  ledger.commitEvent(bookId, {
    title: '初入江湖',
    chapter_id: ch1,
    story_time_order: 100,
    story_time_label: '元年·春',
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'health', new_value: '健康' },
      {
        change_kind: 'relation',
        subject_ref: relId,
        field_key: 'snapshot',
        new_value: { character_a_id: charA, character_b_id: charB, relation_type_id: relType.id, strength: 4, polarity: 'positive' },
      },
    ],
  });

  // Ch 10 at story_time = 200
  ledger.commitEvent(bookId, {
    title: '并肩克敌',
    chapter_id: ch10,
    story_time_order: 200,
    story_time_label: '元年·冬',
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'health', new_value: '完好' },
      { change_kind: 'relation', subject_ref: relId, field_key: 'strength', new_value: 5 },
    ],
  });

  // Ch 20 flashback scene at story_time = 50 (5 years earlier)
  const flashbackScene = scenes.createScene(bookId, {
    chapter_id: ch20,
    title: '五年前的旧伤',
    pov_character_id: charA,
    abstract_act: '林青回忆五年前遇袭重伤并与沈默初次产生隔阂',
    story_time_order: 50,
    story_time_label: '五年前·秋',
  });

  ledger.commitEvent(bookId, {
    title: '五年前遇袭重伤',
    chapter_id: ch20,
    scene_id: flashbackScene.id,
    story_time_label: '五年前·秋',
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'health', new_value: '重伤' },
      {
        change_kind: 'relation',
        subject_ref: relId,
        field_key: 'snapshot',
        new_value: { character_a_id: charA, character_b_id: charB, relation_type_id: relType.id, strength: 2, polarity: 'mixed' },
      },
    ],
  });

  // Current chronological projection must preserve Ch 10 (story_time = 200) state, NOT Ch 20 flashback!
  const currentStates = ledger.getCurrentStates(bookId, charA);
  const health = currentStates.find(s => s.field_key === 'health');
  assert.equal(health.value, '完好');

  const currentRels = relations.getRelations(bookId, charA);
  assert.equal(currentRels.length, 1);
  assert.equal(currentRels[0].strength, 5);

  // Narrative order vs story_time order on timeline
  const narrativeTimeline = ledger.getTimeline(bookId, { order_by: 'narrative' });
  assert.deepEqual(narrativeTimeline.map(e => e.title), ['初入江湖', '并肩克敌', '五年前遇袭重伤']);

  const storyTimeTimeline = ledger.getTimeline(bookId, { order_by: 'story_time' });
  assert.deepEqual(storyTimeTimeline.map(e => e.title), ['五年前遇袭重伤', '初入江湖', '并肩克敌']);

  // Historical story_time as_of query at 50 shows the flashback injury and strength 2
  const pastState = temporalState.getAsOfState(bookId, { as_of_story_time: 50 });
  assert.equal(pastState.characters[0].states.health.value, '重伤');
  assert.equal(pastState.relations[0].strength, 2);

  // Present story_time as_of query at 200 shows '完好' and strength 5
  const presentState = temporalState.getAsOfState(bookId, { as_of_story_time: 200 });
  assert.equal(presentState.characters[0].states.health.value, '完好');
  assert.equal(presentState.relations[0].strength, 5);
});

test('simultaneous multi-POV scenes align on shared story_time and multi-volume as_of isolates volumes', async t => {
  const { bookId, ch1, v2Ch1, v2Ch2, charA, charB, loc1, loc2, relType } = await setupBook(t);
  const relId = relations.generatePublicId();

  // Vol 1 Ch 1 (sort_order=1): open thread + initial state
  const thread = threads.createThread(bookId, {
    type: 'mystery',
    title: '密信来源',
    status: 'open',
    opened_chapter_id: ch1,
    character_ids: [charA],
  });
  ledger.commitEvent(bookId, {
    title: '一卷出发',
    chapter_id: ch1,
    story_time_order: 100,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '北境关隘' },
    ],
  });

  // Vol 2 Ch 1 (sort_order=1, SAME chapter sort_order as Vol 1 Ch 1!) and Vol 2 Ch 2 share story_time_order = 300
  const sceneA = scenes.createScene(bookId, {
    chapter_id: v2Ch1,
    title: '北境守城（林青视角）',
    pov_character_id: charA,
    location_entity_id: loc1,
    abstract_act: '林青在北境关隘阻击来敌',
    story_time_order: 300,
    story_time_label: '决战正午',
  });
  const sceneB = scenes.createScene(bookId, {
    chapter_id: v2Ch2,
    title: '南城截信（沈默视角）',
    pov_character_id: charB,
    location_entity_id: loc2,
    abstract_act: '沈默同时在南城暗巷截获密信真相',
    story_time_order: 300,
    story_time_label: '决战正午',
  });

  ledger.commitEvent(bookId, {
    title: '北境激战',
    scene_id: sceneA.id,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'health', new_value: '轻伤' },
    ],
  });
  ledger.commitEvent(bookId, {
    title: '截获密信',
    scene_id: sceneB.id,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charB), field_key: 'location', new_value: '南城暗巷' },
      {
        change_kind: 'relation',
        subject_ref: relId,
        field_key: 'snapshot',
        new_value: { character_a_id: charA, character_b_id: charB, relation_type_id: relType.id, strength: 5, polarity: 'positive' },
      },
      { change_kind: 'thread_transition', subject_ref: String(thread.id), field_key: 'status', new_value: 'resolved' },
    ],
  });

  // Query as_of story_time = 300 combines both simultaneous POV scenes, relations, and threads
  const simultaneous = temporalState.getAsOfState(bookId, { as_of_story_time: 300 });
  assert.equal(simultaneous.scenes.length, 2);
  assert.deepEqual(simultaneous.scenes.map(s => s.pov_character_id), [charA, charB]);
  assert.equal(simultaneous.characters.length, 2);
  assert.equal(simultaneous.relations.length, 1);
  assert.equal(simultaneous.threads.find(th => th.id === thread.id).status, 'resolved');

  // Query as_of Vol 1 Ch 1 in narrative mode must NOT leak Vol 2 Ch 1 (even though both have sort_order=1)
  const vol1AsOf = temporalState.getAsOfState(bookId, { as_of_chapter: ch1, mode: 'narrative' });
  assert.equal(vol1AsOf.characters.length, 1);
  assert.equal(vol1AsOf.characters[0].states.location.value, '北境关隘');
  assert.equal(vol1AsOf.characters[0].states.health, undefined);
  assert.equal(vol1AsOf.relations.length, 0);
});

test('zero-change plot events are valid when linked to scene or causal edge, and retconning causal parent flags downstream events', async t => {
  const { bookId, ch1, ch10, charA } = await setupBook(t);
  const sc1 = scenes.createScene(bookId, { chapter_id: ch1, title: '起誓', story_time_order: 10 });

  // Zero-change plot event linked to scene
  const e1 = ledger.commitEvent(bookId, {
    title: '秘密起誓',
    scene_id: sc1.id,
    changes: [],
  }).event;
  assert.equal(e1.scene_id, sc1.id);
  assert.equal(e1.changes.length, 0);

  // Zero-change proposal linked to scene
  const plotProp = proposals.createProposal(bookId, {
    title: '场景里程碑提案',
    scene_id: sc1.id,
    changes: [],
  });
  const acceptedPlot = proposals.acceptProposal(bookId, plotProp.id);
  assert.equal(acceptedPlot.event.scene_id, sc1.id);

  // Downstream events linked via causal edges: e1 -> e2 -> e3
  const e2 = ledger.commitEvent(bookId, {
    title: '赴约北境',
    chapter_id: ch10,
    story_time_order: 20,
    causal_edges: [{ source_event_id: e1.id, edge_type: 'caused_by', note: '因起誓而赴约' }],
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '北境' }],
  }).event;
  const e3 = ledger.commitEvent(bookId, {
    title: '揭开真相',
    chapter_id: ch10,
    story_time_order: 30,
    causal_edges: [{ source_event_id: e2.id, edge_type: 'enables', note: '抵达后才发现线索' }],
    changes: [],
  }).event;

  // Cycle detection rejects e3 -> e1
  assert.throws(
    () => causalGraph.createCausalEdge(bookId, { source_event_id: e3.id, target_event_id: e1.id, edge_type: 'caused_by' }),
    err => err.code === 'CAUSAL_CYCLE_DETECTED'
  );

  // Impact query finds both e2 (depth 1) and e3 (depth 2)
  const impact = causalGraph.getDownstreamImpact(bookId, e1.id);
  assert.deepEqual(impact.downstream_event_ids, [e2.id, e3.id]);

  // Retracting e1 flags both e2 and e3 for author review
  const retracted = ledger.retractEvent(bookId, e1.id, { reason: '改写大纲，取消起誓' });
  assert.deepEqual(retracted.flagged_downstream_event_ids, [e2.id, e3.id]);
  assert.equal(ledger.getEvent(bookId, e2.id).causal_review_needed, 1);
  assert.equal(ledger.getEvent(bookId, e3.id).causal_review_needed, 1);

  // stateAudit reports causal_review_needed issues
  stateAudit.clearAuditCache();
  const audit = stateAudit.auditCharacterStates(bookId, { issue_types: 'causal_review_needed' });
  assert.equal(audit.items.length, 2);

  // Clearing causal review flag works
  causalGraph.clearCausalReviewFlag(bookId, e2.id);
  assert.equal(ledger.getEvent(bookId, e2.id).causal_review_needed, 0);

  // Direct DELETE trigger also flags downstream events
  const e4 = ledger.commitEvent(bookId, { title: '前置触发测试', chapter_id: ch10, changes: [] }).event;
  const e5 = ledger.commitEvent(bookId, {
    title: '下游触发测试',
    chapter_id: ch10,
    causal_edges: [{ source_event_id: e4.id, edge_type: 'resolves' }],
    changes: [],
  }).event;
  db.run('DELETE FROM story_events WHERE id = ?', [e4.id]);
  assert.equal(ledger.getEvent(bookId, e5.id).causal_review_needed, 1);
});

test('timeline_branches stores sparse delta overlays without touching canon watermarks, diffs deterministically, and promotes via proposals', async t => {
  const { bookId, ch1, ch10, charA, charB, relType } = await setupBook(t);
  const relId = relations.generatePublicId();

  const sc1 = scenes.createScene(bookId, { chapter_id: ch1, title: '决战前夜', story_time_order: 100 });
  const sc2 = scenes.createScene(bookId, { chapter_id: ch10, title: '决战结局', story_time_order: 200 });

  // Canon events
  ledger.commitEvent(bookId, {
    title: '战前整备',
    scene_id: sc1.id,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'life_status', new_value: '存活' },
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'health', new_value: '健康' },
      {
        change_kind: 'relation',
        subject_ref: relId,
        field_key: 'snapshot',
        new_value: { character_a_id: charA, character_b_id: charB, relation_type_id: relType.id, strength: 4, polarity: 'positive' },
      },
    ],
  });
  const canonDeath = ledger.commitEvent(bookId, {
    title: '林青战死',
    scene_id: sc2.id,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'life_status', new_value: '死亡' },
    ],
  }).event;

  const watermarksBefore = db.all('SELECT * FROM projection_watermarks WHERE book_id = ? ORDER BY projection_name', [bookId]);

  // Fork what-if branch from sc1 (story_time_order = 100)
  const branch = branches.createBranch(bookId, {
    name: 'what-if-survives',
    description: '测试林青在决战中幸存的支线',
    fork_scene_id: sc1.id,
    fork_story_time_order: 100,
  });

  // Commit branch-scoped delta event (survives with light injury, stronger bond)
  const delta = branches.commitBranchEvent(bookId, branch.id, {
    title: '林青绝境生还',
    scene_id: sc2.id,
    story_time_order: 200,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'health', new_value: '轻伤' },
      { change_kind: 'relation', subject_ref: relId, field_key: 'strength', new_value: 5 },
    ],
  }).event;
  assert.equal(delta.branch_id, branch.id);

  // Canonical projection_watermarks and canonical state must be COMPLETELY UNTOUCHED
  const watermarksAfter = db.all('SELECT * FROM projection_watermarks WHERE book_id = ? ORDER BY projection_name', [bookId]);
  assert.deepEqual(watermarksAfter, watermarksBefore);
  assert.equal(ledger.getCurrentStates(bookId, charA).find(s => s.field_key === 'life_status').value, '死亡');
  assert.equal(relations.getRelations(bookId, charA)[0].strength, 4);

  // Branch state inherits canon up to fork (life_status='存活') and applies delta (health='轻伤', strength=5)
  const branchState = branches.getBranchState(bookId, branch.id);
  const charAState = branchState.characters.find(c => c.character_id === charA).states;
  assert.equal(charAState.life_status.value, '存活');
  assert.equal(charAState.health.value, '轻伤');
  assert.equal(branchState.relations[0].strength, 5);

  // Deterministic diff against trunk
  const diff1 = branches.diffBranchAgainstCanon(bookId, branch.id);
  const diff2 = branches.diffBranchAgainstCanon(bookId, branch.id);
  assert.deepEqual(diff1, diff2);
  assert.equal(diff1.delta_events.length, 1);
  assert.ok(diff1.character_state_diffs.some(d => d.field_key === 'life_status' && d.canon_value === '死亡' && d.branch_value === '存活'));
  assert.ok(diff1.character_state_diffs.some(d => d.field_key === 'health' && d.canon_value === '健康' && d.branch_value === '轻伤'));
  assert.equal(diff1.relation_diffs.length, 1);

  // Promote branch event -> creates pending proposal (zero auto-canon!)
  const promoted = branches.promoteBranchEvents(bookId, branch.id, { event_ids: [delta.id] });
  assert.equal(promoted.proposals.length, 1);
  assert.equal(promoted.proposals[0].status, 'pending');
  assert.equal(promoted.proposals[0].source_branch_id, branch.id);
  assert.equal(promoted.proposals[0].source_branch_event_id, delta.id);
  // Canon still untouched before explicit acceptance
  assert.equal(relations.getRelations(bookId, charA)[0].strength, 4);

  // Accepting the proposal promotes it into canon
  const accepted = proposals.acceptProposal(bookId, promoted.proposals[0].id);
  assert.equal(accepted.proposal.status, 'accepted');
  assert.equal(relations.getRelations(bookId, charA)[0].strength, 5);

  // Archiving branch blocks further writes
  branches.archiveBranch(bookId, branch.id);
  assert.throws(
    () => branches.commitBranchEvent(bookId, branch.id, { title: '归档后写入', changes: [] }),
    err => err.code === 'BRANCH_NOT_ACTIVE'
  );
  // Tombstone test on a second active branch
  const b2 = branches.createBranch(bookId, { name: 'tombstone-test' });
  branches.tombstoneCanonicalEvent(bookId, b2.id, canonDeath.id, '尝试取消战死');
  const b2State = branches.getBranchState(bookId, b2.id);
  assert.equal(b2State.characters.find(c => c.character_id === charA).states.life_status.value, '存活');
});

test('HTTP API endpoints for scenes, as-of state, causal edges, and branches work end-to-end', async t => {
  const { bookId, ch1, charA } = await setupBook(t);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}/api/books/${bookId}`;

  const req = async (method, urlPath, body) => {
    const res = await fetch(base + urlPath, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };

  // Create & list scenes
  const scRes = await req('POST', `/chapters/${ch1}/scenes`, {
    title: 'API场景一',
    pov_character_id: charA,
    abstract_act: '侦查敌情',
    story_time_order: 42,
    story_time_label: '第三日·午',
  });
  assert.equal(scRes.status, 201);
  const sceneId = scRes.json.scene.id;

  const listScRes = await req('GET', '/scenes?order_by=story_time');
  assert.equal(listScRes.status, 200);
  assert.equal(listScRes.json.items.length, 1);

  // Commit events + causal edge
  const ev1 = (await req('POST', '/ledger/events', {
    title: 'API事件1',
    scene_id: sceneId,
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '侦查点' }],
  })).json.event;
  const ev2 = (await req('POST', '/ledger/events', { title: 'API事件2', scene_id: sceneId, changes: [] })).json.event;

  const edgeRes = await req('POST', '/ledger/causal-edges', {
    source_event_id: ev1.id,
    target_event_id: ev2.id,
    edge_type: 'enables',
  });
  assert.equal(edgeRes.status, 201);

  const impactRes = await req('GET', `/ledger/events/${ev1.id}/impact`);
  assert.equal(impactRes.status, 200);
  assert.deepEqual(impactRes.json.impact.downstream_event_ids, [ev2.id]);

  // Query structured as-of state
  const asOfRes = await req('GET', '/ledger/as-of?as_of_story_time=42');
  assert.equal(asOfRes.status, 200);
  assert.equal(asOfRes.json.state.characters[0].states.location.value, '侦查点');
  assert.equal(asOfRes.json.state.scenes.length, 1);

  // Branch create -> delta event -> diff -> promote
  const brRes = await req('POST', '/branches', { name: 'api-what-if', fork_scene_id: sceneId });
  assert.equal(brRes.status, 201);
  const brId = brRes.json.branch.id;

  const brEvRes = await req('POST', `/branches/${brId}/events`, {
    title: '分支变化',
    scene_id: sceneId,
    story_time_order: 50,
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '撤退点' }],
  });
  assert.equal(brEvRes.status, 201);

  const diffRes = await req('GET', `/branches/${brId}/diff`);
  assert.equal(diffRes.status, 200);
  assert.equal(diffRes.json.diff.character_state_diffs.length, 1);

  const promRes = await req('POST', `/branches/${brId}/promote`, {});
  assert.equal(promRes.status, 201);
  assert.equal(promRes.json.proposals.length, 1);
});

test('bookBackup exports and restores scenes, causal edges, timeline_branches, and tombstones', async t => {
  const { bookId, ch1, charA, loc1 } = await setupBook(t);
  const sc = scenes.createScene(bookId, {
    chapter_id: ch1,
    title: '备份场景',
    pov_character_id: charA,
    location_entity_id: loc1,
    story_time_order: 15,
  });
  const e1 = ledger.commitEvent(bookId, { title: '主干事件1', scene_id: sc.id, changes: [] }).event;
  const e2 = ledger.commitEvent(bookId, {
    title: '主干事件2',
    scene_id: sc.id,
    causal_edges: [{ source_event_id: e1.id, edge_type: 'caused_by' }],
    changes: [],
  }).event;
  const e1Corrected = ledger.correctEvent(bookId, e1.id, {
    title: '主干事件1·修正',
    scene_id: sc.id,
    changes: [],
  }).event;
  const br = branches.createBranch(bookId, {
    name: 'backup-branch',
    fork_scene_id: sc.id,
    fork_event_id: e1.id,
  });
  const brEvent = branches.commitBranchEvent(bookId, br.id, {
    title: '分支事件',
    scene_id: sc.id,
    replaces_canonical_event_id: e2.id,
    changes: [],
  }).event;
  branches.tombstoneCanonicalEvent(bookId, br.id, e2.id, '备份墓碑');

  const nowIso = new Date().toISOString();
  db.run(
    `INSERT INTO simulation_sessions (id, book_id, book_title, premise, chapter_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'finished', ?, ?)`,
    ['sim-backup-1', bookId, '双时态测试书', '推演备份测试', ch1, nowIso, nowIso]
  );
  db.run(
    `INSERT INTO simulation_turns (sim_id, turn, observation, actions_json, resolution, created_at)
     VALUES (?, 1, '观察', '[]', '结算', ?)`,
    ['sim-backup-1', nowIso]
  );

  const exported = backup.exportBookBackup(bookId);
  db.run('DELETE FROM books WHERE id = ?', [bookId]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM scenes').n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM timeline_branches').n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM event_causal_edges').n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_sessions').n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_turns').n, 0);

  backup.restoreBookBackup(exported.file);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM timeline_branches WHERE book_id = ?', [bookId]).n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM event_causal_edges WHERE book_id = ?', [bookId]).n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM branch_event_tombstones WHERE book_id = ?', [bookId]).n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_sessions WHERE book_id = ?', [bookId]).n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_turns WHERE sim_id = ?', ['sim-backup-1']).n, 1);

  const restoredScene = db.get('SELECT * FROM scenes WHERE id = ?', [sc.id]);
  assert.equal(restoredScene.location_entity_id, loc1);
  const restoredBranch = db.get('SELECT * FROM timeline_branches WHERE id = ?', [br.id]);
  assert.equal(restoredBranch.fork_event_id, e1.id);
  const restoredCorrected = db.get('SELECT * FROM story_events WHERE id = ?', [e1Corrected.id]);
  assert.equal(restoredCorrected.supersedes_event_id, e1.id);
  const restoredBranchEvent = db.get('SELECT * FROM story_events WHERE id = ?', [brEvent.id]);
  assert.equal(restoredBranchEvent.branch_id, br.id);
  assert.equal(restoredBranchEvent.replaces_canonical_event_id, e2.id);
});

test('bookBackup invalidates columnCache when db.init() or db.close() changes connection generation', async t => {
  const loc1 = createTempLocation();
  const loc2 = createTempLocation();
  t.after(() => {
    cleanup(loc1);
    cleanup(loc2);
  });

  await db.init({ filePath: loc1.filePath });
  const genAfterFirstInit = db.getConnectionGeneration();
  assert.ok(genAfterFirstInit > 0);
  const book1 = db.run('INSERT INTO books (title) VALUES (?)', ['旧连接书籍']).lastInsertRowid;
  // Populate columnCache for `books` on DB 1 (without temp_cache_probe).
  const firstExport = backup.exportBookBackup(book1);
  assert.ok(firstExport?.file);

  db.close();
  const genAfterClose = db.getConnectionGeneration();
  assert.ok(genAfterClose > genAfterFirstInit);

  // Initialize DB 2, extend its `books` schema, and reopen via db.init() so columnCache must refresh.
  await db.init({ filePath: loc2.filePath });
  const genAfterSecondInit = db.getConnectionGeneration();
  assert.ok(genAfterSecondInit > genAfterClose);
  db.exec("ALTER TABLE books ADD COLUMN temp_cache_probe TEXT NOT NULL DEFAULT ''");
  await db.init({ filePath: loc2.filePath });
  const genAfterThirdInit = db.getConnectionGeneration();
  assert.ok(genAfterThirdInit > genAfterSecondInit);

  const book2 = db.run(
    'INSERT INTO books (title, temp_cache_probe) VALUES (?, ?)',
    ['新连接书籍', 'fresh-schema']
  ).lastInsertRowid;
  const secondExport = backup.exportBookBackup(book2);
  db.run('DELETE FROM books WHERE id = ?', [book2]);
  backup.restoreBookBackup(secondExport.file);

  const restoredBook = db.get('SELECT title, temp_cache_probe FROM books WHERE id = ?', [book2]);
  assert.equal(restoredBook.title, '新连接书籍');
  assert.equal(restoredBook.temp_cache_probe, 'fresh-schema');
});
