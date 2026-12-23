const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const ledger = require('../server/domain/storyLedger');
const relations = require('../server/domain/relations');
const worldEntities = require('../server/domain/worldEntities');
const proposals = require('../server/domain/proposals');
const threads = require('../server/domain/threads');
const { narrativeScope, historicalStateText } = require('../server/domain/narrativeScope');
const { BATCH_CHUNK_SIZE, queryInChunks } = require('../server/domain/batchQuery');

function createBook(title) {
  const id = db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid;
  db.transaction(() => seedBook(db, id));
  return id;
}

function countQueries(fn) {
  const origAll = db.all;
  const origGet = db.get;
  let allCount = 0;
  let getCount = 0;
  db.all = (...args) => {
    allCount += 1;
    return origAll.apply(db, args);
  };
  db.get = (...args) => {
    getCount += 1;
    return origGet.apply(db, args);
  };
  try {
    const result = fn();
    return { result, allCount, getCount, total: allCount + getCount };
  } finally {
    db.all = origAll;
    db.get = origGet;
  }
}

function populateBook(title, { eventCount, proposalCount, threadCount }) {
  const bookId = createBook(title);
  const vol1 = db.run(
    'INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, ?)',
    [bookId, '第一卷', 1]
  ).lastInsertRowid;
  const vol2 = db.run(
    'INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, ?)',
    [bookId, '第二卷', 2]
  ).lastInsertRowid;

  const chapters = [];
  const half = Math.max(1, Math.floor(eventCount / 2));
  for (let i = 0; i < eventCount; i += 1) {
    const volumeId = i < half ? vol1 : vol2;
    const sortOrder = i < half ? i + 1 : (i - half) + 1;
    const chapterId = db.run(
      'INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, ?)',
      [bookId, volumeId, `第${i + 1}章`, `正文内容 ${i + 1}`, sortOrder]
    ).lastInsertRowid;
    chapters.push(chapterId);
  }

  const charIds = [];
  for (let i = 0; i < 4; i += 1) {
    charIds.push(characters.createCharacter(bookId, { name: `角色${i + 1}`, role: '配角' }).character.id);
  }

  const relTypes = relations.listRelationTypes(bookId);
  const relTypeId = relTypes[0].id;
  const relPublicId = relations.generatePublicId();

  const entity = worldEntities.createEntity(bookId, {
    entity_type: 'item',
    name: '青铜钥匙',
    summary: '遗迹之门钥匙',
  });
  const entityFields = worldEntities.listEntityFields(bookId, 'item');
  const entityFieldKey = entityFields[0].field_key;

  const createdThreads = [];
  for (let i = 0; i < threadCount; i += 1) {
    const t = threads.createThread(bookId, {
      type: i % 2 === 0 ? 'foreshadow' : 'mystery',
      title: `线索 ${i + 1}`,
      summary: `线索摘要 ${i + 1}`,
      status: i % 3 === 0 ? 'progressing' : 'open',
      importance: i % 4 === 0 ? 'high' : 'normal',
      opened_chapter_id: chapters[i % chapters.length],
      character_ids: [charIds[i % charIds.length], charIds[(i + 1) % charIds.length]],
    });
    createdThreads.push(t);
  }

  const createdEvents = [];
  for (let i = 0; i < eventCount; i += 1) {
    const chId = chapters[i];
    const c1 = charIds[i % charIds.length];
    const c2 = charIds[(i + 1) % charIds.length];
    const changes = [
      {
        change_kind: 'character_state',
        subject_ref: c1,
        field_key: 'location',
        new_value: `地点-${i + 1}`,
      },
      {
        change_kind: 'character_state',
        subject_ref: c2,
        field_key: 'goal',
        new_value: `目标-${i + 1}`,
      },
    ];
    if (i === 0) {
      changes.push({
        change_kind: 'relation',
        subject_ref: relPublicId,
        field_key: 'snapshot',
        new_value: {
          character_a_id: charIds[0],
          character_b_id: charIds[1],
          relation_type_id: relTypeId,
          strength: 2,
          note: '初遇',
        },
      });
    } else if (i % 5 === 0) {
      changes.push({
        change_kind: 'relation',
        subject_ref: relPublicId,
        field_key: 'strength',
        new_value: ((i / 5) % 5) + 1,
      });
    } else {
      changes.push({
        change_kind: 'world_entity_state',
        subject_ref: entity.id,
        field_key: entityFieldKey,
        new_value: `状态-${i + 1}`,
      });
    }
    if (i % 4 === 0) {
      changes.push({
        change_kind: 'thread_transition',
        subject_ref: String(createdThreads[i % createdThreads.length].id),
        field_key: 'status',
        new_value: i % 8 === 0 ? 'progressing' : 'open',
      });
    } else {
      changes.push({
        change_kind: 'plot_event',
        subject_ref: String(bookId),
        field_key: 'plot',
        new_value: `情节推进-${i + 1}`,
      });
    }

    const committed = ledger.commitEvent(bookId, {
      title: `事件 ${i + 1}`,
      summary: `事件摘要 ${i + 1}`,
      chapter_id: chId,
      narrative_sequence: i + 1,
      importance: i % 5 === 0 ? 'high' : 'normal',
      changes,
    }, 'author', { checkOld: false, skipWorldRules: true });
    createdEvents.push(committed.event);
  }

  for (let i = 0; i < proposalCount; i += 1) {
    proposals.createProposal(bookId, {
      title: `提案 ${i + 1}`,
      summary: `提案摘要 ${i + 1}`,
      chapter_id: chapters[i % chapters.length],
      importance: i % 3 === 0 ? 'high' : 'normal',
      source_type: 'manual',
      changes: [
        {
          change_kind: 'character_state',
          subject_ref: String(charIds[i % charIds.length]),
          field_key: 'location',
          old_value: null,
          new_value: `提案地点-${i + 1}`,
        },
        {
          change_kind: 'plot_event',
          subject_ref: String(bookId),
          field_key: 'plot',
          new_value: `提案剧情-${i + 1}`,
        },
      ],
    });
  }

  return { bookId, chapters, charIds, relPublicId, entity, createdEvents, createdThreads };
}

test('all 6 story ledger paths run in O(1) SQL queries across 10-row and 200-row datasets with identical payloads and checksums', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const small = populateBook('小型台账', { eventCount: 10, proposalCount: 10, threadCount: 10 });
  const large = populateBook('大型台账', { eventCount: 200, proposalCount: 100, threadCount: 100 });

  // 1. getTimelinePage
  const smallTimeline = countQueries(() => ledger.getTimelinePage(small.bookId, { limit: 200 }));
  const largeTimeline = countQueries(() => ledger.getTimelinePage(large.bookId, { limit: 200 }));
  assert.ok(smallTimeline.total <= 5, `small getTimelinePage queries=${smallTimeline.total}`);
  assert.ok(largeTimeline.total <= 5, `large getTimelinePage queries=${largeTimeline.total}`);
  assert.equal(largeTimeline.total, smallTimeline.total, 'getTimelinePage query count must be O(1)');
  assert.equal(largeTimeline.result.items.length, 200);
  assert.equal(largeTimeline.result.total, 200);
  // Spot-check exact payload parity with single-item getEvent()
  for (const idx of [0, 50, 199]) {
    const item = largeTimeline.result.items[idx];
    assert.deepEqual(item, ledger.getEvent(large.bookId, item.id));
  }

  // 2. rebuildProjections
  const smallRebuild = countQueries(() => ledger.rebuildProjections(small.bookId));
  const largeRebuild = countQueries(() => ledger.rebuildProjections(large.bookId));
  assert.ok(smallRebuild.total <= 15, `small rebuildProjections queries=${smallRebuild.total}`);
  assert.ok(largeRebuild.total <= 15, `large rebuildProjections queries=${largeRebuild.total}`);
  assert.equal(largeRebuild.total, smallRebuild.total, 'rebuildProjections query count must be O(1)');
  // Re-running rebuildProjections yields deterministic matching checksums
  const secondRebuild = ledger.rebuildProjections(large.bookId);
  assert.equal(secondRebuild.character_state.checksum, largeRebuild.result.character_state.checksum);
  assert.equal(secondRebuild.relations.checksum, largeRebuild.result.relations.checksum);
  assert.equal(secondRebuild.world_entities.checksum, largeRebuild.result.world_entities.checksum);
  assert.equal(secondRebuild.story_threads.checksum, largeRebuild.result.story_threads.checksum);

  // 3. computeExpectedStates
  const smallExpected = countQueries(() => ledger.computeExpectedStates(small.bookId));
  const largeExpected = countQueries(() => ledger.computeExpectedStates(large.bookId));
  assert.ok(smallExpected.total <= 5, `small computeExpectedStates queries=${smallExpected.total}`);
  assert.ok(largeExpected.total <= 5, `large computeExpectedStates queries=${largeExpected.total}`);
  assert.equal(largeExpected.total, smallExpected.total, 'computeExpectedStates query count must be O(1)');
  // Verify expected states match rebuilt character_state_values projection
  const projectedRows = db.all(
    'SELECT character_id, field_key, value_json, last_event_id FROM character_state_values WHERE book_id = ?',
    [large.bookId]
  );
  assert.equal(largeExpected.result.size, projectedRows.length);
  for (const row of projectedRows) {
    const exp = largeExpected.result.get(`${row.character_id}:${row.field_key}`);
    assert.ok(exp);
    assert.deepEqual(exp.value, JSON.parse(row.value_json));
    assert.equal(exp.last_event_id, row.last_event_id);
  }

  // 4. historicalStateText
  const smallScope = narrativeScope(small.bookId, small.chapters[7]);
  const largeScope = narrativeScope(large.bookId, large.chapters[149]);
  const smallHist = countQueries(() => historicalStateText(small.bookId, smallScope));
  const largeHist = countQueries(() => historicalStateText(large.bookId, largeScope));
  assert.ok(smallHist.total <= 5, `small historicalStateText queries=${smallHist.total}`);
  assert.ok(largeHist.total <= 5, `large historicalStateText queries=${largeHist.total}`);
  assert.equal(largeHist.total, smallHist.total, 'historicalStateText query count must be O(1)');
  assert.match(largeHist.result, /【历史正典】/);
  assert.ok(!largeHist.result.includes(`chapterId=${large.chapters[199]}`), 'must not leak future chapter state');

  // 5. listProposalPage
  const smallProposals = countQueries(() => proposals.listProposalPage(small.bookId, { limit: 100 }));
  const largeProposals = countQueries(() => proposals.listProposalPage(large.bookId, { limit: 100 }));
  assert.ok(smallProposals.total <= 5, `small listProposalPage queries=${smallProposals.total}`);
  assert.ok(largeProposals.total <= 5, `large listProposalPage queries=${largeProposals.total}`);
  assert.equal(largeProposals.total, smallProposals.total, 'listProposalPage query count must be O(1)');
  assert.equal(largeProposals.result.items.length, 100);
  for (const idx of [0, 49, 99]) {
    const item = largeProposals.result.items[idx];
    assert.deepEqual(item, proposals.getProposal(large.bookId, item.id));
  }

  // 6. listThreads
  const smallThreads = countQueries(() => threads.listThreads(small.bookId));
  const largeThreads = countQueries(() => threads.listThreads(large.bookId));
  assert.ok(smallThreads.total <= 5, `small listThreads queries=${smallThreads.total}`);
  assert.ok(largeThreads.total <= 5, `large listThreads queries=${largeThreads.total}`);
  assert.equal(largeThreads.total, smallThreads.total, 'listThreads query count must be O(1)');
  assert.equal(largeThreads.result.length, 100);
  for (const idx of [0, 49, 99]) {
    const item = largeThreads.result[idx];
    assert.deepEqual(item, threads.getThread(large.bookId, item.id));
  }
});

test('batch query helper chunks IN (...) clauses at <= 500 IDs', async t => {
  const seenSizes = [];
  const ids = Array.from({ length: 1250 }, (_, idx) => idx + 1);
  const out = queryInChunks(ids, (chunk, placeholders) => {
    seenSizes.push(chunk.length);
    assert.equal(placeholders.split(',').length, chunk.length);
    return chunk.map(id => ({ id }));
  });
  assert.equal(BATCH_CHUNK_SIZE, 500);
  assert.deepEqual(seenSizes, [500, 500, 250]);
  assert.equal(out.length, 1250);

  // Also verify > 500 threads hydrates cleanly via chunked IN (...)
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('超限分块');
  const charId = characters.createCharacter(bookId, { name: '林墨' }).character.id;
  db.transaction(() => {
    const now = new Date().toISOString();
    for (let i = 0; i < 520; i += 1) {
      const tid = db.run(
        `INSERT INTO story_threads (book_id, type, title, summary, status, importance, created_at, updated_at)
         VALUES (?, 'foreshadow', ?, '', 'open', 'normal', ?, ?)`,
        [bookId, `线索-${i + 1}`, now, now]
      ).lastInsertRowid;
      db.run('INSERT INTO story_thread_characters (thread_id, character_id) VALUES (?, ?)', [tid, charId]);
    }
  });
  const listed = countQueries(() => threads.listThreads(bookId));
  assert.equal(listed.result.length, 520);
  assert.equal(listed.total, 4); // 1 ensureBook + 1 threads + 2 chunks (500 + 20)
  assert.deepEqual(listed.result[0].character_ids, [charId]);
  assert.deepEqual(listed.result[519].character_ids, [charId]);
});
