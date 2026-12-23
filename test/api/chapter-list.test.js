const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('../helpers/temp-db');
const { createApp } = require('../../server/app');
const { listen, json } = require('../helpers/http');

const EXPECTED_KEYS = [
  'id',
  'book_id',
  'title',
  'content',
  'content_length',
  'summary',
  'sort_order',
  'updated_at',
  'volume_id',
  'beat',
  'drift_status',
  'drift_note',
  'locked',
  'locked_at',
  'relock_pending',
  'revision',
  'volume_title',
  'volume_sort_order',
  'indexed',
  'volume_ordinal',
  'chapter_ordinal',
  'global_ordinal',
].sort();

test('GET /:bookId/chapters projects SQL preview fields, computes ordinals in one pass, and handles edge cases', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const http = await listen(createApp());
  t.after(async () => {
    await http.close();
    cleanup(location);
  });

  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['列表性能回归']).lastInsertRowid;
  // Volume 1 is intentionally empty to ensure volume ordinals follow the book's volume table order.
  db.run('INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 1)', [bookId, '空卷']);
  const vol2 = db.run('INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 2)', [bookId, '第二卷']).lastInsertRowid;
  const vol3 = db.run('INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 3)', [bookId, '第三卷']).lastInsertRowid;

  const longContent = '甲乙丙丁戊己庚辛壬癸'.repeat(25); // 250 chars
  const chLong = db.run(
    `INSERT INTO chapters (book_id, volume_id, title, content, summary, beat, drift_status, drift_note, locked, locked_at, relock_pending, revision, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, '2026-01-01 00:00:00', 1, 4, 1)`,
    [bookId, vol2, '长正文章', longContent, '章总结', '章节点', 'ok', '无偏离']
  ).lastInsertRowid;
  const chEmpty = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, 2)',
    [bookId, vol2, '空正文章', '']
  ).lastInsertRowid;
  const chNull = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, NULL, 1)',
    [bookId, vol3, '空值正文章']
  ).lastInsertRowid;
  const chUngrouped = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, NULL, ?, ?, 1)',
    [bookId, '未分卷章', '短正文']
  ).lastInsertRowid;

  db.run(
    'INSERT INTO embeddings (book_id, chapter_id, chunk_idx, text) VALUES (?, ?, 0, ?)',
    [bookId, chLong, 'chunk']
  );

  // Spy on db.all to verify only a single query touches chapters and does not use SELECT c.*.
  const executedSql = [];
  const originalAll = db.all;
  db.all = function patchedAll(sql, params) {
    executedSql.push(sql);
    return originalAll.call(this, sql, params);
  };
  let listRes;
  try {
    listRes = await json(http.baseUrl, 'GET', `/api/books/${bookId}/chapters`);
  } finally {
    db.all = originalAll;
  }

  assert.equal(listRes.status, 200);
  const chapterQueries = executedSql.filter(sql => /\bFROM\s+chapters\b/i.test(sql));
  assert.equal(chapterQueries.length, 1, `expected exactly 1 query against chapters, got ${chapterQueries.length}`);
  assert.equal(/\bSELECT\s+c\.\*/i.test(chapterQueries[0]), false, 'chapter list query must not use SELECT c.*');

  const { chapters } = listRes.body;
  assert.equal(chapters.length, 4);

  // Verify exact response keys on every item match the schema contract.
  for (const ch of chapters) {
    assert.deepEqual(Object.keys(ch).sort(), EXPECTED_KEYS);
  }

  const [c1, c2, c3, c4] = chapters;

  // 1) Long content chapter in volume 2 (volume_ordinal=2 due to empty volume 1)
  assert.equal(c1.id, chLong);
  assert.equal(c1.book_id, bookId);
  assert.equal(c1.title, '长正文章');
  assert.equal(c1.content, longContent.slice(0, 100));
  assert.equal(c1.content.length, 100);
  assert.equal(c1.content_length, 250);
  assert.equal(c1.summary, '章总结');
  assert.equal(c1.beat, '章节点');
  assert.equal(c1.drift_status, 'ok');
  assert.equal(c1.drift_note, '无偏离');
  assert.equal(c1.locked, 1);
  assert.equal(c1.locked_at, '2026-01-01 00:00:00');
  assert.equal(c1.relock_pending, 1);
  assert.equal(c1.revision, 4);
  assert.equal(c1.volume_title, '第二卷');
  assert.equal(c1.volume_sort_order, 2);
  assert.equal(c1.indexed, 1);
  assert.equal(c1.volume_ordinal, 2);
  assert.equal(c1.chapter_ordinal, 1);
  assert.equal(c1.global_ordinal, 1);

  // 2) Empty string content chapter
  assert.equal(c2.id, chEmpty);
  assert.equal(c2.content, '');
  assert.equal(c2.content_length, 0);
  assert.equal(c2.indexed, 0);
  assert.equal(c2.volume_ordinal, 2);
  assert.equal(c2.chapter_ordinal, 2);
  assert.equal(c2.global_ordinal, 2);

  // 3) NULL content chapter in volume 3
  assert.equal(c3.id, chNull);
  assert.equal(c3.content, '');
  assert.equal(c3.content_length, 0);
  assert.equal(c3.volume_title, '第三卷');
  assert.equal(c3.volume_sort_order, 3);
  assert.equal(c3.volume_ordinal, 3);
  assert.equal(c3.chapter_ordinal, 1);
  assert.equal(c3.global_ordinal, 3);

  // 4) Ungrouped chapter (volume_id IS NULL)
  assert.equal(c4.id, chUngrouped);
  assert.equal(c4.volume_id, null);
  assert.equal(c4.volume_title, null);
  assert.equal(c4.volume_sort_order, 2147483647);
  assert.equal(c4.volume_ordinal, null);
  assert.equal(c4.chapter_ordinal, 1);
  assert.equal(c4.global_ordinal, 4);
  assert.equal(c4.content, '短正文');
  assert.equal(c4.content_length, 3);

  // Single-chapter read must still return full content.
  const detailRes = await json(http.baseUrl, 'GET', `/api/books/${bookId}/chapters/${chLong}`);
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.body.chapter.content, longContent);

  // Missing and non-numeric bookId must still return 404 via requireBook.
  const missingRes = await json(http.baseUrl, 'GET', '/api/books/999999/chapters');
  assert.equal(missingRes.status, 404);
  assert.equal(missingRes.body.error.code, 'BOOK_NOT_FOUND');

  const nanRes = await json(http.baseUrl, 'GET', '/api/books/abc/chapters');
  assert.equal(nanRes.status, 404);
  assert.equal(nanRes.body.error.code, 'BOOK_NOT_FOUND');
});
