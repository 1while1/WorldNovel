const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const { searchDrafts } = require('../server/evidence/draftLexical');
const { searchEvidence } = require('../server/evidence/search');
const { parseAnchor, chapterAnchor } = require('../server/evidence/anchors');

function createBook(title) {
  const id = db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid;
  db.transaction(() => seedBook(db, id));
  return id;
}

test('anchors parse stable ids and draft lexical search returns paragraph offsets', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('证据');
  characters.createCharacter(bookId, {
    name: '角辰',
    aliases: [{ alias: '林舰长', alias_type: 'title' }],
  });
  const chapterId = db.run(
    `INSERT INTO chapters (book_id, title, content, sort_order, locked)
     VALUES (?, '角申来信', ?, 1, 0)`,
    [bookId, '苏晚站在角申。\n\n林舰长把旧船牌交给她。\n\n两人仍互不信任。']
  ).lastInsertRowid;
  const hits = searchDrafts(bookId, '林舰长');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sourceType, 'chapter_draft');
  assert.equal(hits[0].trustClass, 'draft');
  assert.equal(hits[0].canonicalStatus, 'noncanonical');
  assert.equal(hits[0].location.chapterId, chapterId);
  assert.equal(hits[0].location.paragraphIndex, 1);
  assert.ok(hits[0].location.charEnd > hits[0].location.charStart);
  assert.deepEqual(parseAnchor(hits[0].anchor), {
    type: 'chapter',
    id: chapterId,
    paragraphIndex: 1,
    hashPrefix: hits[0].location.revisionHash.slice(0, 8),
  });
  assert.equal(parseAnchor(chapterAnchor(chapterId, 1, hits[0].location.revisionHash)).id, chapterId);
});

test('evidence search degrades to structured and lexical without changing trust classes', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('降级');
  const character = characters.createCharacter(bookId, {
    name: '角辰',
    intro: '灰雁号的逃亡船长。',
  }).character;
  db.run(
    `INSERT INTO chapters (book_id, title, content, sort_order, locked)
     VALUES (?, '草稿章', '角辰仍然不信任苏晚。', 1, 0)`,
    [bookId]
  );

  const result = await searchEvidence(bookId, '角辰', { topK: 8 }, {
    semantic: async () => { throw new Error('model unavailable'); },
  });
  assert.deepEqual(result.degraded, ['semantic']);
  assert.ok(result.hits.some(hit => hit.sourceType === 'character' && hit.sourceId === String(character.id)));
  assert.ok(result.hits.some(hit => hit.sourceType === 'chapter_draft'));
  assert.equal(result.hits.find(hit => hit.sourceType === 'character').trustClass, 'canon');
  assert.equal(result.hits.find(hit => hit.sourceType === 'chapter_draft').trustClass, 'draft');
  assert.equal(new Set(result.hits.map(hit => hit.anchor)).size, result.hits.length);
});

test('fusion preserves source diversity and semantic final-text shape', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('融合');
  characters.createCharacter(bookId, { name: '角辰', intro: '船长' });
  const result = await searchEvidence(bookId, '角辰', { topK: 4 }, {
    semantic: async () => [{
      chapter_id: 10,
      chapter_title: '定稿章',
      paragraph_start: 2,
      char_start: 20,
      char_end: 80,
      source_revision_hash: 'abcdef012345',
      text: '角辰在定稿章中作出决定。',
      score: 0.91,
    }],
    draft: () => [],
  });
  const finalHit = result.hits.find(hit => hit.sourceType === 'chapter_final');
  assert.equal(finalHit.trustClass, 'final_text');
  assert.equal(finalHit.canonicalStatus, 'canonical');
  assert.equal(finalHit.location.paragraphIndex, 2);
});

test('parseAnchor and anchor builders support all world-model prefixes and reject invalid inputs', () => {
  const anchors = require('../server/evidence/anchors');

  assert.deepEqual(parseAnchor('belief:42'), { type: 'belief', id: 42 });
  assert.equal(anchors.belief(42), 'belief:42');

  assert.deepEqual(parseAnchor('character_state:7:life_status'), {
    type: 'character_state',
    id: 7,
    field: 'life_status',
  });
  assert.equal(anchors.characterState(7, 'life_status'), 'character_state:7:life_status');

  assert.deepEqual(parseAnchor('world_entity:9:holder'), {
    type: 'world_entity',
    id: 9,
    field: 'holder',
  });
  assert.equal(anchors.worldEntity(9, 'holder'), 'world_entity:9:holder');

  assert.deepEqual(parseAnchor('world_entity:9'), {
    type: 'world_entity',
    id: 9,
    field: null,
  });
  assert.equal(anchors.worldEntity(9), 'world_entity:9');

  assert.deepEqual(parseAnchor('relation:R1'), { type: 'relation', id: 'R1' });
  assert.deepEqual(parseAnchor('relation:rel_abc123'), { type: 'relation', id: 'rel_abc123' });
  assert.deepEqual(parseAnchor('rel:rel_abc123'), { type: 'relation', id: 'rel_abc123' });

  assert.deepEqual(parseAnchor('ledger_audit:projection_mismatch'), {
    type: 'ledger_audit',
    kind: 'projection_mismatch',
  });
  assert.equal(anchors.ledgerAudit('projection_mismatch'), 'ledger_audit:projection_mismatch');

  assert.deepEqual(parseAnchor('world_rule:11'), { type: 'world_rule', id: 11 });
  assert.equal(anchors.worldRule(11), 'world_rule:11');

  assert.deepEqual(parseAnchor('world_entity_link:7'), { type: 'world_entity_link', id: 7 });
  assert.equal(anchors.worldEntityLink(7), 'world_entity_link:7');

  for (const invalid of [
    '',
    'belief:',
    'belief:abc',
    'character_state:7',
    'character_state:7:INVALID',
    'world_entity:',
    'world_entity:abc',
    'world_rule:',
    'world_rule:abc',
    'world_entity_link:',
    'world_entity_link:abc',
    'relation:',
    'relation:bad space',
    'ledger_audit:',
    'ledger_audit:123bad',
    'unknown:1',
  ]) {
    assert.equal(parseAnchor(invalid), null, `invalid anchor ${invalid} must parse as null`);
  }
});

test('extracted proposal evidence_anchor resolves via GET /api/books/:bookId/evidence/anchors/:anchor with stale=false', async t => {
  const { createApp } = require('../server/app');
  const { listen, json } = require('./helpers/http');
  const { extractChapterProposals } = require('../server/domain/chapterSummaryProposals');
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const server = await listen(createApp());
  t.after(async () => {
    await server.close();
    cleanup(location);
  });

  const bookId = createBook('锚点解析验证');
  const hero = characters.createCharacter(bookId, { name: '林栖' }).character;
  const chapterId = db.run(
    `INSERT INTO chapters (book_id, title, content, sort_order, locked)
     VALUES (?, '第1章 雨夜来信', ?, 1, 0)`,
    [
      bookId,
      '窗外细雨绵绵，油灯摇曳不定。\n\n林栖折好密信，将旧铜印收入袖中，决定今夜动身前往南渡。\n\n门外忽然传来急促的马蹄声。',
    ]
  ).lastInsertRowid;

  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const chapter = db.get('SELECT * FROM chapters WHERE id = ?', [chapterId]);

  const extractResult = await extractChapterProposals(
    book,
    chapter,
    '林栖今夜动身前往南渡。',
    async () => ({
      content: JSON.stringify({
        proposals: [
          {
            title: '林栖前往南渡',
            summary: '林栖决定今夜动身前往南渡。',
            source_quote: '将旧铜印收入袖中，决定今夜动身前往南渡',
            changes: [
              {
                change_kind: 'character_state',
                subject_ref: String(hero.id),
                field_key: 'location',
                new_value: '南渡',
              },
            ],
          },
        ],
      }),
    })
  );

  assert.equal(extractResult.proposals.length, 1);
  const anchor = extractResult.proposals[0].evidence_anchor;
  assert.ok(anchor, 'extracted proposal must have evidence_anchor');
  const parsed = parseAnchor(anchor);
  assert.equal(parsed.type, 'chapter');
  assert.equal(parsed.id, chapterId);
  assert.equal(parsed.paragraphIndex, 1);
  assert.ok(parsed.hashPrefix && parsed.hashPrefix.length === 8);

  const res = await json(
    server.baseUrl,
    'GET',
    `/api/books/${bookId}/evidence/anchors/${encodeURIComponent(anchor)}`
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.anchor, anchor);
  assert.equal(res.body.stale, false);
  assert.match(String(res.body.quote || ''), /旧铜印/);
});

test('GET /:bookId/evidence/anchors resolves world_rule and world_entity_link with cross-book 404, POV redaction, and missing-table guard', async t => {
  const { createApp } = require('../server/app');
  const { listen, json } = require('./helpers/http');
  const worldEntities = require('../server/domain/worldEntities');
  const worldRules = require('../server/domain/worldRules');
  const epistemic = require('../server/domain/epistemic');
  const anchors = require('../server/evidence/anchors');
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const server = await listen(createApp());
  t.after(async () => {
    await server.close();
    cleanup(location);
  });

  const bookId = createBook('世界锚点书A');
  const otherBookId = createBook('世界锚点书B');
  const viewer = characters.createCharacter(bookId, { name: '林栖' }).character;

  // Create world rule & entity link
  const rule = worldRules.createRule(bookId, {
    rule_key: 'secret_seal_guard',
    name: '赤印封禁律',
    description: '只有持有赤印者方可开启暗门。',
    rule_type: 'custom_guard',
    enforcement: 'warn',
    severity: 'medium',
    config: {
      when: { op: 'eq', path: 'change.field_key', value: 'location' },
      assert: { op: 'exists', path: 'state.location' },
    },
  });
  const facA = worldEntities.createEntity(bookId, { entity_type: 'faction', name: '赤印司', summary: '掌管旧都密库' });
  const locB = worldEntities.createEntity(bookId, { entity_type: 'location', name: '玄机阁', summary: '北境藏书阁' });
  const link = worldEntities.createEntityLink(bookId, {
    source_entity_id: facA.id,
    target_entity_id: locB.id,
    link_type: 'controls',
    label: '暗中控制',
    note: '赤印司暗中控制玄机阁密室',
  });

  const ruleAnchor = anchors.worldRule(rule.id);
  const linkAnchor = anchors.worldEntityLink(link.id);

  // Omniscient resolution succeeds
  const r1 = await json(server.baseUrl, 'GET', `/api/books/${bookId}/evidence/anchors/${encodeURIComponent(ruleAnchor)}`);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.type, 'world_rule');
  assert.equal(r1.body.metadata.ruleId, rule.id);
  assert.equal(r1.body.metadata.ruleKey, 'secret_seal_guard');

  const r2 = await json(server.baseUrl, 'GET', `/api/books/${bookId}/evidence/anchors/${encodeURIComponent(linkAnchor)}`);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.type, 'world_entity_link');
  assert.equal(r2.body.metadata.linkId, link.id);
  assert.equal(r2.body.metadata.sourceEntityName, '赤印司');
  assert.equal(r2.body.metadata.targetEntityName, '玄机阁');

  // Cross-book returns 404
  const rCrossRule = await json(server.baseUrl, 'GET', `/api/books/${otherBookId}/evidence/anchors/${encodeURIComponent(ruleAnchor)}`);
  assert.equal(rCrossRule.status, 404);
  const rCrossLink = await json(server.baseUrl, 'GET', `/api/books/${otherBookId}/evidence/anchors/${encodeURIComponent(linkAnchor)}`);
  assert.equal(rCrossLink.status, 404);

  // POV secret redaction hides both rule & link mentioning secret keyword
  epistemic.upsertBelief(bookId, {
    character_id: viewer.id,
    status: 'unknown',
    fact_key: 'red_seal_secret',
    summary: '赤印司秘密',
    secret_keywords: ['赤印'],
  });
  const rPovRule = await json(
    server.baseUrl,
    'GET',
    `/api/books/${bookId}/evidence/anchors/${encodeURIComponent(ruleAnchor)}?epistemic_mode=pov&viewer_character_id=${viewer.id}`
  );
  assert.equal(rPovRule.status, 404);
  const rPovLink = await json(
    server.baseUrl,
    'GET',
    `/api/books/${bookId}/evidence/anchors/${encodeURIComponent(linkAnchor)}?epistemic_mode=pov&viewer_character_id=${viewer.id}`
  );
  assert.equal(rPovLink.status, 404);

  // Disabled rule returns 404
  worldRules.updateRule(bookId, rule.id, { enabled: false });
  const rDisabled = await json(server.baseUrl, 'GET', `/api/books/${bookId}/evidence/anchors/${encodeURIComponent(ruleAnchor)}`);
  assert.equal(rDisabled.status, 404);

  // Missing table guard returns 404 instead of 500
  db.exec('DROP TABLE world_entity_links');
  const rMissingTable = await json(server.baseUrl, 'GET', `/api/books/${bookId}/evidence/anchors/${encodeURIComponent(linkAnchor)}`);
  assert.equal(rMissingTable.status, 404);
  assert.equal(rMissingTable.body.error.code, 'EVIDENCE_NOT_FOUND');
});

