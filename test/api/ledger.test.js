const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('../helpers/temp-db');
const { seedBook } = require('../../server/migrations/001-character-hub');
const characters = require('../../server/domain/characters');
const { createApp } = require('../../server/app');
const { listen, json } = require('../helpers/http');

function createBook(title) {
  const id = db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid;
  db.transaction(() => seedBook(db, id));
  return id;
}

test('ledger REST creates and filters narrative events with book-scoped chapters', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const bookId = createBook('第一本');
  const otherBookId = createBook('第二本');
  const characterId = characters.createCharacter(bookId, { name: '角辰' }).character.id;
  const chapterId = db.run(
    "INSERT INTO chapters (book_id, title, sort_order) VALUES (?, '角申来信', 12)",
    [bookId]
  ).lastInsertRowid;
  const foreignChapterId = db.run(
    "INSERT INTO chapters (book_id, title, sort_order) VALUES (?, '其他书章节', 1)",
    [otherBookId]
  ).lastInsertRowid;
  const http = await listen(createApp());
  t.after(async () => {
    await http.close();
    cleanup(location);
  });

  const invalid = await json(http.baseUrl, 'POST', `/api/books/${bookId}/ledger/events`, {
    title: '跨书事件',
    chapter_id: foreignChapterId,
    changes: [{
      change_kind: 'character_state',
      subject_ref: characterId,
      field_key: 'health',
      old_value: null,
      new_value: '轻伤',
    }],
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, 'CROSS_BOOK_REFERENCE');

  const created = await json(http.baseUrl, 'POST', `/api/books/${bookId}/ledger/events`, {
    title: '角申交火',
    chapter_id: chapterId,
    paragraph_index: 7,
    narrative_sequence: 1,
    changes: [{
      change_kind: 'character_state',
      subject_ref: characterId,
      field_key: 'health',
      old_value: null,
      new_value: '轻伤',
    }],
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.event.chapter_title, '角申来信');

  const timeline = await json(
    http.baseUrl,
    'GET',
    `/api/books/${bookId}/ledger/events?character_id=${characterId}`
  );
  assert.equal(timeline.status, 200);
  assert.equal(timeline.body.items.length, 1);
  assert.equal(timeline.body.items[0].changes[0].new_value, '轻伤');

  const states = await json(
    http.baseUrl,
    'GET',
    `/api/books/${bookId}/characters/${characterId}/states`
  );
  assert.equal(states.status, 200);
  assert.equal(states.body.items.find(item => item.field_key === 'health').value, '轻伤');
});

test('extraction trigger, backfill control, revisions, discards, extraction-runs, and change_kind filter REST routes', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const proposalsDomain = require('../../server/domain/proposals');
  const backfillDomain = require('../../server/domain/backfill');
  const worldEntities = require('../../server/domain/worldEntities');

  const bookId = createBook('路由控制测试');
  const lin = characters.createCharacter(bookId, { name: '林岚' }).character.id;
  const blade = worldEntities.createEntity(bookId, { entity_type: 'item', name: '青锋剑' });
  const ch1 = db.run(
    "INSERT INTO chapters (book_id, title, content, locked, sort_order) VALUES (?, '第一章', '林岚拔出青锋剑。', 1, 1)",
    [bookId]
  ).lastInsertRowid;
  const emptyCh = db.run(
    "INSERT INTO chapters (book_id, title, content, locked, sort_order) VALUES (?, '空章', '   ', 0, 2)",
    [bookId]
  ).lastInsertRowid;

  const http = await listen(createApp());
  t.after(async () => {
    await http.close();
    cleanup(location);
  });

  // 1) POST /:bookId/chapters/:id/extract-proposals validation & schedule mode
  const emptyRes = await json(http.baseUrl, 'POST', `/api/books/${bookId}/chapters/${emptyCh}/extract-proposals`, {});
  assert.equal(emptyRes.status, 400);

  const missingCh = await json(http.baseUrl, 'POST', `/api/books/${bookId}/chapters/99999/extract-proposals`, {});
  assert.equal(missingCh.status, 404);

  const schedRes = await json(http.baseUrl, 'POST', `/api/books/${bookId}/chapters/${ch1}/extract-proposals`, {
    mode: 'schedule',
    delay_ms: 60000,
  });
  assert.equal(schedRes.status, 202);
  assert.ok(['scheduled', 'busy'].includes(schedRes.body.extraction));

  // 2) Proposals with different change_kind + revision history + job-level reject
  const pChar = proposalsDomain.createProposal(bookId, {
    title: '角色状态提案',
    chapter_id: ch1,
    job_id: 'bf_job_test_1',
    changes: [{ change_kind: 'character_state', subject_ref: lin, field_key: 'location', old_value: null, new_value: '剑阁' }],
  });
  proposalsDomain.updateProposal(bookId, pChar.id, { title: '角色状态提案（修订）', expected_revision: 1 });
  const pEntity = proposalsDomain.createProposal(bookId, {
    title: '实体状态提案',
    chapter_id: ch1,
    job_id: 'bf_job_test_1',
    changes: [{ change_kind: 'world_entity_state', subject_ref: blade.id, field_key: 'holder', old_value: null, new_value: `character:${lin}` }],
  });

  // Filter GET /:bookId/ledger/proposals?change_kind=world_entity_state
  const filtered = await json(http.baseUrl, 'GET', `/api/books/${bookId}/ledger/proposals?change_kind=world_entity_state`);
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.items.length, 1);
  assert.equal(filtered.body.items[0].id, pEntity.id);

  // GET /:bookId/ledger/proposals/:proposalId/revisions
  const revRes = await json(http.baseUrl, 'GET', `/api/books/${bookId}/ledger/proposals/${pChar.id}/revisions`);
  assert.equal(revRes.status, 200);
  assert.equal(revRes.body.items.length, 2);

  // POST /:bookId/ledger/proposals/jobs/:jobId/reject
  const rejectJobRes = await json(http.baseUrl, 'POST', `/api/books/${bookId}/ledger/proposals/jobs/bf_job_test_1/reject`, {
    review_note: '回填批次作废',
  });
  assert.equal(rejectJobRes.status, 200);
  assert.equal(rejectJobRes.body.count, 2);
  assert.equal(proposalsDomain.getProposal(bookId, pChar.id).status, 'rejected');

  // 3) Backfill status with job_id & cancel with not_running / job_mismatch / matching job_id
  const unknownStatus = await json(http.baseUrl, 'GET', `/api/books/${bookId}/ledger/backfill?job_id=bf_missing_xyz`);
  assert.equal(unknownStatus.status, 200);
  assert.equal(unknownStatus.body.status.phase, 'unknown');

  const cancelNotRunning = await json(http.baseUrl, 'POST', `/api/books/${bookId}/ledger/backfill/bf_missing_xyz/cancel`, {});
  assert.equal(cancelNotRunning.status, 200);
  assert.equal(cancelNotRunning.body.cancelled, false);
  assert.equal(cancelNotRunning.body.reason, 'not_running');

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const started = backfillDomain.startBackfill(bookId, {
    modelClient: async () => { await gate; return { content: JSON.stringify({ proposals: [] }) }; },
  });
  const activeJobId = started.status.job_id;
  const activeStatus = await json(http.baseUrl, 'GET', `/api/books/${bookId}/ledger/backfill?job_id=${activeJobId}`);
  assert.equal(activeStatus.status, 200);
  assert.equal(activeStatus.body.status.job_id, activeJobId);

  const cancelMismatch = await json(http.baseUrl, 'POST', `/api/books/${bookId}/ledger/backfill/bf_stale_other/cancel`, {});
  assert.equal(cancelMismatch.status, 200);
  assert.equal(cancelMismatch.body.cancelled, false);
  assert.equal(cancelMismatch.body.reason, 'job_mismatch');

  const cancelMatch = await json(http.baseUrl, 'POST', `/api/books/${bookId}/ledger/backfill/${activeJobId}/cancel`, {});
  assert.equal(cancelMatch.status, 200);
  assert.equal(cancelMatch.body.cancelled, true);
  assert.equal(cancelMatch.body.job_id, activeJobId);
  release();

  // 4) GET /:bookId/ledger/proposal-discards & GET /:bookId/ledger/extraction-runs
  db.run(
    `INSERT INTO proposal_discards (book_id, chapter_id, source_path, reason, expected_hash, current_hash, candidate_count, model, job_id, created_at)
     VALUES (?, ?, 'backfill', 'SOURCE_CHANGED', 'h1', 'h2', 1, 'mock', 'bf_job_test_1', ?)`,
    [bookId, ch1, new Date().toISOString()]
  );
  backfillDomain.recordExtractionRun(bookId, ch1, 'h2', 'history_backfill', 'bf_job_test_1', {
    status: 'success',
    proposal_count: 2,
  });

  const discardsRes = await json(http.baseUrl, 'GET', `/api/books/${bookId}/ledger/proposal-discards?chapter_id=${ch1}&job_id=bf_job_test_1`);
  assert.equal(discardsRes.status, 200);
  assert.equal(discardsRes.body.items.length, 1);
  assert.equal(discardsRes.body.items[0].reason, 'SOURCE_CHANGED');

  const runsRes = await json(http.baseUrl, 'GET', `/api/books/${bookId}/ledger/extraction-runs?chapter_id=${ch1}&job_id=bf_job_test_1`);
  assert.equal(runsRes.status, 200);
  assert.equal(runsRes.body.items.length, 1);
  assert.equal(runsRes.body.items[0].proposal_count, 2);

  // 404 on unknown book
  const missingBook = await json(http.baseUrl, 'GET', '/api/books/99999/ledger/proposal-discards');
  assert.equal(missingBook.status, 404);
});

