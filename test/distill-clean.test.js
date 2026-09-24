'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const clean = require('../tools/distill/clean');
const D = text => clean.cleanText(text);

// Every prose sample below was independently written for these boundaries.
test('clean: remove PUA and replacement characters without losing prose', () => {
  assert.equal(D('温\uE000室\uFFFD记录').text, '温室记录');
});

test('clean: remove HTML markup while retaining visible text', () => {
  assert.equal(D('<p>温室<span>记录</span></p>').text, '温室记录');
});

test('clean: drop URL-only lines and preserve prose surrounding an inline URL', () => {
  const pure = D('https://www.example.com/sample/1');
  assert.equal(pure.text, '');
  assert.equal(pure.stats.url, 1);
  assert.equal(D('查看详情https://www.example.com/sample，记录在此。').text, '查看详情，记录在此。');
});

test('clean: recognize site watermarks and boilerplate without using a corpus', () => {
  assert.equal(D(clean.SITE_WORDS[0]).stats.site, 1);
  assert.equal(D(clean.PIRATE_WORDS[0]).stats.pirate, 1);
  assert.equal(D(clean.SITE_WORDS[0]).text, '');
});

test('clean: remove a framed advertisement but retain neighboring prose', () => {
  const result = D(['玻璃屋里亮着一盏灯。', '=====', clean.SITE_WORDS[0], '求收藏求推荐票', '=====', '计时器响了一声。'].join('\n'));
  assert.ok(result.stats.ad_block >= 3);
  assert.equal(result.text, '玻璃屋里亮着一盏灯。\n计时器响了一声。');
});

test('clean: do not delete a prose block without strong advertisement evidence', () => {
  const text = ['玻璃屋的走廊亮着灯。', '……', '记录员推荐同事看看这份实验记录。', '……', '随后他收好了夹板。'].join('\n');
  const result = D(text);
  assert.equal(result.stats.ad_block, undefined);
  assert.ok(result.text.includes('这份实验记录'));
});

test('clean: ordinary references to books and tickets are prose', () => {
  const text = ['记录员喜欢清晨检查温室。', '同事推荐了一支新的记录笔。', '票夹里留着一张月票。', '他收藏了这本新书。'].join('\n');
  assert.equal(D(text).text, text);
  assert.deepEqual(D(text).stats, {});
});

test('clean: retain bracketed in-story display messages', () => {
  const text = ['【观察组：温度记录正常】', '【记录员：午后再次采样】', '屏幕熄灭后，计时器发出短响。'].join('\n');
  assert.equal(D(text).text, text);
  assert.deepEqual(D(text).stats, {});
});

test('clean: retain short dialogue attribution lines', () => {
  const text = ['林甲道：', '“标签已经贴好。”', '值班员问：', '“要再检查一次吗？”'].join('\n');
  assert.equal(D(text).text, text);
  assert.deepEqual(D(text).stats, {});
});

test('clean: recommendations inside prose are not author advertisements', () => {
  const text = ['林甲推荐过《玻璃温室记录》。', '同事又借走了《纸灯试验手册》。', '两本书后来都放回书架。'].join('\n');
  assert.equal(D(text).text, text);
  assert.deepEqual(D(text).stats, {});
});

test('clean: drop symbol-only lines while retaining em-dash prose', () => {
  assert.equal(D('=====\n温室记录').text, '温室记录');
  assert.equal(D('——灯亮了。').text, '——灯亮了。');
});

test('clean: drop standalone chapter-end markers', () => {
  const result = D('计时器停止了。\n（本章完）');
  assert.equal(result.stats.chapter_mark, 1);
  assert.equal(result.text, '计时器停止了。');
});

test('clean: retain a chapter-end phrase embedded in narrative', () => {
  const text = '他在纸上写下本章完三个字，然后关上本子。';
  assert.equal(D(text).text, text);
});
