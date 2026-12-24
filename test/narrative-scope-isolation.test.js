const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { narrativeScope, allowsHit, historicalStateText } = require('../server/domain/narrativeScope');
const ledger = require('../server/domain/storyLedger');
const scenes = require('../server/domain/scenes');
const branches = require('../server/domain/branches');
const epistemic = require('../server/domain/epistemic');
const threads = require('../server/domain/threads');
const { assembleDetailed } = require('../server/context');
const sceneProvider = require('../server/context/providers/scene');
const charactersProvider = require('../server/context/providers/characters');
const { searchStructured } = require('../server/evidence/structured');
const { searchEvidence } = require('../server/evidence/search');
const { resetFtsCache } = require('../server/evidence/ftsIndex');
const { resetGraphCache } = require('../server/evidence/graphRag');

async function setupWorld(t) {
  const location = createTempLocation();
  t.after(() => {
    resetFtsCache();
    resetGraphCache();
    cleanup(location);
  });
  await db.init({ filePath: location.filePath });
  resetFtsCache();
  resetGraphCache();

  const bookId = db.run(
    'INSERT INTO books (title, master_outline) VALUES (?, ?)',
    ['隔离测试书', '全书总纲剧透：最终决战在云巅开启。']
  ).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));

  const otherBookId = db.run('INSERT INTO books (title) VALUES (?)', ['另一本书']).lastInsertRowid;
  db.transaction(() => seedBook(db, otherBookId));

  const vol1 = db.run(
    'INSERT INTO volumes (book_id, title, outline, summary, sort_order) VALUES (?, ?, ?, ?, 1)',
    [bookId, '第一卷', '第一卷大纲剧透：暗月教潜伏。', '第一卷已完结概要：主角离开山村。']
  ).lastInsertRowid;
  const vol2 = db.run(
    'INSERT INTO volumes (book_id, title, outline, summary, sort_order) VALUES (?, ?, ?, ?, 2)',
    [bookId, '第二卷', '第二卷大纲剧透：黑塔崩塌。', '']
  ).lastInsertRowid;

  const ch1 = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, summary, beat, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [bookId, vol1, '第一章·初遇', '第一章正文：雪夜初遇。', '第一章摘要：雪夜初遇旧友。', '第一章节点', 1]
  ).lastInsertRowid;
  const ch2 = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, summary, beat, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [bookId, vol2, '第二章·围城', '第二章正文：北境围城激战。', '第二章摘要：北境围城大败。', '第二章节点', 2]
  ).lastInsertRowid;
  const ch3 = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, summary, beat, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [bookId, vol2, '第三章·回望', '', '', '第三章节点：写完童年回忆。', 3]
  ).lastInsertRowid;

  const otherVol = db.run('INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 1)', [otherBookId, '他卷']).lastInsertRowid;
  const otherCh = db.run('INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, 1)', [otherBookId, otherVol, '他章', '正文']).lastInsertRowid;

  const charA = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [bookId, '林青', '主角']).lastInsertRowid;
  const charB = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [bookId, '沈默', '配角']).lastInsertRowid;

  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  return { book, bookId, otherBookId, vol1, vol2, ch1, ch2, ch3, otherCh, charA, charB };
}

test('narrativeScope validates branchId/sceneId, supports non-null scope without chapterId, povCharacterId alias, POV inheritance, and isFlashback', async t => {
  const { bookId, otherBookId, ch1, ch2, ch3, otherCh, charA, charB } = await setupWorld(t);

  // Backward compatibility: omitting all optional fields with chapterId == null returns null
  assert.equal(narrativeScope(bookId, null), null);

  const otherBranch = branches.createBranch(otherBookId, { name: '他书分支' });
  const otherScene = scenes.createScene(otherBookId, { chapter_id: otherCh, title: '他书场景', story_time_order: 1 });
  const branch = branches.createBranch(bookId, { name: '假设分支A' });

  // Validation errors
  assert.throws(() => narrativeScope(bookId, ch3, null, { branchId: -1 }), err => err.code === 'VALIDATION_ERROR' && err.status === 400);
  assert.throws(() => narrativeScope(bookId, ch3, null, { branchId: 99999 }), err => err.code === 'BRANCH_NOT_FOUND' && err.status === 404);
  assert.throws(() => narrativeScope(bookId, ch3, null, { branchId: otherBranch.id }), err => err.code === 'BRANCH_NOT_FOUND' && err.status === 404);
  assert.throws(() => narrativeScope(bookId, ch3, null, { sceneId: 'abc' }), err => err.code === 'VALIDATION_ERROR' && err.status === 400);
  assert.throws(() => narrativeScope(bookId, ch3, null, { sceneId: otherScene.id }), err => err.code === 'SCENE_NOT_FOUND' && err.status === 404);

  // Scenes on timeline: ch1 (t=3), ch2 (t=20), ch3 flashback (t=5) & ch3 present (t=30)
  const sc1 = scenes.createScene(bookId, { chapter_id: ch1, title: '旧日雪夜', story_time_order: 3, pov_character_id: charA });
  scenes.createScene(bookId, { chapter_id: ch2, title: '北境大战', story_time_order: 20, pov_character_id: charB });
  const scFlashback = scenes.createScene(bookId, {
    chapter_id: ch3,
    title: '五年前的秘密',
    story_time_order: 5,
    story_time_label: '五年前冬',
    pov_character_id: charA,
    abstract_act: '揭开旧信',
  });
  const scPresent = scenes.createScene(bookId, {
    chapter_id: ch3,
    title: '重返北境',
    story_time_order: 30,
    story_time_label: '当下',
    pov_character_id: charB,
  });

  // Scene belongs to ch1, passing ch3 must fail
  assert.throws(() => narrativeScope(bookId, ch3, null, { sceneId: sc1.id }), err => err.code === 'VALIDATION_ERROR' && err.status === 400);

  // Non-null scope when chapterId == null with branchId or sceneId
  const branchOnlyScope = narrativeScope(bookId, null, null, { branch_id: branch.id });
  assert.ok(branchOnlyScope);
  assert.equal(branchOnlyScope.branchId, branch.id);
  assert.equal(branchOnlyScope.chapterId, null);

  const sceneOnlyScope = narrativeScope(bookId, null, null, { scene_id: scFlashback.id });
  assert.ok(sceneOnlyScope);
  assert.equal(sceneOnlyScope.sceneId, scFlashback.id);
  assert.equal(sceneOnlyScope.storyTimeOrder, 5);
  assert.equal(sceneOnlyScope.isFlashback, true);
  assert.equal(sceneOnlyScope.epistemicMode, 'omniscient');

  // POV inheritance from scene.pov_character_id when epistemicMode === 'pov' without explicit viewer
  const inheritedPovScope = narrativeScope(bookId, ch3, null, {
    sceneId: scFlashback.id,
    epistemicMode: 'pov',
  });
  assert.equal(inheritedPovScope.epistemicMode, 'pov');
  assert.equal(inheritedPovScope.viewerCharacterId, charA);
  assert.equal(inheritedPovScope.isFlashback, true);
  assert.equal(inheritedPovScope.storyTimeOrder, 5);
  assert.equal(inheritedPovScope.scene.title, '五年前的秘密');

  // Explicit povCharacterId overrides scene.pov_character_id
  const explicitPovAlias = narrativeScope(bookId, ch3, null, {
    sceneId: scFlashback.id,
    pov_character_id: charB,
  });
  assert.equal(explicitPovAlias.epistemicMode, 'pov');
  assert.equal(explicitPovAlias.viewerCharacterId, charB);

  // Present-day scene on latest chapter is NOT a flashback
  const presentScope = narrativeScope(bookId, ch3, null, { sceneId: scPresent.id });
  assert.equal(presentScope.isFlashback, false);
  assert.equal(presentScope.storyTimeOrder, 30);
});

test('allowsHit enforces storyTimeOrder even when chapterId is allowed, and enforces branch/tombstone isolation', async t => {
  const { bookId, ch1, ch2, ch3 } = await setupWorld(t);

  const evCanon = ledger.commitEvent(bookId, {
    title: '正典旧事',
    chapter_id: ch1,
    story_time_order: 3,
    changes: [],
  }).event;
  const evFutureTime = ledger.commitEvent(bookId, {
    title: '第二章晚时事件',
    chapter_id: ch2,
    story_time_order: 20,
    changes: [],
  }).event;
  const scFlashback = scenes.createScene(bookId, {
    chapter_id: ch3,
    title: '闪回',
    story_time_order: 5,
  });

  const branchA = branches.createBranch(bookId, { name: '分支A' });
  const branchB = branches.createBranch(bookId, { name: '分支B' });
  branches.tombstoneCanonicalEvent(bookId, branchA.id, evCanon.id, '分支A撤销此事件');

  // Flashback scope on latest chapter ch3 (allowedIds includes ch1, ch2, ch3)
  const fbScope = narrativeScope(bookId, ch3, null, { sceneId: scFlashback.id });
  assert.equal(fbScope.isFlashback, true);
  // Earlier storyTime passes
  assert.equal(allowsHit(fbScope, { sourceType: 'event', sourceId: String(evCanon.id), location: { chapterId: ch1, storyTimeOrder: 3 } }), true);
  // Later storyTime in an ALLOWED chapter MUST be rejected (no early return on chapterId!)
  assert.equal(allowsHit(fbScope, { sourceType: 'event', sourceId: String(evFutureTime.id), location: { chapterId: ch2, storyTimeOrder: 20 } }), false);

  // Branch scope rejects tombstoned canonical event and other-branch hits
  const branchScope = narrativeScope(bookId, ch3, null, { branchId: branchA.id });
  assert.equal(allowsHit(branchScope, { sourceType: 'event', sourceId: String(evCanon.id), location: { chapterId: ch1 } }), false);
  assert.equal(allowsHit(branchScope, { sourceType: 'event', sourceId: '999', branchId: branchB.id, location: { chapterId: ch1 } }), false);
  assert.equal(allowsHit(branchScope, { sourceType: 'event', sourceId: '998', branchId: branchA.id, location: { chapterId: ch1 } }), true);

  // Canonical scope rejects branch-only hits
  const canonScope = narrativeScope(bookId, ch3);
  assert.equal(allowsHit(canonScope, { sourceType: 'event', sourceId: '998', branchId: branchA.id, location: { chapterId: ch1 } }), false);
});

test('branch isolation & tombstone suppression across historicalStateText, epistemic POV, all context providers, and evidence retrieval', async t => {
  const { book, bookId, ch1, ch2, ch3, charA, charB } = await setupWorld(t);

  // Canonical events: ch1 sets location=青云城, ch2 sets location=黑风谷
  const ev1 = ledger.commitEvent(bookId, {
    title: '启程青云城',
    summary: '林青到达青云城',
    chapter_id: ch1,
    story_time_order: 10,
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '青云城' }],
  }).event;
  const ev2 = ledger.commitEvent(bookId, {
    title: '陷落黑风谷',
    summary: '林青被困黑风谷',
    chapter_id: ch2,
    story_time_order: 20,
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '黑风谷' }],
  }).event;

  // Canonical latest projections that must NOT leak into branch sessions
  db.run("INSERT INTO story_state (book_id, kind, content) VALUES (?, 'book_summary', '正典全书进展：黑风谷惨败')", [bookId]);
  db.run("INSERT INTO story_state (book_id, kind, content) VALUES (?, 'characters', '正典手工状态：黑风谷重伤')", [bookId]);
  threads.createThread(bookId, {
    type: 'foreshadow',
    title: '正典黑风谷伏笔',
    summary: '正典独有伏笔',
    opened_chapter_id: ch2,
  });

  // Create branch A: tombstones ev2 (黑风谷) and adds branch delta event (江南渡口)
  const branchA = branches.createBranch(bookId, { name: '江南改道线' });
  branches.tombstoneCanonicalEvent(bookId, branchA.id, ev2.id, '分支中未去黑风谷');
  const branchEv = branches.commitBranchEvent(bookId, branchA.id, {
    title: '改道江南渡口',
    summary: '林青在分支中安全抵达江南渡口',
    chapter_id: ch2,
    story_time_order: 22,
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '江南渡口' },
      { change_kind: 'character_state', subject_ref: String(charB), field_key: 'location', new_value: '江南渡口' },
    ],
  }).event;

  // Branch B event must never leak into Branch A or canon
  const branchB = branches.createBranch(bookId, { name: '漠北逃亡线' });
  branches.commitBranchEvent(bookId, branchB.id, {
    title: '远遁漠北荒原',
    summary: '林青在另一分支逃往漠北荒原',
    chapter_id: ch2,
    story_time_order: 25,
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '漠北荒原' }],
  });

  // Record witness for charA on ev1, ev2, and branchEv
  epistemic.recordWitness(bookId, { event_id: ev1.id, character_id: charA, witness_role: 'direct', chapter_id: ch1 });
  epistemic.recordWitness(bookId, { event_id: ev2.id, character_id: charA, witness_role: 'direct', chapter_id: ch2 });
  epistemic.recordWitness(bookId, { event_id: branchEv.id, character_id: charA, witness_role: 'direct', chapter_id: ch2 });

  // POV epistemic state respects branchId & tombstones
  const povBranch = narrativeScope(bookId, ch3, null, { branchId: branchA.id, epistemicMode: 'pov', povCharacterId: charA });
  assert.equal(povBranch.epistemic.witnessedEventIds.has(branchEv.id), true);
  assert.equal(povBranch.epistemic.witnessedEventIds.has(ev2.id), false, 'tombstoned canonical event must not be witnessed in branch');
  const povCanon = narrativeScope(bookId, ch3, null, { epistemicMode: 'pov', povCharacterId: charA });
  assert.equal(povCanon.epistemic.witnessedEventIds.has(branchEv.id), false, 'branch event must not leak into canonical POV');
  assert.equal(povCanon.epistemic.witnessedEventIds.has(ev2.id), true);

  // historicalStateText for branchA shows 江南渡口, hides 黑风谷 and 漠北荒原
  const branchScope = narrativeScope(bookId, ch3, null, { branchId: branchA.id });
  const histText = historicalStateText(bookId, branchScope);
  assert.ok(histText.includes('江南渡口'), 'branch delta state should appear in historicalStateText');
  assert.ok(!histText.includes('黑风谷'), 'tombstoned canonical event state must be suppressed');
  assert.ok(!histText.includes('漠北荒原'), 'other branch state must not leak');

  // Full assembleDetailed on latest chapter ch3 with branchId
  const ctx = { book, db, chapterId: ch3, branchId: branchA.id, query: '林青', systemTokenBudget: 20000 };
  const assembled = await assembleDetailed(ctx);
  assert.equal(ctx.narrativeScope.branchId, branchA.id);
  assert.ok(assembled.text.includes('江南渡口'), 'hub/memory should reflect branch delta state');
  assert.ok(!assembled.text.includes('正典全书进展：黑风谷惨败'), 'memory must suppress canonical book_summary in branch');
  assert.ok(!assembled.text.includes('正典手工状态：黑风谷重伤'), 'storyState must suppress canonical draft in branch');
  assert.ok(!assembled.text.includes('正典黑风谷伏笔'), 'threads must not leak canonical latest threads in branch');
  assert.ok(!assembled.text.includes('漠北荒原'), 'other branch events must not leak into context');
  assert.ok(!assembled.text.includes('陷落黑风谷'), 'tombstoned canonical event must not leak into retrieval/context');

  // characters.js recentRows respects branchId (charB was updated in branchA, not canon)
  const charsInBranch = charactersProvider.build({ book, db, query: '', chapterId: ch3, narrativeScope: branchScope });
  assert.ok(charsInBranch.includes('沈默'));

  // Evidence search & structured search enforce branchId + tombstones
  const structBranch = searchStructured(bookId, '林青', { narrativeScope: branchScope });
  assert.ok(structBranch.some(h => h.title.includes('改道江南渡口')));
  assert.ok(!structBranch.some(h => h.title.includes('陷落黑风谷')), 'tombstoned event must not appear in structured search');
  assert.ok(!structBranch.some(h => h.title.includes('远遁漠北荒原')), 'other branch event must not appear in structured search');

  const evSearchBranch = await searchEvidence(bookId, '林青', { chapterId: ch3, branchId: branchA.id }, { semantic: async () => [] });
  assert.ok(evSearchBranch.hits.some(h => h.title.includes('改道江南渡口')));
  assert.ok(!evSearchBranch.hits.some(h => h.title.includes('陷落黑风谷')), 'tombstoned event must not appear in searchEvidence');
  assert.ok(!evSearchBranch.hits.some(h => h.title.includes('远遁漠北荒原')), 'other branch event must not appear in searchEvidence');

  // Default canonical search (no branchId) sees 黑风谷 and never sees branch events
  const evSearchCanon = await searchEvidence(bookId, '林青', { chapterId: ch3 }, { semantic: async () => [] });
  assert.ok(evSearchCanon.hits.some(h => h.title.includes('陷落黑风谷')));
  assert.ok(!evSearchCanon.hits.some(h => h.title.includes('改道江南渡口')));
});

test('flashback scene on latest chapter enforces storyTimeOrder anti-spoiler across all 8 providers and evidence retrieval', async t => {
  const { book, bookId, ch1, ch2, ch3, charA, charB } = await setupWorld(t);

  // Ch1 (story_time=3): early event; Ch2 (story_time=20): later event
  scenes.createScene(bookId, { chapter_id: ch1, title: '山村旧事', story_time_order: 3, pov_character_id: charA });
  scenes.createScene(bookId, { chapter_id: ch2, title: '围城惨败', story_time_order: 20, pov_character_id: charB });

  // Ch3 (LATEST chapter) has TWO scenes: flashback (t=5) and present (t=30)
  const scFlashback = scenes.createScene(bookId, {
    chapter_id: ch3,
    title: '童年回想',
    story_time_order: 5,
    story_time_label: '十年前',
    pov_character_id: charA,
    abstract_act: '发现玉佩',
  });
  scenes.createScene(bookId, {
    chapter_id: ch3,
    title: '决战前夜',
    story_time_order: 30,
    story_time_label: '当下',
    pov_character_id: charB,
    abstract_act: '誓师出征',
  });

  ledger.commitEvent(bookId, {
    title: '山村习武',
    summary: '林青在山村练剑',
    chapter_id: ch1,
    story_time_order: 3,
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '山村' }],
  });
  ledger.commitEvent(bookId, {
    title: '北境城破',
    summary: '林青在北境重伤失明',
    chapter_id: ch2,
    story_time_order: 20,
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '北境废墟' }],
  });

  db.run("INSERT INTO story_state (book_id, kind, content) VALUES (?, 'book_summary', '全书最新摘要：北境城破之后')", [bookId]);
  db.run("INSERT INTO story_state (book_id, kind, content) VALUES (?, 'characters', '手工草稿：林青在北境失明')", [bookId]);
  threads.createThread(bookId, {
    type: 'mystery',
    title: '北境城破内鬼之谜',
    summary: '谁在北境开了城门',
    opened_chapter_id: ch2,
  });

  // Assemble on LATEST chapter ch3 with flashback sceneId
  const ctx = {
    book,
    db,
    chapterId: ch3,
    sceneId: scFlashback.id,
    query: '林青',
    systemTokenBudget: 20000,
  };
  const assembled = await assembleDetailed(ctx);

  assert.equal(ctx.narrativeScope.historical, false, 'ch3 is the latest chapter');
  assert.equal(ctx.narrativeScope.isFlashback, true, 'scene story_time_order=5 < max timeline order=30');
  assert.equal(ctx.narrativeScope.storyTimeOrder, 5);

  // 1. scene.js: focuses on active scene, shows flashback badge, hides future sibling scene 决战前夜
  assert.ok(assembled.text.includes('★ 当前激活场景：场景1《童年回想》'));
  assert.ok(assembled.text.includes('倒叙/闪回'));
  assert.ok(!assembled.text.includes('决战前夜'), 'future story-time sibling scene must not leak');

  // 2. hub.js: uses historicalStateText filtered by storyTimeOrder <= 5 (shows 山村, hides 北境废墟)
  assert.ok(assembled.text.includes('山村'));
  assert.ok(!assembled.text.includes('北境废墟'), 'future story-time character state must not leak in flashback');

  // 3. memory.js: suppresses book_summary, previousVolumes, and Ch2 summary (storyTime=20 > 5), keeps Ch1 summary (storyTime=3 <= 5)
  assert.ok(assembled.text.includes('第一章摘要：雪夜初遇旧友'));
  assert.ok(!assembled.text.includes('第二章摘要：北境围城大败'), 'prior chapter with later storyTimeOrder must be excluded in flashback');
  assert.ok(!assembled.text.includes('全书最新摘要：北境城破之后'));
  assert.ok(!assembled.text.includes('第一卷已完结概要'));

  // 4. storyState.js & threads.js: guarded against canonical latest projections
  assert.ok(!assembled.text.includes('手工草稿：林青在北境失明'));
  assert.ok(!assembled.text.includes('北境城破内鬼之谜'));

  // 5. outline.js: suppresses master_outline & volume.outline, keeps chapter beat
  assert.ok(!assembled.text.includes('全书总纲剧透'));
  assert.ok(!assembled.text.includes('第二卷大纲剧透'));
  assert.ok(assembled.text.includes('第三章节点：写完童年回忆'));

  // 6. retrieval / searchEvidence / searchStructured: excludes 北境城破 (t=20 > 5), keeps 山村习武 (t=3 <= 5)
  assert.ok(!assembled.text.includes('北境城破'), 'future story-time event must not leak via retrieval');
  const searchRes = await searchEvidence(bookId, '林青', { chapterId: ch3, sceneId: scFlashback.id }, { semantic: async () => [] });
  assert.ok(searchRes.hits.some(h => h.title.includes('山村习武')));
  assert.ok(!searchRes.hits.some(h => h.title.includes('北境城破')), 'searchEvidence must filter out events with storyTimeOrder > flashback cutoff');

  // 7. Backward compatibility: when sceneId / branchId / epistemicMode are omitted on latest chapter ch3
  const defaultCtx = { book, db, chapterId: ch3, query: '林青', systemTokenBudget: 20000 };
  const defaultOut = await assembleDetailed(defaultCtx);
  assert.equal(defaultCtx.narrativeScope.isFlashback, false);
  assert.equal(defaultCtx.narrativeScope.branchId, null);
  assert.equal(defaultCtx.narrativeScope.sceneId, null);
  assert.ok(defaultOut.text.includes('北境废墟'), 'default latest chapter uses latest canonical projection');
  assert.ok(defaultOut.text.includes('全书最新摘要：北境城破之后'));
  assert.ok(defaultOut.text.includes('北境城破内鬼之谜'));
  assert.ok(defaultOut.text.includes('全书总纲剧透'));
  // scene.js lists all chapter scenes when sceneId is unset
  const defaultSceneSection = sceneProvider.build({ book, db, chapterId: ch3, narrativeScope: defaultCtx.narrativeScope });
  assert.ok(defaultSceneSection.includes('童年回想'));
  assert.ok(defaultSceneSection.includes('决战前夜'));
});
