const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const ledger = require('../server/domain/storyLedger');
const proposals = require('../server/domain/proposals');
const relations = require('../server/domain/relations');

function createBook(title) {
  const id = db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid;
  db.transaction(() => seedBook(db, id));
  return id;
}

function healthProposal(bookId, characterId, title, oldValue, newValue, extra = {}) {
  return proposals.createProposal(bookId, {
    title,
    source_type: extra.source_type || 'chapter_summary',
    source_revision_hash: extra.source_revision_hash || 'rev-1',
    chapter_id: extra.chapter_id,
    changes: [{
      change_kind: 'character_state',
      subject_ref: characterId,
      field_key: 'health',
      old_value: oldValue,
      new_value: newValue,
    }],
  });
}

test('proposal stays noncanonical until accepted and acceptance is atomic and idempotent', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('提案');
  const characterId = characters.createCharacter(bookId, { name: '角辰' }).character.id;
  const proposal = healthProposal(bookId, characterId, '角辰左臂受伤', null, '轻伤');

  assert.equal(proposal.status, 'pending');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM story_events').n, 0);
  assert.equal(
    ledger.getCurrentStates(bookId, characterId).find(item => item.field_key === 'health').value,
    null
  );
  const duplicate = healthProposal(bookId, characterId, '角辰左臂受伤', null, '轻伤');
  assert.equal(duplicate.id, proposal.id);

  const accepted = proposals.acceptProposal(bookId, proposal.id);
  assert.equal(accepted.proposal.status, 'accepted');
  assert.equal(accepted.event.origin, 'proposal');
  assert.equal(
    ledger.getCurrentStates(bookId, characterId).find(item => item.field_key === 'health').value,
    '轻伤'
  );
  const again = proposals.acceptProposal(bookId, proposal.id);
  assert.equal(again.idempotent, true);
  assert.equal(again.event_id, accepted.event_id);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM story_events').n, 1);
});

test('stale proposal requires override and batch review reports partial results', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('批量');
  const characterId = characters.createCharacter(bookId, { name: '苏晚' }).character.id;

  const first = healthProposal(bookId, characterId, '苏晚恢复', null, '正常', {
    source_revision_hash: 'rev-a',
  });
  const second = healthProposal(bookId, characterId, '苏晚再次受伤', '正常', '轻伤', {
    source_revision_hash: 'rev-b',
  });
  proposals.markStale(bookId, second.id, '正文已修改');

  const results = proposals.batchReview(bookId, {
    action: 'accept',
    proposal_ids: [first.id, second.id],
    allow_stale: false,
  });
  assert.deepEqual(results.map(item => item.ok), [true, false]);
  assert.equal(results[1].error.code, 'PROPOSAL_STALE');
  assert.equal(proposals.getProposal(bookId, second.id).status, 'stale');

  const accepted = proposals.acceptProposal(bookId, second.id, { allow_stale: true });
  assert.equal(accepted.proposal.status, 'accepted');
  assert.equal(
    ledger.getCurrentStates(bookId, characterId).find(item => item.field_key === 'health').value,
    '轻伤'
  );
});

test('proposal merge keeps audit source and replaces target content', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('合并');
  const characterId = characters.createCharacter(bookId, { name: '钟离' }).character.id;
  const source = healthProposal(bookId, characterId, '提案一', null, '疲惫', {
    source_revision_hash: 'one',
  });
  const target = healthProposal(bookId, characterId, '提案二', null, '受伤', {
    source_revision_hash: 'two',
  });

  const merged = proposals.mergeProposal(bookId, source.id, target.id, {
    title: '钟离状态变化',
    summary: '合并为一次有意义的事件。',
    changes: [{
      change_kind: 'character_state',
      subject_ref: characterId,
      field_key: 'health',
      old_value: null,
      new_value: '疲惫',
    }],
  });
  assert.equal(merged.source.status, 'merged');
  assert.equal(merged.source.merged_into_id, target.id);
  assert.equal(merged.target.title, '钟离状态变化');
  assert.equal(merged.target.changes.length, 1);
});

test('relation proposal supports create, update, merge, accept, and deferred STALE_OLD_VALUE check', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('关系提案');
  const lin = characters.createCharacter(bookId, { name: '角辰' }).character.id;
  const su = characters.createCharacter(bookId, { name: '苏晚' }).character.id;
  const ally = relations.listRelationTypes(bookId).find(item => item.type_key === 'ally');

  // Snapshot proposal with omitted subject_ref generates a rel_ public ID
  const generated = proposals.createProposal(bookId, {
    title: '初见合作',
    source_type: 'manual',
    changes: [{
      change_kind: 'relation',
      field_key: 'snapshot',
      old_value: null,
      new_value: {
        character_a_id: su,
        character_b_id: lin,
        relation_type_id: ally.id,
        direction: 'a_to_b',
        strength: 3,
        polarity: 'positive',
        lifecycle: 'active',
        secrecy: 'public',
      },
    }],
  });
  const publicId = generated.changes[0].subject_ref;
  assert.match(publicId, /^rel_[a-zA-Z0-9_-]+$/);
  assert.equal(generated.changes[0].new_value.endpoint_a, Math.min(lin, su));
  assert.equal(generated.changes[0].new_value.endpoint_b, Math.max(lin, su));
  assert.equal(generated.changes[0].new_value.direction, 'b_to_a');

  // Update relation proposal before acceptance
  const updated = proposals.updateProposal(bookId, generated.id, {
    changes: [{
      change_kind: 'relation',
      subject_ref: publicId,
      field_key: 'snapshot',
      old_value: null,
      new_value: {
        endpoint_a: Math.min(lin, su),
        endpoint_b: Math.max(lin, su),
        relation_type_id: ally.id,
        direction: 'both',
        strength: 4,
        polarity: 'positive',
        lifecycle: 'active',
        secrecy: 'public',
      },
    }],
  });
  assert.equal(updated.changes[0].new_value.strength, 4);

  // Merge another relation proposal into updated
  const other = proposals.createProposal(bookId, {
    title: '补充结盟',
    source_type: 'manual',
    changes: [{
      change_kind: 'relation',
      subject_ref: relations.generatePublicId(),
      field_key: 'snapshot',
      old_value: null,
      new_value: {
        endpoint_a: lin,
        endpoint_b: su,
        relation_type_id: ally.id,
        strength: 2,
      },
    }],
  });
  const merged = proposals.mergeProposal(bookId, other.id, updated.id, {
    title: '正式结盟',
    changes: updated.changes,
  });
  assert.equal(merged.source.status, 'merged');
  assert.equal(merged.target.changes[0].subject_ref, publicId);

  // Accept snapshot proposal -> writes canonical relation projection
  const accepted = proposals.acceptProposal(bookId, updated.id);
  assert.equal(accepted.proposal.status, 'accepted');
  const current = relations.getRelations(bookId, lin);
  assert.equal(current.length, 1);
  assert.equal(current[0].public_id, publicId);
  assert.equal(current[0].strength, 4);

  // Single-field relation update proposal allows stale old_value at creation, fails with STALE_OLD_VALUE at accept
  const staleFieldProposal = proposals.createProposal(bookId, {
    title: '过时信任更新',
    source_type: 'manual',
    changes: [{
      change_kind: 'relation',
      subject_ref: publicId,
      field_key: 'strength',
      old_value: 2,
      new_value: 5,
    }],
  });
  assert.equal(staleFieldProposal.status, 'pending');
  assert.throws(
    () => proposals.acceptProposal(bookId, staleFieldProposal.id),
    err => err.code === 'STALE_OLD_VALUE'
  );

  // Matching old_value single-field update accepts cleanly
  const validFieldProposal = proposals.createProposal(bookId, {
    title: '信任加深',
    source_type: 'manual',
    changes: [{
      change_kind: 'relation',
      subject_ref: publicId,
      field_key: 'strength',
      old_value: 4,
      new_value: 5,
    }],
  });
  proposals.acceptProposal(bookId, validFieldProposal.id);
  assert.equal(relations.getRelations(bookId, lin)[0].strength, 5);
});

test('relation proposal rejects invalid refs, cross-book endpoints, self-relations, and invalid field updates', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('关系校验A');
  const otherBookId = createBook('关系校验B');
  const lin = characters.createCharacter(bookId, { name: '角辰' }).character.id;
  const su = characters.createCharacter(bookId, { name: '苏晚' }).character.id;
  const outsider = characters.createCharacter(otherBookId, { name: '外书人物' }).character.id;
  const ally = relations.listRelationTypes(bookId).find(item => item.type_key === 'ally');

  // Invalid subject_ref format
  assert.throws(() => proposals.createProposal(bookId, {
    title: '非法关系ID',
    changes: [{
      change_kind: 'relation',
      subject_ref: '123',
      field_key: 'snapshot',
      new_value: { endpoint_a: lin, endpoint_b: su, relation_type_id: ally.id },
    }],
  }), err => err.code === 'VALIDATION_ERROR');

  // Cross-book endpoint character
  assert.throws(() => proposals.createProposal(bookId, {
    title: '跨书端点',
    changes: [{
      change_kind: 'relation',
      subject_ref: relations.generatePublicId(),
      field_key: 'snapshot',
      new_value: { endpoint_a: lin, endpoint_b: outsider, relation_type_id: ally.id },
    }],
  }), err => err.code === 'CROSS_BOOK_REFERENCE');

  // Self-relation
  assert.throws(() => proposals.createProposal(bookId, {
    title: '自指关系',
    changes: [{
      change_kind: 'relation',
      subject_ref: relations.generatePublicId(),
      field_key: 'snapshot',
      new_value: { endpoint_a: lin, endpoint_b: lin, relation_type_id: ally.id },
    }],
  }), err => err.code === 'VALIDATION_ERROR');

  // Single-field update on nonexistent relation
  assert.throws(() => proposals.createProposal(bookId, {
    title: '不存在关系',
    changes: [{
      change_kind: 'relation',
      subject_ref: relations.generatePublicId(),
      field_key: 'strength',
      new_value: 4,
    }],
  }), err => err.code === 'RELATION_NOT_FOUND');

  // Non-mutable field_key on existing relation
  const existing = relations.recordRelationChange(bookId, {
    event: { title: '建立关系' },
    relation: { character_a_id: lin, character_b_id: su, relation_type_id: ally.id, strength: 3 },
  });
  const relId = existing.event.changes[0].subject_ref;
  assert.throws(() => proposals.createProposal(bookId, {
    title: '不可变字段',
    changes: [{
      change_kind: 'relation',
      subject_ref: relId,
      field_key: 'endpoint_a',
      new_value: su,
    }],
  }), err => err.code === 'VALIDATION_ERROR');
});

test('batchReview reject requires non-empty review_note and persists note on rejected proposals', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('批量拒绝校验');
  const characterId = characters.createCharacter(bookId, { name: '林岚' }).character.id;

  const p1 = healthProposal(bookId, characterId, '误抽取受伤', null, '轻伤');
  const p2 = healthProposal(bookId, characterId, '误抽取痊愈', '轻伤', '正常');

  assert.throws(() => proposals.batchReview(bookId, {
    action: 'reject',
    proposal_ids: [p1.id, p2.id],
  }), err => err.code === 'VALIDATION_ERROR' && err.details && err.details.field === 'review_note');

  assert.throws(() => proposals.batchReview(bookId, {
    action: 'reject',
    proposal_ids: [p1.id, p2.id],
    review_note: '   ',
  }), err => err.code === 'VALIDATION_ERROR');

  const results = proposals.batchReview(bookId, {
    action: 'reject',
    proposal_ids: [p1.id, p2.id],
    review_note: '与正文冲突',
  });
  assert.deepEqual(results.map(r => r.ok), [true, true]);
  assert.equal(proposals.getProposal(bookId, p1.id).status, 'rejected');
  assert.equal(proposals.getProposal(bookId, p1.id).review_note, '与正文冲突');
  assert.equal(proposals.getProposal(bookId, p2.id).status, 'rejected');
  assert.equal(proposals.getProposal(bookId, p2.id).review_note, '与正文冲突');
});

test('full ontology staging: early validation, updateProposal revisions, atomic accept & rollback', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const scenes = require('../server/domain/scenes');
  const epistemic = require('../server/domain/epistemic');
  const causalGraph = require('../server/domain/causalGraph');
  const worldEntities = require('../server/domain/worldEntities');

  const bookId = createBook('全本体暂存');
  const otherBookId = createBook('他书');
  const lin = characters.createCharacter(bookId, { name: '林岚' }).character.id;
  const su = characters.createCharacter(bookId, { name: '苏晚' }).character.id;
  const foreignChar = characters.createCharacter(otherBookId, { name: '外书人' }).character.id;
  const ch1 = db.run("INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章', '正文一', 1)", [bookId]).lastInsertRowid;
  const foreignCh = db.run("INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '他书章', '正文', 1)", [otherBookId]).lastInsertRowid;
  const locEntity = worldEntities.createEntity(bookId, { entity_type: 'location', name: '黑松港' });
  const existingScene = scenes.createScene(bookId, { chapter_id: ch1, title: '码头' });

  // 1) Early validation rejects invalid witnesses immediately
  assert.throws(() => proposals.createProposal(bookId, {
    title: '非法见证人物',
    chapter_id: ch1,
    event_kind: 'plot_event',
    witnesses: [{ character_id: foreignChar, witness_role: 'direct' }],
  }), err => err.code === 'CHARACTER_NOT_FOUND' && err.status === 404);

  assert.throws(() => proposals.createProposal(bookId, {
    title: '非法见证角色类型',
    chapter_id: ch1,
    event_kind: 'plot_event',
    witnesses: [{ character_id: lin, witness_role: 'telepathy' }],
  }), err => err.code === 'VALIDATION_ERROR' && err.status === 400);

  assert.throws(() => proposals.createProposal(bookId, {
    title: '跨书见证章节',
    chapter_id: ch1,
    event_kind: 'plot_event',
    witnesses: [{ character_id: lin, witness_role: 'direct', chapter_id: foreignCh }],
  }), err => err.code === 'CHAPTER_NOT_FOUND' && err.status === 404);

  // 2) Reject both scene_id and suggested_scene
  assert.throws(() => proposals.createProposal(bookId, {
    title: '场景冲突',
    chapter_id: ch1,
    scene_id: existingScene.id,
    suggested_scene: { chapter_id: ch1, title: '重复建议场景' },
  }), err => err.code === 'VALIDATION_ERROR' && err.status === 400);

  // 3) Reject invalid belief_changes & causal_edges
  assert.throws(() => proposals.createProposal(bookId, {
    title: '非法认知',
    chapter_id: ch1,
    belief_changes: [{ character_id: lin, fact_key: 'f1', status: 'invalid_status' }],
  }), err => err.code === 'VALIDATION_ERROR' && err.status === 400);

  assert.throws(() => proposals.createProposal(bookId, {
    title: '非法因果边',
    chapter_id: ch1,
    causal_edges: [{ source_event_id: 99999, edge_type: 'enables' }],
  }), err => err.code === 'EVENT_NOT_FOUND' && err.status === 404);

  // 4) Create valid empty-changes proposal with suggested_scene, witnesses, belief_changes (Zero-Auto-Canon)
  const p1 = proposals.createProposal(bookId, {
    title: '暗巷密谈',
    chapter_id: ch1,
    story_time_order: 10,
    story_time_label: '雨夜子时',
    suggested_scene: {
      chapter_id: ch1,
      title: '黑松港暗巷',
      pov_character_id: lin,
      location_entity_id: locEntity.id,
      story_time_order: 10,
    },
    witnesses: [{ character_id: lin, witness_role: 'direct' }],
    belief_changes: [{
      character_id: su,
      subject_kind: 'fact',
      subject_ref: 'secret_map',
      fact_key: 'fact:secret_map',
      status: 'false_belief',
      belief_claim: '海图已烧毁',
      confidence: 0.8,
    }],
    changes: [],
  });
  assert.equal(p1.status, 'pending');
  assert.equal(p1.revision, 1);
  // Zero-Auto-Canon: no canonical rows written yet
  assert.equal(scenes.listScenes(bookId).length, 1);
  assert.equal(epistemic.listWitnesses(bookId).length, 0);
  assert.equal(epistemic.listBeliefs(bookId).length, 0);

  // 5) Update bitemporal, witness, belief, and suggested_scene fields with optimistic locking
  const prevHash = p1.content_hash;
  const updated = proposals.updateProposal(bookId, p1.id, {
    expected_revision: 1,
    story_time_order: 12,
    story_time_label: '雨夜丑时',
    witnesses: [
      { character_id: lin, witness_role: 'direct' },
      { character_id: su, witness_role: 'overheard' },
    ],
  });
  assert.equal(updated.revision, 2);
  assert.notEqual(updated.content_hash, prevHash);
  assert.equal(updated.story_time_order, 12);
  assert.equal(updated.witnesses.length, 2);
  assert.equal(proposals.listProposalRevisions(bookId, p1.id).length, 2);

  // 6) Stage p2 depending on p1 via proposal:<id>
  const p2 = proposals.createProposal(bookId, {
    title: '苏晚暗中行动',
    chapter_id: ch1,
    story_time_order: 15,
    causal_edges: [{ source_event_id: `proposal:${p1.id}`, edge_type: 'enables', note: '密谈触发行动' }],
    changes: [],
  });

  // Accepting p2 before p1 fails atomically with 409 UNRESOLVED_CAUSAL_DEPENDENCY and rolls back
  assert.throws(
    () => proposals.acceptProposal(bookId, p2.id),
    err => err.code === 'UNRESOLVED_CAUSAL_DEPENDENCY' && err.status === 409
  );
  assert.equal(db.get('SELECT COUNT(*) AS n FROM story_events WHERE book_id = ?', [bookId]).n, 0);

  // 7) Accept p1 -> atomically materializes scene, event, witnesses, and belief
  const acc1 = proposals.acceptProposal(bookId, p1.id);
  assert.equal(acc1.proposal.status, 'accepted');
  assert.ok(acc1.scene && acc1.scene.id > 0);
  assert.equal(acc1.proposal.scene_id, acc1.scene.id);
  assert.equal(scenes.listScenes(bookId).length, 2);
  assert.equal(epistemic.listWitnesses(bookId, { event_id: acc1.event_id }).length, 2);
  const beliefs = epistemic.listBeliefs(bookId, { character_id: su });
  assert.equal(beliefs.length, 1);
  assert.equal(beliefs[0].source_event_id, acc1.event_id);
  assert.equal(beliefs[0].effective_chapter_id, ch1);
  assert.equal(beliefs[0].story_time_order, 12);

  // 8) Accept p2 -> resolves proposal:<p1.id> to acc1.event_id and creates causal edge
  const acc2 = proposals.acceptProposal(bookId, p2.id);
  const edges = causalGraph.listCausalEdges(bookId, { source_event_id: acc1.event_id });
  assert.equal(edges.length, 1);
  assert.equal(edges[0].target_event_id, acc2.event_id);
  assert.equal(edges[0].edge_type, 'enables');
});

test('semantic dedupe deduplicates chapter_summary and history_backfill with differing titles', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = createBook('语义去重');
  const lin = characters.createCharacter(bookId, { name: '林岚' }).character.id;
  const ch1 = db.run("INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章', '林岚抵达黑松港。', 1)", [bookId]).lastInsertRowid;

  const p1 = proposals.createProposal(bookId, {
    title: '林岚抵达港口',
    source_type: 'chapter_summary',
    chapter_id: ch1,
    source_revision_hash: 'same-rev-hash',
    changes: [{ change_kind: 'character_state', subject_ref: lin, field_key: 'location', old_value: null, new_value: '黑松港' }],
  });
  const p2 = proposals.createProposal(bookId, {
    title: '完全不同的回填标题',
    source_type: 'history_backfill',
    chapter_id: ch1,
    source_revision_hash: 'same-rev-hash',
    changes: [{ change_kind: 'character_state', subject_ref: lin, field_key: 'location', old_value: null, new_value: '黑松港' }],
  });
  assert.equal(p2.id, p1.id, '相同语义变化在不同标题和来源类型下应命中同一提案');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM event_proposals WHERE book_id = ?', [bookId]).n, 1);
});

test('pre-commit unique_item_owner warning surfaces before accept and allows allow_retcon override', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const worldEntities = require('../server/domain/worldEntities');
  const bookId = createBook('唯一物品预检');
  const lin = characters.createCharacter(bookId, { name: '林岚' }).character.id;
  const su = characters.createCharacter(bookId, { name: '苏晚' }).character.id;
  const seal = worldEntities.createEntity(bookId, { entity_type: 'item', name: '玄铁令', is_unique: true });

  // Commit initial ownership to lin
  ledger.commitEvent(bookId, {
    title: '林岚持有玄铁令',
    changes: [
      { change_kind: 'character_state', subject_ref: lin, field_key: 'possession', old_value: null, new_value: ['玄铁令'] },
      { change_kind: 'world_entity_state', subject_ref: seal.id, field_key: 'holder', old_value: null, new_value: `character:${lin}` },
    ],
  });

  // Stage unpaired transfer to su (without removing from lin)
  const unpaired = proposals.createProposal(bookId, {
    title: '苏晚获得玄铁令（未配对）',
    changes: [
      { change_kind: 'character_state', subject_ref: su, field_key: 'possession', old_value: null, new_value: ['玄铁令'] },
    ],
  });
  assert.equal(unpaired.status, 'pending');
  assert.ok(Array.isArray(unpaired.pre_commit_warnings));
  assert.ok(unpaired.pre_commit_warnings.some(w => w.rule === 'unique_item_conflict'));

  // Blocked at accept without allow_retcon
  assert.throws(
    () => proposals.acceptProposal(bookId, unpaired.id),
    err => err.code === 'CONSISTENCY_VIOLATION' && err.status === 409
  );
  // Succeeds with allow_retcon: true
  const overridden = proposals.acceptProposal(bookId, unpaired.id, { allow_retcon: true, retcon_reason: '剧情刻意分身' });
  assert.equal(overridden.proposal.status, 'accepted');
  assert.equal(overridden.verification.overridden, true);
});

test('batchReview topologically sorts proposal:<id> dependencies and rejects cycles with 409 CAUSAL_CYCLE_DETECTED', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const causalGraph = require('../server/domain/causalGraph');
  const bookId = createBook('拓扑批量采纳');
  const ch1 = db.run("INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章', '正文', 1)", [bookId]).lastInsertRowid;

  const p1 = proposals.createProposal(bookId, { title: '起因事件', chapter_id: ch1, event_kind: 'plot_event', story_time_order: 1 });
  const p2 = proposals.createProposal(bookId, {
    title: '结果事件',
    chapter_id: ch1,
    story_time_order: 2,
    causal_edges: [{ source_event_id: `proposal:${p1.id}`, edge_type: 'enables' }],
  });

  // Pass in reverse order [p2.id, p1.id] -> topological sort commits p1 first then p2
  const results = proposals.batchReview(bookId, {
    action: 'accept',
    proposal_ids: [p2.id, p1.id],
  });
  assert.deepEqual(results.map(r => r.id), [p1.id, p2.id]);
  assert.deepEqual(results.map(r => r.ok), [true, true]);
  const edges = causalGraph.listCausalEdges(bookId, { source_event_id: results[0].event_id });
  assert.equal(edges.length, 1);
  assert.equal(edges[0].target_event_id, results[1].event_id);

  // Cyclic batch: c1 <-> c2 -> 409 CAUSAL_CYCLE_DETECTED
  const c1 = proposals.createProposal(bookId, { title: '环A', chapter_id: ch1, event_kind: 'plot_event' });
  const c2 = proposals.createProposal(bookId, {
    title: '环B',
    chapter_id: ch1,
    causal_edges: [{ source_event_id: `proposal:${c1.id}`, edge_type: 'enables' }],
  });
  proposals.updateProposal(bookId, c1.id, {
    causal_edges: [{ source_event_id: `proposal:${c2.id}`, edge_type: 'enables' }],
  });
  assert.throws(
    () => proposals.batchReview(bookId, { action: 'accept', proposal_ids: [c1.id, c2.id] }),
    err => err.code === 'CAUSAL_CYCLE_DETECTED' && err.status === 409
  );
});


