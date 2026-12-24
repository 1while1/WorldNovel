const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { seedEntityFieldDefinitions } = require('../server/migrations/034-entity-event-ontology');
const graphIndex = require('../server/evidence/graphIndex');
const graphRag = require('../server/evidence/graphRag');
const anchors = require('../server/evidence/anchors');
const { revision } = require('../server/evidence/draftLexical');
const { narrativeScope } = require('../server/domain/narrativeScope');
const characters = require('../server/domain/characters');
const worldEntities = require('../server/domain/worldEntities');
const ledger = require('../server/domain/storyLedger');
const chapterMutations = require('../server/domain/chapterMutations');

function p95(samples) {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[idx];
}

async function setupBook(t, title = 'GraphRAG 扩展性基准书') {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = Number(db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid);
  db.transaction(() => {
    seedBook(db, bookId);
    if (typeof seedEntityFieldDefinitions === 'function') {
      seedEntityFieldDefinitions(db, bookId);
    }
  });
  const volumeId = Number(
    db.run('INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, 1)', [bookId, '第一卷']).lastInsertRowid
  );
  graphRag.resetGraphCache();
  return { location, bookId, volumeId };
}

test('50-chapter 1,600-node corpus: 100% admission, 7-type multi-hop recall, cold/restart P95 < 150ms, incremental P95 < 50ms', async t => {
  const { location, bookId, volumeId } = await setupBook(t, '千六节点长篇图谱基准');
  const now = new Date().toISOString();

  const relTypeId = Number(
    db.get('SELECT id FROM relation_type_definitions WHERE book_id = ? ORDER BY id LIMIT 1', [bookId]).id
  );

  // Build 50 chapters (5 paragraphs each = 250 passages) + 1,350 entities in a single fast fixture transaction:
  // 200 characters, 250 world_entities, 100 world_entries, 50 world_rules, 400 story_events, 200 relations, 150 threads
  const chapterIds = [];
  const charIds = [];
  const entityIds = [];
  const worldEntryIds = [];
  const ruleIds = [];
  const eventIds = [];
  const relationPublicIds = [];
  const threadIds = [];

  let ch48Id = null;
  let ch48PassageAnchor = null;
  let ch48EventId = null;
  let ch48CharId = null;
  let ch48AllyCharId = null;
  let ch48EntityId = null;
  let ch48LinkedEntityId = null;
  let ch48WorldEntryId = null;
  let ch48RuleId = null;
  let ch48RelationPublicId = null;
  let ch48ThreadId = null;

  db.transaction(() => {
    for (let i = 1; i <= 200; i += 1) {
      const name = i === 198 ? '沈昭明' : (i === 199 ? '顾云深' : `角色甲${String(i).padStart(3, '0')}`);
      const id = Number(
        db.run(
          'INSERT INTO characters (book_id, name, role, intro, updated_at) VALUES (?, ?, ?, ?, ?)',
          [bookId, name, i <= 5 ? '主角' : '配角', `${name}来自东境学宫。`, now]
        ).lastInsertRowid
      );
      charIds.push(id);
      if (i === 198) ch48CharId = id;
      if (i === 199) ch48AllyCharId = id;
    }

    for (let i = 1; i <= 250; i += 1) {
      const name = i === 248 ? '玄渊星盘' : (i === 249 ? '北溟观星台' : `器物域${String(i).padStart(3, '0')}`);
      const type = i % 3 === 0 ? 'location' : (i % 3 === 1 ? 'item' : 'faction');
      const id = Number(
        db.run(
          `INSERT INTO world_entities (book_id, entity_type, name, summary, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [bookId, type, name, `${name}的本体设定。`, now, now]
        ).lastInsertRowid
      );
      entityIds.push(id);
      if (i === 248) ch48EntityId = id;
      if (i === 249) ch48LinkedEntityId = id;
    }

    // Link ch48Entity -> ch48LinkedEntity via world_entity_links
    db.run(
      `INSERT INTO world_entity_links (book_id, source_entity_id, target_entity_id, link_type, label, symmetric, note, created_at, updated_at)
       VALUES (?, ?, ?, 'located_at', '封存于', 1, '星盘封存于北溟观星台', ?, ?)`,
      [bookId, ch48EntityId, ch48LinkedEntityId, now, now]
    );

    for (let i = 1; i <= 100; i += 1) {
      const title = i === 98 ? '天枢古历' : `古籍条目${String(i).padStart(3, '0')}`;
      const id = Number(
        db.run(
          'INSERT INTO world_entries (book_id, title, content) VALUES (?, ?, ?)',
          [bookId, title, `${title}记载了星海潮汐规律。`]
        ).lastInsertRowid
      );
      worldEntryIds.push(id);
      if (i === 98) ch48WorldEntryId = id;
    }

    const validGuard = JSON.stringify({
      when: { op: 'exists', path: 'change.field_key' },
      assert: { op: 'exists', path: 'change.field_key' },
    });
    for (let i = 1; i <= 50; i += 1) {
      const name = i === 48 ? '星穹反噬铁律' : `世界戒律${String(i).padStart(3, '0')}`;
      const id = Number(
        db.run(
          `INSERT INTO world_rules (book_id, rule_key, name, description, rule_type, config_json, enforcement, severity, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'custom_guard', ?, 'warn', 'medium', 1, ?, ?)`,
          [bookId, `bench_rule_${i}`, name, `${name}约束高阶法阵。`, validGuard, now, now]
        ).lastInsertRowid
      );
      ruleIds.push(id);
      if (i === 48) ch48RuleId = id;
    }

    for (let ch = 1; ch <= 50; ch += 1) {
      const paras = [];
      for (let p = 0; p < 5; p += 1) {
        if (ch === 48 && p === 0) {
          paras.push('第四十八章决战前夜，沈昭明在北溟观星台启动玄渊星盘，依照天枢古历与星穹反噬铁律对抗寒潮。');
        } else {
          const cIdx = ((ch * 3 + p) % 190) + 1;
          const eIdx = ((ch * 5 + p) % 240) + 1;
          paras.push(`第${ch}章第${p + 1}段：角色甲${String(cIdx).padStart(3, '0')}巡查器物域${String(eIdx).padStart(3, '0')}并记录异象。`);
        }
      }
      const content = paras.join('\n\n');
      const cid = Number(
        db.run(
          'INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, ?, ?, ?, 1)',
          [bookId, volumeId, `第${ch}章`, content, ch]
        ).lastInsertRowid
      );
      chapterIds.push(cid);
      if (ch === 48) {
        ch48Id = cid;
        ch48PassageAnchor = anchors.chapterAnchor(cid, 0, revision(content));
      }
    }

    for (let i = 1; i <= 400; i += 1) {
      const chIdx = (i - 1) % 50;
      const cid = chapterIds[chIdx];
      const isCh48AnchorEvent = i === 398;
      const title = isCh48AnchorEvent ? '北溟观星台启盘仪式' : `主线事件${String(i).padStart(3, '0')}`;
      const summary = isCh48AnchorEvent
        ? '沈昭明与顾云深启动玄渊星盘，触发天枢古历与星穹反噬铁律。'
        : `第${chIdx + 1}章发生的常规事件${i}。`;
      const eid = Number(
        db.run(
          `INSERT INTO story_events (book_id, chapter_id, paragraph_index, title, summary, created_at)
           VALUES (?, ?, 0, ?, ?, ?)`,
          [bookId, isCh48AnchorEvent ? ch48Id : cid, title, summary, now]
        ).lastInsertRowid
      );
      eventIds.push(eid);
      if (isCh48AnchorEvent) {
        ch48EventId = eid;
        db.run(
          `INSERT INTO story_event_changes (book_id, event_id, change_kind, subject_ref, field_key, new_value_json)
           VALUES (?, ?, 'character_state', ?, 'status', '"awakened"')`,
          [bookId, eid, String(ch48CharId)]
        );
        db.run(
          `INSERT INTO story_event_changes (book_id, event_id, change_kind, subject_ref, field_key, new_value_json)
           VALUES (?, ?, 'world_entity_state', ?, 'holder', ?)`,
          [bookId, eid, String(ch48EntityId), JSON.stringify(ch48CharId)]
        );
      }
    }

    for (let i = 1; i <= 200; i += 1) {
      const publicId = `rel_bench_${String(i).padStart(3, '0')}`;
      const isCh48Rel = i === 198;
      let rawA;
      let rawB;
      if (isCh48Rel) {
        rawA = ch48CharId;
        rawB = ch48AllyCharId;
      } else if (i <= 195) {
        rawA = charIds[i - 1];
        rawB = charIds[i];
      } else {
        const offset = i - 196;
        rawA = charIds[offset];
        rawB = charIds[offset + 2];
      }
      const a = Math.min(rawA, rawB);
      const b = Math.max(rawA, rawB);
      db.run(
        `INSERT INTO character_relations (
           book_id, public_id, endpoint_a, endpoint_b, relation_type_id, direction, strength, polarity, lifecycle, secrecy, note, source_event_id, last_event_id, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'both', 4, 'positive', 'active', 'public', ?, ?, ?, ?)`,
        [
          bookId,
          publicId,
          a,
          b,
          relTypeId,
          isCh48Rel ? '沈昭明与顾云深共守星盘密约' : `关系备注${i}`,
          isCh48Rel ? ch48EventId : eventIds[i % 350],
          isCh48Rel ? ch48EventId : eventIds[i % 350],
          now,
        ]
      );
      relationPublicIds.push(publicId);
      if (isCh48Rel) ch48RelationPublicId = publicId;
    }

    for (let i = 1; i <= 150; i += 1) {
      const isCh48Thread = i === 148;
      const tid = Number(
        db.run(
          `INSERT INTO story_threads (book_id, title, type, status, summary, opened_chapter_id, resolved_event_id, created_at, updated_at)
           VALUES (?, ?, 'mystery', 'open', ?, ?, ?, ?, ?)`,
          [
            bookId,
            isCh48Thread ? '北溟星盘失衡伏笔' : `伏笔线索${String(i).padStart(3, '0')}`,
            isCh48Thread ? '玄渊星盘与星穹反噬铁律背后的真相。' : `线索摘要${i}`,
            isCh48Thread ? ch48Id : chapterIds[i % 50],
            isCh48Thread ? ch48EventId : null,
            now,
            now,
          ]
        ).lastInsertRowid
      );
      threadIds.push(tid);
      if (isCh48Thread) {
        ch48ThreadId = tid;
        db.run(
          'INSERT INTO story_thread_characters (thread_id, character_id) VALUES (?, ?)',
          [tid, ch48CharId]
        );
      }
    }
  });

  // 1. Trigger single-transaction lazy hydration & verify 100% node/type admission (1,600+ nodes, no 600-node or LIMIT 200 cap)
  const fullGraph = graphRag.buildEntityPassageGraph(bookId);
  assert.ok(fullGraph.nodes.size >= 1600, `expected >= 1600 admitted nodes, got ${fullGraph.nodes.size}`);

  const typeCounts = new Map();
  for (const hit of fullGraph.nodes.values()) {
    typeCounts.set(hit.sourceType, (typeCounts.get(hit.sourceType) || 0) + 1);
  }
  assert.equal(typeCounts.get('character'), 200, '100% of characters admitted');
  assert.equal(typeCounts.get('world_entity'), 250, '100% of world_entities admitted');
  assert.equal(typeCounts.get('world'), 100, '100% of world_entries admitted');
  assert.ok((typeCounts.get('world_rule') || 0) >= 50, '100% of world_rules admitted');
  assert.equal(typeCounts.get('event'), 400, '100% of story_events admitted (no LIMIT 200)');
  assert.equal(typeCounts.get('relation'), 200, '100% of character_relations admitted');
  assert.equal(typeCounts.get('thread'), 150, '100% of story_threads admitted');
  assert.equal(typeCounts.get('chapter_final'), 250, '100% of 50-chapter passages admitted');

  assert.equal(fullGraph.nodes.has(anchors.event(ch48EventId)), true, 'Ch 48 event present');
  assert.equal(fullGraph.nodes.has(ch48PassageAnchor), true, 'Ch 48 passage present');

  // 2. Multi-hop recall across all 7 target types from 4 distinct seed types (Ch 48 event, Ch 48 passage, character, world_entity)
  const seedsToTest = [
    {
      label: 'Ch 48 event',
      seed: { anchor: anchors.event(ch48EventId), sourceType: 'event', sourceId: String(ch48EventId), relevance: 0.95 },
    },
    {
      label: 'Ch 48 passage',
      seed: { anchor: ch48PassageAnchor, sourceType: 'chapter_final', sourceId: String(ch48Id), relevance: 0.95 },
    },
    {
      label: 'character',
      seed: { anchor: anchors.character(ch48CharId, 'name'), sourceType: 'character', sourceId: String(ch48CharId), relevance: 0.95 },
    },
    {
      label: 'world_entity',
      seed: { anchor: anchors.worldEntity(ch48EntityId), sourceType: 'world_entity', sourceId: String(ch48EntityId), relevance: 0.95 },
    },
  ];

  const expectedTargets = [
    { name: 'character', anchor: anchors.character(ch48CharId, 'name') },
    { name: 'world_entity', anchor: anchors.worldEntity(ch48LinkedEntityId) },
    { name: 'world', anchor: anchors.world(ch48WorldEntryId) },
    { name: 'world_rule', anchor: anchors.worldRule(ch48RuleId) },
    { name: 'event', anchor: anchors.event(ch48EventId) },
    { name: 'relation', anchor: anchors.relation(ch48RelationPublicId) },
    { name: 'thread', anchor: anchors.thread(ch48ThreadId) },
    { name: 'passage', anchor: ch48PassageAnchor },
  ];

  for (const { label, seed } of seedsToTest) {
    const hits = graphRag.expandWithGraphPpr(bookId, [seed], { limit: 30 });
    const hitAnchors = new Set(hits.map(h => h.anchor));
    for (const target of expectedTargets) {
      assert.equal(
        hitAnchors.has(target.anchor),
        true,
        `seed=${label} should recall ${target.name} (${target.anchor})`
      );
    }
  }

  // 3. Cold expandWithGraphPpr P95 latency after resetGraphCache() < 150ms
  const coldAfterResetMs = [];
  for (let i = 0; i < 20; i += 1) {
    graphRag.resetGraphCache();
    const { seed } = seedsToTest[i % seedsToTest.length];
    const t0 = performance.now();
    const res = graphRag.expandWithGraphPpr(bookId, [seed], { limit: 16 });
    const elapsed = performance.now() - t0;
    assert.ok(res.length > 0);
    coldAfterResetMs.push(elapsed);
  }
  const coldResetP95 = p95(coldAfterResetMs);
  assert.ok(coldResetP95 < 150, `Cold expandWithGraphPpr P95 after resetGraphCache() should be < 150ms, got ${coldResetP95.toFixed(2)}ms`);

  // 4. Cold expandWithGraphPpr P95 latency after simulated process restart (db.close() + db.init()) < 150ms
  const coldAfterRestartMs = [];
  for (let i = 0; i < 5; i += 1) {
    db.close();
    await db.init({ filePath: location.filePath });
    graphRag.resetGraphCache();
    const metaBefore = graphIndex.getGraphMeta(bookId);
    assert.equal(Number(metaBefore.hydrated), 1, 'persistent SQLite graph_meta stays hydrated across restart');
    const { seed } = seedsToTest[i % seedsToTest.length];
    const t0 = performance.now();
    const res = graphRag.expandWithGraphPpr(bookId, [seed], { limit: 16 });
    const elapsed = performance.now() - t0;
    assert.ok(res.length > 0);
    coldAfterRestartMs.push(elapsed);
  }
  const coldRestartP95 = p95(coldAfterRestartMs);
  assert.ok(coldRestartP95 < 150, `Cold expandWithGraphPpr P95 after simulated restart should be < 150ms, got ${coldRestartP95.toFixed(2)}ms`);

  // 5. Incremental single-entity, single-event, and single-chapter update P95 latency < 50ms
  const incEntityMs = [];
  for (let i = 0; i < 10; i += 1) {
    const revBefore = graphIndex.getGraphMeta(bookId).graph_revision;
    const t0 = performance.now();
    characters.updateCharacterProfile(bookId, ch48CharId, {
      intro: `沈昭明在第${i + 1}次增量修订中凝视北溟观星台。`,
    });
    incEntityMs.push(performance.now() - t0);
    assert.ok(graphIndex.getGraphMeta(bookId).graph_revision > revBefore, 'entity update increments graph_revision');
  }
  const incEntityP95 = p95(incEntityMs);
  assert.ok(incEntityP95 < 50, `Incremental entity update P95 should be < 50ms, got ${incEntityP95.toFixed(2)}ms`);

  const incEventMs = [];
  for (let i = 0; i < 10; i += 1) {
    const revBefore = graphIndex.getGraphMeta(bookId).graph_revision;
    const t0 = performance.now();
    ledger.commitEvent(bookId, {
      title: `增量观测事件${i}`,
      chapter_id: ch48Id,
      summary: '沈昭明检视玄渊星盘波动。',
      changes: [
        { change_kind: 'character_state', subject_ref: ch48CharId, field_key: 'location', new_value: `北溟第${i}层` },
      ],
    });
    incEventMs.push(performance.now() - t0);
    assert.ok(graphIndex.getGraphMeta(bookId).graph_revision > revBefore, 'event commit increments graph_revision');
  }
  const incEventP95 = p95(incEventMs);
  assert.ok(incEventP95 < 50, `Incremental event commit P95 should be < 50ms, got ${incEventP95.toFixed(2)}ms`);

  // Verify applyChapterMutation triggers incremental graph sync and increments graph_revision
  db.run('UPDATE chapters SET locked = 0 WHERE id = ?', [ch48Id]);
  const expectedRev = Number(db.get('SELECT revision FROM chapters WHERE id = ?', [ch48Id]).revision || 1);
  const revBeforeMutation = graphIndex.getGraphMeta(bookId).graph_revision;
  chapterMutations.applyChapterMutation({
    bookId,
    chapterId: ch48Id,
    expectedRevision: expectedRev,
    patch: {
      content: '第四十八章修订版：沈昭明在北溟观星台重新校准玄渊星盘。\n\n顾云深翻阅天枢古历并核对星穹反噬铁律。',
    },
  });
  assert.ok(graphIndex.getGraphMeta(bookId).graph_revision > revBeforeMutation, 'applyChapterMutation increments graph_revision');

  // Measure single-chapter incremental graph index sync P95 latency < 50ms
  const incChapterMs = [];
  for (let i = 0; i < 10; i += 1) {
    const revBefore = graphIndex.getGraphMeta(bookId).graph_revision;
    const t0 = performance.now();
    db.transaction(() => {
      db.run('UPDATE chapters SET content = ? WHERE id = ? AND book_id = ?', [
        `第四十八章增量第${i}版：沈昭明在北溟观星台重新校准玄渊星盘。\n\n顾云深翻阅天枢古历并核对星穹反噬铁律。`,
        ch48Id,
        bookId,
      ]);
      graphIndex.syncChapterPassages(bookId, ch48Id);
    });
    incChapterMs.push(performance.now() - t0);
    assert.ok(graphIndex.getGraphMeta(bookId).graph_revision > revBefore, 'chapter save increments graph_revision');
  }
  const incChapterP95 = p95(incChapterMs);
  assert.ok(incChapterP95 < 50, `Incremental chapter update P95 should be < 50ms, got ${incChapterP95.toFixed(2)}ms`);
});

test('unrelated writes (messages, llm_calls) cause 0 graph_revision increments and keep scope cache warm', async t => {
  const { bookId, volumeId } = await setupBook(t, '无关写入隔离测试');
  const hero = characters.createCharacter(bookId, { name: '林晚', role: '主角', intro: '夜行者。' }).character;
  const ch1 = Number(
    db.run(
      "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '第一章', '林晚穿过雨巷。', 1, 1)",
      [bookId, volumeId]
    ).lastInsertRowid
  );
  ledger.commitEvent(bookId, { title: '雨巷初遇', chapter_id: ch1, summary: '林晚抵达雨巷。' });

  const seed = [{ anchor: anchors.character(hero.id, 'name'), sourceType: 'character', sourceId: String(hero.id), relevance: 0.9 }];
  graphRag.expandWithGraphPpr(bookId, seed);
  const revBefore = graphIndex.getGraphMeta(bookId).graph_revision;
  const statsBefore = graphRag.getGraphCacheStats();

  // Write unrelated rows to messages and llm_calls
  const now = new Date().toISOString();
  db.run(
    "INSERT INTO messages (book_id, role, content, created_at) VALUES (?, 'user', '测试对话消息', ?)",
    [bookId, now]
  );
  db.run(
    `INSERT INTO llm_calls (book_id, scope, status, model, created_at)
     VALUES (?, 'chat', 'ok', 'mock-model', ?)`,
    [bookId, now]
  );

  const revAfter = graphIndex.getGraphMeta(bookId).graph_revision;
  assert.equal(revAfter, revBefore, 'messages and llm_calls writes must not bump graph_revision');

  graphRag.expandWithGraphPpr(bookId, seed);
  const statsAfter = graphRag.getGraphCacheStats();
  assert.equal(statsAfter.hits, statsBefore.hits + 1, 'scope cache hits despite unrelated table writes');
  assert.equal(statsAfter.misses, statsBefore.misses, 'no redundant cache miss after unrelated writes');
});

test('migrated world_entries and world_entities linked by legacy_world_entry_id are not double-counted', async t => {
  const { bookId } = await setupBook(t, '旧世界观去重测试');
  const legacyId = Number(
    db.run(
      "INSERT INTO world_entries (book_id, title, content) VALUES (?, '浮空城', '悬浮于九霄之上的古城。')",
      [bookId]
    ).lastInsertRowid
  );
  const migrated = worldEntities.createEntity(bookId, {
    entity_type: 'location',
    name: '浮空城',
    summary: '悬浮于九霄之上的古城本体。',
    legacy_world_entry_id: legacyId,
  });
  const neighbor = worldEntities.createEntity(bookId, {
    entity_type: 'item',
    name: '云核晶石',
    parent_entity_id: migrated.id,
    summary: '维持浮空城浮力的核心晶石。',
  });

  const graph = graphRag.buildEntityPassageGraph(bookId);
  assert.equal(graph.nodes.has(anchors.worldEntity(migrated.id)), true, 'migrated world_entity node exists');
  assert.equal(graph.nodes.has(anchors.world(legacyId)), false, 'mirrored legacy world_entry is not double-counted');

  // Legacy world:<id> seed still resolves seamlessly to world_entity:<id> and recalls its neighbor
  const hits = graphRag.expandWithGraphPpr(bookId, [
    { anchor: anchors.world(legacyId), sourceType: 'world', sourceId: String(legacyId), relevance: 0.9 },
  ]);
  assert.ok(hits.some(h => h.anchor === anchors.worldEntity(migrated.id)), 'legacy seed resolves to migrated world_entity');
  assert.ok(hits.some(h => h.anchor === anchors.worldEntity(neighbor.id)), 'legacy seed recalls neighbor of migrated entity');
});

test('POV epistemic mode achieves 0% leakage and blocks secret bridges before PPR runs', async t => {
  const { bookId, volumeId } = await setupBook(t, 'POV 零泄漏图谱测试');
  const viewer = characters.createCharacter(bookId, { name: '苏清', role: '视角人物' }).character;
  const conspirator = characters.createCharacter(bookId, { name: '谢渊', role: '反派' }).character;
  const accomplice = characters.createCharacter(bookId, { name: '黑鸦', role: '同伙' }).character;

  const ch1 = Number(
    db.run(
      "INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, '第一章', '苏清在茶楼遇到谢渊。\n\n谢渊与黑鸦密谋开启血祭密室。', 1, 1)",
      [bookId, volumeId]
    ).lastInsertRowid
  );

  const relTypeId = Number(
    db.get('SELECT id FROM relation_type_definitions WHERE book_id = ? ORDER BY id LIMIT 1', [bookId]).id
  );

  // Public event witnessed by viewer
  const publicEvent = ledger.commitEvent(bookId, {
    title: '茶楼偶遇',
    chapter_id: ch1,
    paragraph_index: 0,
    summary: '苏清在茶楼见到谢渊。',
    witnesses: [{ character_id: viewer.id, certainty: 'certain' }],
  });

  // Secret event NOT witnessed by viewer, introducing secret relation between conspirator and accomplice
  const secretEvent = ledger.commitEvent(bookId, {
    title: '血祭密室密约',
    chapter_id: ch1,
    paragraph_index: 1,
    summary: '谢渊与黑鸦在血祭密室结盟。',
    visibility: 'secret',
    witnesses: [{ character_id: conspirator.id, certainty: 'certain' }],
    changes: [
      {
        change_kind: 'relation',
        subject_ref: 'rel_secret_pact',
        new_value: {
          endpoint_a: conspirator.id,
          endpoint_b: accomplice.id,
          relation_type_id: relTypeId,
          strength: 5,
          polarity: 'positive',
          lifecycle: 'active',
          secrecy: 'secret',
          note: '血祭密室秘密同盟',
        },
      },
    ],
  });

  // Secret world_entity_link containing secret keyword should not bridge entities in POV mode
  const e1 = worldEntities.createEntity(bookId, { entity_type: 'location', name: '青石茶楼', summary: '城东茶楼。' });
  const e2 = worldEntities.createEntity(bookId, { entity_type: 'item', name: '赤玉令', summary: '神秘令牌。' });
  worldEntities.createEntityLink(bookId, {
    source_entity_id: e1.id,
    target_entity_id: e2.id,
    link_type: 'conceals',
    label: '血祭密室暗道',
    symmetric: true,
    note: '通往血祭密室的暗门',
  });

  const povScope = narrativeScope(bookId, ch1, null, {
    epistemicMode: 'pov',
    viewerCharacterId: viewer.id,
  });
  // Ensure secret keyword is registered in POV scope
  if (!povScope.epistemic.secretKeywords.includes('血祭密室')) {
    povScope.epistemic.secretKeywords.push('血祭密室');
  }

  const povGraph = graphRag.buildEntityPassageGraph(bookId, { narrativeScope: povScope });
  assert.equal(povGraph.nodes.has(anchors.event(publicEvent.event.id)), true, 'public witnessed event visible');
  assert.equal(povGraph.nodes.has(anchors.event(secretEvent.event.id)), false, 'secret unwitnessed event excluded');
  assert.equal(povGraph.nodes.has(anchors.relation('rel_secret_pact')), false, 'secret relation excluded');

  // Seed from conspirator in POV mode: must NEVER leak secret event, secret relation, or secret passage
  const pprFromConspirator = graphRag.expandWithGraphPpr(
    bookId,
    [{ anchor: anchors.character(conspirator.id, 'name'), sourceType: 'character', sourceId: String(conspirator.id), relevance: 0.9 }],
    { narrativeScope: povScope, limit: 20 }
  );
  assert.equal(pprFromConspirator.some(h => h.anchor === anchors.event(secretEvent.event.id)), false, '0% secret event leakage');
  assert.equal(pprFromConspirator.some(h => h.anchor === anchors.relation('rel_secret_pact')), false, '0% secret relation leakage');
  assert.equal(pprFromConspirator.some(h => `${h.title} ${h.quote}`.includes('血祭密室')), false, '0% secret keyword leakage');

  // Seed from e1 (青石茶楼) in POV mode: secret link must not bridge to e2 (赤玉令)
  const pprFromTeahouse = graphRag.expandWithGraphPpr(
    bookId,
    [{ anchor: anchors.worldEntity(e1.id), sourceType: 'world_entity', sourceId: String(e1.id), relevance: 0.9 }],
    { narrativeScope: povScope, limit: 20 }
  );
  assert.equal(pprFromTeahouse.some(h => h.anchor === anchors.worldEntity(e2.id)), false, 'secret world_entity_link must not bridge in POV mode');
});
