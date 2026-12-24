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

