const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const characters = require('../server/domain/characters');
const worldEntities = require('../server/domain/worldEntities');
const offscreenEngine = require('../server/domain/offscreenEngine');
const epistemic = require('../server/domain/epistemic');
const worldviewProvider = require('../server/context/providers/worldview');
const { filterEventChangesForScope } = require('../server/tools/registry');
const { narrativeScope, allowsHit } = require('../server/domain/narrativeScope');

let tempLocation = null;
test.before(async () => {
  tempLocation = createTempLocation();
  await db.init({ filePath: tempLocation.filePath });
});

function seedOffscreenBook(title) {
  const bookId = Number(db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid);
  db.transaction(() => seedBook(db, bookId));
  const chapterId = Number(
    db.run(
      'INSERT INTO chapters (book_id, title, content, sort_order, revision) VALUES (?, ?, ?, 1, 1)',
      [bookId, '第一章 离城三十日', '主角启程远行。']
    ).lastInsertRowid
  );

  const protagonistRes = characters.createCharacter(bookId, {
    name: '林远',
    role: '主角',
    intro: '离城闭关三十日的游侠',
    personality: '敏锐',
  });
  const protagonist = protagonistRes.character || protagonistRes;

  const port = worldEntities.createEntity(bookId, {
    entity_type: 'location',
    name: '临江埠头',
    summary: '漕运与粮盐集散地',
  });
  const guildA = worldEntities.createEntity(bookId, {
    entity_type: 'faction',
    name: '金鼎商会',
    summary: '争夺水运货源的头部商帮',
  });
  const garrison = worldEntities.createEntity(bookId, {
    entity_type: 'faction',
    name: '江防驻军',
    summary: '驻守江岸并筹措军粮的兵马',
  });
  const riverWatch = worldEntities.createEntity(bookId, {
    entity_type: 'faction',
    name: '漕帮暗桩',
    summary: '外围盯梢与日常巡河势力',
  });

  // Initialize numeric resources on entities
  worldEntities.createEntityField(bookId, {
    entity_type: 'faction',
    field_key: 'silver',
    label: '银两',
    value_type: 'resource',
  });
  worldEntities.createEntityField(bookId, {
    entity_type: 'faction',
    field_key: 'grain',
    label: '军粮',
    value_type: 'resource',
  });
  worldEntities.adjustEntityNumericResource(bookId, guildA.id, 'silver', 1000, {
    chapter_id: chapterId,
    story_time_order: 1,
    reason: '初始库银',
  });
  worldEntities.adjustEntityNumericResource(bookId, garrison.id, 'grain', 500, {
    chapter_id: chapterId,
    story_time_order: 1,
    reason: '初始军粮',
  });

  return {
    bookId,
    chapterId,
    protagonist,
    port,
    guildA,
    garrison,
    riverWatch,
  };
}

async function withServer(fn) {
  const server = http.createServer(createApp());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test.after(() => cleanup(tempLocation));

test('Issue #71 AC1 & AC2: 30-day offscreen evolution, watermark idempotency, strict POV isolation & clue discovery', () => {
  const { bookId, chapterId, protagonist, port, guildA, garrison } = seedOffscreenBook('离屏演化-30日商战');

  // Verify numeric resource adjustment helper
  const adj = worldEntities.adjustEntityNumericResource(bookId, guildA.id, 'silver', 250, {
    chapter_id: chapterId,
    story_time_order: 1,
    reason: '初始商路回款',
  });
  assert.equal(adj.previous_value, 1000);
  assert.equal(adj.new_value, 1250);

  // Configure actor evolution profiles
  offscreenEngine.upsertActorEvolutionProfile(bookId, {
    actor_type: 'faction',
    actor_id: guildA.id,
    importance_tier: 'primary',
    goals: ['垄断临江埠头盐运货源'],
    plans: [{ step: '高价收买船主', location_id: port.id }],
    resources: { silver: 1250, cargo_share: 40 },
    offscreen_enabled: 1,
  });
  offscreenEngine.upsertActorEvolutionProfile(bookId, {
    actor_type: 'faction',
    actor_id: garrison.id,
    importance_tier: 'secondary',
    goals: ['在冬汛前筹足三十日军粮'],
    plans: [{ step: '沿江征购军粮', location_id: port.id }],
    resources: { grain: 500, silver: 600 },
    offscreen_enabled: 1,
  });

  // Run 30-day offscreen evolution while protagonist is absent
  const run1 = offscreenEngine.runOffscreenEvolution({
    bookId,
    fromDay: 1,
    toDay: 30,
    protagonistId: protagonist.id,
    protagonistLocationId: port.id,
    offscreenEnabled: true,
  });

  assert.equal(run1.skipped_by_watermark, false);
  assert.ok(run1.events.length > 0, 'expected offscreen events to be generated');
  assert.ok(run1.clues.length > 0, 'expected discoverable offscreen clues to be generated');

  // Verify chronological order, participants, resource_deltas, state_deltas
  for (let i = 1; i < run1.events.length; i += 1) {
    assert.ok(
      run1.events[i].occurred_day >= run1.events[i - 1].occurred_day,
      'offscreen events must be chronologically ordered'
    );
  }
  const sampleEvent = run1.events[0];
  assert.ok(Array.isArray(sampleEvent.participants) && sampleEvent.participants.length > 0);
  assert.equal(typeof sampleEvent.resource_deltas, 'object');
  assert.equal(typeof sampleEvent.state_deltas, 'object');

  // Watermark idempotency: re-running days 1..30 must skip without duplicating events
  const run2 = offscreenEngine.runOffscreenEvolution({
    bookId,
    fromDay: 1,
    toDay: 30,
    protagonistId: protagonist.id,
    protagonistLocationId: port.id,
    offscreenEnabled: true,
  });
  assert.equal(run2.skipped_by_watermark, true);
  assert.equal(run2.events.length, 0);
  const totalEventsAfterRerun = offscreenEngine.listOffscreenEvents(bookId);
  assert.equal(totalEventsAfterRerun.length, run1.events.length);

  // Record an origin='offscreen' world_entity_state story_event to verify POV isolation across worldview, narrativeScope & tool filter
  const ledger = require('../server/domain/storyLedger');
  const offscreenStoryEvent = ledger.commitEvent(bookId, {
    title: '金鼎商会暗中抬高临江盐价',
    summary: '主角离城期间商会暗中控盘，库银增至1800',
    chapter_id: chapterId,
    story_time_order: 2,
    origin: 'offscreen',
    changes: [{
      change_kind: 'world_entity_state',
      subject_ref: String(guildA.id),
      field_key: 'silver',
      new_value: 1800,
    }],
  }, 'offscreen_engine').event;

  // Strict POV isolation BEFORE protagonist returns to port
  const viewerStateBefore = epistemic.getViewerEpistemicState(bookId, protagonist.id);
  assert.ok(
    viewerStateBefore.hiddenOffscreenEventIds.has(offscreenStoryEvent.id),
    'undiscovered origin=offscreen story_event must be hidden from absent protagonist'
  );
  assert.ok(
    viewerStateBefore.hiddenEntityStateKeys.has(`${guildA.id}:silver`),
    'undiscovered offscreen world_entity_state must be hidden from absent protagonist'
  );

  // narrativeScope must block undiscovered offscreen story_event
  const scope = narrativeScope(bookId, chapterId, null, {
    epistemicMode: 'pov',
    viewerCharacterId: protagonist.id,
  });
  assert.equal(
    allowsHit(scope, { sourceType: 'story_event', sourceId: offscreenStoryEvent.id, origin: 'offscreen' }),
    false,
    'narrativeScope must block undiscovered offscreen story_event'
  );

  // Worldview context provider must NOT leak undiscovered offscreen entity state to protagonist
  const wvBefore = worldviewProvider.build({
    book: { id: bookId },
    db,
    query: '金鼎商会',
    chapterId,
    narrativeScope: scope,
  });
  const wvBeforeText = wvBefore ? String(wvBefore.text || '') : '';
  assert.ok(!wvBeforeText.includes('1800'), 'worldview must not leak hidden offscreen entity state value');

  // Tool scope filter must strip hidden offscreen world_entity_state changes
  const filtered = filterEventChangesForScope(
    [{ change_kind: 'world_entity_state', subject_ref: String(guildA.id), field_key: 'silver', new_value: 1800 }],
    scope
  );
  assert.equal(filtered.length, 0, 'filterEventChangesForScope must strip hidden world_entity_state changes');

  // Protagonist returns to port and discovers visible clues without re-executing offscreen events
  const discovery = offscreenEngine.discoverOffscreenClues({
    bookId,
    characterId: protagonist.id,
    locationId: port.id,
    chapterId,
    currentDay: 31,
  });
  assert.ok(discovery.clues.length > 0, 'returning protagonist should discover clues at location');
  assert.ok(discovery.beliefs.length > 0, 'discovered clues should update protagonist beliefs');

  // Offscreen event count must not increase on discovery
  assert.equal(offscreenEngine.listOffscreenEvents(bookId).length, run1.events.length);

  // After discovery, protagonist epistemic state reflects discovered offscreen beliefs
  const viewerStateAfter = epistemic.getViewerEpistemicState(bookId, protagonist.id);
  assert.ok(viewerStateAfter.allBeliefs.length > 0);
  assert.ok(viewerStateAfter.discoveredOffscreenEventIds.size > 0);
});

test('Issue #71 AC3: Tiered LOD scheduling (background 0 LLM cost), toggle off, intermediary ablation & REST routes', async () => {
  const { bookId, port, guildA, garrison, riverWatch } = seedOffscreenBook('离屏演化-分级LOD与消融');

  offscreenEngine.upsertActorEvolutionProfile(bookId, {
    actor_type: 'faction',
    actor_id: guildA.id,
    importance_tier: 'primary',
    goals: ['扩大盐引份额'],
    resources: { silver: 1000 },
    offscreen_enabled: 1,
  });
  offscreenEngine.upsertActorEvolutionProfile(bookId, {
    actor_type: 'faction',
    actor_id: garrison.id,
    importance_tier: 'secondary',
    goals: ['征集军粮'],
    resources: { grain: 500 },
    offscreen_enabled: 1,
  });
  offscreenEngine.upsertActorEvolutionProfile(bookId, {
    actor_type: 'faction',
    actor_id: riverWatch.id,
    importance_tier: 'background',
    goals: ['维持暗桩运转'],
    resources: { intel: 20 },
    offscreen_enabled: 1,
  });

  // Disabled toggle yields zero events and zero cost
  const disabledRun = offscreenEngine.runOffscreenEvolution({
    bookId,
    fromDay: 1,
    toDay: 30,
    protagonistLocationId: port.id,
    offscreenEnabled: false,
  });
  assert.equal(disabledRun.offscreen_enabled, false);
  assert.equal(disabledRun.events.length, 0);
  assert.equal(disabledRun.llm_calls, 0);
  assert.equal(disabledRun.estimated_cost_usd, 0);

  // Compare enabled vs disabled + key intermediary removal ablation (does not mutate main DB)
  const comparison = offscreenEngine.compareOffscreenEvolution({
    bookId,
    fromDay: 1,
    toDay: 30,
    protagonistLocationId: port.id,
    removeIntermediaryId: `faction:${guildA.id}`,
  });
  assert.ok(comparison.enabled.event_count > 0);
  assert.equal(comparison.disabled.event_count, 0);
  assert.equal(comparison.disabled.llm_calls, 0);
  assert.ok(comparison.delta.event_count_diff > 0);
  assert.ok(comparison.intermediary_ablation);
  assert.ok(comparison.intermediary_ablation.event_count_delta > 0);

  // Confirm compareOffscreenEvolution left main DB clean (no persisted offscreen events yet)
  assert.equal(offscreenEngine.listOffscreenEvents(bookId).length, 0);

  // Run via REST API and verify tiered LOD metrics
  await withServer(async baseUrl => {
    const runRes = await fetch(`${baseUrl}/api/books/${bookId}/offscreen/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fromDay: 1,
        toDay: 30,
        protagonistLocationId: port.id,
        offscreenEnabled: true,
      }),
    });
    assert.equal(runRes.status, 201);
    const runJson = await runRes.json();

    assert.ok(runJson.tier_breakdown.primary > runJson.tier_breakdown.secondary);
    assert.ok(runJson.tier_breakdown.background > 0);
    const bgEvents = runJson.events.filter(e => e.tier_used === 'background');
    assert.ok(bgEvents.length > 0);
    for (const ev of bgEvents) {
      assert.equal(ev.llm_calls, 0);
      assert.equal(ev.estimated_cost_usd, 0);
    }

    const wmRes = await fetch(`${baseUrl}/api/books/${bookId}/offscreen/watermarks`);
    assert.equal(wmRes.status, 200);
    const wmJson = await wmRes.json();
    assert.ok(wmJson.items.length >= 1);

    const evRes = await fetch(`${baseUrl}/api/books/${bookId}/offscreen/events`);
    assert.equal(evRes.status, 200);
    const evJson = await evRes.json();
    assert.equal(evJson.items.length, runJson.events.length);
  });
});
