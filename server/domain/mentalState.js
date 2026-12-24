const crypto = require('crypto');
const defaultDb = require('../db');
const { DomainError } = require('./errors');
const { listChapterPositions } = require('./chapterNavigation');

const MENTAL_KINDS = new Set(['goal', 'plan', 'emotion']);
const MENTAL_STATUSES = new Set(['active', 'completed', 'expired', 'abandoned', 'superseded']);
const COMMITMENT_STATUSES = new Set(['active', 'fulfilled', 'broken', 'expired', 'abandoned']);
const PLAN_DECISIONS = new Set(['continue', 'adjust', 'abandon', 'complete']);
const MENTAL_OPS = new Set(['upsert', 'delete', 'revise']);
const TARGET_TYPES = new Set(['mental_state', 'commitment', 'plan_revision']);
const DEAD_VALUES = new Set(['死亡', '已死', '身亡', '阵亡', '逝世', '殒命', 'dead', 'deceased']);

function resolveDbAndArgs(first, rest) {
  if (first && typeof first === 'object' && typeof first.get === 'function' && typeof first.all === 'function') {
    return { db: first, args: rest };
  }
  return { db: defaultDb, args: [first, ...rest] };
}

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

function parseJson(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (_) {
    return fallback;
  }
}

function ensureBook(db, bookId) {
  const id = positiveId(bookId, 'book_id');
  if (!db.get('SELECT id FROM books WHERE id = ?', [id])) {
    throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404);
  }
  return id;
}

function ensureCharacter(db, bookId, characterId, field = 'character_id') {
  const id = positiveId(characterId, field);
  const row = db.get('SELECT id, name, archived_at FROM characters WHERE id = ? AND book_id = ?', [id, bookId]);
  if (!row) {
    throw new DomainError('CHARACTER_NOT_FOUND', '人物不存在或不属于当前书籍', 404, { field });
  }
  return row;
}

function ensureOptionalChapter(db, bookId, chapterId, field = 'effective_chapter_id') {
  if (chapterId === undefined || chapterId === null || chapterId === '') return null;
  const id = positiveId(chapterId, field);
  const row = db.get('SELECT id FROM chapters WHERE id = ? AND book_id = ?', [id, bookId]);
  if (!row) {
    throw new DomainError('CHAPTER_NOT_FOUND', '章节不存在或不属于当前书籍', 404, { field });
  }
  return id;
}

function ensureOptionalBranch(db, bookId, branchId, field = 'branch_id') {
  if (branchId === undefined || branchId === null || branchId === '') return null;
  const id = positiveId(branchId, field);
  const row = db.get('SELECT id FROM timeline_branches WHERE id = ? AND book_id = ?', [id, bookId]);
  if (!row) {
    throw new DomainError('BRANCH_NOT_FOUND', '时间线分支不存在或不属于当前书籍', 404, { field });
  }
  return id;
}

function inferTargetType(merged) {
  const explicit = text(merged.target_type || merged.entity_kind);
  if (explicit) return explicit;
  if (merged.commitment_id !== undefined || merged.due_condition !== undefined || merged.counterparty_id !== undefined) {
    return 'commitment';
  }
  if (merged.decision !== undefined && (merged.plan_id !== undefined || merged.rationale !== undefined)) {
    return 'plan_revision';
  }
  return 'mental_state';
}

function normalizeMentalStateChange(bookId, raw, _options = {}) {
  const db = defaultDb;
  const bid = ensureBook(db, bookId);
  if (!raw || typeof raw !== 'object') {
    throw new DomainError('VALIDATION_ERROR', 'mental_state_update 变化必须是对象', 400, { field: 'changes' });
  }
  const inner = raw.new_value && typeof raw.new_value === 'object' && !Array.isArray(raw.new_value)
    ? raw.new_value
    : {};
  const merged = { ...raw, ...inner };
  const targetType = inferTargetType(merged);
  if (!TARGET_TYPES.has(targetType)) {
    throw new DomainError(
      'VALIDATION_ERROR',
      `mental_state_update target_type 必须是 ${[...TARGET_TYPES].join('/')}`,
      400,
      { field: 'target_type' }
    );
  }

  const rawCharId = merged.character_id !== undefined && merged.character_id !== null && merged.character_id !== ''
    ? merged.character_id
    : raw.subject_ref;
  const char = ensureCharacter(db, bid, rawCharId, 'character_id');

  const op = text(merged.op) || (targetType === 'plan_revision' ? 'revise' : 'upsert');
  if (!MENTAL_OPS.has(op)) {
    throw new DomainError('VALIDATION_ERROR', `mental_state_update op 无效：${op}`, 400, { field: 'op' });
  }

  const sourceSessionId = text(merged.source_session_id) || null;
  const sourceTurn = merged.source_turn !== undefined && merged.source_turn !== null && merged.source_turn !== ''
    ? Math.max(0, Math.floor(Number(merged.source_turn)))
    : null;
  const effectiveChapterId = ensureOptionalChapter(
    db,
    bid,
    merged.effective_chapter_id !== undefined ? merged.effective_chapter_id : merged.chapter_id,
    'effective_chapter_id'
  );
  const storyTimeOrder = optionalFiniteNumber(merged.story_time_order, 'story_time_order');
  const sourceBranchId = ensureOptionalBranch(db, bid, merged.source_branch_id, 'source_branch_id');

  if (targetType === 'mental_state') {
    const kind = text(merged.kind) || 'goal';
    if (!MENTAL_KINDS.has(kind)) {
      throw new DomainError('VALIDATION_ERROR', `kind 必须是 ${[...MENTAL_KINDS].join('/')}`, 400, { field: 'kind' });
    }
    const rawFieldKey = text(raw.field_key);
    const strippedFieldKey = rawFieldKey.startsWith(`${kind}:`) ? rawFieldKey.slice(kind.length + 1) : rawFieldKey;
    const itemId = text(merged.item_id || merged.id || strippedFieldKey);
    if (!itemId) {
      throw new DomainError('VALIDATION_ERROR', 'mental_state_update 必须提供 item_id', 400, { field: 'item_id' });
    }
    if (op === 'delete') {
      return {
        change_kind: 'mental_state_update',
        subject_ref: String(char.id),
        field_key: `${kind}:${itemId}`,
        old_value: Object.hasOwn(raw, 'old_value') ? raw.old_value : null,
        new_value: {
          target_type: 'mental_state',
          op: 'delete',
          character_id: char.id,
          kind,
          item_id: itemId,
        },
        metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
      };
    }
    const status = text(merged.status) || 'active';
    if (!MENTAL_STATUSES.has(status)) {
      throw new DomainError('VALIDATION_ERROR', `status 必须是 ${[...MENTAL_STATUSES].join('/')}`, 400, { field: 'status' });
    }
    const title = text(merged.title);
    const emotionalState = text(merged.emotional_state);
    if (kind !== 'emotion' && !title) {
      throw new DomainError('VALIDATION_ERROR', `${kind} 的 title 不能为空`, 400, { field: 'title' });
    }
    const priority = merged.priority === undefined || merged.priority === null || merged.priority === ''
      ? 50
      : Math.round(Number(merged.priority));
    if (!Number.isFinite(priority)) {
      throw new DomainError('VALIDATION_ERROR', 'priority 必须是有效数字', 400, { field: 'priority' });
    }
    const progress = merged.progress === undefined || merged.progress === null || merged.progress === ''
      ? 0
      : Number(merged.progress);
    if (!Number.isFinite(progress) || progress < 0) {
      throw new DomainError('VALIDATION_ERROR', 'progress 必须是非负数字', 400, { field: 'progress' });
    }
    return {
      change_kind: 'mental_state_update',
      subject_ref: String(char.id),
      field_key: `${kind}:${itemId}`,
      old_value: Object.hasOwn(raw, 'old_value') ? raw.old_value : null,
      new_value: {
        target_type: 'mental_state',
        op,
        character_id: char.id,
        item_id: itemId,
        kind,
        title,
        description: text(merged.description),
        priority,
        status,
        progress,
        target_ref: text(merged.target_ref),
        abandon_condition: text(merged.abandon_condition),
        emotional_state: emotionalState,
        source_session_id: sourceSessionId,
        source_turn: sourceTurn,
        effective_chapter_id: effectiveChapterId,
        story_time_order: storyTimeOrder,
        source_branch_id: sourceBranchId,
      },
      metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
    };
  }

  if (targetType === 'commitment') {
    const rawFieldKey = text(raw.field_key);
    const strippedFieldKey = rawFieldKey.startsWith('commitment:') ? rawFieldKey.slice('commitment:'.length) : rawFieldKey;
    const commitmentId = text(merged.commitment_id || merged.item_id || merged.id || strippedFieldKey);
    if (!commitmentId) {
      throw new DomainError('VALIDATION_ERROR', 'commitment 必须提供 commitment_id', 400, { field: 'commitment_id' });
    }
    if (op === 'delete') {
      return {
        change_kind: 'mental_state_update',
        subject_ref: String(char.id),
        field_key: `commitment:${commitmentId}`,
        old_value: Object.hasOwn(raw, 'old_value') ? raw.old_value : null,
        new_value: {
          target_type: 'commitment',
          op: 'delete',
          character_id: char.id,
          commitment_id: commitmentId,
        },
        metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
      };
    }
    const status = text(merged.status) || 'active';
    if (!COMMITMENT_STATUSES.has(status)) {
      throw new DomainError('VALIDATION_ERROR', `commitment status 必须是 ${[...COMMITMENT_STATUSES].join('/')}`, 400, { field: 'status' });
    }
    let counterpartyId = null;
    if (merged.counterparty_id !== undefined && merged.counterparty_id !== null && merged.counterparty_id !== '') {
      counterpartyId = ensureCharacter(db, bid, merged.counterparty_id, 'counterparty_id').id;
    }
    const summary = text(merged.summary || merged.title);
    if (!summary) {
      throw new DomainError('VALIDATION_ERROR', 'commitment summary 不能为空', 400, { field: 'summary' });
    }
    const progress = merged.progress === undefined || merged.progress === null || merged.progress === ''
      ? 0
      : Number(merged.progress);
    if (!Number.isFinite(progress) || progress < 0) {
      throw new DomainError('VALIDATION_ERROR', 'progress 必须是非负数字', 400, { field: 'progress' });
    }
    return {
      change_kind: 'mental_state_update',
      subject_ref: String(char.id),
      field_key: `commitment:${commitmentId}`,
      old_value: Object.hasOwn(raw, 'old_value') ? raw.old_value : null,
      new_value: {
        target_type: 'commitment',
        op,
        character_id: char.id,
        commitment_id: commitmentId,
        counterparty_id: counterpartyId,
        summary,
        status,
        progress,
        due_condition: text(merged.due_condition),
        source_session_id: sourceSessionId,
        source_turn: sourceTurn,
        effective_chapter_id: effectiveChapterId,
        story_time_order: storyTimeOrder,
        source_branch_id: sourceBranchId,
      },
      metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
    };
  }

  // targetType === 'plan_revision'
  const rawFieldKey = text(raw.field_key);
  const strippedFieldKey = rawFieldKey.startsWith('plan_revision:')
    ? rawFieldKey.slice('plan_revision:'.length)
    : rawFieldKey;
  const planId = text(merged.plan_id || merged.item_id || strippedFieldKey);
  if (!planId) {
    throw new DomainError('VALIDATION_ERROR', 'plan_revision 必须提供 plan_id', 400, { field: 'plan_id' });
  }
  const decision = text(merged.decision);
  if (!PLAN_DECISIONS.has(decision)) {
    throw new DomainError('VALIDATION_ERROR', `decision 必须是 ${[...PLAN_DECISIONS].join('/')}`, 400, { field: 'decision' });
  }
  const evidenceRefs = Array.isArray(merged.evidence_refs)
    ? merged.evidence_refs
    : (parseJson(merged.evidence_refs_json, []) || []);
  const resourceSnapshot = merged.resource_snapshot && typeof merged.resource_snapshot === 'object'
    ? merged.resource_snapshot
    : (parseJson(merged.resource_snapshot_json, {}) || {});

  return {
    change_kind: 'mental_state_update',
    subject_ref: String(char.id),
    field_key: `plan_revision:${planId}`,
    old_value: Object.hasOwn(raw, 'old_value') ? raw.old_value : null,
    new_value: {
      target_type: 'plan_revision',
      op: 'revise',
      character_id: char.id,
      plan_id: planId,
      decision,
      rationale: text(merged.rationale),
      evidence_refs: Array.isArray(evidenceRefs) ? evidenceRefs : [],
      resource_snapshot: resourceSnapshot && typeof resourceSnapshot === 'object' ? resourceSnapshot : {},
      source_session_id: sourceSessionId,
      source_turn: sourceTurn,
      effective_chapter_id: effectiveChapterId,
      story_time_order: storyTimeOrder,
    },
    metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
  };
}

function applyMentalStateProjectionInTransaction(bookId, eventId, change, eventContext = {}) {
  const db = defaultDb;
  const payload = change && change.new_value && typeof change.new_value === 'object'
    ? change.new_value
    : null;
  if (!payload) return null;

  const branchId = eventContext.branch_id != null ? Number(eventContext.branch_id) : null;
  const branchKey = branchId ?? 0;
  const charId = Number(payload.character_id ?? change.subject_ref);
  const effectiveChapterId = payload.effective_chapter_id != null
    ? Number(payload.effective_chapter_id)
    : (eventContext.chapter_id != null ? Number(eventContext.chapter_id) : null);
  const storyTimeOrder = payload.story_time_order != null
    ? Number(payload.story_time_order)
    : (eventContext.story_time_order != null ? Number(eventContext.story_time_order) : null);
  const ts = new Date().toISOString();
  const targetType = payload.target_type || inferTargetType(payload);

  if (targetType === 'mental_state') {
    if (payload.op === 'delete') {
      db.run(
        `DELETE FROM character_mental_states
         WHERE book_id = ? AND COALESCE(branch_id, 0) = ? AND character_id = ? AND kind = ? AND item_id = ?`,
        [bookId, branchKey, charId, payload.kind, payload.item_id]
      );
      return null;
    }
    const existing = db.get(
      `SELECT id FROM character_mental_states
       WHERE book_id = ? AND COALESCE(branch_id, 0) = ? AND character_id = ? AND kind = ? AND item_id = ?`,
      [bookId, branchKey, charId, payload.kind, payload.item_id]
    );
    if (existing) {
      db.run(
        `UPDATE character_mental_states
         SET title = ?, description = ?, priority = ?, status = ?, progress = ?,
             target_ref = ?, abandon_condition = ?, emotional_state = ?,
             source_session_id = ?, source_turn = ?, source_event_id = ?,
             effective_chapter_id = ?, story_time_order = ?, source_branch_id = ?, updated_at = ?
         WHERE id = ?`,
        [
          payload.title || '',
          payload.description || '',
          Number(payload.priority ?? 50),
          payload.status || 'active',
          Number(payload.progress ?? 0),
          payload.target_ref || '',
          payload.abandon_condition || '',
          payload.emotional_state || '',
          payload.source_session_id || null,
          payload.source_turn != null ? Number(payload.source_turn) : null,
          eventId != null ? Number(eventId) : null,
          effectiveChapterId,
          storyTimeOrder,
          payload.source_branch_id != null ? Number(payload.source_branch_id) : null,
          ts,
          existing.id,
        ]
      );
      return db.get('SELECT * FROM character_mental_states WHERE id = ?', [existing.id]);
    }
    const res = db.run(
      `INSERT INTO character_mental_states
       (book_id, branch_id, character_id, item_id, kind, title, description, priority, status,
        progress, target_ref, abandon_condition, emotional_state, source_session_id, source_turn,
        source_event_id, effective_chapter_id, story_time_order, source_branch_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bookId,
        branchId,
        charId,
        payload.item_id,
        payload.kind,
        payload.title || '',
        payload.description || '',
        Number(payload.priority ?? 50),
        payload.status || 'active',
        Number(payload.progress ?? 0),
        payload.target_ref || '',
        payload.abandon_condition || '',
        payload.emotional_state || '',
        payload.source_session_id || null,
        payload.source_turn != null ? Number(payload.source_turn) : null,
        eventId != null ? Number(eventId) : null,
        effectiveChapterId,
        storyTimeOrder,
        payload.source_branch_id != null ? Number(payload.source_branch_id) : null,
        ts,
      ]
    );
    return db.get('SELECT * FROM character_mental_states WHERE id = ?', [res.lastInsertRowid]);
  }

  if (targetType === 'commitment') {
    if (payload.op === 'delete') {
      db.run(
        `DELETE FROM character_commitments
         WHERE book_id = ? AND COALESCE(branch_id, 0) = ? AND character_id = ? AND commitment_id = ?`,
        [bookId, branchKey, charId, payload.commitment_id]
      );
      return null;
    }
    const existing = db.get(
      `SELECT id FROM character_commitments
       WHERE book_id = ? AND COALESCE(branch_id, 0) = ? AND character_id = ? AND commitment_id = ?`,
      [bookId, branchKey, charId, payload.commitment_id]
    );
    if (existing) {
      db.run(
        `UPDATE character_commitments
         SET counterparty_id = ?, summary = ?, status = ?, progress = ?, due_condition = ?,
             source_session_id = ?, source_turn = ?, source_event_id = ?,
             effective_chapter_id = ?, story_time_order = ?, source_branch_id = ?, updated_at = ?
         WHERE id = ?`,
        [
          payload.counterparty_id != null ? Number(payload.counterparty_id) : null,
          payload.summary || '',
          payload.status || 'active',
          Number(payload.progress ?? 0),
          payload.due_condition || '',
          payload.source_session_id || null,
          payload.source_turn != null ? Number(payload.source_turn) : null,
          eventId != null ? Number(eventId) : null,
          effectiveChapterId,
          storyTimeOrder,
          payload.source_branch_id != null ? Number(payload.source_branch_id) : null,
          ts,
          existing.id,
        ]
      );
      return db.get('SELECT * FROM character_commitments WHERE id = ?', [existing.id]);
    }
    const res = db.run(
      `INSERT INTO character_commitments
       (book_id, branch_id, character_id, commitment_id, counterparty_id, summary, status, progress,
        due_condition, source_session_id, source_turn, source_event_id, effective_chapter_id,
        story_time_order, source_branch_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bookId,
        branchId,
        charId,
        payload.commitment_id,
        payload.counterparty_id != null ? Number(payload.counterparty_id) : null,
        payload.summary || '',
        payload.status || 'active',
        Number(payload.progress ?? 0),
        payload.due_condition || '',
        payload.source_session_id || null,
        payload.source_turn != null ? Number(payload.source_turn) : null,
        eventId != null ? Number(eventId) : null,
        effectiveChapterId,
        storyTimeOrder,
        payload.source_branch_id != null ? Number(payload.source_branch_id) : null,
        ts,
      ]
    );
    return db.get('SELECT * FROM character_commitments WHERE id = ?', [res.lastInsertRowid]);
  }

  // targetType === 'plan_revision'
  const existingRev = eventId != null
    ? db.get(
      `SELECT id FROM character_plan_revisions
       WHERE book_id = ? AND COALESCE(branch_id, 0) = ? AND character_id = ? AND plan_id = ? AND source_event_id = ?`,
      [bookId, branchKey, charId, payload.plan_id, Number(eventId)]
    )
    : null;
  if (existingRev) {
    db.run(
      `UPDATE character_plan_revisions
       SET decision = ?, rationale = ?, evidence_refs_json = ?, resource_snapshot_json = ?,
           source_session_id = ?, source_turn = ?, story_time_order = ?
       WHERE id = ?`,
      [
        payload.decision,
        payload.rationale || '',
        JSON.stringify(Array.isArray(payload.evidence_refs) ? payload.evidence_refs : []),
        JSON.stringify(payload.resource_snapshot && typeof payload.resource_snapshot === 'object' ? payload.resource_snapshot : {}),
        payload.source_session_id || null,
        payload.source_turn != null ? Number(payload.source_turn) : null,
        storyTimeOrder,
        existingRev.id,
      ]
    );
    return db.get('SELECT * FROM character_plan_revisions WHERE id = ?', [existingRev.id]);
  }
  const res = db.run(
    `INSERT INTO character_plan_revisions
     (book_id, branch_id, character_id, plan_id, decision, rationale,
      evidence_refs_json, resource_snapshot_json, source_session_id, source_turn,
      source_event_id, story_time_order, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      bookId,
      branchId,
      charId,
      payload.plan_id,
      payload.decision,
      payload.rationale || '',
      JSON.stringify(Array.isArray(payload.evidence_refs) ? payload.evidence_refs : []),
      JSON.stringify(payload.resource_snapshot && typeof payload.resource_snapshot === 'object' ? payload.resource_snapshot : {}),
      payload.source_session_id || null,
      payload.source_turn != null ? Number(payload.source_turn) : null,
      eventId != null ? Number(eventId) : null,
      storyTimeOrder,
      ts,
    ]
  );
  return db.get('SELECT * FROM character_plan_revisions WHERE id = ?', [res.lastInsertRowid]);
}

function mentalStateChecksum(bookId) {
  const db = defaultDb;
  const rows = db.all(
    `SELECT 's' AS tbl,
            character_id || '|' || kind || '|' || item_id || '|' || title || '|' || priority || '|' ||
            status || '|' || progress || '|' || COALESCE(target_ref, '') || '|' || COALESCE(abandon_condition, '') || '|' ||
            COALESCE(emotional_state, '') || '|' || COALESCE(source_event_id, '') || '|' ||
            COALESCE(effective_chapter_id, '') || '|' || COALESCE(story_time_order, '') AS sig
     FROM character_mental_states
     WHERE book_id = ? AND branch_id IS NULL
     UNION ALL
     SELECT 'c' AS tbl,
            character_id || '|' || commitment_id || '|' || COALESCE(counterparty_id, '') || '|' ||
            summary || '|' || status || '|' || progress || '|' || COALESCE(due_condition, '') || '|' ||
            COALESCE(source_event_id, '') || '|' || COALESCE(effective_chapter_id, '') || '|' ||
            COALESCE(story_time_order, '') AS sig
     FROM character_commitments
     WHERE book_id = ? AND branch_id IS NULL
     UNION ALL
     SELECT 'r' AS tbl,
            character_id || '|' || plan_id || '|' || decision || '|' || COALESCE(rationale, '') || '|' ||
            COALESCE(source_event_id, '') || '|' || COALESCE(story_time_order, '') || '|' || id AS sig
     FROM character_plan_revisions
     WHERE book_id = ? AND branch_id IS NULL
     ORDER BY tbl, sig`,
    [bookId, bookId, bookId]
  );
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(rows))
    .digest('hex');
}

const EMPTY_MENTAL_STATE_CHECKSUM = crypto.createHash('sha256').update('[]').digest('hex');

function updateMentalStateWatermark(bookId, lastEventId, rebuiltAt = null, knownEmpty = false) {
  const db = defaultDb;
  const checksum = knownEmpty ? EMPTY_MENTAL_STATE_CHECKSUM : mentalStateChecksum(bookId);
  db.run(
    `INSERT INTO projection_watermarks
     (book_id, projection_name, last_event_id, rebuilt_at, checksum)
     VALUES (?, 'character_mental_states', ?, ?, ?)
     ON CONFLICT(book_id, projection_name) DO UPDATE SET
       last_event_id = excluded.last_event_id,
       rebuilt_at = excluded.rebuilt_at,
       checksum = excluded.checksum`,
    [bookId, lastEventId || 0, rebuiltAt, checksum]
  );
  return checksum;
}

function rebuildMentalStateProjectionInternal(bookId, preloaded = null) {
  const db = defaultDb;
  const { CHRONOLOGICAL_ORDER_SQL } = require('./storyLedger');
  db.run('DELETE FROM character_mental_states WHERE book_id = ? AND branch_id IS NULL AND source_event_id IS NOT NULL', [bookId]);
  db.run('DELETE FROM character_commitments WHERE book_id = ? AND branch_id IS NULL AND source_event_id IS NOT NULL', [bookId]);
  db.run('DELETE FROM character_plan_revisions WHERE book_id = ? AND branch_id IS NULL AND source_event_id IS NOT NULL', [bookId]);

  const rows = preloaded && Array.isArray(preloaded.rows)
    ? preloaded.rows
    : db.all(
      `SELECT e.id AS event_id, e.chapter_id,
              COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order,
              ec.id AS change_id, ec.subject_ref, ec.field_key, ec.new_value_json
       FROM story_events e
       LEFT JOIN chapters c ON c.id = e.chapter_id
       LEFT JOIN volumes v ON v.id = c.volume_id
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       LEFT JOIN story_event_changes ec
         ON ec.event_id = e.id AND ec.change_kind = 'mental_state_update'
       WHERE e.book_id = ?
         AND e.branch_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
       ORDER BY ${CHRONOLOGICAL_ORDER_SQL}, ec.sort_order, ec.id`,
      [bookId]
    );
  let lastEventId = preloaded && preloaded.lastEventId != null ? Number(preloaded.lastEventId) : 0;
  let appliedCount = 0;
  for (const row of rows) {
    lastEventId = Math.max(lastEventId, Number(row.event_id));
    if (row.change_id !== null) {
      appliedCount += 1;
      applyMentalStateProjectionInTransaction(
        bookId,
        row.event_id,
        {
          subject_ref: row.subject_ref,
          field_key: row.field_key,
          new_value: parseJson(row.new_value_json),
        },
        {
          chapter_id: row.chapter_id != null ? Number(row.chapter_id) : null,
          story_time_order: row.effective_story_time_order != null ? Number(row.effective_story_time_order) : null,
          branch_id: null,
        }
      );
    }
  }
  const rebuiltAt = new Date().toISOString();
  const checksum = updateMentalStateWatermark(bookId, lastEventId, rebuiltAt, appliedCount === 0);
  return {
    projection: 'character_mental_states',
    last_event_id: lastEventId,
    checksum,
    rebuilt_at: rebuiltAt,
  };
}

function loadSessionAdoptionMap(db, bookId) {
  const rows = db.all(
    'SELECT id, adoption_status FROM simulation_sessions WHERE book_id = ?',
    [bookId]
  );
  return new Map(rows.map(r => [String(r.id), String(r.adoption_status || 'draft')]));
}

function isSessionAdoptedOrAuthor(sourceSessionId, adoptionMap) {
  if (!sourceSessionId) return true;
  const status = adoptionMap.get(String(sourceSessionId));
  if (status === undefined) return true;
  return status === 'adopted';
}

function parseTargetRef(ref) {
  const s = text(ref);
  if (!s) return null;
  const charMatch = /^character:(\d+)$/.exec(s);
  if (charMatch) return { kind: 'character', id: Number(charMatch[1]) };
  const threadMatch = /^thread:(\d+)$/.exec(s);
  if (threadMatch) return { kind: 'thread', id: Number(threadMatch[1]) };
  const eventMatch = /^event:(\d+)$/.exec(s);
  if (eventMatch) return { kind: 'event', id: Number(eventMatch[1]) };
  if (/^\d+$/.test(s)) return { kind: 'character', id: Number(s) };
  return null;
}

function isDeadLifeStatus(value) {
  if (value === null || value === undefined) return false;
  return DEAD_VALUES.has(String(value).trim().toLowerCase()) || DEAD_VALUES.has(String(value).trim());
}

/**
 * Replays a character's effective mental state (goals, plans, emotions, commitments, plan revisions)
 * at a given branch and bi-temporal cutoff, enforcing:
 * - Zero leakage of unadopted simulation sessions (adoption_status !== 'adopted')
 * - Zero leakage of future story_time_order / chapters
 * - Zero leakage of unrelated branches / tombstoned / replaced canonical events
 * - Automatic lifecycle transition detection for completed or expired goals/commitments
 */
function replayCharacterMentalState(first, ...rest) {
  const { db, args } = resolveDbAndArgs(first, rest);
  const [bookId, characterId, options = {}] = args;
  const bid = ensureBook(db, bookId);
  const char = ensureCharacter(db, bid, characterId, 'character_id');

  const rawBranchId = options.branchId !== undefined ? options.branchId : options.branch_id;
  const rawAsOfChapter = options.asOfChapter !== undefined ? options.asOfChapter : options.as_of_chapter;
  const rawStoryTime = options.storyTimeOrder !== undefined ? options.storyTimeOrder : options.story_time_order;

  const branchId = ensureOptionalBranch(db, bid, rawBranchId, 'branch_id');
  const asOfChapterId = ensureOptionalChapter(db, bid, rawAsOfChapter, 'as_of_chapter');
  const storyTimeOrder = optionalFiniteNumber(rawStoryTime, 'story_time_order');

  const temporalState = require('./temporalState');
  const asOfQuery = {};
  if (branchId !== null) asOfQuery.branch_id = branchId;
  if (asOfChapterId !== null) asOfQuery.as_of_chapter = asOfChapterId;
  if (storyTimeOrder !== null) {
    asOfQuery.as_of_story_time = storyTimeOrder;
    asOfQuery.mode = 'story_time';
  } else if (asOfChapterId !== null) {
    asOfQuery.mode = 'narrative';
  }

  const snapshot = temporalState.getAsOfState(bid, asOfQuery);
  const adoptionMap = loadSessionAdoptionMap(db, bid);

  const positions = listChapterPositions(bid);
  const rankByChapterId = new Map(positions.map(p => [Number(p.id), p.global_ordinal]));
  const cutoffChapterRank = asOfChapterId !== null ? (rankByChapterId.get(asOfChapterId) ?? null) : null;

  const passesTemporalAndAdoption = item => {
    if (!isSessionAdoptedOrAuthor(item.source_session_id, adoptionMap)) return false;
    if (storyTimeOrder !== null && item.story_time_order !== null && item.story_time_order !== undefined) {
      if (Number(item.story_time_order) > storyTimeOrder) return false;
    }
    if (cutoffChapterRank !== null && item.effective_chapter_id != null) {
      const rank = rankByChapterId.get(Number(item.effective_chapter_id));
      if (rank !== undefined && rank > cutoffChapterRank) return false;
    }
    return true;
  };

  // Start with ledger-replayed items from getAsOfState (already branch + tombstone + temporal isolated)
  const mentalMap = new Map();
  for (const item of (snapshot.mental_states || [])) {
    if (Number(item.character_id) !== char.id) continue;
    if (!passesTemporalAndAdoption(item)) continue;
    mentalMap.set(`${item.kind}:${item.item_id}`, { ...item });
  }

  const commitmentMap = new Map();
  for (const item of (snapshot.commitments || [])) {
    if (Number(item.character_id) !== char.id) continue;
    if (!passesTemporalAndAdoption(item)) continue;
    commitmentMap.set(String(item.commitment_id), { ...item });
  }

  const revisions = (snapshot.plan_revisions || [])
    .filter(rev => Number(rev.character_id) === char.id && passesTemporalAndAdoption(rev))
    .map(rev => ({ ...rev }));

  // Merge direct canonical/branch rows without source_event_id (if any were seeded directly)
  const branchClause = branchId !== null ? '(branch_id IS NULL OR branch_id = ?)' : 'branch_id IS NULL';
  const branchParams = branchId !== null ? [bid, char.id, branchId] : [bid, char.id];

  const directMentalRows = db.all(
    `SELECT * FROM character_mental_states
     WHERE book_id = ? AND character_id = ? AND source_event_id IS NULL AND ${branchClause}
     ORDER BY CASE WHEN branch_id IS NULL THEN 0 ELSE 1 END, id`,
    branchParams
  );
  for (const row of directMentalRows) {
    if (!passesTemporalAndAdoption(row)) continue;
    const key = `${row.kind}:${row.item_id}`;
    if (!mentalMap.has(key)) {
      mentalMap.set(key, { ...row });
    }
  }

  const directCommitmentRows = db.all(
    `SELECT * FROM character_commitments
     WHERE book_id = ? AND character_id = ? AND source_event_id IS NULL AND ${branchClause}
     ORDER BY CASE WHEN branch_id IS NULL THEN 0 ELSE 1 END, id`,
    branchParams
  );
  for (const row of directCommitmentRows) {
    if (!passesTemporalAndAdoption(row)) continue;
    const key = String(row.commitment_id);
    if (!commitmentMap.has(key)) {
      commitmentMap.set(key, { ...row });
    }
  }

  const directRevisionRows = db.all(
    `SELECT * FROM character_plan_revisions
     WHERE book_id = ? AND character_id = ? AND source_event_id IS NULL AND ${branchClause}
     ORDER BY id`,
    branchParams
  );
  for (const row of directRevisionRows) {
    if (!passesTemporalAndAdoption(row)) continue;
    revisions.push({
      ...row,
      evidence_refs: parseJson(row.evidence_refs_json, []) || [],
      resource_snapshot: parseJson(row.resource_snapshot_json, {}) || {},
    });
  }

  // Build world-state lookup at cutoff for automatic completed/expired detection
  const charMetaById = new Map(
    db.all('SELECT id, name, archived_at FROM characters WHERE book_id = ?', [bid])
      .map(c => [Number(c.id), c])
  );
  const charLifeStatusById = new Map();
  for (const c of (snapshot.characters || [])) {
    if (c.states && c.states.life_status) {
      charLifeStatusById.set(Number(c.character_id), c.states.life_status.value);
    }
  }
  const threadById = new Map((snapshot.threads || []).map(t => [Number(t.id), t]));
  const includedEventIds = new Set(snapshot.included_event_ids || []);

  const transitions = [];

  const evaluateTargetLifecycle = (entityType, itemId, targetRef, counterpartyId, currentStatus) => {
    if (currentStatus !== 'active') return null;

    const targetCharId = counterpartyId != null
      ? Number(counterpartyId)
      : (() => {
        const parsed = parseTargetRef(targetRef);
        return parsed && parsed.kind === 'character' ? parsed.id : null;
      })();

    if (targetCharId !== null && charMetaById.has(targetCharId)) {
      const targetChar = charMetaById.get(targetCharId);
      if (targetChar.archived_at) {
        return {
          entity_type: entityType,
          id: itemId,
          from_status: currentStatus,
          to_status: 'expired',
          reason: 'target_character_archived',
        };
      }
      if (isDeadLifeStatus(charLifeStatusById.get(targetCharId))) {
        return {
          entity_type: entityType,
          id: itemId,
          from_status: currentStatus,
          to_status: 'expired',
          reason: 'target_character_dead',
        };
      }
    }

    const parsed = parseTargetRef(targetRef);
    if (parsed && parsed.kind === 'thread') {
      const th = threadById.get(parsed.id);
      if (th && th.status === 'resolved') {
        return {
          entity_type: entityType,
          id: itemId,
          from_status: currentStatus,
          to_status: entityType === 'commitment' ? 'fulfilled' : 'completed',
          reason: 'target_thread_resolved',
        };
      }
      if (th && th.status === 'abandoned') {
        return {
          entity_type: entityType,
          id: itemId,
          from_status: currentStatus,
          to_status: 'abandoned',
          reason: 'target_thread_abandoned',
        };
      }
    }
    if (parsed && parsed.kind === 'event' && includedEventIds.has(parsed.id)) {
      return {
        entity_type: entityType,
        id: itemId,
        from_status: currentStatus,
        to_status: entityType === 'commitment' ? 'fulfilled' : 'completed',
        reason: 'precondition_event_completed',
      };
    }
    return null;
  };

  const allMentalStates = [];
  const activeGoals = [];
  const activePlans = [];
  const emotions = [];
  const inactiveItems = [];

  for (const item of mentalMap.values()) {
    const tr = evaluateTargetLifecycle(item.kind, item.item_id, item.target_ref, null, item.status);
    const resolved = tr
      ? { ...item, status: tr.to_status, auto_transition_reason: tr.reason }
      : item;
    if (tr) transitions.push(tr);
    allMentalStates.push(resolved);

    if (resolved.status === 'active') {
      if (resolved.kind === 'goal') activeGoals.push(resolved);
      else if (resolved.kind === 'plan') activePlans.push(resolved);
      else if (resolved.kind === 'emotion') emotions.push(resolved);
    } else {
      inactiveItems.push({ entity_type: resolved.kind, ...resolved });
    }
  }

  const allCommitments = [];
  const activeCommitments = [];
  for (const item of commitmentMap.values()) {
    const tr = evaluateTargetLifecycle('commitment', item.commitment_id, '', item.counterparty_id, item.status);
    const resolved = tr
      ? { ...item, status: tr.to_status, auto_transition_reason: tr.reason }
      : item;
    if (tr) transitions.push(tr);
    allCommitments.push(resolved);

    if (resolved.status === 'active') {
      activeCommitments.push(resolved);
    } else {
      inactiveItems.push({ entity_type: 'commitment', ...resolved });
    }
  }

  activeGoals.sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0) || String(a.item_id).localeCompare(String(b.item_id)));
  activePlans.sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0) || String(a.item_id).localeCompare(String(b.item_id)));
  activeCommitments.sort((a, b) => String(a.commitment_id).localeCompare(String(b.commitment_id)));
  revisions.sort((a, b) => (
    (Number(b.story_time_order ?? -Infinity) - Number(a.story_time_order ?? -Infinity))
    || (Number(b.id || 0) - Number(a.id || 0))
  ));

  return {
    book_id: bid,
    character_id: char.id,
    character_name: char.name,
    branch_id: branchId,
    cutoff: {
      as_of_chapter: asOfChapterId,
      story_time_order: storyTimeOrder,
    },
    active_goals: activeGoals,
    active_plans: activePlans,
    commitments: activeCommitments,
    emotions,
    inactive_items: inactiveItems,
    transitions,
    recent_revisions: revisions,
    all_mental_states: allMentalStates,
    all_commitments: allCommitments,
  };
}

module.exports = {
  MENTAL_KINDS,
  MENTAL_STATUSES,
  COMMITMENT_STATUSES,
  PLAN_DECISIONS,
  MENTAL_OPS,
  TARGET_TYPES,
  normalizeMentalStateChange,
  applyMentalStateProjectionInTransaction,
  updateMentalStateWatermark,
  rebuildMentalStateProjectionInternal,
  mentalStateChecksum,
  replayCharacterMentalState,
};
