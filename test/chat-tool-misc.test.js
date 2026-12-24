// 顺手修三件套回归：
//   1. compactBook 压缩输入保尾（提取纯函数 buildCompressTranscript）
//      —— 此前归档块按正序 slice(0,12000) 保头弃尾，被归档的最新内容没进摘要
//   2. grep_chapters 空关键词防护 —— split('') 会把每个字符算命中，返回整书伪结果
//   3. read_chapter 码点安全截断 —— 旧 brief 的 UTF-16 slice 会劈开代理对
const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { buildCompressTranscript } = require('../server/routes/chat');
const bookTools = require('../server/bookTools');

async function setup(t) {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['顺手修回归']).lastInsertRowid;
  return bookId;
}

test('压缩转录：超限时保尾——归档块最新的内容必须进摘要输入', () => {
  const messages = [];
  for (let i = 1; i <= 60; i++) {
    messages.push({ role: 'user', content: `第${i}轮：`.padEnd(300, `话${i}`) });
  }
  const transcript = buildCompressTranscript(messages, { total: 6000 });
  assert.ok(transcript.includes('第60轮'), '归档块最新一轮必须保留');
  assert.ok(!transcript.includes('第1轮'), '超限时最旧内容让位（保尾）');
  assert.ok(transcript.length <= 6000, '整体不超过输入上限');
});

test('压缩转录：未超限时完整保留（不裁）', () => {
  const messages = [
    { role: 'user', content: '第一轮讨论' },
    { role: 'assistant', content: 'AI 回复' },
  ];
  const transcript = buildCompressTranscript(messages);
  assert.ok(transcript.includes('作者：第一轮讨论'));
  assert.ok(transcript.includes('AI：AI 回复'));
});

test('压缩转录：单条超 500 字截断', () => {
  const messages = [{ role: 'user', content: '长'.repeat(800) }];
  const transcript = buildCompressTranscript(messages);
  assert.ok(transcript.includes('…'));
  assert.ok(!transcript.includes('长'.repeat(600)), '单条内容应被裁到 500 字');
});

test('压缩转录：显式限额边界、省略标记、关闭截断与多字节代理对安全', () => {
  // 恰好等于显式限额：不截断、不加省略号
  const exact = buildCompressTranscript([{ role: 'user', content: '字'.repeat(20) }], { perMessage: 20 });
  assert.equal(exact, '作者：' + '字'.repeat(20));
  assert.ok(!exact.includes('…'), '恰好等于限额不得追加省略号');

  // 超出显式限额 1 字：截断到 20 码点并追加省略号
  const over = buildCompressTranscript([{ role: 'assistant', content: '字'.repeat(21) }], { perMessage: 20 });
  assert.equal(over, 'AI：' + '字'.repeat(20) + '…');

  // 含多字节 emoji 的显式限额：按码点安全截断，不产生替换字符或孤立代理项
  const emojiOver = buildCompressTranscript([{ role: 'user', content: '🐉'.repeat(12) }], { perMessage: 5 });
  assert.equal(emojiOver, '作者：' + '🐉'.repeat(5) + '…');
  assert.ok(!emojiOver.includes('\uFFFD'), '显式限额截断不得劈开代理对');

  // 显式关闭单条截断（perMessage: null / 0）：完整保留首尾事实
  const longWithFacts = 'HEAD_FACT_青铜古镜' + '正文填充'.repeat(250) + 'TAIL_FACT_星图密匙';
  const unclipped = buildCompressTranscript([{ role: 'user', content: longWithFacts }], { perMessage: null, total: null });
  assert.ok(unclipped.includes('HEAD_FACT_青铜古镜'), '关闭单条截断后应保留头部事实');
  assert.ok(unclipped.includes('TAIL_FACT_星图密匙'), '关闭单条截断后应保留尾部事实');
  assert.ok(!unclipped.includes('…'), '关闭单条截断后不应出现省略标记');

  // total 保尾截断落点在多字节 emoji 中间时亦不得产生孤立低代理项
  const tailEmoji = buildCompressTranscript([{ role: 'user', content: '前' + '🐉'.repeat(20) }], { perMessage: null, total: 11 });
  assert.ok(tailEmoji.length <= 11);
  const firstCode = tailEmoji.charCodeAt(0);
  assert.ok(!(firstCode >= 0xDC00 && firstCode <= 0xDFFF), 'total 保尾切片不得留下孤立低代理项');
});

test('grep_chapters：空/空白关键词报错，不返回伪命中', async t => {
  const bookId = await setup(t);
  db.run("INSERT INTO chapters (book_id, title, content) VALUES (?, '第一章', '正文')", [bookId]);
  await assert.rejects(
    bookTools.executeRead(bookId, 'grep_chapters', { keyword: '' }),
    err => err.code === 'INVALID_ARGS'
  );
  await assert.rejects(
    bookTools.executeRead(bookId, 'grep_chapters', { keyword: '   ' }),
    err => err.code === 'INVALID_ARGS'
  );
});

test('read_chapter：maxChars 截断不劈开代理对（emoji 完整保留）', async t => {
  const bookId = await setup(t);
  const chId = db.run(
    "INSERT INTO chapters (book_id, title, content) VALUES (?, '表情章', ?)",
    [bookId, '😀'.repeat(10)]
  ).lastInsertRowid;
  const r = await bookTools.executeRead(bookId, 'read_chapter', { chapterId: chId, maxChars: 5 });
  // 5 个码点 = 5 个完整 emoji；若按 UTF-16 slice 会得到 2 个 emoji + 半个代理对
  assert.equal((r.content.match(/😀/g) || []).length, 5);
  assert.ok(!r.content.includes('\uFFFD'), '不得出现替换字符（代理对被劈开的痕迹）');
  assert.equal(r.truncated, true);
  assert.equal(r.next_cursor, 10);
  assert.ok(r.content.endsWith('😀'));
});
