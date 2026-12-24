const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const { listen, json } = require('./helpers/http');
const characters = require('../server/domain/characters');
const worldEntities = require('../server/domain/worldEntities');
const worldRules = require('../server/domain/worldRules');
const customGuard = require('../server/domain/customGuardEvaluator');
const ledger = require('../server/domain/storyLedger');
const proposals = require('../server/domain/proposals');
const branches = require('../server/domain/branches');
const consistencyInvariants = require('../server/domain/consistencyInvariants');
const stateAudit = require('../server/domain/stateAudit');
const backup = require('../server/bookBackup');
const graphRag = require('../server/evidence/graphRag');
const ftsIndex = require('../server/evidence/ftsIndex');
const anchors = require('../server/evidence/anchors');

function createBook(title) {
  const id = db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid;
  db.transaction(() => seedBook(db, id));
  return id;
}

test('042 migration & world_entity_links CRUD, validations, symmetric dedupe, and REST routes', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const http = await listen(createApp());
  t.after(async () => {
    await http.close();
    cleanup(location);
  });

  const bookA = createBook('图谱主书');
  const bookB = createBook('他书');
  const fac1 = worldEntities.createEntity(bookA, { entity_type: 'faction', name: '青云宗' });
  const fac2 = worldEntities.createEntity(bookA, { entity_type: 'faction', name: '玄铁盟' });
  const loc1 = worldEntities.createEntity(bookA, { entity_type: 'location', name: '落霞城' });
  const archivedFac = worldEntities.createEntity(bookA, { entity_type: 'faction', name: '旧王朝' });
  worldEntities.archiveEntity(bookA, archivedFac.id);
  const otherBookEntity = worldEntities.createEntity(bookB, { entity_type: 'faction', name: '异界盟' });

  // Self-loop rejected (400 VALIDATION_ERROR)
  const selfLoop = await json(http.baseUrl, 'POST', `/api/books/${bookA}/world/entity-links`, {
    source_entity_id: fac1.id,
    target_entity_id: fac1.id,
    link_type: 'allied_with',
  });
  assert.equal(selfLoop.status, 400);
  assert.equal(selfLoop.body.error.code, 'VALIDATION_ERROR');

  // Cross-book reference rejected (400 CROSS_BOOK_REFERENCE)
  const crossBook = await json(http.baseUrl, 'POST', `/api/books/${bookA}/world/entity-links`, {
    source_entity_id: fac1.id,
    target_entity_id: otherBookEntity.id,
    link_type: 'allied_with',
  });
  assert.equal(crossBook.status, 400);
  assert.equal(crossBook.body.error.code, 'CROSS_BOOK_REFERENCE');

  // Archived endpoint rejected on create
  const archivedRes = await json(http.baseUrl, 'POST', `/api/books/${bookA}/world/entity-links`, {
    source_entity_id: fac1.id,
    target_entity_id: archivedFac.id,
    link_type: 'rival_of',
  });
  assert.equal(archivedRes.status, 400);
  assert.equal(archivedRes.body.error.code, 'VALIDATION_ERROR');

  // Create symmetric alliance link
  const createdSym = await json(http.baseUrl, 'POST', `/api/books/${bookA}/world/entity-links`, {
    source_entity_id: fac1.id,
    target_entity_id: fac2.id,
    link_type: 'allied_with',
    label: '同盟',
    symmetric: true,
    note: '签订互助契约',
    metadata: { treaty_year: 102 },
  });
  assert.equal(createdSym.status, 201);
  assert.equal(createdSym.body.link.symmetric, true);
  assert.equal(createdSym.body.link.source_entity.name, '青云宗');
  assert.equal(createdSym.body.link.target_entity.name, '玄铁盟');
  assert.deepEqual(createdSym.body.link.metadata, { treaty_year: 102 });

  // Reverse duplicate of symmetric link rejected (409)
  const reverseDup = await json(http.baseUrl, 'POST', `/api/books/${bookA}/world/entity-links`, {
    source_entity_id: fac2.id,
    target_entity_id: fac1.id,
    link_type: 'allied_with',
    symmetric: false,
  });
  assert.equal(reverseDup.status, 409);
  assert.equal(reverseDup.body.error.code, 'WORLD_ENTITY_LINK_EXISTS');

  // Directed link allows reverse direction when neither is symmetric
  const dir1 = await json(http.baseUrl, 'POST', `/api/books/${bookA}/world/entity-links`, {
    source_entity_id: fac1.id,
    target_entity_id: loc1.id,
    link_type: 'controls',
    label: '管辖',
    symmetric: false,
  });
  assert.equal(dir1.status, 201);

  // List & filter by entity_id and link_type
  const byEntity = await json(http.baseUrl, 'GET', `/api/books/${bookA}/world/entity-links?entity_id=${fac2.id}`);
  assert.equal(byEntity.status, 200);
  assert.equal(byEntity.body.items.length, 1);
  assert.equal(byEntity.body.items[0].id, createdSym.body.link.id);

  const byType = await json(http.baseUrl, 'GET', `/api/books/${bookA}/world/entity-links?link_type=controls`);
  assert.equal(byType.status, 200);
  assert.equal(byType.body.items.length, 1);
  assert.equal(byType.body.items[0].id, dir1.body.link.id);

  // PATCH update
  const patched = await json(http.baseUrl, 'PATCH', `/api/books/${bookA}/world/entity-links/${dir1.body.link.id}`, {
    label: '实际控制',
    note: '驻军三千',
    metadata: { garrison: 3000 },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.link.label, '实际控制');
  assert.equal(patched.body.link.note, '驻军三千');
  assert.deepEqual(patched.body.link.metadata, { garrison: 3000 });

  // DELETE
  const deleted = await json(http.baseUrl, 'DELETE', `/api/books/${bookA}/world/entity-links/${dir1.body.link.id}`);
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.body, { deleted: true, id: dir1.body.link.id });
});

test('bookBackup round-trips world_entity_links including event and branch foreign keys', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const bookId = createBook('备份关联测试');
  const e1 = worldEntities.createEntity(bookId, { entity_type: 'faction', name: '北境军' });
  const e2 = worldEntities.createEntity(bookId, { entity_type: 'location', name: '寒霜关' });
  const ev = ledger.commitEvent(bookId, { title: '北境军进驻寒霜关', changes: [] }).event;
  const branch = branches.createBranch(bookId, { name: '失守线' });

  const link = worldEntities.createEntityLink(bookId, {
    source_entity_id: e1.id,
    target_entity_id: e2.id,
    link_type: 'garrisons',
    label: '驻防',
    symmetric: false,
    note: '冬季驻防',
    metadata: { strength: 'high' },
    valid_from_event_id: ev.id,
    branch_id: branch.id,
  });

  const saved = backup.exportBookBackup(bookId, 'test-links');
  db.run('DELETE FROM books WHERE id = ?', [bookId]);
  assert.equal(db.all('SELECT * FROM world_entity_links').length, 0);

  const restored = backup.restoreBookBackup(saved.file);
  assert.equal(restored.book.id, bookId);
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);

  const links = worldEntities.listEntityLinks(bookId, { branch_id: branch.id });
  assert.equal(links.length, 1);
  assert.equal(links[0].id, link.id);
  assert.equal(links[0].link_type, 'garrisons');
  assert.equal(links[0].valid_from_event_id, ev.id);
  assert.equal(links[0].branch_id, branch.id);
  assert.deepEqual(links[0].metadata, { strength: 'high' });
});

test('graphRag traverses 2-hop world_entity_links, invalidates cache on edit, and ftsIndex indexes links', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const bookId = createBook('多跳检索测试');
  const entA = worldEntities.createEntity(bookId, { entity_type: 'faction', name: '苍穹议会', summary: '掌控浮空岛的议会' });
  const entB = worldEntities.createEntity(bookId, { entity_type: 'location', name: '星陨要塞', summary: '中转枢纽' });
  const entC = worldEntities.createEntity(bookId, { entity_type: 'item', name: '太初密钥', summary: '开启古遗迹的核心密钥' });

  const seedHits = [{
    anchor: anchors.worldEntity(entA.id),
    sourceType: 'world_entity',
    sourceId: String(entA.id),
    relevance: 0.9,
  }];

  // Before links: entC is unreachable from entA
  const before = graphRag.expandWithGraphPpr(bookId, seedHits, { limit: 10 });
  assert.equal(before.some(h => h.anchor === anchors.worldEntity(entC.id)), false);

  // Add 2-hop links: A -> B <-> C
  const link1 = worldEntities.createEntityLink(bookId, {
    source_entity_id: entA.id,
    target_entity_id: entB.id,
    link_type: 'controls',
    label: '控制',
    note: '议会控制要塞',
  });
  worldEntities.createEntityLink(bookId, {
    source_entity_id: entB.id,
    target_entity_id: entC.id,
    link_type: 'houses',
    label: '藏匿',
    symmetric: true,
    note: '要塞深处藏匿太初密钥',
  });

  // Cache should invalidate automatically via computeBackboneFingerprint and reach entC in 2 hops
  const after = graphRag.expandWithGraphPpr(bookId, seedHits, { limit: 10 });
  assert.equal(after.some(h => h.anchor === anchors.worldEntity(entB.id)), true, '1-hop target entB should be retrieved');
  assert.equal(after.some(h => h.anchor === anchors.worldEntity(entC.id)), true, '2-hop target entC should be retrieved');

  // FTS5 indexes world_entity_links with canonical world_entity_link:<id> anchor
  const ftsHits = ftsIndex.searchFts(bookId, '议会控制要塞', { limit: 10 });
  assert.ok(ftsHits.some(h => h.anchor === anchors.worldEntityLink(link1.id) && h.sourceType === 'world_entity_link'));
});

test('custom_guard validator rejects hostile/unbounded configs and dry-run endpoint evaluates without DB mutation', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const http = await listen(createApp());
  t.after(async () => {
    await http.close();
    cleanup(location);
  });

  const bookId = createBook('自定义规则校验');
  const hero = characters.createCharacter(bookId, { name: '林渊' }).character;

  // 1) Hostile payload from proof_2_custom_guard rejected with 400 VALIDATION_ERROR
  const hostile = await json(http.baseUrl, 'POST', `/api/books/${bookId}/world/rules`, {
    rule_key: 'bad_rce',
    name: '恶意规则',
    rule_type: 'custom_guard',
    enforcement: 'block',
    config: { invalid_unchecked_field: true, expr: 'process.exit(1)' },
  });
  assert.equal(hostile.status, 400);
  assert.equal(hostile.body.error.code, 'VALIDATION_ERROR');
  assert.equal(worldRules.listRules(bookId, { rule_type: 'custom_guard' }).length, 0);

  // 2) AST depth > 6 rejected
  let deepNode = { op: 'exists', path: 'state.location' };
  for (let i = 0; i < 7; i++) deepNode = { op: 'not', condition: deepNode };
  assert.equal(customGuard.validateCustomGuardConfig({ when: deepNode }).valid, false);

  // 3) Node count > 64 rejected
  const tooManyNodes = {
    op: 'all',
    conditions: Array.from({ length: 65 }, () => ({ op: 'exists', path: 'state.location' })),
  };
  assert.equal(customGuard.validateCustomGuardConfig({ when: tooManyNodes }).valid, false);

  // 4) Prototype escape rejected
  assert.equal(
    customGuard.validateCustomGuardConfig({
      when: { op: 'eq', path: 'state.__proto__.polluted', value: true },
    }).valid,
    false
  );

  // 5) Unknown operator rejected
  assert.equal(
    customGuard.validateCustomGuardConfig({
      when: { op: 'regex_match', path: 'state.location', value: '.*' },
    }).valid,
    false
  );

  // 6) Dry-run endpoint tests candidate rule without mutating SQLite
  const dryRun = await json(http.baseUrl, 'POST', `/api/books/${bookId}/world/rules/test`, {
    name: '禁入禁地',
    enforcement: 'block',
    config: {
      scope: 'event',
      target: { change_kinds: ['character_state'], field_keys: ['location'] },
      when: { op: 'eq', path: 'change.new_value', value: '禁地密室' },
      assert: { op: 'contains', path: 'state.possession', value: '密室钥匙' },
      violation_message: '未持有密室钥匙禁止进入禁地密室',
    },
    changes: [
      { change_kind: 'character_state', subject_ref: String(hero.id), field_key: 'location', new_value: '禁地密室' },
    ],
  });
  assert.equal(dryRun.status, 200);
  assert.equal(dryRun.body.valid, true);
  assert.equal(dryRun.body.matched, true);
  assert.equal(dryRun.body.violations.length, 1);
  assert.match(dryRun.body.violations[0].message, /未持有密室钥匙/);
  // Still 0 persisted custom_guard rules
  assert.equal(worldRules.listRules(bookId, { rule_type: 'custom_guard' }).length, 0);
});

test('custom_guard runtime enforcement (block vs warn), link_exists/link_count operators, and stateAudit checks', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const bookId = createBook('规则与体检');
  const hero = characters.createCharacter(bookId, { name: '苏晚' }).character;
  const facA = worldEntities.createEntity(bookId, { entity_type: 'faction', name: '银月盟' });
  const facB = worldEntities.createEntity(bookId, { entity_type: 'faction', name: '晨星会' });
  const locVault = worldEntities.createEntity(bookId, { entity_type: 'location', name: '古秘境' });

  worldEntities.createEntityField(bookId, {
    entity_type: 'faction',
    field_key: 'campaign_mode',
    label: '战备状态',
    value_type: 'text',
  });

  // Rule 1: block custom_guard requiring link_exists / link_count >= 1 of type allied_with when campaign_mode becomes '征战'
  const linkGuard = worldRules.createRule(bookId, {
    rule_key: 'war_requires_ally',
    name: '出征需有盟友',
    rule_type: 'custom_guard',
    enforcement: 'block',
    severity: 'high',
    config: {
      scope: 'both',
      target: { entity_types: ['faction'] },
      when: { op: 'eq', path: 'state.campaign_mode', value: '征战' },
      assert: {
        op: 'all',
        conditions: [
          { op: 'link_exists', link_type: 'allied_with' },
          { op: 'link_count', link_type: 'allied_with', min: 1 },
        ],
      },
      violation_message: '势力在无盟友关联时不得进入征战状态',
    },
  });

  // Without alliance link, committing event throws WORLD_RULE_VIOLATION
  assert.throws(
    () => ledger.commitEvent(bookId, {
      title: '银月盟孤军出征',
      changes: [{ change_kind: 'world_entity_state', subject_ref: String(facA.id), field_key: 'campaign_mode', new_value: '征战' }],
    }),
    err => err.code === 'WORLD_RULE_VIOLATION' && err.details.rule_id === linkGuard.id
  );

  // Add symmetric alliance link -> now passes!
  worldEntities.createEntityLink(bookId, {
    source_entity_id: facA.id,
    target_entity_id: facB.id,
    link_type: 'allied_with',
    symmetric: true,
  });
  const okCommit = ledger.commitEvent(bookId, {
    title: '银月盟联军出征',
    changes: [{ change_kind: 'world_entity_state', subject_ref: String(facA.id), field_key: 'campaign_mode', new_value: '征战' }],
  });
  assert.ok(okCommit.event.id);
  assert.deepEqual(okCommit.rule_warnings, []);

  // Rule 2: warn custom_guard on character entering 古秘境
  const warnGuard = worldRules.createRule(bookId, {
    rule_key: 'warn_vault_entry',
    name: '秘境警示',
    rule_type: 'custom_guard',
    enforcement: 'warn',
    severity: 'medium',
    config: {
      scope: 'both',
      target: { entity_types: ['character'] },
      when: { op: 'eq', path: 'state.location', value: '古秘境' },
      violation_message: '进入古秘境触发风险警示',
    },
  });

  const warnCommit = ledger.commitEvent(bookId, {
    title: '苏晚踏入古秘境',
    changes: [{ change_kind: 'character_state', subject_ref: String(hero.id), field_key: 'location', new_value: '古秘境' }],
  });
  assert.equal(warnCommit.rule_warnings.length, 1);
  assert.equal(warnCommit.rule_warnings[0].rule_id, warnGuard.id);
  assert.equal(warnCommit.rule_warnings[0].source_anchor, anchors.worldRule(warnGuard.id));

  // Archive facB to create an archived-endpoint link, and insert a legacy bad custom_guard row directly into SQLite
  worldEntities.archiveEntity(bookId, facB.id);
  const badRowId = db.run(
    `INSERT INTO world_rules (book_id, rule_key, name, description, rule_type, config_json, enforcement, severity, enabled, created_at, updated_at)
     VALUES (?, 'legacy_bad_guard', '遗留坏规则', '', 'custom_guard', ?, 'warn', 'low', 1, ?, ?)`,
    [bookId, JSON.stringify({ expr: 'legacy' }), new Date().toISOString(), new Date().toISOString()]
  ).lastInsertRowid;

  // stateAudit reports archived-endpoint link, custom_guard violation, and legacy bad config without crashing
  const audit = stateAudit.auditCharacterStates(bookId, { limit: 50 });
  const linkIssue = audit.items.find(i => i.type === 'broken_entity_link' && i.details.reason === 'archived_entity');
  assert.ok(linkIssue, 'stateAudit must detect archived-endpoint entity link');
  assert.match(linkIssue.source_anchor, /^world_entity_link:\d+$/);

  const guardIssue = audit.items.find(i => i.type === 'world_rule_violation' && i.details.rule_id === warnGuard.id);
  assert.ok(guardIssue, 'stateAudit must detect custom_guard violation');
  assert.equal(guardIssue.source_anchor, anchors.worldRule(warnGuard.id));

  const legacyIssue = audit.items.find(i => i.type === 'world_rule_violation' && i.details.reason === 'invalid_custom_guard_config');
  assert.ok(legacyIssue, 'stateAudit must flag legacy invalid custom_guard config instead of crashing');
  assert.equal(legacyIssue.source_anchor, anchors.worldRule(badRowId));

  // checkChapterInvariants also surfaces world_rule_violation & broken_entity_link with canonical anchors
  const chapterCheck = consistencyInvariants.checkChapterInvariants(bookId, { content: '苏晚在古秘境中前行。' });
  assert.ok(chapterCheck.findings.some(f => f.source_anchor === anchors.worldRule(warnGuard.id)));
  assert.ok(chapterCheck.findings.some(f => /^world_entity_link:\d+$/.test(String(f.source_anchor || ''))));

  // Ensure unused locVault didn't interfere
  assert.ok(locVault.id > 0);
});

test('unified checkProposalInvariants + acceptProposal (409 -> allow_retcon) + rule_warnings in commit & accept', async t => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const http = await listen(createApp());
  t.after(async () => {
    await http.close();
    cleanup(location);
  });

  const bookId = createBook('统一规则引擎');
  const hero = characters.createCharacter(bookId, { name: '顾长风' }).character;
  const sword = worldEntities.createEntity(bookId, { entity_type: 'item', name: '残月刀', is_unique: true });

  // Switch seeded entity_ref_exists rule to warn to verify warn preservation
  const refRule = worldRules.listRules(bookId, { rule_type: 'entity_ref_exists' })[0];
  assert.ok(refRule);
  worldRules.updateRule(bookId, refRule.id, { enforcement: 'warn' });

  // Proposal with broken entity_ref (warn) -> verify reports it with world_rule:<id> anchor, accept succeeds with rule_warnings
  const warnProposal = proposals.createProposal(bookId, {
    title: '未知持有者持有残月刀',
    changes: [
      { change_kind: 'world_entity_state', subject_ref: String(sword.id), field_key: 'holder', new_value: 999999 },
    ],
  });
  const verifyWarn = await json(http.baseUrl, 'POST', `/api/books/${bookId}/ledger/proposals/${warnProposal.id}/verify`, {});
  assert.equal(verifyWarn.status, 200);
  assert.equal(verifyWarn.body.blocked, false);
  const refFinding = verifyWarn.body.findings.find(f => f.rule_type === 'entity_ref_exists');
  assert.ok(refFinding, 'verify must surface entity_ref_exists finding');
  assert.equal(refFinding.blocking, false);
  assert.equal(refFinding.source_anchor, anchors.worldRule(refRule.id));

  const acceptWarn = proposals.acceptProposal(bookId, warnProposal.id);
  assert.equal(acceptWarn.rule_warnings.length, 1);
  assert.equal(acceptWarn.rule_warnings[0].rule_id, refRule.id);
  assert.equal(acceptWarn.rule_warnings[0].source_anchor, anchors.worldRule(refRule.id));

  // Blocking custom_guard rule -> verify returns blocking=true, accept returns 409 CONSISTENCY_VIOLATION (can_override: true),
  // and allow_retcon: true succeeds with verification.overridden: true & rule_warnings populated!
  const blockGuard = worldRules.createRule(bookId, {
    rule_key: 'no_forbidden_city',
    name: '禁城令',
    rule_type: 'custom_guard',
    enforcement: 'block',
    severity: 'high',
    config: {
      scope: 'event',
      target: { change_kinds: ['character_state'], field_keys: ['location'] },
      when: { op: 'eq', path: 'change.new_value', value: '死城' },
      violation_message: '正典规则禁止角色进入死城',
    },
  });

  const blockProposal = proposals.createProposal(bookId, {
    title: '顾长风强闯死城',
    changes: [
      { change_kind: 'character_state', subject_ref: String(hero.id), field_key: 'location', new_value: '死城' },
    ],
  });

  const verifyBlock = await json(http.baseUrl, 'POST', `/api/books/${bookId}/ledger/proposals/${blockProposal.id}/verify`, {});
  assert.equal(verifyBlock.status, 200);
  assert.equal(verifyBlock.body.blocked, true);
  const blockFinding = verifyBlock.body.findings.find(f => f.rule_id === blockGuard.id);
  assert.ok(blockFinding);
  assert.equal(blockFinding.blocking, true);
  assert.equal(blockFinding.source_anchor, anchors.worldRule(blockGuard.id));

  const rejectAccept = await json(http.baseUrl, 'POST', `/api/books/${bookId}/ledger/proposals/${blockProposal.id}/accept`, {});
  assert.equal(rejectAccept.status, 409);
  assert.equal(rejectAccept.body.error.code, 'CONSISTENCY_VIOLATION');
  assert.equal(rejectAccept.body.error.details.can_override, true);

  const overrideAccept = await json(http.baseUrl, 'POST', `/api/books/${bookId}/ledger/proposals/${blockProposal.id}/accept`, {
    allow_retcon: true,
  });
  assert.equal(overrideAccept.status, 200);
  assert.equal(overrideAccept.body.verification.overridden, true);
  assert.ok(Array.isArray(overrideAccept.body.rule_warnings));
  assert.ok(overrideAccept.body.rule_warnings.some(w => w.rule_id === blockGuard.id));
});
