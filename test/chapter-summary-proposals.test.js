const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const relations = require('../server/domain/relations');
const { extractChapterProposals } = require('../server/domain/chapterSummaryProposals');

test('chapter extraction creates review proposals without mutating canonical state', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['提案测试']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const characterId = characters.createCharacter(bookId, { name: '角辰' }).character.id;
  const chapterId = db.run("INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章', '角辰登上灰雁号。', 1)", [bookId]).lastInsertRowid;
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const chapter = db.get('SELECT * FROM chapters WHERE id = ?', [chapterId]);
  const model = async () => ({ content: JSON.stringify({ proposals: [{ title: '角辰登船', summary: '位置发生变化', source_quote: '角辰登上灰雁号。', confidence: 0.95, changes: [{ change_kind: 'character_state', subject_ref: String(characterId), field_key: 'location', old_value: null, new_value: '灰雁号' }] }] }) });
  const result = await extractChapterProposals(book, chapter, '角辰登船。', model);
  assert.equal(result.warning, null);
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].status, 'pending');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM story_events').n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM character_state_values').n, 0);
});

test('chapter extraction failure keeps summary workflow recoverable', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['失败测试']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const chapter = { id: db.run("INSERT INTO chapters (book_id, title, content) VALUES (?, '第一章', '正文')", [bookId]).lastInsertRowid, title: '第一章', content: '正文' };
  const result = await extractChapterProposals(db.get('SELECT * FROM books WHERE id = ?', [bookId]), chapter, '总结仍有效', async () => ({ content: 'not-json' }));
  assert.equal(result.proposals.length, 0);
  assert.match(result.warning, /提取失败/);
});

test('抽取归属校验：subject_ref 非人物表真实 id（0/不存在）的变化被丢弃且不入库', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['归属校验']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const characterId = characters.createCharacter(bookId, { name: '角辰' }).character.id;
  const chapterId = db.run("INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章', '角辰登上灰雁号。', 1)", [bookId]).lastInsertRowid;
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const chapter = db.get('SELECT * FROM chapters WHERE id = ?', [chapterId]);
  const proposalsBefore = db.get('SELECT COUNT(*) AS n FROM event_proposals').n;
  // 三条候选：subj=0 无效、subj=999 不存在、subj=真实 id 有效
  const model = async () => ({ content: JSON.stringify({ proposals: [
    { title: '无名指代', changes: [{ change_kind: 'character_state', subject_ref: '0', field_key: 'health', old_value: null, new_value: '崩溃' }] },
    { title: '幽灵角色', changes: [{ change_kind: 'character_state', subject_ref: '999', field_key: 'goal', old_value: null, new_value: '复仇' }] },
    { title: '有效变化', changes: [{ change_kind: 'character_state', subject_ref: String(characterId), field_key: 'location', old_value: null, new_value: '灰雁号' }] },
  ] }) });
  const result = await extractChapterProposals(book, chapter, '角辰登船。', model);
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].title, '有效变化');
  assert.equal(result.skippedChanges, 2);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM event_proposals').n, proposalsBefore + 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM character_state_values').n, 0);
});

test('importance 白名单外值归一化（medium→normal、HIGH→high）而非丢弃提案', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['重要性归一']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const characterId = characters.createCharacter(bookId, { name: '角辰' }).character.id;
  const chapterId = db.run("INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章', '角辰登上灰雁号。', 1)", [bookId]).lastInsertRowid;
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const chapter = db.get('SELECT * FROM chapters WHERE id = ?', [chapterId]);
  const change = { change_kind: 'character_state', subject_ref: String(characterId), field_key: 'location', old_value: null, new_value: '灰雁号' };
  const model = async () => ({ content: JSON.stringify({ proposals: [
    { title: '中优先级', importance: 'medium', changes: [{ ...change, field_key: 'goal', new_value: '复仇' }] },
    { title: '大优先级', importance: 'HIGH', changes: [{ ...change, field_key: 'possession', new_value: '罗盘' }] },
    { title: '正常', changes: [{ ...change, field_key: 'health', new_value: '完好' }] },
  ] }) });
  const result = await extractChapterProposals(book, chapter, '角辰登船。', model);
  assert.equal(result.proposals.length, 3);
  assert.equal(result.warning, null);
  const byTitle = Object.fromEntries(result.proposals.map(p => [p.title, p.importance]));
  assert.equal(byTitle['中优先级'], 'normal');
  assert.equal(byTitle['大优先级'], 'high');
  assert.equal(byTitle['正常'], 'normal');
});

test('list 型字段（关键持有物）的单值自动包装为数组，接受时不再被拒', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['列表归一']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const characterId = characters.createCharacter(bookId, { name: '角辰' }).character.id;
  const chapterId = db.run("INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章', '角辰登上灰雁号。', 1)", [bookId]).lastInsertRowid;
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const chapter = db.get('SELECT * FROM chapters WHERE id = ?', [chapterId]);
  const model = async () => ({ content: JSON.stringify({ proposals: [
    { title: '持有物单值', changes: [{ change_kind: 'character_state', subject_ref: String(characterId), field_key: 'possession', old_value: null, new_value: '罗盘' }] },
    { title: '持有物数组', changes: [{ change_kind: 'character_state', subject_ref: String(characterId), field_key: 'possession', old_value: null, new_value: ['罗盘', '海图'] }] },
  ] }) });
  const result = await extractChapterProposals(book, chapter, '角辰登船。', model);
  assert.equal(result.proposals.length, 2);
  const byTitle = Object.fromEntries(result.proposals.map(p => [p.title, p]));
  assert.deepEqual(byTitle['持有物单值'].changes[0].new_value, ['罗盘']);
  assert.deepEqual(byTitle['持有物数组'].changes[0].new_value, ['罗盘', '海图']);
});

test('章节抽取保留有效关系变化并跳过非法关系变化', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['关系抽取']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const otherBookId = db.run('INSERT INTO books (title) VALUES (?)', ['他书']).lastInsertRowid;
  db.transaction(() => seedBook(db, otherBookId));

  const lin = characters.createCharacter(bookId, { name: '角辰' }).character.id;
  const su = characters.createCharacter(bookId, { name: '苏晚' }).character.id;
  const outsider = characters.createCharacter(otherBookId, { name: '外书人' }).character.id;
  const ally = relations.listRelationTypes(bookId).find(item => item.type_key === 'ally');
  const rival = relations.listRelationTypes(bookId).find(item => item.type_key === 'rival');

  const existing = relations.recordRelationChange(bookId, {
    event: { title: '既有敌对' },
    relation: { character_a_id: lin, character_b_id: su, relation_type_id: rival.id, strength: 2 },
  });
  const existingRelId = existing.event.changes[0].subject_ref;

  const chapterId = db.run(
    "INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章', '角辰与苏晚联手突围。', 1)",
    [bookId]
  ).lastInsertRowid;
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const chapter = db.get('SELECT * FROM chapters WHERE id = ?', [chapterId]);

  const model = async () => ({
    content: JSON.stringify({
      proposals: [
        {
          title: '建立盟友关系',
          changes: [{
            change_kind: 'relation',
            subject_ref: 'rel_newally01',
            field_key: 'snapshot',
            old_value: null,
            new_value: {
              endpoint_a: lin,
              endpoint_b: su,
              relation_type_id: ally.id,
              direction: 'both',
              strength: 4,
              polarity: 'positive',
              lifecycle: 'active',
              secrecy: 'public',
            },
          }],
        },
        {
          title: '敌意升级',
          changes: [{
            change_kind: 'relation',
            subject_ref: existingRelId,
            field_key: 'strength',
            old_value: 2,
            new_value: 4,
          }],
        },
        {
          title: '非法关系集合',
          changes: [
            {
              change_kind: 'relation',
              subject_ref: 'not_a_rel_id',
              field_key: 'snapshot',
              new_value: { endpoint_a: lin, endpoint_b: su, relation_type_id: ally.id },
            },
            {
              change_kind: 'relation',
              subject_ref: 'rel_crossbook1',
              field_key: 'snapshot',
              new_value: { endpoint_a: lin, endpoint_b: outsider, relation_type_id: ally.id },
            },
            {
              change_kind: 'relation',
              subject_ref: 'rel_selfrel001',
              field_key: 'snapshot',
              new_value: { endpoint_a: lin, endpoint_b: lin, relation_type_id: ally.id },
            },
            {
              change_kind: 'relation',
              subject_ref: 'rel_missing999',
              field_key: 'strength',
              new_value: 5,
            },
          ],
        },
      ],
    }),
  });

  const result = await extractChapterProposals(book, chapter, '角辰与苏晚联手。', model);
  assert.equal(result.warning, null);
  assert.equal(result.proposals.length, 2);
  assert.equal(result.skippedChanges, 4);
  const byTitle = new Map(result.proposals.map(p => [p.title, p]));
  assert.equal(byTitle.get('建立盟友关系').changes[0].change_kind, 'relation');
  assert.equal(byTitle.get('建立盟友关系').changes[0].subject_ref, 'rel_newally01');
  assert.equal(byTitle.get('敌意升级').changes[0].subject_ref, existingRelId);
  assert.equal(byTitle.get('敌意升级').changes[0].field_key, 'strength');
  assert.equal(byTitle.get('敌意升级').changes[0].new_value, 4);
});

test('二阶段全本体抽取：注入完整活跃上下文、覆盖七大本体域、绑定规范 ch: 锚点且遵守 Zero-Auto-Canon', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));
  const worldEntities = require('../server/domain/worldEntities');
  const threads = require('../server/domain/threads');
  const scenes = require('../server/domain/scenes');
  const epistemic = require('../server/domain/epistemic');
  const ledger = require('../server/domain/storyLedger');

  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['全本体抽取']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const lin = characters.createCharacter(bookId, { name: '林岚', aliases: [{ alias: '岚哥', alias_type: 'nickname' }] }).character.id;
  const su = characters.createCharacter(bookId, { name: '苏晚' }).character.id;
  const archived = characters.createCharacter(bookId, { name: '退场龙套' }).character.id;
  characters.archiveCharacter(bookId, archived);

  const blade = worldEntities.createEntity(bookId, { entity_type: 'item', name: '断霜剑', is_unique: true });
  const thread = threads.createThread(bookId, { type: 'mystery', title: '失踪密信', status: 'open' });
  const chapterContent = '第一段是夜雨降临前的宁静。\n\n第二段中，岚哥将断霜剑交给了苏晚，密信线索推进。\n\n第三段里，暗处有人窥视这一切。';
  const chapterId = db.run(
    'INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, ?, ?, 1)',
    [bookId, '雨夜交剑', chapterContent]
  ).lastInsertRowid;
  const existingScene = scenes.createScene(bookId, { chapter_id: chapterId, title: '雨夜客栈' });
  const priorEvent = ledger.commitEvent(bookId, {
    title: '前情伏笔',
    chapter_id: chapterId,
    changes: [{ change_kind: 'character_state', subject_ref: lin, field_key: 'location', old_value: null, new_value: '客栈' }],
  });

  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const chapter = db.get('SELECT * FROM chapters WHERE id = ?', [chapterId]);

  let callCount = 0;
  let stage1User = null;
  const model = async messages => {
    callCount += 1;
    if (callCount === 1) {
      stage1User = JSON.parse(messages[1].content);
      return {
        content: JSON.stringify({
          proposals: [
            {
              title: '断霜剑易主与线索推进',
              summary: '林岚交剑给苏晚',
              paragraph_index: 99, // 故意给越界索引，验证确定性吸附到 p1
              source_quote: '岚哥将断霜剑交给了苏晚',
              scene_id: existingScene.id,
              story_time_order: 20,
              story_time_label: '雨夜子时',
              changes: [
                { change_kind: 'world_entity_state', subject_ref: String(blade.id), field_key: 'holder', old_value: null, new_value: `character:${su}` },
                { change_kind: 'character_state', subject_ref: String(su), field_key: 'possession', old_value: null, new_value: ['断霜剑'] },
                { change_kind: 'thread_transition', subject_ref: String(thread.id), field_key: 'status', old_value: 'open', new_value: 'progressing' },
              ],
            },
            {
              title: '暗处窥视',
              summary: '纯情节节点并建议新场景',
              event_kind: 'plot_event',
              paragraph_index: 0,
              source_quote: '暗处有人窥视这一切',
              suggested_scene: { title: '屋檐暗影', pov_character_id: su, story_time_order: 21 },
              changes: [],
            },
          ],
        }),
      };
    }
    return {
      content: JSON.stringify({
        enrichments: [
          {
            proposal_index: 0,
            witnesses: [
              { character_id: lin, witness_role: 'direct' },
              { character_id: su, witness_role: 'direct' },
            ],
            belief_changes: [{
              character_id: su,
              subject_kind: 'fact',
              subject_ref: 'blade_origin',
              fact_key: 'fact:blade_origin',
              status: 'known',
              belief_claim: '断霜剑已托付给自己',
              confidence: 0.95,
            }],
            causal_edges: [{ source_event_id: priorEvent.event.id, target_event_id: 'self', edge_type: 'enables' }],
          },
          {
            proposal_index: 1,
            witnesses: [{ character_id: su, witness_role: 'inferred' }],
            causal_edges: [{ source_event_id: 'proposal_index:0', target_event_id: 'self', edge_type: 'caused_by' }],
          },
        ],
      }),
    };
  };

  const result = await extractChapterProposals(book, chapter, '交剑与暗影', model);
  assert.equal(callCount, 2);
  assert.equal(result.warning, null);
  assert.equal(result.proposals.length, 2);

  // 验证完整上下文注入且过滤归档人物
  assert.ok(stage1User['人物表'].some(c => c.id === lin && c.aliases.includes('岚哥')));
  assert.equal(stage1User['人物表'].some(c => c.id === archived), false, '归档人物不得注入提示词');
  assert.ok(stage1User['状态字段'].some(f => f.field_key === 'health' && Array.isArray(f.options)));
  assert.ok(Array.isArray(stage1User['关系类型']) && stage1User['关系类型'].length > 0);
  assert.ok(stage1User['世界实体'].some(e => e.id === blade.id && e.is_unique === true));
  assert.ok(Array.isArray(stage1User['实体状态字段']) && stage1User['实体状态字段'].length > 0);
  assert.ok(stage1User['故事线索'].some(th => th.id === thread.id));
  assert.ok(stage1User['本章场景'].some(sc => sc.id === existingScene.id));
  assert.ok(stage1User['近期事件'].some(ev => ev.id === priorEvent.event.id));
  assert.match(stage1User.chapter.content, /\[p0\]/);
  assert.match(stage1User.chapter.content, /\[p1\]/);

  // 验证引用吸附、ch: 锚点与二阶段合并
  const p0 = result.proposals[0];
  const p1 = result.proposals[1];
  assert.equal(p0.paragraph_index, 1, '越界段落号应被确定性吸附到 p1');
  assert.match(p0.evidence_anchor, new RegExp(`^ch:${chapterId}:p1:[a-f0-9]{8}$`));
  assert.equal(p0.witnesses.length, 2);
  assert.equal(p0.belief_changes.length, 1);
  assert.equal(p0.causal_edges.length, 1);
  assert.equal(p0.causal_edges[0].source_event_id, priorEvent.event.id);

  assert.equal(p1.paragraph_index, 2, '应吸附到 p2');
  assert.match(p1.evidence_anchor, new RegExp(`^ch:${chapterId}:p2:[a-f0-9]{8}$`));
  assert.equal(p1.changes.length, 0);
  assert.ok(p1.suggested_scene && p1.suggested_scene.title === '屋檐暗影');
  assert.equal(p1.causal_edges[0].source_event_id, `proposal:${p0.id}`);

  // Zero-Auto-Canon：除预置的 1 条 priorEvent 与 1 个 existingScene 外，任何正典表均未被修改
  assert.equal(db.get('SELECT COUNT(*) AS n FROM story_events WHERE book_id = ?', [bookId]).n, 1);
  assert.equal(scenes.listScenes(bookId).length, 1);
  assert.equal(epistemic.listWitnesses(bookId).length, 0);
  assert.equal(epistemic.listBeliefs(bookId).length, 0);
});

test('二阶段失败降级：保留一阶段提案并附带清晰告警', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['二阶段降级']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const lin = characters.createCharacter(bookId, { name: '林岚' }).character.id;
  const chapterId = db.run("INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章', '林岚前往北境。', 1)", [bookId]).lastInsertRowid;
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const chapter = db.get('SELECT * FROM chapters WHERE id = ?', [chapterId]);

  let calls = 0;
  const model = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        content: JSON.stringify({
          proposals: [{
            title: '北境启程',
            source_quote: '林岚前往北境。',
            changes: [{ change_kind: 'character_state', subject_ref: String(lin), field_key: 'location', old_value: null, new_value: '北境' }],
          }],
        }),
      };
    }
    return { content: 'invalid-stage2-json' };
  };

  const result = await extractChapterProposals(book, chapter, '启程', model);
  assert.equal(result.proposals.length, 1);
  assert.match(result.warning, /二阶段提取失败/);
});

test('查询 proposal_discards：已作废旧修订哈希直接跳过，避免冗余重抽', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));
  const { revision } = require('../server/evidence/draftLexical');
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['墓碑跳过']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const chapterId = db.run("INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章', '新正文内容。', 1)", [bookId]).lastInsertRowid;
  const oldContent = '旧正文内容。';
  const oldHash = revision(oldContent);
  const newHash = revision('新正文内容。');
  db.run(
    `INSERT INTO proposal_discards (book_id, chapter_id, source_path, reason, expected_hash, current_hash, candidate_count, model, created_at)
     VALUES (?, ?, 'finalize', 'SOURCE_CHANGED', ?, ?, 2, 'mock', ?)`,
    [bookId, chapterId, oldHash, newHash, new Date().toISOString()]
  );

  let modelCalled = false;
  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  const staleChapterSnapshot = { id: chapterId, book_id: bookId, title: '第一章', content: oldContent };
  const result = await extractChapterProposals(book, staleChapterSnapshot, '旧摘要', async () => {
    modelCalled = true;
    return { content: JSON.stringify({ proposals: [] }) };
  });
  assert.equal(modelCalled, false, '命中已作废旧哈希时不应再次调用模型');
  assert.equal(result.proposals.length, 0);
  assert.equal(result.discarded.length, 1);
  assert.equal(result.discarded[0].fromDiscardHistory, true);
});

