const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const memory = require('../server/context/providers/memory');
const { executeRead } = require('../server/bookTools');

// Independent fixtures: four volumes with sparse sort keys and an empty draft.
// Volume IDs and chapter sort keys deliberately differ from displayed ordinals.
async function chapterDriftBook(t) {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['校准记录样本']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const volumes = ['准备记录', '采样记录', '复测记录', '归档记录'].map((title, index) =>
    db.run('INSERT INTO volumes (id, book_id, title, sort_order) VALUES (?, ?, ?, ?)', [47 + index * 3, bookId, title, 20 + index * 10]).lastInsertRowid
  );
  const chapter = (volume, title, order, content, summary = '') => db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked, summary) VALUES (?, ?, ?, ?, ?, 1, ?)',
    [bookId, volume, title, content, order, summary]
  ).lastInsertRowid;
  chapter(volumes[0], '标签核对', 4, '托盘里的标签已经核对。', '标签数量一致。');
  chapter(volumes[1], '温度采样', 3, '传感器完成了第一轮测量。', '温度记录齐全。');
  chapter(volumes[1], '湿度采样', 9, '记录员换上了一张空白表格。', '湿度记录齐全。');
  chapter(volumes[2], '零点校验', 5, '备用仪表完成了零点校验。', '零点读数正常。');
  const currentVolume = volumes[3];
  chapter(currentVolume, '读数整理', 2, '读数被抄进值班表。', '值班表已经核对。');
  chapter(currentVolume, '表格复查', 12, '空白项目已经逐项检查。');
  chapter(currentVolume, '归档签名', 24, '记录员收好夹板。校准记录结束。');
  const cNew = db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, ?, ?, ?, 0)',
    [bookId, currentVolume, '待写记录', '', 40]
  ).lastInsertRowid;
  return { bookId, currentVolume, cNew };
}

test('当前进度按目录序定位，不把卷 ID 或稀疏排序值当作章序', async t => {
  const { bookId, currentVolume, cNew } = await chapterDriftBook(t);
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const built = memory.build({ book, chapterId: cNew, db });
  assert.ok(built.includes('当前进度'));
  assert.ok(built.includes('第4卷《归档记录》·第4章《待写记录》'));
  assert.notEqual(currentVolume, 4, 'fixture must retain the ID-versus-ordinal distinction');
  assert.ok(!built.includes('第40章《待写记录》'));
});

test('空草稿使用上一有正文的章节结尾作为衔接点', async t => {
  const { bookId, cNew } = await chapterDriftBook(t);
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const built = memory.build({ book, chapterId: cNew, db });
  assert.ok(built.includes('当前章还没有内容'));
  assert.ok(built.includes('校准记录结束。'));
  assert.ok(!built.includes('已有内容（保留结尾，从此衔接） [chapterId=' + cNew + ']'));
});

test('未选章时从最后一个有正文的章节恢复衔接点', async t => {
  const { bookId } = await chapterDriftBook(t);
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const built = memory.build({ book, chapterId: null, db });
  assert.ok(built.includes('校准记录结束。'));
  assert.ok(built.includes('第4卷《归档记录》'));
});

test('list_chapters 使用显示卷序并保留全部章节', async t => {
  const { bookId } = await chapterDriftBook(t);
  const out = await executeRead(bookId, 'list_chapters', { limit: 50 });
  const names = new Set(out.items.map(item => item.volume));
  for (const name of ['第1卷·准备记录', '第2卷·采样记录', '第3卷·复测记录', '第4卷·归档记录']) {
    assert.ok(names.has(name), name);
  }
  assert.equal(out.total, 8);
});

test('多章空草稿之后仍能回溯正文，且不读取目标之后的正文', async t => {
  const { bookId, currentVolume } = await chapterDriftBook(t);
  let targetId;
  for (let index = 0; index < 11; index++) targetId = db.run(
    'INSERT INTO chapters (book_id,volume_id,title,sort_order) VALUES (?, ?, ?, ?)',
    [bookId, currentVolume, '空白记录' + index, 60 + index]
  ).lastInsertRowid;
  db.run('INSERT INTO chapters (book_id,volume_id,title,sort_order,content) VALUES (?, ?, ?, ?, ?)',
    [bookId, currentVolume, '未来记录', 90, '尚未发生的测试内容。']);
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const built = memory.build({ book, chapterId: targetId, db });
  assert.ok(built.includes('校准记录结束。'));
  assert.ok(!built.includes('尚未发生的测试内容。'));
});
