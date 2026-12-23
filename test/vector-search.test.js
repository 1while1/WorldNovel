const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const store = require('../server/vector/store');
const { search } = require('../server/vector/search');
const { narrativeScope, allowsHit } = require('../server/domain/narrativeScope');

function referenceCosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

function normalize(arr) {
  const vec = new Float32Array(arr);
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  const norm = Math.sqrt(sum);
  if (norm > 0) {
    for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  }
  return vec;
}

async function setupBook(t, chapterCount = 4) {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['向量检索回归']).lastInsertRowid;
  const volumeId = db.run('INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 1)', [bookId, '第一卷']).lastInsertRowid;
  const chapterIds = [];
  for (let i = 1; i <= chapterCount; i++) {
    const id = db.run(
      'INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, ?)',
      [bookId, volumeId, `第${i}章`, `正文${i}`, i]
    ).lastInsertRowid;
    chapterIds.push(id);
  }
  return { bookId, chapterIds };
}

test('search preserves exact cosine parity for normalized and non-normalized vectors without leaking vector or invNorm', async t => {
  const { bookId, chapterIds } = await setupBook(t, 4);

  const rawChunks = [
    { chapterId: chapterIds[0], idx: 0, text: 'c0-low', raw: [1, 3, 0, 0] },
    { chapterId: chapterIds[0], idx: 1, text: 'c0-best', raw: [6, 2, 0, 0] },
    { chapterId: chapterIds[1], idx: 0, text: 'c1-mid', raw: [2, 2, 0, 0] },
    { chapterId: chapterIds[2], idx: 0, text: 'c2-unit', raw: [0.6, 0.8, 0, 0] },
    { chapterId: chapterIds[3], idx: 0, text: 'c3-zero', raw: [0, 0, 0, 0] },
  ];

  // Test 1: Non-normalized vectors (stored as raw scaled vectors, queried with non-normalized vector)
  for (const cid of chapterIds) {
    const chunks = rawChunks
      .filter(c => c.chapterId === cid)
      .map(c => ({ idx: c.idx, text: c.text, vector: new Float32Array(c.raw) }));
    store.saveChunks(bookId, cid, chunks);
  }

  const cachedRows = store.getByBook(bookId);
  assert.equal(cachedRows.length, rawChunks.length);
  const zeroRow = cachedRows.find(r => r.chapter_id === chapterIds[3]);
  assert.equal(zeroRow.invNorm, 0);

  const rawQuery = new Float32Array([9, 3, 0, 0]);
  const nonNormHits = await search(
    bookId,
    'query',
    { topK: 3, threshold: 0.1 },
    { embedQuery: async () => rawQuery }
  );

  // Verify per-chapter dedup, order, score parity, and no vector/invNorm leakage
  assert.deepEqual(nonNormHits.map(h => h.text), ['c0-best', 'c1-mid', 'c2-unit']);
  for (const hit of nonNormHits) {
    const src = rawChunks.find(c => c.text === hit.text);
    const expected = referenceCosine(rawQuery, new Float32Array(src.raw));
    assert.ok(Math.abs(hit.score - expected) < 1e-6, `score mismatch for ${hit.text}: ${hit.score} vs ${expected}`);
    assert.equal('vector' in hit, false, 'returned hit must not leak vector property');
    assert.equal('invNorm' in hit, false, 'returned hit must not leak invNorm property');
    assert.equal(hit.vector, undefined);
    assert.equal(hit.invNorm, undefined);
  }

  // Test 2: Unit-normalized vectors produce identical hit order and scores
  for (const cid of chapterIds) {
    const chunks = rawChunks
      .filter(c => c.chapterId === cid)
      .map(c => ({ idx: c.idx, text: c.text, vector: normalize(c.raw) }));
    store.saveChunks(bookId, cid, chunks);
  }

  const unitQuery = normalize([9, 3, 0, 0]);
  const normHits = await search(
    bookId,
    'query',
    { topK: 3, threshold: 0.1 },
    { embedQuery: async () => unitQuery }
  );

  assert.deepEqual(normHits.map(h => h.text), nonNormHits.map(h => h.text));
  for (let i = 0; i < normHits.length; i++) {
    assert.ok(Math.abs(normHits[i].score - nonNormHits[i].score) < 1e-6);
    assert.equal('vector' in normHits[i], false);
    assert.equal('invNorm' in normHits[i], false);
  }
});

test('narrativeScope exposes allowedIdSet alongside allowedIds and enforces boundaries in search and allowsHit', async t => {
  const { bookId, chapterIds } = await setupBook(t, 4);
  const scope = narrativeScope(bookId, chapterIds[1]);

  assert.ok(Array.isArray(scope.allowedIds));
  assert.deepEqual(scope.allowedIds, [chapterIds[0], chapterIds[1]]);
  assert.ok(scope.allowedIdSet instanceof Set);
  assert.equal(scope.allowedIdSet.size, 2);
  assert.equal(scope.allowedIdSet.has(chapterIds[0]), true);
  assert.equal(scope.allowedIdSet.has(chapterIds[1]), true);
  assert.equal(scope.allowedIdSet.has(chapterIds[2]), false);

  // allowsHit uses allowedIdSet when present
  assert.equal(allowsHit(scope, { location: { chapterId: chapterIds[1] } }), true);
  assert.equal(allowsHit(scope, { location: { chapterId: chapterIds[2] } }), false);

  // allowsHit falls back to allowedIds.includes when custom scope lacks allowedIdSet
  const legacyScope = { chapterId: chapterIds[1], historical: true, allowedIds: [chapterIds[0], chapterIds[1]] };
  assert.equal(allowsHit(legacyScope, { location: { chapterId: chapterIds[0] } }), true);
  assert.equal(allowsHit(legacyScope, { location: { chapterId: chapterIds[3] } }), false);

  // Save chunks across all 4 chapters (chapter 3 has highest similarity but is out of scope)
  store.saveChunks(bookId, chapterIds[0], [{ idx: 0, text: 'ch0', vector: new Float32Array([0.8, 0.6]) }]);
  store.saveChunks(bookId, chapterIds[1], [{ idx: 0, text: 'ch1', vector: new Float32Array([0.9, 0.4359]) }]);
  store.saveChunks(bookId, chapterIds[2], [{ idx: 0, text: 'ch2-future', vector: new Float32Array([1, 0]) }]);
  store.saveChunks(bookId, chapterIds[3], [{ idx: 0, text: 'ch3-future', vector: new Float32Array([1, 0]) }]);

  const hits = await search(
    bookId,
    'q',
    { narrativeScope: scope, topK: 5, threshold: 0.5 },
    { embedQuery: async () => new Float32Array([1, 0]) }
  );
  assert.deepEqual(hits.map(h => h.chapter_id), [chapterIds[1], chapterIds[0]]);

  // excludeChapterId still works together with narrativeScope
  const excludedHits = await search(
    bookId,
    'q',
    { narrativeScope: scope, excludeChapterId: chapterIds[1], topK: 5, threshold: 0.5 },
    { embedQuery: async () => new Float32Array([1, 0]) }
  );
  assert.deepEqual(excludedHits.map(h => h.chapter_id), [chapterIds[0]]);

  // Custom scope without allowedIdSet also enforces boundaries in search()
  const legacyHits = await search(
    bookId,
    'q',
    { narrativeScope: legacyScope, topK: 5, threshold: 0.5 },
    { embedQuery: async () => new Float32Array([1, 0]) }
  );
  assert.deepEqual(legacyHits.map(h => h.chapter_id), [chapterIds[1], chapterIds[0]]);
});

test('search falls back safely when cached or mocked row omits invNorm', async t => {
  const { bookId, chapterIds } = await setupBook(t, 2);
  store.saveChunks(bookId, chapterIds[0], [{ idx: 0, text: 'no-invnorm', vector: new Float32Array([3, 4]) }]);

  // Simulate a cached or mocked row without invNorm
  const rows = store.getByBook(bookId);
  delete rows[0].invNorm;

  const q = new Float32Array([6, 8]);
  const hits = await search(
    bookId,
    'q',
    { topK: 1, threshold: 0.5 },
    { embedQuery: async () => q }
  );
  assert.equal(hits.length, 1);
  assert.ok(Math.abs(hits[0].score - 1.0) < 1e-6);
  assert.equal('vector' in hits[0], false);
  assert.equal('invNorm' in hits[0], false);
});
