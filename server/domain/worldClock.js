const defaultDb = require('../db');
const { DomainError } = require('./errors');
const temporalState = require('./temporalState');
const storyLedger = require('./storyLedger');
const { evaluatePredicate } = require('./customGuardEvaluator');

const CLOCK_STATUSES = new Set(['running', 'paused']);
const SCHEDULED_STATUSES = new Set(['pending', 'triggered', 'rescheduled', 'cancelled', 'invalidated']);
const DEFAULT_MAX_STEPS = 500;
const DEFAULT_PREVIEW_MAX_STEPS = 200;

function isDbInstance(candidate) {
  return Boolean(
    candidate
    && typeof candidate === 'object'
    && typeof candidate.get === 'function'
    && typeof candidate.all === 'function'
    && typeof candidate.run === 'function'
  );
}

function unpackDbArgs(first, rest) {
  if (isDbInstance(first)) {
    return { db: first, args: rest };
  }
  return { db: defaultDb, args: [first, ...rest] };
}

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function parseJson(value, fallback = null) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (_) {
    return fallback;
  }
}

function positiveId(value, field, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是正整数`, 400, { field });
  }
  return id;
}

function finiteNumber(value, field, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是有限数字`, 400, { field });
  }
  return n;
}

function ensureBook(db, bookId) {
  const bid = positiveId(bookId, 'book_id');
  if (!db.get('SELECT id FROM books WHERE id = ?', [bid])) {
    throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404);
  }
  return bid;
}

function ensureBranch(db, bookId, rawBranchId) {
  const branchId = positiveId(rawBranchId, 'branch_id', true);
  if (branchId === null) return null;
  const branch = db.get('SELECT * FROM timeline_branches WHERE id = ? AND book_id = ?', [branchId, bookId]);
  if (!branch) {
    throw new DomainError('BRANCH_NOT_FOUND', '时间线分支不存在或不属于本书', 404, { field: 'branch_id' });
  }
  return branch;
}

function branchScopeKey(branchId) {
  return branchId == null ? 0 : Number(branchId);
}

function runAtomic(db, work) {
  if (typeof db.inTransaction === 'function' && db.inTransaction()) {
    if (typeof db.savepoint === 'function') {
      return db.savepoint('world_clock', work);
    }
    return work();
  }
  return db.transaction(work);
}

function defaultStoryTimeLabel(storyTime, unit = 'day') {
  if (unit === 'day') return `第${storyTime}日`;
  if (unit === 'hour') return `第${storyTime}时`;
  return `${unit}:${storyTime}`;
}

function hydrateClock(row, bookId, branchId) {
  if (!row) {
    return {
      id: null,
      book_id: bookId,
      branch_id: branchId,
      current_story_time: 0,
      calendar_unit: 'day',
      story_time_label: defaultStoryTimeLabel(0, 'day'),
      status: 'running',
      watermark_seq: 0,
      persisted: false,
      created_at: null,
      updated_at: null,
    };
  }
  return {
    ...row,
    current_story_time: Number(row.current_story_time),
    watermark_seq: Number(row.watermark_seq || 0),
    branch_id: row.branch_id == null ? null : Number(row.branch_id),
    persisted: true,
  };
}

function getPersistedClockRow(db, bookId, branchId = null) {
  return db.get(
    'SELECT * FROM world_clocks WHERE book_id = ? AND COALESCE(branch_id, 0) = ?',
    [bookId, branchScopeKey(branchId)]
  );
}

function ensureClockRow(db, bookId, branchId = null, defaults = {}) {
  const existing = getPersistedClockRow(db, bookId, branchId);
  if (existing) return existing;

  let initialTime = defaults.current_story_time;
  let initialUnit = defaults.calendar_unit || 'day';
  if (initialTime === undefined || initialTime === null) {
    if (branchId != null) {
      const branch = db.get('SELECT fork_story_time_order FROM timeline_branches WHERE id = ? AND book_id = ?', [branchId, bookId]);
      const canonClock = getPersistedClockRow(db, bookId, null);
      if (branch && branch.fork_story_time_order !== null && branch.fork_story_time_order !== undefined) {
        initialTime = Number(branch.fork_story_time_order);
      } else if (canonClock) {
        initialTime = Number(canonClock.current_story_time);
        initialUnit = canonClock.calendar_unit || initialUnit;
      } else {
        initialTime = 0;
      }
    } else {
      initialTime = 0;
    }
  }
  const ts = new Date().toISOString();
  const label = text(defaults.story_time_label) || defaultStoryTimeLabel(initialTime, initialUnit);
  const status = CLOCK_STATUSES.has(defaults.status) ? defaults.status : 'running';
  db.run(
    `INSERT INTO world_clocks
     (book_id, branch_id, current_story_time, calendar_unit, story_time_label, status, watermark_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    [bookId, branchId, Number(initialTime), initialUnit, label, status, ts, ts]
  );
  return getPersistedClockRow(db, bookId, branchId);
}

function getWorldClock(first, ...rest) {
  const { db, args } = unpackDbArgs(first, rest);
  const [bookId, rawBranchId = null] = args;
  const bid = ensureBook(db, bookId);
  const branch = ensureBranch(db, bid, rawBranchId);
  const branchId = branch ? Number(branch.id) : null;
  const row = getPersistedClockRow(db, bid, branchId);
  if (row) return hydrateClock(row, bid, branchId);
  if (branchId !== null) {
    const canon = getPersistedClockRow(db, bid, null);
    const baseTime = branch.fork_story_time_order !== null && branch.fork_story_time_order !== undefined
      ? Number(branch.fork_story_time_order)
      : (canon ? Number(canon.current_story_time) : 0);
    const unit = canon ? canon.calendar_unit : 'day';
    return {
      ...hydrateClock(null, bid, branchId),
      current_story_time: baseTime,
      calendar_unit: unit,
      story_time_label: defaultStoryTimeLabel(baseTime, unit),
    };
  }
  return hydrateClock(null, bid, null);
}

function setWorldClock(first, ...rest) {
  const { db, args } = unpackDbArgs(first, rest);
  const [bookId, input = {}] = args;
  const bid = ensureBook(db, bookId);
  const rawBranchId = input.branchId !== undefined ? input.branchId : input.branch_id;
  const branch = ensureBranch(db, bid, rawBranchId);
  const branchId = branch ? Number(branch.id) : null;

  const currentStoryTime = finiteNumber(
    input.current_story_time !== undefined ? input.current_story_time : input.currentStoryTime,
    'current_story_time',
    true
  );
  const calendarUnit = text(input.calendar_unit !== undefined ? input.calendar_unit : input.calendarUnit);
  const storyTimeLabel = input.story_time_label !== undefined
    ? text(input.story_time_label)
    : (input.storyTimeLabel !== undefined ? text(input.storyTimeLabel) : undefined);
  const status = input.status !== undefined ? text(input.status) : undefined;
  if (status !== undefined && !CLOCK_STATUSES.has(status)) {
    throw new DomainError('VALIDATION_ERROR', 'status 必须是 running 或 paused', 400, { field: 'status' });
  }

  return runAtomic(db, () => {
    const existing = ensureClockRow(db, bid, branchId, {
      current_story_time: currentStoryTime !== null ? currentStoryTime : undefined,
      calendar_unit: calendarUnit || 'day',
      story_time_label: storyTimeLabel,
      status: status || 'running',
    });
    const nextTime = currentStoryTime !== null ? currentStoryTime : Number(existing.current_story_time);
    const nextUnit = calendarUnit || existing.calendar_unit || 'day';
    const nextLabel = storyTimeLabel !== undefined
      ? storyTimeLabel
      : (currentStoryTime !== null ? defaultStoryTimeLabel(nextTime, nextUnit) : existing.story_time_label);
    const nextStatus = status !== undefined ? status : existing.status;
    const ts = new Date().toISOString();
    db.run(
      `UPDATE world_clocks
       SET current_story_time = ?, calendar_unit = ?, story_time_label = ?, status = ?, updated_at = ?
       WHERE id = ?`,
      [nextTime, nextUnit, nextLabel, nextStatus, ts, existing.id]
    );
    return hydrateClock(getPersistedClockRow(db, bid, branchId), bid, branchId);
  });
}

function pauseWorldClock(first, ...rest) {
  const { db, args } = unpackDbArgs(first, rest);
  const [bookId, rawBranchId = null] = args;
  const bid = ensureBook(db, bookId);
  const branch = ensureBranch(db, bid, rawBranchId);
  const branchId = branch ? Number(branch.id) : null;
  return runAtomic(db, () => {
    const row = ensureClockRow(db, bid, branchId);
    db.run(
      "UPDATE world_clocks SET status = 'paused', updated_at = ? WHERE id = ?",
      [new Date().toISOString(), row.id]
    );
    return hydrateClock(getPersistedClockRow(db, bid, branchId), bid, branchId);
  });
}

function resumeWorldClock(first, ...rest) {
  const { db, args } = unpackDbArgs(first, rest);
  const [bookId, rawBranchId = null] = args;
  const bid = ensureBook(db, bookId);
  const branch = ensureBranch(db, bid, rawBranchId);
  const branchId = branch ? Number(branch.id) : null;
  return runAtomic(db, () => {
    const row = ensureClockRow(db, bid, branchId);
    db.run(
      "UPDATE world_clocks SET status = 'running', updated_at = ? WHERE id = ?",
      [new Date().toISOString(), row.id]
    );
    return hydrateClock(getPersistedClockRow(db, bid, branchId), bid, branchId);
  });
}

// ---- Scheduled Events ----

function hydrateScheduledEvent(row) {
  if (!row) return null;
  const preconditions = parseJson(row.preconditions_json, []);
  const payload = parseJson(row.payload_json, {});
  return {
    ...row,
    branch_id: row.branch_id == null ? null : Number(row.branch_id),
    parent_scheduled_event_id: row.parent_scheduled_event_id == null ? null : Number(row.parent_scheduled_event_id),
    due_story_time: Number(row.due_story_time),
    priority: Number(row.priority),
    sequence_no: Number(row.sequence_no),
    rescheduled_to_time: row.rescheduled_to_time == null ? null : Number(row.rescheduled_to_time),
    preconditions: Array.isArray(preconditions) ? preconditions : (preconditions ? [preconditions] : []),
    payload: payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {},
  };
}

function compareScheduledEvents(a, b) {
  const dt = Number(a.due_story_time) - Number(b.due_story_time);
  if (dt !== 0) return dt;
  const dp = Number(a.priority) - Number(b.priority);
  if (dp !== 0) return dp;
  const ds = Number(a.sequence_no) - Number(b.sequence_no);
  if (ds !== 0) return ds;
  return Number(a.id) - Number(b.id);
}

function nextSequenceNo(db, bookId, branchId) {
  const row = branchId === null
    ? db.get('SELECT COALESCE(MAX(sequence_no), 0) AS max_seq FROM scheduled_events WHERE book_id = ? AND branch_id IS NULL', [bookId])
    : db.get('SELECT COALESCE(MAX(sequence_no), 0) AS max_seq FROM scheduled_events WHERE book_id = ? AND (branch_id IS NULL OR branch_id = ?)', [bookId, branchId]);
  return Number(row ? row.max_seq : 0) + 1;
}

function scheduleEvent(first, ...rest) {
  const { db, args } = unpackDbArgs(first, rest);
  const [bookId, input = {}] = args;
  const bid = ensureBook(db, bookId);
  const rawBranchId = input.branchId !== undefined ? input.branchId : input.branch_id;
  const branch = ensureBranch(db, bid, rawBranchId);
  const branchId = branch ? Number(branch.id) : null;

  const title = text(input.title);
  if (!title) {
    throw new DomainError('VALIDATION_ERROR', '定时事件标题不能为空', 400, { field: 'title' });
  }
  const dueStoryTime = finiteNumber(
    input.due_story_time !== undefined ? input.due_story_time : input.dueStoryTime,
    'due_story_time'
  );
  const eventType = text(input.event_type || input.eventType) || 'world_event';
  const priority = input.priority !== undefined && input.priority !== null
    ? Math.trunc(finiteNumber(input.priority, 'priority'))
    : 100;
  const sequenceNo = input.sequence_no !== undefined && input.sequence_no !== null
    ? Math.trunc(finiteNumber(input.sequence_no, 'sequence_no'))
    : (input.sequenceNo !== undefined && input.sequenceNo !== null
      ? Math.trunc(finiteNumber(input.sequenceNo, 'sequence_no'))
      : nextSequenceNo(db, bid, branchId));

  const rawPreconditions = input.preconditions !== undefined
    ? input.preconditions
    : parseJson(input.preconditions_json, []);
  const preconditions = Array.isArray(rawPreconditions)
    ? rawPreconditions
    : (rawPreconditions && typeof rawPreconditions === 'object' ? [rawPreconditions] : []);
  const rawPayload = input.payload !== undefined ? input.payload : parseJson(input.payload_json, {});
  const payload = rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload) ? rawPayload : {};

  const parentId = positiveId(
    input.parent_scheduled_event_id !== undefined ? input.parent_scheduled_event_id : input.parentScheduledEventId,
    'parent_scheduled_event_id',
    true
  );
  if (parentId !== null) {
    const parent = db.get('SELECT id FROM scheduled_events WHERE id = ? AND book_id = ?', [parentId, bid]);
    if (!parent) {
      throw new DomainError('SCHEDULED_EVENT_NOT_FOUND', '父定时事件不存在', 404, { field: 'parent_scheduled_event_id' });
    }
  }

  const ts = new Date().toISOString();
  const res = db.run(
    `INSERT INTO scheduled_events
     (book_id, branch_id, parent_scheduled_event_id, title, event_type, due_story_time,
      priority, sequence_no, status, preconditions_json, payload_json, invalidation_reason,
      rescheduled_to_time, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, '', NULL, ?, ?)`,
    [
      bid,
      branchId,
      parentId,
      title,
      eventType,
      dueStoryTime,
      priority,
      sequenceNo,
      JSON.stringify(preconditions),
      JSON.stringify(payload),
      ts,
      ts,
    ]
  );
  return hydrateScheduledEvent(db.get('SELECT * FROM scheduled_events WHERE id = ?', [res.lastInsertRowid]));
}

function loadEffectiveScheduledEvents(db, bookId, branchId = null) {
  if (branchId === null) {
    return db.all(
      `SELECT * FROM scheduled_events
       WHERE book_id = ? AND branch_id IS NULL
       ORDER BY due_story_time ASC, priority ASC, sequence_no ASC, id ASC`,
      [bookId]
    ).map(hydrateScheduledEvent);
  }
  const canonRows = db.all(
    'SELECT * FROM scheduled_events WHERE book_id = ? AND branch_id IS NULL',
    [bookId]
  ).map(hydrateScheduledEvent);
  const branchRows = db.all(
    'SELECT * FROM scheduled_events WHERE book_id = ? AND branch_id = ?',
    [bookId, branchId]
  ).map(hydrateScheduledEvent);

  const overriddenCanonIds = new Set();
  for (const row of branchRows) {
    if (row.parent_scheduled_event_id !== null) {
      overriddenCanonIds.add(Number(row.parent_scheduled_event_id));
    }
  }
  const effective = [];
  for (const row of canonRows) {
    if (!overriddenCanonIds.has(Number(row.id))) {
      effective.push(row);
    }
  }
  for (const row of branchRows) {
    effective.push(row);
  }
  effective.sort(compareScheduledEvents);
  return effective;
}

function listScheduledEvents(first, ...rest) {
  const { db, args } = unpackDbArgs(first, rest);
  const [bookId, filters = {}] = args;
  const bid = ensureBook(db, bookId);
  const rawBranchId = filters.branchId !== undefined ? filters.branchId : filters.branch_id;
  const branch = ensureBranch(db, bid, rawBranchId);
  const branchId = branch ? Number(branch.id) : null;

  let items = loadEffectiveScheduledEvents(db, bid, branchId);
  if (filters.status) {
    const allowed = new Set(String(filters.status).split(',').map(text).filter(s => SCHEDULED_STATUSES.has(s)));
    if (allowed.size > 0) {
      items = items.filter(item => allowed.has(item.status));
    }
  }
  if (filters.due_before !== undefined && filters.due_before !== '') {
    const cutoff = finiteNumber(filters.due_before, 'due_before');
    items = items.filter(item => item.due_story_time <= cutoff);
  }
  if (filters.due_after !== undefined && filters.due_after !== '') {
    const floor = finiteNumber(filters.due_after, 'due_after');
    items = items.filter(item => item.due_story_time >= floor);
  }
  return items;
}

function upsertBranchScheduledOverride(db, bookId, branchId, baseEvent, patch) {
  const rootParentId = baseEvent.branch_id === null
    ? Number(baseEvent.id)
    : (baseEvent.parent_scheduled_event_id !== null ? Number(baseEvent.parent_scheduled_event_id) : null);

  let targetRow = null;
  if (baseEvent.branch_id !== null && Number(baseEvent.branch_id) === Number(branchId)) {
    targetRow = baseEvent;
  } else if (rootParentId !== null) {
    targetRow = db.get(
      'SELECT * FROM scheduled_events WHERE book_id = ? AND branch_id = ? AND parent_scheduled_event_id = ?',
      [bookId, branchId, rootParentId]
    );
  }
  const ts = new Date().toISOString();
  if (targetRow) {
    const nextDue = patch.due_story_time !== undefined ? patch.due_story_time : Number(targetRow.due_story_time);
    const nextStatus = patch.status !== undefined ? patch.status : targetRow.status;
    const nextReason = patch.invalidation_reason !== undefined ? patch.invalidation_reason : targetRow.invalidation_reason;
    const nextRescheduledTo = patch.rescheduled_to_time !== undefined ? patch.rescheduled_to_time : targetRow.rescheduled_to_time;
    db.run(
      `UPDATE scheduled_events
       SET due_story_time = ?, status = ?, invalidation_reason = ?, rescheduled_to_time = ?, updated_at = ?
       WHERE id = ?`,
      [nextDue, nextStatus, nextReason, nextRescheduledTo, ts, targetRow.id]
    );
    return hydrateScheduledEvent(db.get('SELECT * FROM scheduled_events WHERE id = ?', [targetRow.id]));
  }
  const res = db.run(
    `INSERT INTO scheduled_events
     (book_id, branch_id, parent_scheduled_event_id, title, event_type, due_story_time,
      priority, sequence_no, status, preconditions_json, payload_json, invalidation_reason,
      rescheduled_to_time, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      bookId,
      branchId,
      rootParentId,
      baseEvent.title,
      baseEvent.event_type,
      patch.due_story_time !== undefined ? patch.due_story_time : Number(baseEvent.due_story_time),
      Number(baseEvent.priority),
      Number(baseEvent.sequence_no),
      patch.status !== undefined ? patch.status : baseEvent.status,
      typeof baseEvent.preconditions_json === 'string' ? baseEvent.preconditions_json : JSON.stringify(baseEvent.preconditions || []),
      typeof baseEvent.payload_json === 'string' ? baseEvent.payload_json : JSON.stringify(baseEvent.payload || {}),
      patch.invalidation_reason !== undefined ? patch.invalidation_reason : '',
      patch.rescheduled_to_time !== undefined ? patch.rescheduled_to_time : null,
      ts,
      ts,
    ]
  );
  return hydrateScheduledEvent(db.get('SELECT * FROM scheduled_events WHERE id = ?', [res.lastInsertRowid]));
}

function getScheduledEventForMutation(db, bookId, eventId, branchId) {
  const eid = positiveId(eventId, 'event_id');
  const row = db.get('SELECT * FROM scheduled_events WHERE id = ? AND book_id = ?', [eid, bookId]);
  if (!row) {
    throw new DomainError('SCHEDULED_EVENT_NOT_FOUND', '定时事件不存在或不属于当前书籍', 404);
  }
  if (branchId === null && row.branch_id !== null) {
    throw new DomainError('BRANCH_ISOLATION_VIOLATION', '不能在正典作用域修改分支专属定时事件', 403);
  }
  if (branchId !== null && row.branch_id !== null && Number(row.branch_id) !== Number(branchId)) {
    throw new DomainError('BRANCH_ISOLATION_VIOLATION', '不能跨分支修改其他分支的定时事件', 403);
  }
  return hydrateScheduledEvent(row);
}

function cancelScheduledEvent(first, ...rest) {
  const { db, args } = unpackDbArgs(first, rest);
  const [bookId, eventId, options = {}] = args;
  const bid = ensureBook(db, bookId);
  const rawBranchId = options.branchId !== undefined ? options.branchId : options.branch_id;
  const branch = ensureBranch(db, bid, rawBranchId);
  const branchId = branch ? Number(branch.id) : null;
  const reason = text(options.reason) || '作者取消';

  return runAtomic(db, () => {
    const ev = getScheduledEventForMutation(db, bid, eventId, branchId);
    if (branchId !== null) {
      return upsertBranchScheduledOverride(db, bid, branchId, ev, {
        status: 'cancelled',
        invalidation_reason: reason,
      });
    }
    db.run(
      "UPDATE scheduled_events SET status = 'cancelled', invalidation_reason = ?, updated_at = ? WHERE id = ?",
      [reason, new Date().toISOString(), ev.id]
    );
    return hydrateScheduledEvent(db.get('SELECT * FROM scheduled_events WHERE id = ?', [ev.id]));
  });
}

function rescheduleEvent(first, ...rest) {
  const { db, args } = unpackDbArgs(first, rest);
  const [bookId, eventId, options = {}] = args;
  const bid = ensureBook(db, bookId);
  const rawBranchId = options.branchId !== undefined ? options.branchId : options.branch_id;
  const branch = ensureBranch(db, bid, rawBranchId);
  const branchId = branch ? Number(branch.id) : null;
  const newDueTime = finiteNumber(
    options.due_story_time !== undefined
      ? options.due_story_time
      : (options.dueStoryTime !== undefined
        ? options.dueStoryTime
        : (options.rescheduled_to_time !== undefined ? options.rescheduled_to_time : options.target_story_time)),
    'due_story_time'
  );
  const reason = text(options.reason);

  return runAtomic(db, () => {
    const ev = getScheduledEventForMutation(db, bid, eventId, branchId);
    if (branchId !== null) {
      return upsertBranchScheduledOverride(db, bid, branchId, ev, {
        due_story_time: newDueTime,
        rescheduled_to_time: newDueTime,
        status: 'rescheduled',
        invalidation_reason: reason,
      });
    }
    db.run(
      `UPDATE scheduled_events
       SET due_story_time = ?, rescheduled_to_time = ?, status = 'rescheduled', invalidation_reason = ?, updated_at = ?
       WHERE id = ?`,
      [newDueTime, newDueTime, reason, new Date().toISOString(), ev.id]
    );
    return hydrateScheduledEvent(db.get('SELECT * FROM scheduled_events WHERE id = ?', [ev.id]));
  });
}

// ---- Precondition Evaluation & StateView ----

function buildStateViewFromAsOf(db, bookId, branchId, asOfStoryTime) {
  const asOf = temporalState.getAsOfState(bookId, {
    branch_id: branchId,
    as_of_story_time: asOfStoryTime,
    mode: 'story_time',
  });
  const entityStates = new Map();
  for (const ent of (asOf.world_entities || [])) {
    const m = new Map();
    for (const [k, entry] of Object.entries(ent.states || {})) {
      m.set(k, entry.value);
    }
    entityStates.set(Number(ent.entity_id), m);
  }
  const characterStates = new Map();
  for (const ch of (asOf.characters || [])) {
    const m = new Map();
    for (const [k, entry] of Object.entries(ch.states || {})) {
      m.set(k, entry.value);
    }
    characterStates.set(Number(ch.character_id), m);
  }
  const worldRules = require('./worldRules');
  const links = worldRules.loadActiveBookLinks(bookId, branchId);
  return {
    entityStates,
    characterStates,
    links: links.map(l => ({ ...l, metadata: { ...(l.metadata || {}) } })),
  };
}

function applyChangesToStateView(stateView, changes) {
  if (!Array.isArray(changes)) return;
  for (const ch of changes) {
    if (!ch || typeof ch !== 'object') continue;
    if (ch.change_kind === 'world_entity_state') {
      const eid = Number(ch.subject_ref);
      if (!Number.isInteger(eid) || eid <= 0) continue;
      if (!stateView.entityStates.has(eid)) stateView.entityStates.set(eid, new Map());
      if (ch.new_value === null) stateView.entityStates.get(eid).delete(ch.field_key);
      else stateView.entityStates.get(eid).set(ch.field_key, ch.new_value);
    } else if (ch.change_kind === 'character_state') {
      const cid = Number(ch.subject_ref);
      if (!Number.isInteger(cid) || cid <= 0) continue;
      if (!stateView.characterStates.has(cid)) stateView.characterStates.set(cid, new Map());
      if (ch.new_value === null) stateView.characterStates.get(cid).delete(ch.field_key);
      else stateView.characterStates.get(cid).set(ch.field_key, ch.new_value);
    }
  }
}

function compareScalar(actual, op, expected, values) {
  switch (op) {
    case 'eq':
      return actual === expected;
    case 'neq':
      return actual !== expected;
    case 'in': {
      const list = Array.isArray(values) ? values : (Array.isArray(expected) ? expected : []);
      return list.includes(actual);
    }
    case 'not_in': {
      const list = Array.isArray(values) ? values : (Array.isArray(expected) ? expected : []);
      return !list.includes(actual);
    }
    case 'gt':
      return Number.isFinite(Number(actual)) && Number.isFinite(Number(expected)) && Number(actual) > Number(expected);
    case 'gte':
      return Number.isFinite(Number(actual)) && Number.isFinite(Number(expected)) && Number(actual) >= Number(expected);
    case 'lt':
      return Number.isFinite(Number(actual)) && Number.isFinite(Number(expected)) && Number(actual) < Number(expected);
    case 'lte':
      return Number.isFinite(Number(actual)) && Number.isFinite(Number(expected)) && Number(actual) <= Number(expected);
    case 'exists':
      return actual !== undefined && actual !== null && actual !== '';
    default:
      return actual === expected;
  }
}

function evaluateSinglePrecondition(cond, stateView) {
  if (!cond || typeof cond !== 'object') return { ok: true };
  const kind = text(cond.kind || cond.type);
  if (kind === 'world_entity_state' || kind === 'entity_state') {
    const eid = Number(cond.entity_id ?? cond.subject_ref);
    const fieldKey = text(cond.field_key);
    const actual = stateView.entityStates.has(eid) ? stateView.entityStates.get(eid).get(fieldKey) : undefined;
    const op = text(cond.op) || 'eq';
    const ok = compareScalar(actual, op, cond.value, cond.values);
    return {
      ok,
      reason: ok ? '' : (text(cond.reason) || `实体 #${eid} 字段「${fieldKey}」当前值为 ${JSON.stringify(actual ?? null)}，不满足前置条件 (${op} ${JSON.stringify(cond.values ?? cond.value ?? null)})`),
      cond,
    };
  }
  if (kind === 'character_state') {
    const cid = Number(cond.character_id ?? cond.subject_ref);
    const fieldKey = text(cond.field_key);
    const actual = stateView.characterStates.has(cid) ? stateView.characterStates.get(cid).get(fieldKey) : undefined;
    const op = text(cond.op) || 'eq';
    const ok = compareScalar(actual, op, cond.value, cond.values);
    return {
      ok,
      reason: ok ? '' : (text(cond.reason) || `人物 #${cid} 字段「${fieldKey}」当前值为 ${JSON.stringify(actual ?? null)}，不满足前置条件`),
      cond,
    };
  }
  if (kind === 'entity_link') {
    const srcId = Number(cond.source_entity_id);
    const tgtId = Number(cond.target_entity_id);
    const linkType = text(cond.link_type);
    const requirePassable = cond.require_passable !== false;
    const matched = (stateView.links || []).some(l => {
      if (linkType && l.link_type !== linkType) return false;
      const forward = Number(l.source_entity_id) === srcId && Number(l.target_entity_id) === tgtId;
      const reverse = Boolean(l.symmetric) && Number(l.source_entity_id) === tgtId && Number(l.target_entity_id) === srcId;
      if (!forward && !reverse) return false;
      if (requirePassable && l.metadata && l.metadata.passable === false) return false;
      return true;
    });
    return {
      ok: matched,
      reason: matched ? '' : (text(cond.reason) || `实体 #${srcId} 到 #${tgtId} 的通路不可通行或不存在`),
      cond,
    };
  }
  if (cond.op) {
    const flatEntities = {};
    for (const [eid, map] of stateView.entityStates) {
      flatEntities[String(eid)] = Object.fromEntries(map);
    }
    const flatChars = {};
    for (const [cid, map] of stateView.characterStates) {
      flatChars[String(cid)] = Object.fromEntries(map);
    }
    const ok = evaluatePredicate(cond, {
      state: { entities: flatEntities, characters: flatChars },
      links: stateView.links || [],
    });
    return {
      ok,
      reason: ok ? '' : (text(cond.reason) || '定时事件前置条件未满足'),
      cond,
    };
  }
  return { ok: true };
}

function evaluatePreconditions(preconditions, stateView) {
  if (!Array.isArray(preconditions) || preconditions.length === 0) {
    return { ok: true, failed: null, reason: '' };
  }
  for (const cond of preconditions) {
    const res = evaluateSinglePrecondition(cond, stateView);
    if (!res.ok) {
      return { ok: false, failed: res.cond, reason: res.reason };
    }
  }
  return { ok: true, failed: null, reason: '' };
}

function resolveFailAction(ev, failedCond) {
  const policy = ev.payload && typeof ev.payload.on_precondition_fail === 'object'
    ? ev.payload.on_precondition_fail
    : {};
  const action = text(failedCond?.on_fail || policy.action) || 'invalidate';
  if (action === 'reschedule') {
    const explicitTarget = failedCond?.reschedule_to ?? policy.reschedule_to;
    const delay = failedCond?.reschedule_delay ?? policy.delay ?? 1;
    const nextDue = explicitTarget !== undefined && explicitTarget !== null
      ? Number(explicitTarget)
      : Number(ev.due_story_time) + Number(delay);
    return { action: 'reschedule', nextDue };
  }
  return { action: 'invalidate', nextDue: null };
}

function hasScheduledEventRun(db, bookId, branchId, scheduledEventId, dueStoryTime) {
  return Boolean(
    db.get(
      `SELECT id FROM scheduled_event_runs
       WHERE book_id = ? AND COALESCE(branch_id, 0) = ? AND scheduled_event_id = ? AND due_story_time = ?`,
      [bookId, branchScopeKey(branchId), scheduledEventId, dueStoryTime]
    )
  );
}

function canonicalRunKeyId(ev) {
  return ev.parent_scheduled_event_id !== null ? Number(ev.parent_scheduled_event_id) : Number(ev.id);
}

// ---- Single Chronological Stepping Engine ----

function advanceClockTo(first, ...rest) {
  const { db, args } = unpackDbArgs(first, rest);
  const [bookId, options = {}] = args;
  const bid = ensureBook(db, bookId);
  const rawBranchId = options.branchId !== undefined ? options.branchId : options.branch_id;
  const branch = ensureBranch(db, bid, rawBranchId);
  const branchId = branch ? Number(branch.id) : null;
  const maxSteps = Math.max(1, Math.min(5000, Number(options.maxSteps ?? options.max_steps) || DEFAULT_MAX_STEPS));
  const actor = text(options.actor) || 'world_clock';

  const clockRow = ensureClockRow(db, bid, branchId);
  if (clockRow.status === 'paused' && options.forceWhenPaused !== true) {
    throw new DomainError('WORLD_CLOCK_PAUSED', '世界时钟已暂停，请先恢复后再推进', 409, {
      book_id: bid,
      branch_id: branchId,
      current_story_time: Number(clockRow.current_story_time),
    });
  }

  const startStoryTime = Number(clockRow.current_story_time);
  const rawTarget = options.targetStoryTime !== undefined ? options.targetStoryTime : options.target_story_time;
  const rawDelta = options.days !== undefined ? options.days : options.delta;
  let targetTime = null;
  if (rawTarget !== undefined && rawTarget !== null && rawTarget !== '') {
    targetTime = finiteNumber(rawTarget, 'target_story_time');
  } else if (rawDelta !== undefined && rawDelta !== null && rawDelta !== '') {
    targetTime = startStoryTime + finiteNumber(rawDelta, 'days');
  } else {
    throw new DomainError('VALIDATION_ERROR', '必须指定 target_story_time 或 days', 400);
  }
  if (targetTime < startStoryTime) {
    throw new DomainError('VALIDATION_ERROR', '目标故事时间不能早于当前世界时钟', 400, {
      current_story_time: startStoryTime,
      target_story_time: targetTime,
    });
  }

  const triggered = [];
  const rescheduled = [];
  const invalidated = [];
  const skippedAlreadyRun = [];
  let stepsExecuted = 0;

  while (stepsExecuted < maxSteps) {
    const effective = loadEffectiveScheduledEvents(db, bid, branchId);
    const nextEvent = effective.find(ev => (
      (ev.status === 'pending' || ev.status === 'rescheduled')
      && ev.due_story_time <= targetTime
    ));
    if (!nextEvent) break;

    const runEventKeyId = Number(nextEvent.id);
    if (hasScheduledEventRun(db, bid, branchId, runEventKeyId, nextEvent.due_story_time)
      || (nextEvent.parent_scheduled_event_id !== null
        && hasScheduledEventRun(db, bid, branchId, Number(nextEvent.parent_scheduled_event_id), nextEvent.due_story_time))) {
      skippedAlreadyRun.push({
        scheduled_event_id: nextEvent.id,
        title: nextEvent.title,
        due_story_time: nextEvent.due_story_time,
      });
      // Ensure event status does not stay pending forever if recovered after partial write
      runAtomic(db, () => {
        if (branchId !== null) {
          upsertBranchScheduledOverride(db, bid, branchId, nextEvent, { status: 'triggered' });
        } else {
          db.run("UPDATE scheduled_events SET status = 'triggered', updated_at = ? WHERE id = ?", [new Date().toISOString(), nextEvent.id]);
        }
      });
      stepsExecuted += 1;
      continue;
    }

    stepsExecuted += 1;
    runAtomic(db, () => {
      const liveClock = getPersistedClockRow(db, bid, branchId);
      const tickTime = Math.max(Number(liveClock.current_story_time), Number(nextEvent.due_story_time));
      const stateView = buildStateViewFromAsOf(db, bid, branchId, tickTime);
      const preCheck = evaluatePreconditions(nextEvent.preconditions, stateView);
      const ts = new Date().toISOString();

      if (preCheck.ok) {
        const payload = nextEvent.payload || {};
        const commitResult = storyLedger.commitEventInTransaction(
          bid,
          {
            title: payload.title || nextEvent.title,
            summary: payload.summary || '',
            chapter_id: payload.chapter_id ?? null,
            scene_id: payload.scene_id ?? null,
            story_time_order: nextEvent.due_story_time,
            story_time_label: payload.story_time_label || defaultStoryTimeLabel(nextEvent.due_story_time, liveClock.calendar_unit),
            branch_id: branchId,
            importance: payload.importance || 'normal',
            origin: payload.origin || 'manual',
            event_agency: payload.event_agency || 'system_consequence',
            preconditions: nextEvent.preconditions,
            actor_intentions: payload.actor_intentions ?? null,
            changes: Array.isArray(payload.changes) ? payload.changes : [],
            causal_edges: Array.isArray(payload.causal_edges) ? payload.causal_edges : [],
            witnesses: Array.isArray(payload.witnesses) ? payload.witnesses : [],
            event_kind: (!Array.isArray(payload.changes) || payload.changes.length === 0) ? 'plot_event' : undefined,
          },
          actor,
          {
            branchId,
            checkOld: false,
            skipWorldRules: payload.skip_world_rules === true,
            triggerPropagation: payload.trigger_propagation === true,
          }
        );

        let updatedEvent;
        if (branchId !== null) {
          updatedEvent = upsertBranchScheduledOverride(db, bid, branchId, nextEvent, {
            status: 'triggered',
            invalidation_reason: '',
          });
        } else {
          db.run(
            "UPDATE scheduled_events SET status = 'triggered', invalidation_reason = '', updated_at = ? WHERE id = ?",
            [ts, nextEvent.id]
          );
          updatedEvent = hydrateScheduledEvent(db.get('SELECT * FROM scheduled_events WHERE id = ?', [nextEvent.id]));
        }

        db.run(
          `INSERT INTO scheduled_event_runs
           (book_id, branch_id, scheduled_event_id, due_story_time, outcome, resulting_event_id, reason, executed_at)
           VALUES (?, ?, ?, ?, 'triggered', ?, '', ?)`,
          [bid, branchId, updatedEvent.id, nextEvent.due_story_time, commitResult.event.id, ts]
        );
        db.run(
          `UPDATE world_clocks
           SET current_story_time = ?, story_time_label = ?, watermark_seq = watermark_seq + 1, updated_at = ?
           WHERE id = ?`,
          [tickTime, defaultStoryTimeLabel(tickTime, liveClock.calendar_unit), ts, liveClock.id]
        );
        triggered.push({
          scheduled_event_id: updatedEvent.id,
          parent_scheduled_event_id: updatedEvent.parent_scheduled_event_id,
          title: updatedEvent.title,
          due_story_time: nextEvent.due_story_time,
          resulting_event_id: commitResult.event.id,
        });
      } else {
        const failPolicy = resolveFailAction(nextEvent, preCheck.failed);
        if (failPolicy.action === 'reschedule' && failPolicy.nextDue > nextEvent.due_story_time) {
          let updatedEvent;
          if (branchId !== null) {
            updatedEvent = upsertBranchScheduledOverride(db, bid, branchId, nextEvent, {
              due_story_time: failPolicy.nextDue,
              rescheduled_to_time: failPolicy.nextDue,
              status: 'rescheduled',
              invalidation_reason: preCheck.reason,
            });
          } else {
            db.run(
              `UPDATE scheduled_events
               SET due_story_time = ?, rescheduled_to_time = ?, status = 'rescheduled', invalidation_reason = ?, updated_at = ?
               WHERE id = ?`,
              [failPolicy.nextDue, failPolicy.nextDue, preCheck.reason, ts, nextEvent.id]
            );
            updatedEvent = hydrateScheduledEvent(db.get('SELECT * FROM scheduled_events WHERE id = ?', [nextEvent.id]));
          }
          db.run(
            `INSERT INTO scheduled_event_runs
             (book_id, branch_id, scheduled_event_id, due_story_time, outcome, resulting_event_id, reason, executed_at)
             VALUES (?, ?, ?, ?, 'rescheduled', NULL, ?, ?)`,
            [bid, branchId, updatedEvent.id, nextEvent.due_story_time, preCheck.reason, ts]
          );
          db.run(
            `UPDATE world_clocks
             SET current_story_time = ?, story_time_label = ?, watermark_seq = watermark_seq + 1, updated_at = ?
             WHERE id = ?`,
            [tickTime, defaultStoryTimeLabel(tickTime, liveClock.calendar_unit), ts, liveClock.id]
          );
          rescheduled.push({
            scheduled_event_id: updatedEvent.id,
            parent_scheduled_event_id: updatedEvent.parent_scheduled_event_id,
            title: updatedEvent.title,
            from_story_time: nextEvent.due_story_time,
            rescheduled_to_time: failPolicy.nextDue,
            reason: preCheck.reason,
          });
        } else {
          let updatedEvent;
          if (branchId !== null) {
            updatedEvent = upsertBranchScheduledOverride(db, bid, branchId, nextEvent, {
              status: 'invalidated',
              invalidation_reason: preCheck.reason,
            });
          } else {
            db.run(
              `UPDATE scheduled_events
               SET status = 'invalidated', invalidation_reason = ?, updated_at = ?
               WHERE id = ?`,
              [preCheck.reason, ts, nextEvent.id]
            );
            updatedEvent = hydrateScheduledEvent(db.get('SELECT * FROM scheduled_events WHERE id = ?', [nextEvent.id]));
          }
          db.run(
            `INSERT INTO scheduled_event_runs
             (book_id, branch_id, scheduled_event_id, due_story_time, outcome, resulting_event_id, reason, executed_at)
             VALUES (?, ?, ?, ?, 'invalidated', NULL, ?, ?)`,
            [bid, branchId, updatedEvent.id, nextEvent.due_story_time, preCheck.reason, ts]
          );
          db.run(
            `UPDATE world_clocks
             SET current_story_time = ?, story_time_label = ?, watermark_seq = watermark_seq + 1, updated_at = ?
             WHERE id = ?`,
            [tickTime, defaultStoryTimeLabel(tickTime, liveClock.calendar_unit), ts, liveClock.id]
          );
          invalidated.push({
            scheduled_event_id: updatedEvent.id,
            parent_scheduled_event_id: updatedEvent.parent_scheduled_event_id,
            title: updatedEvent.title,
            due_story_time: nextEvent.due_story_time,
            reason: preCheck.reason,
          });
        }
      }
    });
  }

  // Advance clock to targetTime if not yet reached
  runAtomic(db, () => {
    const liveClock = getPersistedClockRow(db, bid, branchId);
    if (Number(liveClock.current_story_time) < targetTime) {
      db.run(
        `UPDATE world_clocks
         SET current_story_time = ?, story_time_label = ?, watermark_seq = watermark_seq + 1, updated_at = ?
         WHERE id = ?`,
        [targetTime, defaultStoryTimeLabel(targetTime, liveClock.calendar_unit), new Date().toISOString(), liveClock.id]
      );
    }
  });

  const finalClock = hydrateClock(getPersistedClockRow(db, bid, branchId), bid, branchId);
  const unexecuted = loadEffectiveScheduledEvents(db, bid, branchId)
    .filter(ev => ev.status === 'pending' || ev.status === 'rescheduled');

  return {
    clock: finalClock,
    from_story_time: startStoryTime,
    target_story_time: targetTime,
    triggered,
    rescheduled,
    invalidated,
    skipped_already_run: skippedAlreadyRun,
    unexecuted,
    steps_executed: stepsExecuted,
  };
}

// ---- Read-Only Dry-Run Time-Skip Preview ----

function previewTimeSkip(first, ...rest) {
  const { db, args } = unpackDbArgs(first, rest);
  const [bookId, options = {}] = args;
  const bid = ensureBook(db, bookId);
  const rawBranchId = options.branchId !== undefined ? options.branchId : options.branch_id;
  const branch = ensureBranch(db, bid, rawBranchId);
  const branchId = branch ? Number(branch.id) : null;
  const maxSteps = Math.max(1, Math.min(2000, Number(options.maxSteps ?? options.max_steps) || DEFAULT_PREVIEW_MAX_STEPS));

  const clock = getWorldClock(db, bid, branchId);
  const startStoryTime = Number(clock.current_story_time);
  const rawTarget = options.targetStoryTime !== undefined ? options.targetStoryTime : options.target_story_time;
  const rawDelta = options.days !== undefined ? options.days : options.delta;
  let targetTime = null;
  if (rawTarget !== undefined && rawTarget !== null && rawTarget !== '') {
    targetTime = finiteNumber(rawTarget, 'target_story_time');
  } else if (rawDelta !== undefined && rawDelta !== null && rawDelta !== '') {
    targetTime = startStoryTime + finiteNumber(rawDelta, 'days');
  } else {
    throw new DomainError('VALIDATION_ERROR', '必须指定 target_story_time 或 days', 400);
  }
  if (targetTime < startStoryTime) {
    throw new DomainError('VALIDATION_ERROR', '预览目标故事时间不能早于当前世界时钟', 400, {
      current_story_time: startStoryTime,
      target_story_time: targetTime,
    });
  }

  // Deep clone current timeline state purely in memory — ZERO DB writes
  const stateView = buildStateViewFromAsOf(db, bid, branchId, startStoryTime);
  const queue = loadEffectiveScheduledEvents(db, bid, branchId).map(ev => ({
    ...ev,
    preconditions: JSON.parse(JSON.stringify(ev.preconditions || [])),
    payload: JSON.parse(JSON.stringify(ev.payload || {})),
  }));

  const existingRuns = new Set(
    db.all(
      'SELECT scheduled_event_id, due_story_time FROM scheduled_event_runs WHERE book_id = ? AND COALESCE(branch_id, 0) = ?',
      [bid, branchScopeKey(branchId)]
    ).map(r => `${r.scheduled_event_id}:${Number(r.due_story_time)}`)
  );

  const triggered = [];
  const rescheduled = [];
  const invalidated = [];
  let stepsSimulated = 0;
  let capped = false;
  let projectedTime = startStoryTime;

  while (true) {
    queue.sort(compareScheduledEvents);
    const nextIdx = queue.findIndex(ev => (
      (ev.status === 'pending' || ev.status === 'rescheduled')
      && ev.due_story_time <= targetTime
    ));
    if (nextIdx === -1) break;
    if (stepsSimulated >= maxSteps) {
      capped = true;
      break;
    }

    const ev = queue[nextIdx];
    const runKey = `${ev.id}:${ev.due_story_time}`;
    const parentRunKey = ev.parent_scheduled_event_id !== null ? `${ev.parent_scheduled_event_id}:${ev.due_story_time}` : null;
    if (existingRuns.has(runKey) || (parentRunKey && existingRuns.has(parentRunKey))) {
      ev.status = 'triggered';
      stepsSimulated += 1;
      continue;
    }

    stepsSimulated += 1;
    projectedTime = Math.max(projectedTime, Number(ev.due_story_time));
    const preCheck = evaluatePreconditions(ev.preconditions, stateView);
    if (preCheck.ok) {
      applyChangesToStateView(stateView, ev.payload?.changes || []);
      ev.status = 'triggered';
      existingRuns.add(runKey);
      triggered.push({
        scheduled_event_id: ev.id,
        parent_scheduled_event_id: ev.parent_scheduled_event_id,
        title: ev.title,
        due_story_time: ev.due_story_time,
        changes: Array.isArray(ev.payload?.changes) ? ev.payload.changes : [],
      });
    } else {
      const failPolicy = resolveFailAction(ev, preCheck.failed);
      existingRuns.add(runKey);
      if (failPolicy.action === 'reschedule' && failPolicy.nextDue > ev.due_story_time) {
        const fromTime = ev.due_story_time;
        ev.due_story_time = failPolicy.nextDue;
        ev.rescheduled_to_time = failPolicy.nextDue;
        ev.status = 'rescheduled';
        ev.invalidation_reason = preCheck.reason;
        rescheduled.push({
          scheduled_event_id: ev.id,
          parent_scheduled_event_id: ev.parent_scheduled_event_id,
          title: ev.title,
          from_story_time: fromTime,
          rescheduled_to_time: failPolicy.nextDue,
          reason: preCheck.reason,
        });
      } else {
        ev.status = 'invalidated';
        ev.invalidation_reason = preCheck.reason;
        invalidated.push({
          scheduled_event_id: ev.id,
          parent_scheduled_event_id: ev.parent_scheduled_event_id,
          title: ev.title,
          due_story_time: ev.due_story_time,
          reason: preCheck.reason,
        });
      }
    }
  }

  if (!capped) {
    projectedTime = Math.max(projectedTime, targetTime);
  }
  const unexecuted = queue
    .filter(ev => ev.status === 'pending' || ev.status === 'rescheduled')
    .sort(compareScheduledEvents)
    .map(ev => ({
      scheduled_event_id: ev.id,
      parent_scheduled_event_id: ev.parent_scheduled_event_id,
      title: ev.title,
      due_story_time: ev.due_story_time,
      status: ev.status,
      rescheduled_to_time: ev.rescheduled_to_time,
    }));

  return {
    book_id: bid,
    branch_id: branchId,
    dry_run: true,
    from_story_time: startStoryTime,
    target_story_time: targetTime,
    projected_story_time: projectedTime,
    triggered,
    rescheduled,
    invalidated,
    unexecuted,
    steps_simulated: stepsSimulated,
    capped,
  };
}

module.exports = {
  CLOCK_STATUSES,
  SCHEDULED_STATUSES,
  getWorldClock,
  setWorldClock,
  pauseWorldClock,
  resumeWorldClock,
  scheduleEvent,
  listScheduledEvents,
  cancelScheduledEvent,
  rescheduleEvent,
  advanceClockTo,
  previewTimeSkip,
  evaluatePreconditions,
  canonicalRunKeyId,
};
