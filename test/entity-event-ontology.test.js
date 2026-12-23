const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, createLegacySeed, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const { listen, json } = require('./helpers/http');
const characters = require('../server/domain/characters');
const ledger = require('../server/domain/storyLedger');
const proposals = require('../server/domain/proposals');
const threads = require('../server/domain/threads');
const worldEntities = require('../server/domain/worldEntities');
const worldRules = require('../server/domain/worldRules');
const stateAudit = require('../server/domain/stateAudit');
const backup = require('../server/bookBackup');
const bookTools = require('../server/bookTools');
const worldviewProvider = require('../server/context/providers/worldview');

function createBook(title) {
  const id = db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid;
  db.transaction(() => seedBook(db, id));
  return id;
}

test('034 migration upgrades existing DB without dropping rows, preserves FKs, and migrates world_entries to lore', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));

  // Add legacy world_entries before migration runs
  await db.init({ filePath: location.filePath, migrateVersions: false });
  db.run('INSERT INTO world_entries (book_id, title, content) VALUES (?, ?, ?)', [location.bookId, '雾港法则', '雾港终年浓雾弥漫。']);
  db.run('INSERT INTO world_entries (book_id, title, content) VALUES (?, ?, ?)', [location.bookId, '旧王国银币', '由北境铸造厂发行。']);
  db.close();

  // Run full migrations including 034
  await db.init({ filePath: location.filePath });

  // Verify PRAGMA foreign_keys = ON and zero foreign key violations
  assert.equal(db.get('PRAGMA foreign_keys').foreign_keys, 1);
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);

  // Legacy world_entries preserved and mirrored into world_entities as lore
  const legacyRows = db.all('SELECT * FROM world_entries WHERE book_id = ? ORDER BY id', [location.bookId]);
  assert.equal(legacyRows.length, 2);
  const entities = worldEntities.listEntities(location.bookId, { entity_type: 'lore' });
  assert.equal(entities.length, 2);
  assert.equal(entities[0].name, '雾港法则');
  assert.equal(entities[0].summary, '雾港终年浓雾弥漫。');
  assert.equal(entities[0].legacy_world_entry_id, legacyRows[0].id);

  // Seeded enum options populated for life_status, health, power_level
  const fields = ledger.listStateFields(location.bookId);
  const life = fields.find(f => f.field_key === 'life_status');
  const health = fields.find(f => f.field_key === 'health');
  const power = fields.find(f => f.field_key === 'power_level');
  assert.ok(life.options.includes('存活') && life.options.includes('死亡'));
  assert.ok(health.options.includes('正常') && health.options.includes('轻伤'));
  assert.ok(power.options.length > 0);

  // All 4 projection watermarks seeded
  const watermarks = db.all(
    'SELECT projection_name FROM projection_watermarks WHERE book_id = ? ORDER BY projection_name',
    [location.bookId]
  ).map(r => r.projection_name);
  assert.deepEqual(watermarks, ['character_state', 'relations', 'story_threads', 'world_entities']);
});

test('world_entries REST endpoints preserve backward compatibility and mirror world_entities', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const bookId = createBook('兼容测试');
  const http = await listen(createApp());
  t.after(async () => { await http.close(); cleanup(location); });

  const created = await json(http.baseUrl, 'POST', `/api/books/${bookId}/world`, {
    title: '星辉塔',
    content: '观星者聚居之塔。',
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.entry.title, '星辉塔');
  assert.equal(created.body.entity.entity_type, 'lore');
  assert.equal(created.body.entity.legacy_world_entry_id, created.body.entry.id);

  const listed = await json(http.baseUrl, 'GET', `/api/books/${bookId}/world`);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.entries.length, 1);
  assert.equal(listed.body.entities.length, 1);
  assert.equal(listed.body.entities[0].name, '星辉塔');

  const updated = await json(http.baseUrl, 'PUT', `/api/books/${bookId}/world/${created.body.entry.id}`, {
    title: '古星辉塔',
    content: '已改建为档案馆。',
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.entry.title, '古星辉塔');
  assert.equal(updated.body.entity.name, '古星辉塔');
  assert.equal(updated.body.entity.summary, '已改建为档案馆。');

  // Context provider & bookTools read merged worldview without duplication
  const promptText = worldviewProvider.build({ book: { id: bookId }, db, query: '古星辉塔' });
  assert.ok(promptText.includes('◆ 古星辉塔'));
  assert.equal(promptText.split('◆ 古星辉塔').length - 1, 1);
  const toolList = await bookTools.executeRead(bookId, 'list_worldview', {});
  assert.equal(toolList.length, 1);

  const deleted = await json(http.baseUrl, 'DELETE', `/api/books/${bookId}/world/${created.body.entry.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.ok, true);
  assert.equal(worldEntities.listEntities(bookId).length, 0);
  assert.equal(worldEntities.listEntities(bookId, { include_archived: true }).length, 1);
});

test('atomic item transfer and location change via proposal commits cleanly and verifies unique item conservation', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('青霜剑');
  const charA = characters.createCharacter(bookId, { name: '林渊' }).character.id;
  const charB = characters.createCharacter(bookId, { name: '苏晚' }).character.id;
  const loc = worldEntities.createEntity(bookId, { entity_type: 'location', name: '云崖渡口' });
  const sword = worldEntities.createEntity(bookId, { entity_type: 'item', name: '青霜剑', is_unique: true });

  // Initial ownership: charA holds 青霜剑
  ledger.commitEvent(bookId, {
    title: '林渊得剑',
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'possession', old_value: null, new_value: ['青霜剑'] },
      { change_kind: 'world_entity_state', subject_ref: String(sword.id), field_key: 'holder', old_value: null, new_value: charA },
      { change_kind: 'world_entity_state', subject_ref: String(sword.id), field_key: 'location', old_value: null, new_value: loc.id },
    ],
  });

  // Attempting to give unique sword to charB without removing from charA must fail WORLD_RULE_VIOLATION
  assert.throws(() => ledger.commitEvent(bookId, {
    title: '非法复制唯一物品',
    changes: [
      { change_kind: 'character_state', subject_ref: String(charB), field_key: 'possession', old_value: null, new_value: ['青霜剑'] },
    ],
  }), err => err.code === 'WORLD_RULE_VIOLATION' && err.details.rule_key === 'unique_item_owner');

  // Atomic transfer in ONE proposal (even if charB gain precedes charA loss) succeeds
  const prop = proposals.createProposal(bookId, {
    title: '渡口赠剑',
    source_type: 'manual',
    changes: [
      { change_kind: 'character_state', subject_ref: String(charB), field_key: 'possession', old_value: null, new_value: ['青霜剑'] },
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'possession', old_value: ['青霜剑'], new_value: [] },
      { change_kind: 'world_entity_state', subject_ref: String(sword.id), field_key: 'holder', old_value: charA, new_value: charB },
    ],
  });
  const accepted = proposals.acceptProposal(bookId, prop.id);
  assert.equal(accepted.proposal.status, 'accepted');
  assert.equal(
    worldEntities.getEntityCurrentStates(bookId, sword.id).find(s => s.field_key === 'holder').value,
    charB
  );

  // Full projection rebuild reproduces identical SHA-256 checksum
  const beforeChecksum = db.get(
    "SELECT checksum FROM projection_watermarks WHERE book_id = ? AND projection_name = 'world_entities'",
    [bookId]
  ).checksum;
  const rebuilt = ledger.rebuildProjections(bookId);
  assert.equal(rebuilt.world_entities.checksum, beforeChecksum);
});

test('thread_transition via proposal updates story_threads, links resolving event, and replays identically', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('线索提案');
  const charA = characters.createCharacter(bookId, { name: '林渊' }).character.id;
  const thread = threads.createThread(bookId, {
    type: 'mystery',
    title: '密室失窃案',
    summary: '账本在封锁期间不翼而飞。',
    status: 'open',
    character_ids: [charA],
  });

  // createThread updates story_threads watermark checksum without creating a canonical event
  const wmAfterCreate = db.get(
    "SELECT last_event_id, checksum FROM projection_watermarks WHERE book_id = ? AND projection_name = 'story_threads'",
    [bookId]
  );
  assert.equal(wmAfterCreate.last_event_id, 0);
  assert.equal(wmAfterCreate.checksum.length, 64);

  // updateThread routes through story_events as a thread_transition change
  threads.updateThread(bookId, thread.id, { status: 'progressing' });
  const wmAfterUpdate = db.get(
    "SELECT last_event_id, checksum FROM projection_watermarks WHERE book_id = ? AND projection_name = 'story_threads'",
    [bookId]
  );
  assert.ok(wmAfterUpdate.last_event_id > 0);
  assert.notEqual(wmAfterUpdate.checksum, wmAfterCreate.checksum);

  const prop = proposals.createProposal(bookId, {
    title: '真相大白',
    source_type: 'chapter_summary',
    changes: [
      { change_kind: 'character_state', subject_ref: String(charA), field_key: 'goal', old_value: null, new_value: '追捕幕后黑手' },
      { change_kind: 'thread_transition', subject_ref: String(thread.id), field_key: 'status', old_value: 'progressing', new_value: 'resolved' },
    ],
  });
  const accepted = proposals.acceptProposal(bookId, prop.id);
  const updatedThread = threads.getThread(bookId, thread.id);
  assert.equal(updatedThread.status, 'resolved');
  assert.equal(updatedThread.resolved_event_id, accepted.event_id);

  const beforeChecksum = db.get(
    "SELECT checksum FROM projection_watermarks WHERE book_id = ? AND projection_name = 'story_threads'",
    [bookId]
  ).checksum;
  const rebuilt = ledger.rebuildProjections(bookId);
  assert.equal(rebuilt.story_threads.checksum, beforeChecksum);
  assert.equal(threads.getThread(bookId, thread.id).status, 'resolved');
});

test('pure plot_event with empty changes succeeds without VALIDATION_ERROR', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('纯剧情事件');

  const res = ledger.commitEvent(bookId, {
    title: '百年日蚀降临',
    summary: '全城陷入短暂黑暗，无单一角色属性变化。',
    event_kind: 'plot_event',
    changes: [],
  });
  assert.ok(res.event.id > 0);
  assert.deepEqual(res.event.changes, []);
  assert.equal(ledger.getTimeline(bookId).length, 1);
});

test('strict enum validation blocks invalid values while legacy custom values remain readable and trigger audit warnings', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('枚举校验');
  const charA = characters.createCharacter(bookId, { name: '沈舟' }).character.id;

  // Invalid enum value blocked deterministically with VALIDATION_ERROR
  assert.throws(() => ledger.commitEvent(bookId, {
    title: '非法生存状态',
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'life_status', old_value: null, new_value: '半死不活' }],
  }), err => err.code === 'VALIDATION_ERROR' && err.details.rule_key === 'enum_membership');

  // Simulate legacy custom value already persisted in DB before strict enum
  const ev = ledger.commitEvent(bookId, {
    title: '有效事件',
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'health', old_value: null, new_value: '正常' }],
  }).event;
  db.run(
    "UPDATE character_state_values SET value_json = '\"历史自定义状态\"' WHERE book_id = ? AND character_id = ? AND field_key = 'health'",
    [bookId, charA]
  );

  // Legacy value remains readable
  const states = ledger.getCurrentStates(bookId, charA);
  assert.equal(states.find(s => s.field_key === 'health').value, '历史自定义状态');

  // stateAudit emits invalid_enum_value warning
  stateAudit.clearAuditCache();
  const audit = stateAudit.auditCharacterStates(bookId, { issue_types: 'invalid_enum_value' });
  assert.equal(audit.items.length, 1);
  assert.equal(audit.items[0].type, 'invalid_enum_value');
  assert.equal(audit.items[0].field_key, 'health');

  // Non-breaking transition: old_value accepts legacy custom value while new_value must be valid enum
  ledger.commitEvent(bookId, {
    title: '迁回规范枚举',
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'health', old_value: '历史自定义状态', new_value: '轻伤' }],
  });
  assert.equal(ledger.getCurrentStates(bookId, charA).find(s => s.field_key === 'health').value, '轻伤');
  assert.ok(ev.id > 0);
});

test('world_rules blocks dead-character actions and broken entity_refs, and stateAudit detects violations', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('世界规则');
  const charA = characters.createCharacter(bookId, { name: '钟离' }).character.id;
  const sword = worldEntities.createEntity(bookId, { entity_type: 'item', name: '赤霄剑', is_unique: true });

  // Broken entity_ref rejected on commit
  assert.throws(() => ledger.commitEvent(bookId, {
    title: '引用不存在的持有者',
    changes: [{ change_kind: 'world_entity_state', subject_ref: String(sword.id), field_key: 'holder', old_value: null, new_value: 999999 }],
  }), err => err.code === 'WORLD_RULE_VIOLATION' && err.details.rule_key === 'entity_ref_exists');

  // Mark character as dead
  ledger.commitEvent(bookId, {
    title: '钟离战死',
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'life_status', old_value: null, new_value: '死亡' }],
  });

  // Dead character changing location is blocked by life_status_guard
  assert.throws(() => ledger.commitEvent(bookId, {
    title: '死人移动',
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', old_value: null, new_value: '北境' }],
  }), err => err.code === 'WORLD_RULE_VIOLATION' && err.details.rule_key === 'life_status_guard');

  // If rule is switched to warn mode, commit succeeds and stateAudit flags exact conflicting event
  const lifeRule = worldRules.listRules(bookId, { rule_type: 'life_status_guard' })[0];
  worldRules.updateRule(bookId, lifeRule.id, { enforcement: 'warn' });
  const badEvent = ledger.commitEvent(bookId, {
    title: '告警模式下的移动',
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', old_value: null, new_value: '北境' }],
  }).event;

  stateAudit.clearAuditCache();
  const audit = stateAudit.auditCharacterStates(bookId, { issue_types: 'world_rule_violation' });
  assert.equal(audit.items.length, 1);
  assert.equal(audit.items[0].event_id, badEvent.id);
  assert.equal(audit.items[0].character_id, charA);
});

test('bookBackup exports and restores world_entities, entity_field_definitions, entity_state_values, and world_rules', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('备份本体');
  const charA = characters.createCharacter(bookId, { name: '林渊' }).character.id;
  const parentLoc = worldEntities.createEntity(bookId, { entity_type: 'location', name: '北境' });
  const childLoc = worldEntities.createEntity(bookId, { entity_type: 'location', name: '黑石堡', parent_entity_id: parentLoc.id });
  const sword = worldEntities.createEntity(bookId, { entity_type: 'item', name: '玄铁剑', is_unique: true });
  ledger.commitEvent(bookId, {
    title: '入堡',
    changes: [
      { change_kind: 'world_entity_state', subject_ref: String(sword.id), field_key: 'holder', old_value: null, new_value: charA },
      { change_kind: 'world_entity_state', subject_ref: String(sword.id), field_key: 'location', old_value: null, new_value: childLoc.id },
    ],
  });

  const exported = backup.exportBookBackup(bookId);
  db.run('DELETE FROM books WHERE id = ?', [bookId]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM world_entities WHERE book_id = ?', [bookId]).n, 0);

  const restored = backup.restoreBookBackup(exported.file);
  assert.equal(restored.book.id, bookId);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM world_entities WHERE book_id = ?', [bookId]).n, 3);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM entity_state_values WHERE book_id = ?', [bookId]).n, 2);
  assert.ok(db.get('SELECT COUNT(*) AS n FROM entity_field_definitions WHERE book_id = ?', [bookId]).n >= 10);
  assert.ok(db.get('SELECT COUNT(*) AS n FROM world_rules WHERE book_id = ?', [bookId]).n >= 4);
});
