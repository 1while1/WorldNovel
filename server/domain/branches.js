const db = require('../db');
const { DomainError } = require('./errors');
const ledger = require('./storyLedger');
const proposals = require('./proposals');
const temporalState = require('./temporalState');
const graphIndex = require('../evidence/graphIndex');

const BRANCH_STATUSES = new Set(['active', 'archived', 'promoted']);

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function positiveId(value, field, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是正整数`, 400, { field });
  }
  return id;
}

function optionalFiniteNumber(value, field) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是有限数字`, 400, { field });
  }
  return n;
}

function ensureBook(bookId) {
  const id = positiveId(bookId, 'book_id');
  if (!db.get('SELECT id FROM books WHERE id = ?', [id])) {
    throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404);
  }
  return id;
}

function getBranch(bookId, branchId) {
  const bid = ensureBook(bookId);
  const id = positiveId(branchId, 'branch_id');
  const row = db.get('SELECT * FROM timeline_branches WHERE id = ? AND book_id = ?', [id, bid]);
  if (!row) throw new DomainError('BRANCH_NOT_FOUND', '时间线分支不存在', 404);
  const deltaCount = db.get(
    'SELECT COUNT(*) AS n FROM story_events WHERE book_id = ? AND branch_id = ?',
    [bid, id]
  ).n;
  const tombstoneCount = db.get(
    'SELECT COUNT(*) AS n FROM branch_event_tombstones WHERE book_id = ? AND branch_id = ?',
    [bid, id]
  ).n;
  return { ...row, delta_event_count: deltaCount, tombstone_count: tombstoneCount };
}

function listBranches(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const clauses = ['b.book_id = ?'];
  const params = [bid];
  if (filters.status) {
    const st = text(filters.status);
    if (!BRANCH_STATUSES.has(st)) {
      throw new DomainError('VALIDATION_ERROR', 'status 无效', 400, { field: 'status' });
    }
    clauses.push('b.status = ?');
    params.push(st);
  }
  return db.all(
    `SELECT b.*,
       (SELECT COUNT(*) FROM story_events e WHERE e.book_id = b.book_id AND e.branch_id = b.id) AS delta_event_count,
       (SELECT COUNT(*) FROM branch_event_tombstones t WHERE t.book_id = b.book_id AND t.branch_id = b.id) AS tombstone_count
     FROM timeline_branches b
     WHERE ${clauses.join(' AND ')}
     ORDER BY b.id DESC`,
    params
  );
}

function createBranch(bookId, input = {}, actor = 'author') {
  const bid = ensureBook(bookId);
  const name = text(input.name);
  if (!name) throw new DomainError('VALIDATION_ERROR', '分支名称不能为空', 400, { field: 'name' });

  const forkChapterId = positiveId(input.fork_chapter_id, 'fork_chapter_id', true);
  if (forkChapterId !== null && !db.get('SELECT id FROM chapters WHERE id = ? AND book_id = ?', [forkChapterId, bid])) {
    throw new DomainError('CROSS_BOOK_REFERENCE', '分叉章节不属于当前书籍', 400, { field: 'fork_chapter_id' });
  }
  const forkSceneId = positiveId(input.fork_scene_id, 'fork_scene_id', true);
  let resolvedForkChapterId = forkChapterId;
  if (forkSceneId !== null) {
    const sc = db.get('SELECT id, chapter_id FROM scenes WHERE id = ? AND book_id = ?', [forkSceneId, bid]);
    if (!sc) throw new DomainError('SCENE_NOT_FOUND', '分叉场景不存在或不属于当前书籍', 404, { field: 'fork_scene_id' });
    if (resolvedForkChapterId === null) resolvedForkChapterId = sc.chapter_id;
  }
  const forkEventId = positiveId(input.fork_event_id, 'fork_event_id', true);
  if (forkEventId !== null) {
    const ev = db.get('SELECT id, branch_id FROM story_events WHERE id = ? AND book_id = ?', [forkEventId, bid]);
    if (!ev || ev.branch_id !== null) {
      throw new DomainError('EVENT_NOT_FOUND', 'fork_event_id 必须指向本书正典事件', 404, { field: 'fork_event_id' });
    }
  }
  const forkStoryTimeOrder = optionalFiniteNumber(input.fork_story_time_order, 'fork_story_time_order');
  const time = new Date().toISOString();
  try {
    const res = db.run(
      `INSERT INTO timeline_branches
       (book_id, name, description, status, fork_chapter_id, fork_scene_id,
        fork_story_time_order, fork_event_id, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`,
      [
        bid,
        name,
        text(input.description),
        resolvedForkChapterId,
        forkSceneId,
        forkStoryTimeOrder,
        forkEventId,
        text(input.created_by) || text(actor) || 'author',
        time,
        time,
      ]
    );
    return getBranch(bid, res.lastInsertRowid);
  } catch (err) {
    if (/UNIQUE/.test(err.message)) {
      throw new DomainError('BRANCH_EXISTS', '同名分支已存在', 409, { field: 'name' });
    }
    throw err;
  }
}

function updateBranch(bookId, branchId, patch = {}) {
  const existing = getBranch(bookId, branchId);
  const fields = [];
  const params = [];
  if (patch.name !== undefined) {
    const name = text(patch.name);
    if (!name) throw new DomainError('VALIDATION_ERROR', '分支名称不能为空', 400, { field: 'name' });
    fields.push('name = ?');
    params.push(name);
  }
  if (patch.description !== undefined) {
    fields.push('description = ?');
    params.push(text(patch.description));
  }
  if (patch.status !== undefined) {
    const st = text(patch.status);
    if (!BRANCH_STATUSES.has(st)) {
      throw new DomainError('VALIDATION_ERROR', 'status 无效', 400, { field: 'status' });
    }
    fields.push('status = ?');
    params.push(st);
  }
  if (!fields.length) return existing;
  fields.push('updated_at = ?');
  params.push(new Date().toISOString(), existing.id, existing.book_id);
  try {
    db.run(`UPDATE timeline_branches SET ${fields.join(', ')} WHERE id = ? AND book_id = ?`, params);
  } catch (err) {
    if (/UNIQUE/.test(err.message)) {
      throw new DomainError('BRANCH_EXISTS', '同名分支已存在', 409, { field: 'name' });
    }
    throw err;
  }
  return getBranch(existing.book_id, existing.id);
}

function archiveBranch(bookId, branchId) {
  return updateBranch(bookId, branchId, { status: 'archived' });
}

function ensureActiveBranch(bookId, branchId) {
  const branch = getBranch(bookId, branchId);
  if (branch.status !== 'active') {
    throw new DomainError('BRANCH_NOT_ACTIVE', `分支当前状态为 ${branch.status}，无法继续写入增量事件`, 409);
  }
  return branch;
}

function commitBranchEvent(bookId, branchId, input = {}, actor = 'author') {
  const branch = ensureActiveBranch(bookId, branchId);
  return ledger.commitEvent(
    branch.book_id,
    { ...input, branch_id: branch.id },
    actor,
    { branchId: branch.id, checkOld: false, skipWorldRules: input.validate_world_rules !== true }
  );
}

function getAllBranchDeltaEvents(bookId, branchId) {
  const all = [];
  let offset = 0;
  while (true) {
    const page = ledger.getTimelinePage(bookId, {
      branch_id: branchId,
      limit: 200,
      offset,
    });
    all.push(...page.items);
    if (!page.truncated || page.next_cursor === null || page.items.length === 0) break;
    offset = page.next_cursor;
  }
  return all;
}

function listBranchEvents(bookId, branchId, filters = {}) {
  const branch = getBranch(bookId, branchId);
  return ledger.getTimelinePage(branch.book_id, { ...filters, branch_id: branch.id });
}

function tombstoneCanonicalEvent(bookId, branchId, canonicalEventId, reason = '') {
  const branch = ensureActiveBranch(bookId, branchId);
  const cid = positiveId(canonicalEventId, 'canonical_event_id');
  const ev = db.get(
    'SELECT id, branch_id FROM story_events WHERE id = ? AND book_id = ?',
    [cid, branch.book_id]
  );
  if (!ev || ev.branch_id !== null) {
    throw new DomainError('EVENT_NOT_FOUND', '只能对本书正典事件添加分支墓碑', 404, { field: 'canonical_event_id' });
  }
  const time = new Date().toISOString();
  let causalInvalidation = null;
  const writeTombstone = () => {
    db.run(
      `INSERT OR REPLACE INTO branch_event_tombstones
       (book_id, branch_id, canonical_event_id, reason, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [branch.book_id, branch.id, cid, text(reason), time]
    );
    causalInvalidation = require('./causalGraph').evaluateBranchCausalInvalidations(
      branch.book_id,
      branch.id,
      [cid]
    );
    graphIndex.syncBranchTombstone(branch.book_id);
  };
  if (db.inTransaction()) writeTombstone();
  else db.transaction(writeTombstone);
  const row = db.get(
    'SELECT * FROM branch_event_tombstones WHERE branch_id = ? AND canonical_event_id = ?',
    [branch.id, cid]
  );
  return {
    ...row,
    causal_invalidation: causalInvalidation,
  };
}

function listBranchCausalInvalidations(bookId, branchId, filters = {}) {
  const branch = getBranch(bookId, branchId);
  const clauses = ['bci.book_id = ?', 'bci.branch_id = ?'];
  const params = [branch.book_id, branch.id];
  if (filters.status) {
    clauses.push('bci.status = ?');
    params.push(text(filters.status));
  }
  return db.all(
    `SELECT bci.*, e.title AS target_event_title
     FROM branch_causal_invalidations bci
     LEFT JOIN story_events e ON e.id = bci.target_event_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY bci.target_event_id`,
    params
  ).map(row => {
    const missingIds = (() => {
      try { return JSON.parse(row.missing_cause_event_ids_json || '[]'); } catch (_) { return []; }
    })();
    const altIds = (() => {
      try { return JSON.parse(row.alternative_cause_event_ids_json || '[]'); } catch (_) { return []; }
    })();
    return {
      ...row,
      invalidation_status: row.status,
      missing_cause_event_ids: missingIds,
      alternative_cause_event_ids: altIds,
      supporting_event_ids: altIds,
    };
  });
}

function resolveBranchCausalInvalidation(bookId, branchId, targetEventId, options = {}) {
  const branch = ensureActiveBranch(bookId, branchId);
  const tid = positiveId(targetEventId, 'target_event_id');
  const existing = db.get(
    'SELECT * FROM branch_causal_invalidations WHERE book_id = ? AND branch_id = ? AND target_event_id = ?',
    [branch.book_id, branch.id, tid]
  );
  if (!existing) {
    throw new DomainError('INVALIDATION_NOT_FOUND', '该分支中不存在对应事件的因果失效记录', 404);
  }
  const now = new Date().toISOString();
  const note = text(options.reason || options.note) || existing.reason;
  db.run(
    `UPDATE branch_causal_invalidations
     SET status = 'resolved', reason = ?, resolved_at = ?, updated_at = ?
     WHERE id = ?`,
    [note, now, now, existing.id]
  );
  const updated = db.get('SELECT * FROM branch_causal_invalidations WHERE id = ?', [existing.id]);
  const missingIds = (() => {
    try { return JSON.parse(updated.missing_cause_event_ids_json || '[]'); } catch (_) { return []; }
  })();
  const altIds = (() => {
    try { return JSON.parse(updated.alternative_cause_event_ids_json || '[]'); } catch (_) { return []; }
  })();
  return {
    ...updated,
    invalidation_status: updated.status,
    missing_cause_event_ids: missingIds,
    alternative_cause_event_ids: altIds,
    supporting_event_ids: altIds,
  };
}

function getBranchState(bookId, branchId, options = {}) {
  const branch = getBranch(bookId, branchId);
  return temporalState.getAsOfState(branch.book_id, {
    ...options,
    branch_id: branch.id,
  });
}

function sameJson(a, b) {
  return JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
}

function diffBranchAgainstCanon(bookId, branchId, options = {}) {
  const branch = getBranch(bookId, branchId);
  const canonOptions = { ...options };
  delete canonOptions.branch_id;
  const canonState = temporalState.getAsOfState(branch.book_id, canonOptions);
  const branchState = temporalState.getAsOfState(branch.book_id, { ...canonOptions, branch_id: branch.id });

  // 1. Character state diffs
  const canonCharMap = new Map();
  for (const ch of canonState.characters) {
    for (const [fieldKey, entry] of Object.entries(ch.states)) {
      canonCharMap.set(`${ch.character_id}:${fieldKey}`, {
        character_id: ch.character_id,
        character_name: ch.name,
        field_key: fieldKey,
        value: entry.value,
        event_id: entry.event_id,
      });
    }
  }
  const branchCharMap = new Map();
  for (const ch of branchState.characters) {
    for (const [fieldKey, entry] of Object.entries(ch.states)) {
      branchCharMap.set(`${ch.character_id}:${fieldKey}`, {
        character_id: ch.character_id,
        character_name: ch.name,
        field_key: fieldKey,
        value: entry.value,
        event_id: entry.event_id,
      });
    }
  }
  const allCharKeys = [...new Set([...canonCharMap.keys(), ...branchCharMap.keys()])].sort();
  const characterStateDiffs = [];
  for (const key of allCharKeys) {
    const c = canonCharMap.get(key) || null;
    const b = branchCharMap.get(key) || null;
    if (c && b && sameJson(c.value, b.value)) continue;
    characterStateDiffs.push({
      character_id: (b || c).character_id,
      character_name: (b || c).character_name,
      field_key: (b || c).field_key,
      change_type: !c ? 'added' : (!b ? 'removed' : 'changed'),
      canon_value: c ? c.value : null,
      branch_value: b ? b.value : null,
      canon_event_id: c ? c.event_id : null,
      branch_event_id: b ? b.event_id : null,
    });
  }

  // 2. Relation diffs
  const canonRelMap = new Map(canonState.relations.map(r => [r.public_id, r]));
  const branchRelMap = new Map(branchState.relations.map(r => [r.public_id, r]));
  const allRelKeys = [...new Set([...canonRelMap.keys(), ...branchRelMap.keys()])].sort();
  const relationDiffs = [];
  const relComparable = r => r ? {
    endpoint_a: r.endpoint_a,
    endpoint_b: r.endpoint_b,
    relation_type_id: r.relation_type_id,
    direction: r.direction,
    strength: r.strength,
    polarity: r.polarity,
    lifecycle: r.lifecycle,
    secrecy: r.secrecy,
    note: r.note || '',
  } : null;
  for (const pubId of allRelKeys) {
    const c = canonRelMap.get(pubId) || null;
    const b = branchRelMap.get(pubId) || null;
    if (sameJson(relComparable(c), relComparable(b))) continue;
    relationDiffs.push({
      public_id: pubId,
      change_type: !c ? 'added' : (!b ? 'removed' : 'changed'),
      canon: relComparable(c),
      branch: relComparable(b),
    });
  }

  // 3. World entity diffs
  const canonEntMap = new Map();
  for (const ent of canonState.world_entities) {
    for (const [fieldKey, entry] of Object.entries(ent.states)) {
      canonEntMap.set(`${ent.entity_id}:${fieldKey}`, {
        entity_id: ent.entity_id,
        entity_name: ent.name,
        field_key: fieldKey,
        value: entry.value,
      });
    }
  }
  const branchEntMap = new Map();
  for (const ent of branchState.world_entities) {
    for (const [fieldKey, entry] of Object.entries(ent.states)) {
      branchEntMap.set(`${ent.entity_id}:${fieldKey}`, {
        entity_id: ent.entity_id,
        entity_name: ent.name,
        field_key: fieldKey,
        value: entry.value,
      });
    }
  }
  const allEntKeys = [...new Set([...canonEntMap.keys(), ...branchEntMap.keys()])].sort();
  const worldEntityDiffs = [];
  for (const key of allEntKeys) {
    const c = canonEntMap.get(key) || null;
    const b = branchEntMap.get(key) || null;
    if (c && b && sameJson(c.value, b.value)) continue;
    worldEntityDiffs.push({
      entity_id: (b || c).entity_id,
      entity_name: (b || c).entity_name,
      field_key: (b || c).field_key,
      change_type: !c ? 'added' : (!b ? 'removed' : 'changed'),
      canon_value: c ? c.value : null,
      branch_value: b ? b.value : null,
    });
  }

  // 4. Thread diffs
  const canonThreadMap = new Map(canonState.threads.map(t => [t.id, t]));
  const branchThreadMap = new Map(branchState.threads.map(t => [t.id, t]));
  const allThreadIds = [...new Set([...canonThreadMap.keys(), ...branchThreadMap.keys()])].sort((a, b) => a - b);
  const threadDiffs = [];
  for (const tid of allThreadIds) {
    const c = canonThreadMap.get(tid) || null;
    const b = branchThreadMap.get(tid) || null;
    if (sameJson(c, b)) continue;
    threadDiffs.push({
      thread_id: tid,
      change_type: !c ? 'added' : (!b ? 'removed' : 'changed'),
      canon: c,
      branch: b,
    });
  }

  // 5. Belief diffs
  const beliefKey = b => `${b.character_id}:${b.belief_order || 1}:${b.about_character_id ?? ''}:${b.fact_key}`;
  const beliefComparable = b => (b ? {
    character_id: Number(b.character_id),
    belief_order: Number(b.belief_order || 1),
    about_character_id: b.about_character_id != null ? Number(b.about_character_id) : null,
    attributed_status: b.attributed_status || null,
    fact_key: b.fact_key,
    status: b.status,
    belief_claim: b.belief_claim || '',
    secret_keywords: Array.isArray(b.secret_keywords) ? b.secret_keywords : [],
    confidence: b.confidence != null ? Number(b.confidence) : 1.0,
    note: b.note || '',
    revision_reason: b.revision_reason || '',
    source_character_id: b.source_character_id != null ? Number(b.source_character_id) : null,
  } : null);
  const canonBeliefMap = new Map((canonState.beliefs || []).map(b => [beliefKey(b), b]));
  const branchBeliefMap = new Map((branchState.beliefs || []).map(b => [beliefKey(b), b]));
  const allBeliefKeys = [...new Set([...canonBeliefMap.keys(), ...branchBeliefMap.keys()])].sort();
  const beliefDiffs = [];
  for (const key of allBeliefKeys) {
    const c = canonBeliefMap.get(key) || null;
    const b = branchBeliefMap.get(key) || null;
    if (c && b && sameJson(beliefComparable(c), beliefComparable(b))) continue;
    const ref = b || c;
    beliefDiffs.push({
      character_id: Number(ref.character_id),
      character_name: ref.character_name || '',
      belief_order: Number(ref.belief_order || 1),
      about_character_id: ref.about_character_id != null ? Number(ref.about_character_id) : null,
      about_character_name: ref.about_character_name || null,
      fact_key: ref.fact_key,
      change_type: !c ? 'added' : (!b ? 'removed' : 'changed'),
      canon: c,
      branch: b,
    });
  }

  // 6. Mental state & commitment diffs
  const mentalComparable = m => (m ? {
    character_id: Number(m.character_id),
    kind: m.kind,
    item_id: m.item_id,
    title: m.title || '',
    description: m.description || '',
    priority: Number(m.priority ?? 50),
    status: m.status || 'active',
    progress: Number(m.progress ?? 0),
    target_ref: m.target_ref || '',
    abandon_condition: m.abandon_condition || '',
    emotional_state: m.emotional_state || '',
  } : null);
  const commitmentComparable = c => (c ? {
    character_id: Number(c.character_id),
    commitment_id: c.commitment_id,
    counterparty_id: c.counterparty_id != null ? Number(c.counterparty_id) : null,
    summary: c.summary || '',
    status: c.status || 'active',
    progress: Number(c.progress ?? 0),
    due_condition: c.due_condition || '',
  } : null);

  const canonMentalMap = new Map(
    (canonState.mental_states || []).map(m => [`mental_state:${m.character_id}:${m.kind}:${m.item_id}`, m])
  );
  const branchMentalMap = new Map(
    (branchState.mental_states || []).map(m => [`mental_state:${m.character_id}:${m.kind}:${m.item_id}`, m])
  );
  const mentalStateDiffs = [];
  for (const key of [...new Set([...canonMentalMap.keys(), ...branchMentalMap.keys()])].sort()) {
    const c = canonMentalMap.get(key) || null;
    const b = branchMentalMap.get(key) || null;
    if (c && b && sameJson(mentalComparable(c), mentalComparable(b))) continue;
    const ref = b || c;
    mentalStateDiffs.push({
      entity_type: 'mental_state',
      character_id: Number(ref.character_id),
      character_name: ref.character_name || '',
      kind: ref.kind,
      item_id: ref.item_id,
      change_type: !c ? 'added' : (!b ? 'removed' : 'changed'),
      canon: c,
      branch: b,
    });
  }

  const canonCommitMap = new Map(
    (canonState.commitments || []).map(c => [`commitment:${c.character_id}:${c.commitment_id}`, c])
  );
  const branchCommitMap = new Map(
    (branchState.commitments || []).map(c => [`commitment:${c.character_id}:${c.commitment_id}`, c])
  );
  for (const key of [...new Set([...canonCommitMap.keys(), ...branchCommitMap.keys()])].sort()) {
    const c = canonCommitMap.get(key) || null;
    const b = branchCommitMap.get(key) || null;
    if (c && b && sameJson(commitmentComparable(c), commitmentComparable(b))) continue;
    const ref = b || c;
    mentalStateDiffs.push({
      entity_type: 'commitment',
      character_id: Number(ref.character_id),
      character_name: ref.character_name || '',
      kind: 'commitment',
      item_id: ref.commitment_id,
      change_type: !c ? 'added' : (!b ? 'removed' : 'changed'),
      canon: c,
      branch: b,
    });
  }

  const deltaEvents = getAllBranchDeltaEvents(branch.book_id, branch.id);
  const tombstonedEventIds = db.all(
    'SELECT canonical_event_id FROM branch_event_tombstones WHERE branch_id = ? ORDER BY canonical_event_id',
    [branch.id]
  ).map(r => Number(r.canonical_event_id));
  const allInvalidationRows = listBranchCausalInvalidations(branch.book_id, branch.id);
  const causalInvalidations = allInvalidationRows.filter(r => r.invalidation_status === 'invalidated');
  const alternativeCauseSupports = allInvalidationRows.filter(r => r.invalidation_status === 'supported_by_alternative_cause');

  return {
    branch_id: branch.id,
    branch_name: branch.name,
    book_id: branch.book_id,
    character_state_diffs: characterStateDiffs,
    relation_diffs: relationDiffs,
    world_entity_diffs: worldEntityDiffs,
    thread_diffs: threadDiffs,
    belief_diffs: beliefDiffs,
    mental_state_diffs: mentalStateDiffs,
    delta_events: deltaEvents,
    tombstoned_event_ids: tombstonedEventIds,
    causal_invalidations: causalInvalidations,
    alternative_cause_supports: alternativeCauseSupports,
  };
}

// 零自动入正典（Zero-auto-canon）：提升分支事件只能生成待审 event_proposals，
// 绝不直接写入正典 story_events 或修改 projection_watermarks，须由作者经标准提案流程采纳。
function promoteBranchEvents(bookId, branchId, options = {}, actor = 'author') {
  const branch = getBranch(bookId, branchId);
  const deltaEvents = getAllBranchDeltaEvents(branch.book_id, branch.id);
  const selectedIdSet = Array.isArray(options.event_ids) && options.event_ids.length > 0
    ? new Set(options.event_ids.map(id => positiveId(id, 'event_ids')))
    : null;
  const targets = selectedIdSet
    ? deltaEvents.filter(ev => selectedIdSet.has(Number(ev.id)))
    : deltaEvents;

  const replacedCanonicalIds = new Set(
    targets
      .map(ev => ev.replaces_canonical_event_id)
      .filter(id => id !== null && id !== undefined)
      .map(Number)
  );
  const selectedTombstoneIdSet = Array.isArray(options.tombstone_event_ids) && options.tombstone_event_ids.length > 0
    ? new Set(options.tombstone_event_ids.map(id => positiveId(id, 'tombstone_event_ids')))
    : null;
  const includeTombstones = options.include_tombstones !== false
    && (!selectedIdSet || selectedTombstoneIdSet !== null || options.include_tombstones === true);
  const tombstoneRows = includeTombstones
    ? db.all(
      `SELECT t.canonical_event_id, t.reason, e.title, e.summary, e.chapter_id, e.scene_id,
              e.story_time_order, e.story_time_label, e.paragraph_index, e.narrative_sequence, e.importance
       FROM branch_event_tombstones t
       JOIN story_events e ON e.id = t.canonical_event_id AND e.book_id = t.book_id
       WHERE t.book_id = ? AND t.branch_id = ?
         AND e.branch_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM story_events s
           WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL
         )
       ORDER BY t.canonical_event_id`,
      [branch.book_id, branch.id]
    ).filter(row => {
      const cid = Number(row.canonical_event_id);
      if (replacedCanonicalIds.has(cid)) return false;
      if (selectedTombstoneIdSet && !selectedTombstoneIdSet.has(cid)) return false;
      return true;
    })
    : [];

  if (!targets.length && !tombstoneRows.length) {
    throw new DomainError('VALIDATION_ERROR', '没有可提升的分支增量事件', 400);
  }
  return db.transaction(() => {
    const createdProposals = [];
    const createdBy = text(actor) || 'author';
    const createdVia = `branch_promote:${branch.id}`;
    const witnessesByEventId = new Map();
    if (targets.length > 0) {
      const targetIds = targets.map(ev => Number(ev.id));
      const placeholders = targetIds.map(() => '?').join(',');
      const wRows = db.all(
        `SELECT event_id, character_id, witness_role, visibility, chapter_id, note
         FROM event_witnesses
         WHERE book_id = ? AND branch_id = ? AND event_id IN (${placeholders})
         ORDER BY event_id, id`,
        [branch.book_id, branch.id, ...targetIds]
      );
      for (const w of wRows) {
        const eid = Number(w.event_id);
        if (!witnessesByEventId.has(eid)) witnessesByEventId.set(eid, []);
        witnessesByEventId.get(eid).push({
          character_id: Number(w.character_id),
          witness_role: w.witness_role || 'direct',
          ...(w.visibility && w.visibility !== 'public' ? { visibility: w.visibility } : {}),
          ...(w.chapter_id != null ? { chapter_id: Number(w.chapter_id) } : {}),
          ...(w.note ? { note: w.note } : {}),
        });
      }
    }
    for (const ev of targets) {
      const evWitnesses = witnessesByEventId.get(Number(ev.id)) || [];
      const prop = proposals.createProposalInTransaction(branch.book_id, {
        title: ev.title,
        summary: ev.summary,
        chapter_id: ev.chapter_id,
        scene_id: ev.scene_id,
        story_time_order: ev.story_time_order,
        story_time_label: ev.story_time_label,
        paragraph_index: ev.paragraph_index,
        narrative_sequence: ev.narrative_sequence,
        importance: ev.importance,
        source_type: 'manual',
        source_quote: ev.source_quote,
        supersedes_event_id: ev.replaces_canonical_event_id || null,
        source_branch_id: branch.id,
        source_branch_event_id: ev.id,
        event_kind: ev.changes.length === 0 && evWitnesses.length === 0 ? 'plot_event' : undefined,
        created_by: createdBy,
        created_via: createdVia,
        witnesses: evWitnesses,
        changes: ev.changes.map(ch => ({
          change_kind: ch.change_kind,
          subject_ref: ch.subject_ref,
          field_key: ch.field_key,
          old_value: ch.old_value,
          new_value: ch.new_value,
          metadata: ch.metadata,
        })),
      });
      createdProposals.push(prop);
    }
    const retractionProposals = [];
    for (const tomb of tombstoneRows) {
      const cid = Number(tomb.canonical_event_id);
      const prop = proposals.createProposalInTransaction(branch.book_id, {
        title: `撤销：${tomb.title}`,
        summary: text(tomb.reason)
          || `由分支「${branch.name}」提升：撤销正典事件 #${cid}「${tomb.title}」，其状态变化不再生效。`,
        chapter_id: tomb.chapter_id,
        scene_id: tomb.scene_id,
        story_time_order: tomb.story_time_order,
        story_time_label: tomb.story_time_label || '',
        paragraph_index: tomb.paragraph_index,
        narrative_sequence: tomb.narrative_sequence,
        importance: tomb.importance || 'normal',
        source_type: 'manual',
        supersedes_event_id: cid,
        source_branch_id: branch.id,
        event_kind: 'plot_event',
        dedupe_key: `branch_tombstone:${branch.id}:${cid}`,
        created_by: createdBy,
        created_via: createdVia,
        changes: [],
      });
      createdProposals.push(prop);
      retractionProposals.push(prop);
    }
    if (options.mark_promoted === true) {
      db.run(
        "UPDATE timeline_branches SET status = 'promoted', updated_at = ? WHERE id = ? AND book_id = ?",
        [new Date().toISOString(), branch.id, branch.book_id]
      );
    }
    return {
      branch: getBranch(branch.book_id, branch.id),
      proposals: createdProposals,
      retraction_proposals: retractionProposals,
    };
  });
}

function createBranchFromCheckpoint(dbOrBookId, bookIdOrInput, maybeInput, maybeActor = 'author') {
  const usingDb = Boolean(dbOrBookId && typeof dbOrBookId === 'object' && typeof dbOrBookId.get === 'function' && typeof dbOrBookId.run === 'function');
  const conn = usingDb ? dbOrBookId : db;
  let bookId;
  let input;
  let actor;
  if (usingDb) {
    if (bookIdOrInput && typeof bookIdOrInput === 'object') {
      input = bookIdOrInput;
      bookId = input.bookId ?? input.book_id;
      actor = typeof maybeInput === 'string' ? maybeInput : 'author';
    } else {
      bookId = bookIdOrInput;
      input = maybeInput || {};
      actor = maybeActor || 'author';
    }
  } else {
    bookId = dbOrBookId;
    input = bookIdOrInput || {};
    actor = typeof maybeInput === 'string' ? maybeInput : 'author';
  }

  const bid = ensureBook(bookId);
  const sessionId = text(input.sessionId ?? input.session_id);
  const checkpointId = positiveId(input.checkpointId ?? input.checkpoint_id, 'checkpoint_id', true);
  const simControl = require('./simulationControl');

  let checkpoint = checkpointId != null
    ? simControl.getCheckpointById(conn, checkpointId)
    : (sessionId ? simControl.getLatestCheckpoint(conn, sessionId) : null);
  if (!checkpoint) {
    throw new DomainError('CHECKPOINT_NOT_FOUND', '指定的推演检查点不存在', 404);
  }
  if (Number(checkpoint.book_id) !== bid) {
    throw new DomainError('CROSS_BOOK_REFERENCE', '检查点不属于当前书籍', 400);
  }
  const resolvedSessionId = sessionId || checkpoint.session_id;
  const name = text(input.name) || `推演分支_${resolvedSessionId}_cp${checkpoint.seq}`;
  const description = text(input.description) || `从推演 ${resolvedSessionId} 检查点 #${checkpoint.seq}（第 ${checkpoint.world_day} 日）分叉`;

  const branch = createBranch(bid, {
    name,
    description,
    fork_chapter_id: input.fork_chapter_id ?? null,
    fork_scene_id: input.fork_scene_id ?? null,
    fork_story_time_order: input.fork_story_time_order ?? checkpoint.world_day,
    fork_event_id: input.fork_event_id ?? null,
    created_by: text(input.created_by) || actor,
  }, actor);

  conn.run(
    `UPDATE timeline_branches
     SET source_sim_id = ?, source_checkpoint_id = ?, source_turn = ?, updated_at = ?
     WHERE id = ? AND book_id = ?`,
    [resolvedSessionId, checkpoint.id, checkpoint.turn_index, new Date().toISOString(), branch.id, bid]
  );

  const snap = checkpoint.state_snapshot || {};
  const rejectedIds = new Set(Array.isArray(snap.rejected_delta_ids) ? snap.rejected_delta_ids.map(String) : []);
  const deltas = Array.isArray(snap.deltas) ? snap.deltas.filter(d => !rejectedIds.has(String(d.id ?? ''))) : [];
  const writtenEvents = [];

  // Write checkpoint snapshot summary + non-rejected deltas strictly into the new branch (never mutates main canon)
  const snapshotEvent = commitBranchEvent(bid, branch.id, {
    title: `检查点分叉快照（第${checkpoint.world_day}日 / seq #${checkpoint.seq}）`,
    summary: JSON.stringify({
      source_sim_id: resolvedSessionId,
      source_checkpoint_id: checkpoint.id,
      world_day: checkpoint.world_day,
      world_minute: checkpoint.world_minute,
      pending_queue: checkpoint.pending_queue,
      actor_plans: checkpoint.actor_plans,
      completed_actions: checkpoint.completed_actions,
      deltas,
    }),
    story_time_order: checkpoint.world_day,
    origin: 'manual',
    changes: [],
  }, actor);
  writtenEvents.push(snapshotEvent.event);

  for (const delta of deltas) {
    const ev = commitBranchEvent(bid, branch.id, {
      title: text(delta.title || delta.summary) || `分支增量：${delta.target || delta.kind || 'delta'}`,
      summary: text(delta.summary) || JSON.stringify(delta),
      story_time_order: delta.world_day ?? checkpoint.world_day,
      origin: 'manual',
      changes: [],
    }, actor);
    writtenEvents.push(ev.event);
  }

  return {
    branch: getBranch(bid, branch.id),
    checkpoint,
    written_events: writtenEvents,
  };
}

module.exports = {
  BRANCH_STATUSES,
  getBranch,
  listBranches,
  createBranch,
  createBranchFromCheckpoint,
  updateBranch,
  archiveBranch,
  commitBranchEvent,
  listBranchEvents,
  tombstoneCanonicalEvent,
  listBranchCausalInvalidations,
  resolveBranchCausalInvalidation,
  getBranchState,
  diffBranchAgainstCanon,
  promoteBranchEvents,
};
