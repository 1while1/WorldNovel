const crypto = require('crypto');
const db = require('../db');
const { DomainError } = require('./errors');
const { queryInChunks } = require('./batchQuery');
const graphIndex = require('../evidence/graphIndex');

const TYPES = new Set(['foreshadow', 'mystery', 'promise', 'debt', 'plan']);
const STATUSES = new Set(['open', 'progressing', 'resolved', 'abandoned']);
const IMPORTANCE = new Set(['low', 'normal', 'high', 'critical']);
const MUTABLE_FIELDS = new Set([
  'snapshot',
  'type',
  'title',
  'summary',
  'status',
  'importance',
  'opened_chapter_id',
  'target_chapter_id',
  'resolved_event_id',
  'character_ids',
]);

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

function ensureBook(bookId) {
  const id = positiveId(bookId, 'book_id');
  if (!db.get('SELECT id FROM books WHERE id = ?', [id])) {
    throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404);
  }
  return id;
}

function sameBookRef(table, bookId, value, field) {
  const id = positiveId(value, field, true);
  if (id === null) return null;
  const row = db.get(`SELECT id FROM ${table} WHERE id = ? AND book_id = ?`, [id, bookId]);
  if (!row) throw new DomainError('CROSS_BOOK_REFERENCE', `${field} 不属于当前书籍`, 400, { field });
  return id;
}

function normalizeCharacterIds(bookId, values) {
  const ids = [...new Set((Array.isArray(values) ? values : []).map(value => positiveId(value, 'character_ids')))];
  for (const id of ids) {
    if (!db.get('SELECT id FROM characters WHERE id = ? AND book_id = ?', [id, bookId])) {
      throw new DomainError('CROSS_BOOK_REFERENCE', '线索关联人物不属于当前书籍', 400, {
        field: 'character_ids',
        character_id: id,
      });
    }
  }
  return ids;
}

function normalize(bookId, input, existing = null) {
  const bid = ensureBook(bookId);
  const type = input.type === undefined && existing ? existing.type : text(input.type);
  const status = input.status === undefined && existing ? existing.status : (text(input.status) || 'open');
  const importance = input.importance === undefined && existing
    ? existing.importance
    : (text(input.importance) || 'normal');
  const title = input.title === undefined && existing ? existing.title : text(input.title);
  if (!TYPES.has(type)) throw new DomainError('VALIDATION_ERROR', '线索类型无效', 400, { field: 'type' });
  if (!STATUSES.has(status)) throw new DomainError('VALIDATION_ERROR', '线索状态无效', 400, { field: 'status' });
  if (!IMPORTANCE.has(importance)) throw new DomainError('VALIDATION_ERROR', '重要度无效', 400);
  if (!title) throw new DomainError('VALIDATION_ERROR', '线索标题不能为空', 400, { field: 'title' });
  const opened = input.opened_chapter_id === undefined && existing
    ? existing.opened_chapter_id
    : sameBookRef('chapters', bid, input.opened_chapter_id, 'opened_chapter_id');
  const target = input.target_chapter_id === undefined && existing
    ? existing.target_chapter_id
    : sameBookRef('chapters', bid, input.target_chapter_id, 'target_chapter_id');
  const resolved = input.resolved_event_id === undefined && existing
    ? existing.resolved_event_id
    : sameBookRef('story_events', bid, input.resolved_event_id, 'resolved_event_id');
  const characterIds = input.character_ids === undefined && existing
    ? null
    : normalizeCharacterIds(bid, input.character_ids);
  return {
    book_id: bid,
    type,
    title,
    summary: input.summary === undefined && existing ? existing.summary : text(input.summary),
    status,
    importance,
    opened_chapter_id: opened,
    target_chapter_id: target,
    resolved_event_id: resolved,
    character_ids: characterIds,
  };
}

function getThread(bookId, threadId) {
  const bid = ensureBook(bookId);
  const id = positiveId(threadId, 'thread_id');
  const thread = db.get(
    'SELECT * FROM story_threads WHERE id = ? AND book_id = ?',
    [id, bid]
  );
  if (!thread) throw new DomainError('THREAD_NOT_FOUND', '故事线索不存在', 404);
  const characters = db.all(
    `SELECT c.id, c.name, c.role, c.intro
     FROM story_thread_characters tc JOIN characters c ON c.id = tc.character_id
     WHERE tc.thread_id = ? ORDER BY c.name, c.id`,
    [id]
  );
  return { ...thread, characters, character_ids: characters.map(item => item.id) };
}

function replaceCharacters(threadId, characterIds) {
  db.run('DELETE FROM story_thread_characters WHERE thread_id = ?', [threadId]);
  for (const characterId of characterIds) {
    db.run(
      'INSERT INTO story_thread_characters (thread_id, character_id) VALUES (?, ?)',
      [threadId, characterId]
    );
  }
}

function snapshotFromThread(thread) {
  if (!thread) return null;
  return {
    type: thread.type,
    title: thread.title,
    summary: thread.summary || '',
    status: thread.status,
    importance: thread.importance,
    opened_chapter_id: thread.opened_chapter_id == null ? null : Number(thread.opened_chapter_id),
    target_chapter_id: thread.target_chapter_id == null ? null : Number(thread.target_chapter_id),
    resolved_event_id: thread.resolved_event_id == null ? null : Number(thread.resolved_event_id),
    character_ids: Array.isArray(thread.character_ids) ? [...thread.character_ids].map(Number).sort((a, b) => a - b) : [],
  };
}

function sameJson(left, right) {
  return JSON.stringify(left === undefined ? null : left) === JSON.stringify(right === undefined ? null : right);
}

function parseJson(value) {
  try { return JSON.parse(value); } catch (_) { return null; }
}

function threadChecksum(bookId) {
  const threads = db.all(
    `SELECT id, type, title, summary, status, importance, opened_chapter_id, target_chapter_id, resolved_event_id
     FROM story_threads WHERE book_id = ? ORDER BY id`,
    [bookId]
  );
  const links = db.all(
    `SELECT tc.thread_id, tc.character_id
     FROM story_thread_characters tc
     JOIN story_threads t ON t.id = tc.thread_id
     WHERE t.book_id = ?
     ORDER BY tc.thread_id, tc.character_id`,
    [bookId]
  );
  return crypto.createHash('sha256').update(JSON.stringify({ threads, links })).digest('hex');
}

function updateThreadWatermark(bookId, lastEventId, rebuiltAt = null) {
  const checksum = threadChecksum(bookId);
  db.run(
    `INSERT INTO projection_watermarks
     (book_id, projection_name, last_event_id, rebuilt_at, checksum)
     VALUES (?, 'story_threads', ?, ?, ?)
     ON CONFLICT(book_id, projection_name) DO UPDATE SET
       last_event_id = excluded.last_event_id,
       rebuilt_at = excluded.rebuilt_at,
       checksum = excluded.checksum`,
    [bookId, lastEventId || 0, rebuiltAt, checksum]
  );
  return checksum;
}

function normalizeThreadTransitionChange(bookId, raw, options = {}) {
  const bid = ensureBook(bookId);
  const threadId = positiveId(raw.subject_ref, 'subject_ref');
  const existing = db.get('SELECT * FROM story_threads WHERE id = ? AND book_id = ?', [threadId, bid]);
  if (!existing) {
    throw new DomainError('THREAD_NOT_FOUND', '故事线索不存在或不属于当前书籍', 404, { field: 'subject_ref' });
  }
  const fullExisting = getThread(bid, threadId);
  const currentSnapshot = snapshotFromThread(fullExisting);
  const fieldKey = text(raw.field_key) || 'status';
  if (!MUTABLE_FIELDS.has(fieldKey)) {
    throw new DomainError('VALIDATION_ERROR', `线索字段「${fieldKey}」不可修改`, 400, { field: 'field_key' });
  }
  if (fieldKey === 'snapshot') {
    if (!raw.new_value || typeof raw.new_value !== 'object') {
      throw new DomainError('VALIDATION_ERROR', '线索快照必须是对象', 400, { field: 'new_value' });
    }
    const normalized = normalize(bid, raw.new_value, fullExisting);
    const nextSnapshot = {
      type: normalized.type,
      title: normalized.title,
      summary: normalized.summary,
      status: normalized.status,
      importance: normalized.importance,
      opened_chapter_id: normalized.opened_chapter_id,
      target_chapter_id: normalized.target_chapter_id,
      resolved_event_id: normalized.resolved_event_id,
      character_ids: normalized.character_ids === null
        ? currentSnapshot.character_ids
        : [...normalized.character_ids].sort((a, b) => a - b),
    };
    const hasOld = Object.hasOwn(raw, 'old_value');
    if (options.checkOld !== false && hasOld && !sameJson(raw.old_value, currentSnapshot)) {
      throw new DomainError('STALE_OLD_VALUE', '线索当前状态已经变化', 409, {
        subject_ref: String(threadId),
        field_key: 'snapshot',
        expected: raw.old_value,
        actual: currentSnapshot,
      });
    }
    return {
      change_kind: 'thread_transition',
      subject_ref: String(threadId),
      field_key: 'snapshot',
      old_value: hasOld ? raw.old_value : currentSnapshot,
      new_value: nextSnapshot,
      metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
    };
  }
  const normalized = normalize(bid, { [fieldKey]: raw.new_value }, fullExisting);
  const nextVal = fieldKey === 'character_ids'
    ? [...(normalized.character_ids || [])].sort((a, b) => a - b)
    : normalized[fieldKey];
  const currentVal = currentSnapshot[fieldKey];
  const hasOld = Object.hasOwn(raw, 'old_value');
  const oldVal = hasOld ? raw.old_value : currentVal;
  if (options.checkOld !== false && hasOld && !sameJson(oldVal, currentVal)) {
    throw new DomainError('STALE_OLD_VALUE', `线索的「${fieldKey}」已经变化`, 409, {
      subject_ref: String(threadId),
      field_key: fieldKey,
      expected: oldVal,
      actual: currentVal,
    });
  }
  return {
    change_kind: 'thread_transition',
    subject_ref: String(threadId),
    field_key: fieldKey,
    old_value: oldVal,
    new_value: nextVal,
    metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
  };
}

function applyThreadTransitionProjection(bookId, eventId, change, existingMap = null) {
  const threadId = Number(change.subject_ref);
  const existing = existingMap
    ? existingMap.get(threadId)
    : db.get('SELECT * FROM story_threads WHERE id = ? AND book_id = ?', [threadId, bookId]);
  if (!existing) return;
  const time = new Date().toISOString();
  if (change.field_key === 'snapshot' && change.new_value && typeof change.new_value === 'object') {
    const val = change.new_value;
    const resolvedEventId = val.resolved_event_id !== undefined && val.resolved_event_id !== null
      ? Number(val.resolved_event_id)
      : (val.status === 'resolved' ? eventId : null);
    const nextType = val.type || existing.type;
    const nextTitle = val.title || existing.title;
    const nextSummary = val.summary !== undefined ? String(val.summary) : existing.summary;
    const nextStatus = val.status || existing.status;
    const nextImportance = val.importance || existing.importance;
    const nextOpened = val.opened_chapter_id !== undefined ? val.opened_chapter_id : existing.opened_chapter_id;
    const nextTarget = val.target_chapter_id !== undefined ? val.target_chapter_id : existing.target_chapter_id;
    db.run(
      `UPDATE story_threads SET
       type = ?, title = ?, summary = ?, status = ?, importance = ?,
       opened_chapter_id = ?, target_chapter_id = ?, resolved_event_id = ?, updated_at = ?
       WHERE id = ? AND book_id = ?`,
      [
        nextType,
        nextTitle,
        nextSummary,
        nextStatus,
        nextImportance,
        nextOpened,
        nextTarget,
        resolvedEventId,
        time,
        threadId,
        bookId,
      ]
    );
    if (existingMap) {
      Object.assign(existing, {
        type: nextType,
        title: nextTitle,
        summary: nextSummary,
        status: nextStatus,
        importance: nextImportance,
        opened_chapter_id: nextOpened,
        target_chapter_id: nextTarget,
        resolved_event_id: resolvedEventId,
        updated_at: time,
      });
    }
    if (Array.isArray(val.character_ids)) {
      replaceCharacters(threadId, val.character_ids);
    }
    if (!existingMap) graphIndex.syncThread(bookId, threadId);
    return;
  }
  if (change.field_key === 'character_ids') {
    replaceCharacters(threadId, Array.isArray(change.new_value) ? change.new_value : []);
    db.run('UPDATE story_threads SET updated_at = ? WHERE id = ? AND book_id = ?', [time, threadId, bookId]);
    if (existingMap) existing.updated_at = time;
    else graphIndex.syncThread(bookId, threadId);
    return;
  }
  if (change.field_key === 'status') {
    const nextStatus = String(change.new_value || existing.status);
    const nextResolved = nextStatus === 'resolved'
      ? (existing.resolved_event_id || eventId)
      : (nextStatus === 'open' || nextStatus === 'progressing' ? null : existing.resolved_event_id);
    db.run(
      'UPDATE story_threads SET status = ?, resolved_event_id = ?, updated_at = ? WHERE id = ? AND book_id = ?',
      [nextStatus, nextResolved, time, threadId, bookId]
    );
    if (existingMap) {
      existing.status = nextStatus;
      existing.resolved_event_id = nextResolved;
      existing.updated_at = time;
    } else {
      graphIndex.syncThread(bookId, threadId);
    }
    return;
  }
  if (MUTABLE_FIELDS.has(change.field_key)) {
    db.run(
      `UPDATE story_threads SET ${change.field_key} = ?, updated_at = ? WHERE id = ? AND book_id = ?`,
      [change.new_value, time, threadId, bookId]
    );
    if (existingMap) {
      existing[change.field_key] = change.new_value;
      existing.updated_at = time;
    } else {
      graphIndex.syncThread(bookId, threadId);
    }
  }
}

function rebuildThreadProjectionInternal(bookId) {
  const { CHRONOLOGICAL_ORDER_SQL } = require('./storyLedger');
  const rows = db.all(
    `SELECT e.id AS event_id, ec.subject_ref, ec.field_key, ec.new_value_json
     FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     JOIN story_event_changes ec
       ON ec.event_id = e.id AND ec.change_kind = 'thread_transition'
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
     ORDER BY
       ${CHRONOLOGICAL_ORDER_SQL},
       ec.sort_order,
       ec.id`,
    [bookId]
  );
  let lastEventId = 0;
  if (rows.length > 0) {
    const existingMap = new Map(
      db.all('SELECT * FROM story_threads WHERE book_id = ?', [bookId]).map(row => [Number(row.id), row])
    );
    for (const row of rows) {
      applyThreadTransitionProjection(bookId, row.event_id, {
        subject_ref: row.subject_ref,
        field_key: row.field_key,
        new_value: parseJson(row.new_value_json),
      }, existingMap);
      lastEventId = Math.max(lastEventId, row.event_id);
    }
  }
  const rebuiltAt = new Date().toISOString();
  const checksum = updateThreadWatermark(bookId, lastEventId, rebuiltAt);
  graphIndex.invalidateBookGraph(bookId);
  return {
    projection: 'story_threads',
    last_event_id: lastEventId,
    checksum,
    rebuilt_at: rebuiltAt,
  };
}

function createThread(bookId, input = {}) {
  const value = normalize(bookId, input);
  return db.transaction(() => {
    const time = new Date().toISOString();
    const result = db.run(
      `INSERT INTO story_threads
       (book_id, type, title, summary, status, importance, opened_chapter_id,
        target_chapter_id, resolved_event_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        value.book_id,
        value.type,
        value.title,
        value.summary,
        value.status,
        value.importance,
        value.opened_chapter_id,
        value.target_chapter_id,
        value.resolved_event_id,
        time,
        time,
      ]
    );
    const threadId = result.lastInsertRowid;
    replaceCharacters(threadId, value.character_ids || []);
    const wm = db.get(
      "SELECT last_event_id, rebuilt_at FROM projection_watermarks WHERE book_id = ? AND projection_name = 'story_threads'",
      [value.book_id]
    );
    updateThreadWatermark(value.book_id, wm ? wm.last_event_id : 0, wm ? wm.rebuilt_at : null);
    graphIndex.syncThread(value.book_id, threadId);
    return getThread(value.book_id, threadId);
  });
}

function updateThread(bookId, threadId, patch = {}) {
  const existing = getThread(bookId, threadId);
  const value = normalize(existing.book_id, patch, existing);
  return db.transaction(() => {
    const oldSnap = snapshotFromThread(existing);
    const nextSnap = {
      type: value.type,
      title: value.title,
      summary: value.summary,
      status: value.status,
      importance: value.importance,
      opened_chapter_id: value.opened_chapter_id,
      target_chapter_id: value.target_chapter_id,
      resolved_event_id: value.resolved_event_id,
      character_ids: value.character_ids === null
        ? oldSnap.character_ids
        : [...value.character_ids].sort((a, b) => a - b),
    };
    const ledger = require('./storyLedger');
    ledger.commitEventInTransaction(existing.book_id, {
      title: `更新线索：${value.title}`,
      summary: value.summary,
      chapter_id: value.target_chapter_id || value.opened_chapter_id || null,
      importance: value.importance,
      origin: 'manual',
      changes: [{
        change_kind: 'thread_transition',
        subject_ref: String(existing.id),
        field_key: 'snapshot',
        old_value: oldSnap,
        new_value: nextSnap,
      }],
    }, 'author', { checkOld: false, skipWorldRules: true });
    return getThread(existing.book_id, existing.id);
  });
}

function listThreads(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const clauses = ['t.book_id = ?'];
  const params = [bid];
  if (filters.type) {
    clauses.push('t.type = ?');
    params.push(text(filters.type));
  }
  if (filters.status) {
    clauses.push('t.status = ?');
    params.push(text(filters.status));
  }
  if (filters.character_id) {
    clauses.push(`EXISTS (
      SELECT 1 FROM story_thread_characters tc
      WHERE tc.thread_id = t.id AND tc.character_id = ?
    )`);
    params.push(positiveId(filters.character_id, 'character_id'));
  }
  const rows = db.all(
    `SELECT t.* FROM story_threads t
     WHERE ${clauses.join(' AND ')}
     ORDER BY CASE t.status WHEN 'open' THEN 0 WHEN 'progressing' THEN 1 ELSE 2 END,
       CASE t.importance WHEN 'critical' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,
       t.id DESC`,
    params
  );
  if (!rows.length) return [];
  const threadIds = rows.map(row => row.id);
  const linkRows = queryInChunks(threadIds, (chunk, placeholders) => db.all(
    `SELECT tc.thread_id, c.id, c.name, c.role, c.intro
     FROM story_thread_characters tc JOIN characters c ON c.id = tc.character_id
     WHERE tc.thread_id IN (${placeholders})
     ORDER BY tc.thread_id, c.name, c.id`,
    chunk
  ));
  const charactersByThreadId = new Map();
  for (const row of linkRows) {
    let list = charactersByThreadId.get(row.thread_id);
    if (!list) {
      list = [];
      charactersByThreadId.set(row.thread_id, list);
    }
    list.push({ id: row.id, name: row.name, role: row.role, intro: row.intro });
  }
  return rows.map(row => {
    const characters = charactersByThreadId.get(row.id) || [];
    return { ...row, characters, character_ids: characters.map(item => item.id) };
  });
}

module.exports = {
  MUTABLE_FIELDS,
  createThread,
  updateThread,
  getThread,
  listThreads,
  normalizeThreadTransitionChange,
  applyThreadTransitionProjection,
  threadChecksum,
  updateThreadWatermark,
  rebuildThreadProjectionInternal,
};
