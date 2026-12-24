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

test('relation REST creates via story event and filters secret relations', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const bookId = createBook('关系 API');
  const lin = characters.createCharacter(bookId, { name: '角辰' }).character.id;
  const su = characters.createCharacter(bookId, { name: '苏晚' }).character.id;
  const ally = db.get(
    "SELECT id FROM relation_type_definitions WHERE book_id = ? AND type_key = 'ally'",
    [bookId]
  );
  const http = await listen(createApp());
  t.after(async () => {
    await http.close();
    cleanup(location);
  });

  const created = await json(http.baseUrl, 'POST', `/api/books/${bookId}/relations/changes`, {
    event: { title: '秘密合作' },
    relation: {
      character_a_id: lin,
      character_b_id: su,
      relation_type_id: ally.id,
      direction: 'both',
      strength: 4,
      polarity: 'mixed',
      lifecycle: 'active',
      secrecy: 'secret',
      note: '尚未公开。',
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.event.changes[0].change_kind, 'relation');

  const publicOnly = await json(
    http.baseUrl,
    'GET',
    `/api/books/${bookId}/characters/${lin}/relations?secrecy=public`
  );
  assert.equal(publicOnly.body.items.length, 0);
  const all = await json(
    http.baseUrl,
    'GET',
    `/api/books/${bookId}/characters/${lin}/relations?secrecy=all`
  );
  assert.equal(all.body.items.length, 1);
  assert.equal(all.body.items[0].polarity, 'mixed');
  assert.equal(all.body.items[0].relation_type.key, 'ally');
});

test('GET /api/books/:bookId/relations returns book-level relations with as_of_chapter filtering', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const bookId = createBook('全书关系 API');
  const a = characters.createCharacter(bookId, { name: '沈砚' }).character.id;
  const b = characters.createCharacter(bookId, { name: '林岚' }).character.id;
  const c = characters.createCharacter(bookId, { name: '周砚之' }).character.id;
  const ally = db.get(
    "SELECT id FROM relation_type_definitions WHERE book_id = ? AND type_key = 'ally'",
    [bookId]
  );
  const ch1 = db.run(
    "INSERT INTO chapters (book_id, title, sort_order) VALUES (?, '第一章', 1)",
    [bookId]
  ).lastInsertRowid;
  const ch2 = db.run(
    "INSERT INTO chapters (book_id, title, sort_order) VALUES (?, '第二章', 2)",
    [bookId]
  ).lastInsertRowid;
  const http = await listen(createApp());
  t.after(async () => {
    await http.close();
    cleanup(location);
  });

  // 1-hop: a-b in chapter 1
  const r1 = await json(http.baseUrl, 'POST', `/api/books/${bookId}/relations/changes`, {
    event: { title: '结盟', chapter_id: ch1 },
    relation: {
      character_a_id: a,
      character_b_id: b,
      relation_type_id: ally.id,
      direction: 'both',
      strength: 3,
      polarity: 'positive',
      lifecycle: 'active',
      secrecy: 'public',
    },
  });
  assert.equal(r1.status, 201);

  // 2-hop: b-c in chapter 2
  const r2 = await json(http.baseUrl, 'POST', `/api/books/${bookId}/relations/changes`, {
    event: { title: '暗线联络', chapter_id: ch2 },
    relation: {
      character_a_id: b,
      character_b_id: c,
      relation_type_id: ally.id,
      direction: 'both',
      strength: 5,
      polarity: 'neutral',
      lifecycle: 'active',
      secrecy: 'secret',
    },
  });
  assert.equal(r2.status, 201);

  // Book-level current (all secrecy) returns both edges (enabling 2-hop traversal from a)
  const bookAll = await json(
    http.baseUrl,
    'GET',
    `/api/books/${bookId}/relations?secrecy=all&lifecycle=all`
  );
  assert.equal(bookAll.status, 200);
  assert.equal(bookAll.body.items.length, 2);

  // Book-level as_of_chapter=ch1 returns only the chapter 1 edge
  const asOf1 = await json(
    http.baseUrl,
    'GET',
    `/api/books/${bookId}/relations?secrecy=all&lifecycle=all&as_of_chapter=${ch1}`
  );
  assert.equal(asOf1.status, 200);
  assert.equal(asOf1.body.items.length, 1);
  assert.equal(asOf1.body.items[0].endpoint_a.id, a);
  assert.equal(asOf1.body.items[0].endpoint_b.id, b);
});

