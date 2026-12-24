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

// Issue #115 回归与调用者审计：
//   - 调用者审计（2026-12）：buildCompressTranscript 仅保留在 server/conversations/compression.js
//     （及 server/routes/chat.js 兼容重导出）供兼容接口与单测使用；生产滚动压缩 compressConversation
//     已统一改用无损 token 分块 partitionMessagesIntoChunks，不再调用本函数。
//   - 显式限额契约：默认 perMessage=500 / total=12000，支持显式传 0/null 关闭截断，且在多字节/代理对边界安全。
test('Issue #115 压缩转录：显式限额边界、省略标记、opt-out 与多字节代理对安全', () => {
  // 1. perMessage 精确边界：等于限额不截断、超出 1 码点触发 '…' 省略标记
  const exactPer = buildCompressTranscript([{ role: 'user', content: '甲'.repeat(20) }], { perMessage: 20, total: 0 });
  assert.equal(exactPer, '作者：' + '甲'.repeat(20));
  assert.ok(!exactPer.includes('…'), '恰好等于 perMessage 时不得附加省略号');

  const overPer = buildCompressTranscript([{ role: 'user', content: '甲'.repeat(21) }], { perMessage: 20, total: 0 });
  assert.equal(overPer, '作者：' + '甲'.repeat(20) + '…');

  // 2. opt-out：perMessage=0 / null 与 total=0 / null 关闭截断，保留完整首尾事实
  const longWithHeadTail = 'HEAD_FACT_青铜古镜' + '中'.repeat(1200) + 'TAIL_FACT_玄铁密钥';
  const optOutZero = buildCompressTranscript([{ role: 'user', content: longWithHeadTail }], { perMessage: 0, total: 0 });
  assert.ok(optOutZero.includes('HEAD_FACT_青铜古镜') && optOutZero.includes('TAIL_FACT_玄铁密钥'));
  assert.ok(!optOutZero.includes('…'), 'opt-out (perMessage=0) 不得截断');
  const optOutNull = buildCompressTranscript([{ role: 'user', content: longWithHeadTail }], { perMessage: null, total: null });
  assert.equal(optOutNull, optOutZero);

  // 3. total 精确边界：等于 total 不裁、超出 1 码点按尾保留且不劈开代理对
  const exactTotalInput = [{ role: 'user', content: '一二三四五' }]; // '作者：一二三四五' 共 8 码点
  const exactTotal = buildCompressTranscript(exactTotalInput, { perMessage: 0, total: 8 });
  assert.equal(exactTotal, '作者：一二三四五', '恰好等于 total 码点数时不得截断');
  const overTotalByOne = buildCompressTranscript(exactTotalInput, { perMessage: 0, total: 7 });
  assert.equal(overTotalByOne, '者：一二三四五', '超出 total 1 码点时应按尾保留最后 7 码点');

  // 4. 多字节代理对安全（emoji + 扩展区汉字 𠮷）：perMessage 与 total 奇数偏移保尾均不得劈开 UTF-16 代理对
  const emojiContent = '😀'.repeat(15); // 每个 emoji 占 2 个 UTF-16 码元、1 个 Unicode 码点
  const perEmoji = buildCompressTranscript([{ role: 'user', content: emojiContent }], { perMessage: 10, total: 0 });
  assert.equal((perEmoji.match(/😀/g) || []).length, 10, 'perMessage 按码点保留 10 个完整 emoji');
  assert.ok(perEmoji.endsWith('…'));
  assert.ok(perEmoji.isWellFormed(), 'perMessage 截断结果必须是合法 UTF-16 串');
  assert.ok(!/[\uD800-\uDFFF]/.test(perEmoji.replace(/😀/g, '')), 'perMessage 截断不得残留孤立代理项');

  // 奇数 total（7）在 UTF-16 裸 slice(-7) 下会正好劈开代理对；码点安全保尾应保留完整 7 个 emoji
  const tailEmojiOdd = buildCompressTranscript([{ role: 'user', content: '前文' + '🚀'.repeat(12) }], { perMessage: 0, total: 7 });
  assert.equal(tailEmojiOdd, '🚀'.repeat(7), 'total 奇数限额保尾应按码点保留 7 个完整 emoji');
  assert.ok(tailEmojiOdd.isWellFormed(), 'total 保尾截断不得劈开代理对');
  assert.ok(!tailEmojiOdd.includes('\uFFFD'), 'total 截断不得产生替换字符');
  assert.ok(!/[\uD800-\uDFFF]/.test(tailEmojiOdd.replace(/🚀/g, '')), 'total 截断不得残留孤立代理项');

  // 混合代理对（CJK Extension B '𠮷' + emoji '🚀'）与 BMP 尾字符：裸 slice(-5) 会落在代理对中间
  const mixedTail = buildCompressTranscript([{ role: 'user', content: '前' + '𠮷🚀'.repeat(4) + '尾' }], { perMessage: 0, total: 5 });
  assert.equal(mixedTail, '𠮷🚀𠮷🚀尾', '混合代理对与 BMP 字符的保尾截断应保持码点完整');
  assert.ok(mixedTail.isWellFormed(), '混合代理对保尾截断结果必须是合法 UTF-16 串');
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
