const crypto = require('crypto');
const defaultDb = require('../db');
const { DomainError } = require('./errors');
const storyLedger = require('./storyLedger');
const worldRules = require('./worldRules');
const worldClock = require('./worldClock');
const temporalState = require('./temporalState');

function isDbLike(arg) {
  return Boolean(arg && typeof arg === 'object' && typeof arg.get === 'function' && typeof arg.all === 'function' && typeof arg.run === 'function');
}

function resolveArgs(args) {
  if (isDbLike(args[0])) {
    return { db: args[0], bookId: args[1], rest: args.slice(2) };
  }
  return { db: defaultDb, bookId: args[0], rest: args.slice(1) };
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

function ensureBook(db, bookId) {
  const bid = positiveId(bookId, 'book_id');
  if (!db.get('SELECT id FROM books WHERE id = ?', [bid])) {
    throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404);
  }
  return bid;
}

function ensureBranch(db, bookId, branchId) {
  if (branchId === undefined || branchId === null || branchId === '') return null;
  const brId = positiveId(branchId, 'branch_id');
  const row = db.get('SELECT id FROM timeline_branches WHERE id = ? AND book_id = ?', [brId, bookId]);
  if (!row) {
    throw new DomainError('BRANCH_NOT_FOUND', '分支不存在或不属于当前书籍', 404, { field: 'branch_id' });
  }
  return brId;
}

function parseJson(value, fallback = null) {
  if (value === undefined || value === null) return fallback;
  try { return JSON.parse(value); } catch (_) { return fallback; }
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringify).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(canonicalStringify(value)).digest('hex');
}

function normalizeIntent(raw, idx) {
  if (!raw || typeof raw !== 'object') {
    throw new DomainError('VALIDATION_ERROR', `intents[${idx}] 必须是对象`, 400, { field: 'intents' });
  }
  const actionId = text(raw.action_id || raw.id) || `action_${idx + 1}`;
  const characterId = positiveId(raw.character_id ?? raw.actor_character_id, 'character_id', true);
  const priority = raw.priority !== undefined && raw.priority !== null && raw.priority !== ''
    ? Number(raw.priority)
    : 100;
  const initiative = raw.initiative !== undefined && raw.initiative !== null && raw.initiative !== ''
    ? Number(raw.initiative)
    : 0;
  if (!Number.isFinite(priority) || !Number.isFinite(initiative)) {
    throw new DomainError('VALIDATION_ERROR', 'priority 与 initiative 必须是有限数字', 400);
  }

  const rawChanges = Array.isArray(raw.changes) ? raw.changes.map(c => ({ ...c })) : [];
  if (Array.isArray(raw.resource_claims)) {
    for (const claim of raw.resource_claims) {
      if (!claim || typeof claim !== 'object') continue;
      const amount = Number(claim.amount ?? claim.delta ?? 1);
      if (!Number.isFinite(amount)) continue;
      rawChanges.push({
        change_kind: claim.change_kind || 'world_entity_state',
        subject_ref: String(claim.entity_id ?? claim.subject_ref),
        field_key: text(claim.field_key) || 'quantity',
        delta: amount > 0 && claim.delta === undefined ? -amount : amount,
        metadata: claim.metadata && typeof claim.metadata === 'object' ? { ...claim.metadata } : {},
      });
    }
  }

  let travel = null;
  if (raw.travel && typeof raw.travel === 'object') {
    travel = {
      from_location_id: raw.travel.from_location_id ?? raw.travel.fromLocationId ?? null,
      to_location_id: raw.travel.to_location_id ?? raw.travel.toLocationId ?? null,
      available_time_budget: raw.travel.available_time_budget ?? raw.travel.availableTimeBudget ?? raw.travel.max_duration ?? null,
      link_type: text(raw.travel.link_type ?? raw.travel.linkType) || null,
      require_passable: raw.travel.require_passable !== false,
    };
  }

  return {
    action_id: actionId,
    title: text(raw.title) || `动作裁决：${actionId}`,
    summary: text(raw.summary),
    character_id: characterId,
    priority,
    initiative,
    importance: text(raw.importance) || 'normal',
    origin: text(raw.origin) || 'manual',
    event_agency: text(raw.event_agency) || 'intentional_action',
    preconditions: raw.preconditions ?? null,
    actor_intentions: raw.actor_intentions ?? (characterId ? [{ character_id: characterId, action_id: actionId }] : null),
    chapter_id: positiveId(raw.chapter_id, 'chapter_id', true),
    scene_id: positiveId(raw.scene_id, 'scene_id', true),
    story_time_order: raw.story_time_order !== undefined && raw.story_time_order !== null ? Number(raw.story_time_order) : null,
    story_time_label: text(raw.story_time_label),
    causal_edges: Array.isArray(raw.causal_edges) ? raw.causal_edges : [],
    changes: rawChanges,
    travel,
    _originalIndex: idx,
  };
}

function compareIntents(a, b) {
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.initiative !== b.initiative) return b.initiative - a.initiative;
  const ca = a.character_id === null ? Number.MAX_SAFE_INTEGER : a.character_id;
  const cb = b.character_id === null ? Number.MAX_SAFE_INTEGER : b.character_id;
  if (ca !== cb) return ca - cb;
  if (a.action_id !== b.action_id) return a.action_id < b.action_id ? -1 : 1;
  return a._originalIndex - b._originalIndex;
}

function readCurrentValue(db, bookId, branchId, changeKind, subjectRef, fieldKey) {
  if (branchId != null) {
    const asOf = temporalState.getAsOfState(bookId, { branch_id: branchId });
    if (changeKind === 'character_state') {
      const entry = asOf?.characters?.[String(subjectRef)] || asOf?.characters?.[Number(subjectRef)];
      const st = entry?.states?.[fieldKey];
      return st !== undefined ? st.value : null;
    }
    if (changeKind === 'world_entity_state') {
      const entry = asOf?.entities?.[String(subjectRef)] || asOf?.entities?.[Number(subjectRef)];
      const st = entry?.states?.[fieldKey];
      return st !== undefined ? st.value : null;
    }
    return null;
  }
  if (changeKind === 'character_state') {
    const row = db.get(
      'SELECT value_json FROM character_state_values WHERE book_id = ? AND character_id = ? AND field_key = ?',
      [bookId, Number(subjectRef), fieldKey]
    );
    return row ? parseJson(row.value_json) : null;
  }
  if (changeKind === 'world_entity_state') {
    const row = db.get(
      'SELECT value_json FROM entity_state_values WHERE book_id = ? AND entity_id = ? AND field_key = ?',
      [bookId, Number(subjectRef), fieldKey]
    );
    return row ? parseJson(row.value_json) : null;
  }
  return null;
}

function classifyRejection(err, claimedByKey, touchedKeys) {
  let conflictWith = null;
  for (const key of touchedKeys) {
    if (claimedByKey.has(key)) {
      conflictWith = claimedByKey.get(key);
      break;
    }
  }
  if (err instanceof DomainError) {
    const firstViolation = Array.isArray(err.details?.violations) && err.details.violations.length
      ? err.details.violations[0]
      : null;
    return {
      reason_code: err.code || 'ACTION_REJECTED',
      rule_key: firstViolation?.rule_key || err.details?.rule_key || null,
      message: err.message,
      conflict_with: conflictWith,
      details: err.details || null,
    };
  }
  return {
    reason_code: 'ACTION_EXECUTION_ERROR',
    rule_key: null,
    message: err && err.message ? err.message : '动作执行失败',
    conflict_with: conflictWith,
    details: null,
  };
}

function buildStateSnapshotData(db, bookId, branchId = null) {
  const clock = worldClock.getWorldClock(db, bookId, branchId);
  const lastEventRow = branchId != null
    ? db.get('SELECT MAX(id) AS max_id FROM story_events WHERE book_id = ? AND (branch_id IS NULL OR branch_id = ?)', [bookId, branchId])
    : db.get('SELECT MAX(id) AS max_id FROM story_events WHERE book_id = ? AND branch_id IS NULL', [bookId]);
  const baseEventId = lastEventRow?.max_id || 0;

  const characterStates = {};
  const entityStates = {};

  if (branchId != null) {
    const asOf = temporalState.getAsOfState(bookId, { branch_id: branchId });
    for (const [cid, data] of Object.entries(asOf?.characters || {})) {
      const states = {};
      for (const [k, v] of Object.entries(data.states || {})) {
        states[k] = v.value;
      }
      if (Object.keys(states).length) characterStates[cid] = states;
    }
    for (const [eid, data] of Object.entries(asOf?.entities || {})) {
      const states = {};
      for (const [k, v] of Object.entries(data.states || {})) {
        states[k] = v.value;
      }
      if (Object.keys(states).length) entityStates[eid] = states;
    }
  } else {
    for (const row of db.all(
      'SELECT character_id, field_key, value_json FROM character_state_values WHERE book_id = ? ORDER BY character_id, field_key',
      [bookId]
    )) {
      const cid = String(row.character_id);
      if (!characterStates[cid]) characterStates[cid] = {};
      characterStates[cid][row.field_key] = parseJson(row.value_json);
    }
    for (const row of db.all(
      'SELECT entity_id, field_key, value_json FROM entity_state_values WHERE book_id = ? ORDER BY entity_id, field_key',
      [bookId]
    )) {
      const eid = String(row.entity_id);
      if (!entityStates[eid]) entityStates[eid] = {};
      entityStates[eid][row.field_key] = parseJson(row.value_json);
    }
  }

  return {
    book_id: bookId,
    branch_id: branchId,
    base_event_id: baseEventId,
    world_clock: {
      current_story_time: clock.current_story_time,
      time_unit: clock.time_unit,
      time_label: clock.time_label,
      paused: Boolean(clock.paused),
    },
    character_states: characterStates,
    entity_states: entityStates,
  };
}

function captureExecutionSnapshot(...args) {
  const { db, bookId, rest } = resolveArgs(args);
  const options = rest[0] && typeof rest[0] === 'object' ? rest[0] : {};
  const bid = ensureBook(db, bookId);
  const branchId = ensureBranch(db, bid, options.branch_id ?? options.branchId);
  const snapshotData = buildStateSnapshotData(db, bid, branchId);
  const stateHash = sha256({
    world_clock: snapshotData.world_clock,
    character_states: snapshotData.character_states,
    entity_states: snapshotData.entity_states,
  });
  const confirmedActions = Array.isArray(options.confirmed_actions ?? options.confirmedActions)
    ? (options.confirmed_actions ?? options.confirmedActions)
    : [];
  const storyTimeOrder = options.story_time_order ?? options.storyTimeOrder ?? snapshotData.world_clock.current_story_time;
  const now = new Date().toISOString();

  const resultSummary = {
    state_hash: stateHash,
    session_id: options.session_id ?? null,
    turn_id: options.turn_id ?? null,
    confirmed_actions_count: confirmedActions.length,
  };
  const res = db.run(
    `INSERT INTO action_execution_snapshots
     (book_id, branch_id, story_time_order, snapshot_json, confirmed_actions_json, result_summary_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      bid,
      branchId,
      storyTimeOrder,
      JSON.stringify(snapshotData),
      JSON.stringify(confirmedActions),
      JSON.stringify(resultSummary),
      now,
    ]
  );

  return {
    id: res.lastInsertRowid,
    book_id: bid,
    branch_id: branchId,
    session_id: options.session_id ?? null,
    turn_id: options.turn_id ?? null,
    story_time_order: storyTimeOrder,
    snapshot: snapshotData,
    confirmed_actions: confirmedActions,
    result_summary: resultSummary,
    state_hash: stateHash,
    created_at: now,
  };
}

function adjudicateTurnActionsInternal(db, bid, payload = {}) {
  const branchId = ensureBranch(db, bid, payload.branch_id ?? payload.branchId);
  const rawIntents = Array.isArray(payload.intents)
    ? payload.intents
    : (Array.isArray(payload.actions) ? payload.actions : []);
  const actor = text(payload.actor) || 'adjudicator';
  const defaultStoryTimeOrder = payload.story_time_order ?? payload.storyTimeOrder ?? null;
  const defaultChapterId = positiveId(payload.chapter_id, 'chapter_id', true);
  const defaultSceneId = positiveId(payload.scene_id, 'scene_id', true);
  const triggerPropagation = payload.trigger_propagation === true;

  const normalizedIntents = rawIntents.map((item, idx) => normalizeIntent(item, idx));
  const orderedIntents = [...normalizedIntents].sort(compareIntents);

  const preSnapshot = payload.capture_snapshot
    ? buildStateSnapshotData(db, bid, branchId)
    : null;

  const verdicts = [];
  const stateDeltas = [];
  const committedEvents = [];
  const approvedIntents = [];
  const claimedByKey = new Map();

  for (let i = 0; i < orderedIntents.length; i++) {
    const intent = orderedIntents[i];
    const touchedKeys = [];
    let travelResult = null;

    try {
      const outcome = db.savepoint(`adj_action_${i}`, () => {
        const preparedChanges = [];

        // 1) Optional travel check
        if (intent.travel) {
          let fromLocId = intent.travel.from_location_id;
          if ((fromLocId === null || fromLocId === undefined) && intent.character_id) {
            fromLocId = readCurrentValue(db, bid, branchId, 'character_state', intent.character_id, 'location');
          }
          const toLocId = intent.travel.to_location_id;
          let budget = intent.travel.available_time_budget;
          if (budget === null || budget === undefined) {
            const clock = worldClock.getWorldClock(db, bid, branchId);
            const targetTime = intent.story_time_order ?? defaultStoryTimeOrder;
            if (targetTime !== null && Number.isFinite(Number(targetTime)) && Number(targetTime) >= clock.current_story_time) {
              budget = Number(targetTime) - clock.current_story_time;
            }
          }
          travelResult = worldRules.validateTravelAction(bid, {
            fromLocationId: fromLocId,
            toLocationId: toLocId,
            branchId,
            availableTimeBudget: budget,
            linkType: intent.travel.link_type,
            requirePassable: intent.travel.require_passable,
          });
          if (!travelResult.valid) {
            const v = travelResult.violations[0];
            throw new DomainError(
              'WORLD_RULE_VIOLATION',
              v ? v.message : '移动动作违反地理拓扑或时间预算约束',
              409,
              { rule_key: v?.rule_key || 'travel_topology', violations: travelResult.violations }
            );
          }
          // If travel did not explicitly include a location change, synthesize one when character_id is provided
          const hasExplicitLocationChange = intent.changes.some(
            c => c.change_kind === 'character_state' && c.field_key === 'location' && Number(c.subject_ref) === intent.character_id
          );
          if (!hasExplicitLocationChange && intent.character_id && toLocId != null) {
            preparedChanges.push({
              change_kind: 'character_state',
              subject_ref: String(intent.character_id),
              field_key: 'location',
              old_value: fromLocId ?? null,
              new_value: toLocId,
              metadata: {
                travel_duration: travelResult.duration,
                travel_path: travelResult.path,
              },
            });
            touchedKeys.push(`character_state:${intent.character_id}:location`);
          }
        }

        // 2) Prepare changes (compute deltas against current state)
        for (const rawChange of intent.changes) {
          const kind = text(rawChange.change_kind);
          const subjectRef = String(rawChange.subject_ref ?? '');
          const fieldKey = text(rawChange.field_key);
          const key = `${kind}:${subjectRef}:${fieldKey}`;
          touchedKeys.push(key);

          if (rawChange.delta !== undefined && rawChange.delta !== null) {
            const delta = Number(rawChange.delta);
            if (!Number.isFinite(delta)) {
              throw new DomainError('VALIDATION_ERROR', `字段「${fieldKey}」的 delta 必须是有限数字`, 400, {
                field_key: fieldKey,
                rule_key: 'numeric_value',
              });
            }
            const currentVal = readCurrentValue(db, bid, branchId, kind, subjectRef, fieldKey);
            const numericBase = currentVal === null || currentVal === undefined ? 0 : Number(currentVal);
            if (!Number.isFinite(numericBase)) {
              throw new DomainError('VALIDATION_ERROR', `字段「${fieldKey}」当前值非数字，无法执行增量变更`, 400, {
                field_key: fieldKey,
                current_value: currentVal,
                rule_key: 'numeric_value',
              });
            }
            const nextVal = numericBase + delta;
            preparedChanges.push({
              ...rawChange,
              change_kind: kind,
              subject_ref: subjectRef,
              field_key: fieldKey,
              old_value: currentVal,
              new_value: nextVal,
              metadata: {
                ...(rawChange.metadata && typeof rawChange.metadata === 'object' ? rawChange.metadata : {}),
                delta,
              },
            });
          } else {
            preparedChanges.push({
              ...rawChange,
              change_kind: kind,
              subject_ref: subjectRef,
              field_key: fieldKey,
            });
          }
        }

        // 3) Commit atomically inside this action's SAVEPOINT
        const committed = storyLedger.commitEventInTransaction(
          bid,
          {
            title: intent.title,
            summary: intent.summary,
            chapter_id: intent.chapter_id ?? defaultChapterId,
            scene_id: intent.scene_id ?? defaultSceneId,
            story_time_order: intent.story_time_order ?? defaultStoryTimeOrder,
            story_time_label: intent.story_time_label,
            branch_id: branchId,
            importance: intent.importance,
            origin: intent.origin,
            event_agency: intent.event_agency,
            preconditions: intent.preconditions,
            actor_intentions: intent.actor_intentions,
            causal_edges: intent.causal_edges,
            changes: preparedChanges,
          },
          actor,
          {
            branchId,
            checkOld: true,
            validateWorldRules: true,
            skipWorldRules: false,
            enforceTravelRules: Boolean(intent.travel),
            triggerPropagation,
          }
        );

        return { committed, preparedChanges };
      });

      // Action succeeded — record resource claims & outputs
      for (const key of touchedKeys) {
        if (!claimedByKey.has(key)) {
          claimedByKey.set(key, intent.action_id);
        }
      }
      const event = outcome.committed.event;
      committedEvents.push(event);
      approvedIntents.push(rawIntents[intent._originalIndex]);

      const appliedDeltas = outcome.preparedChanges.map(c => ({
        action_id: intent.action_id,
        event_id: event.id,
        change_kind: c.change_kind,
        subject_ref: c.subject_ref,
        field_key: c.field_key,
        old_value: c.old_value ?? null,
        new_value: c.new_value ?? null,
        delta: c.metadata?.delta ?? null,
      }));
      stateDeltas.push(...appliedDeltas);

      verdicts.push({
        action_id: intent.action_id,
        character_id: intent.character_id,
        status: 'approved',
        priority: intent.priority,
        initiative: intent.initiative,
        order_index: i,
        reason_code: null,
        rule_key: null,
        message: '动作裁决通过并已提交',
        conflict_with: null,
        event_id: event.id,
        travel: travelResult,
        changes_applied: appliedDeltas,
        rule_warnings: outcome.committed.rule_warnings || [],
      });
    } catch (err) {
      const rejection = classifyRejection(err, claimedByKey, touchedKeys);
      verdicts.push({
        action_id: intent.action_id,
        character_id: intent.character_id,
        status: 'rejected',
        priority: intent.priority,
        initiative: intent.initiative,
        order_index: i,
        reason_code: rejection.reason_code,
        rule_key: rejection.rule_key,
        message: rejection.message,
        conflict_with: rejection.conflict_with,
        event_id: null,
        travel: travelResult,
        changes_applied: [],
        details: rejection.details,
      });
    }
  }

  let snapshotRecord = null;
  if (payload.capture_snapshot && preSnapshot && !payload.dry_run) {
    const postState = buildStateSnapshotData(db, bid, branchId);
    const postHash = sha256({
      world_clock: postState.world_clock,
      character_states: postState.character_states,
      entity_states: postState.entity_states,
    });
    const now = new Date().toISOString();
    const resultSummary = {
      state_hash: postHash,
      session_id: payload.session_id ?? null,
      turn_id: payload.turn_id ?? null,
      confirmed_actions_count: approvedIntents.length,
      approved_count: verdicts.filter(v => v.status === 'approved').length,
      rejected_count: verdicts.filter(v => v.status === 'rejected').length,
    };
    const res = db.run(
      `INSERT INTO action_execution_snapshots
       (book_id, branch_id, story_time_order, snapshot_json, confirmed_actions_json, result_summary_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        bid,
        branchId,
        defaultStoryTimeOrder ?? preSnapshot.world_clock.current_story_time,
        JSON.stringify(preSnapshot),
        JSON.stringify(approvedIntents),
        JSON.stringify(resultSummary),
        now,
      ]
    );
    snapshotRecord = {
      id: res.lastInsertRowid,
      book_id: bid,
      branch_id: branchId,
      story_time_order: defaultStoryTimeOrder ?? preSnapshot.world_clock.current_story_time,
      state_hash: postHash,
      confirmed_actions_count: approvedIntents.length,
      result_summary: resultSummary,
      created_at: now,
    };
  }

  return {
    book_id: bid,
    branch_id: branchId,
    dry_run: Boolean(payload.dry_run),
    action_intents: orderedIntents.map(({ _originalIndex, ...restIntent }) => restIntent),
    adjudication_verdicts: verdicts,
    state_deltas: stateDeltas,
    committed_events: committedEvents,
    approved_count: verdicts.filter(v => v.status === 'approved').length,
    rejected_count: verdicts.filter(v => v.status === 'rejected').length,
    snapshot: snapshotRecord,
  };
}

function adjudicateTurnActions(...args) {
  const { db, bookId, rest } = resolveArgs(args);
  const payload = rest[0] && typeof rest[0] === 'object' ? rest[0] : {};
  const bid = ensureBook(db, bookId);

  const runCore = () => {
    if (payload.dry_run) {
      let result = null;
      const DRY_RUN_ROLLBACK = Symbol('DRY_RUN_ROLLBACK');
      try {
        db.savepoint('adj_dry_run', () => {
          result = adjudicateTurnActionsInternal(db, bid, payload);
          throw DRY_RUN_ROLLBACK;
        });
      } catch (err) {
        if (err !== DRY_RUN_ROLLBACK) throw err;
      }
      return result;
    }
    return adjudicateTurnActionsInternal(db, bid, payload);
  };

  if (db.inTransaction()) {
    return runCore();
  }
  return db.transaction(runCore);
}

function restorePreSnapshotInSavepoint(db, bid, branchId, preSnapshot) {
  const baseEventId = Number(preSnapshot.base_event_id || 0);
  if (branchId != null) {
    db.run(
      'DELETE FROM story_events WHERE book_id = ? AND branch_id = ? AND id > ?',
      [bid, branchId, baseEventId]
    );
  } else {
    db.run('DELETE FROM character_state_values WHERE book_id = ?', [bid]);
    db.run('DELETE FROM entity_state_values WHERE book_id = ?', [bid]);
    db.run('DELETE FROM character_relations WHERE book_id = ?', [bid]);
    db.run('DELETE FROM event_witnesses WHERE book_id = ? AND branch_id IS NULL', [bid]);
    db.run('DELETE FROM character_beliefs WHERE book_id = ? AND branch_id IS NULL', [bid]);
    db.run(
      'DELETE FROM story_events WHERE book_id = ? AND branch_id IS NULL AND id > ?',
      [bid, baseEventId]
    );
    storyLedger.rebuildProjectionsInTransaction(bid);
  }
  if (preSnapshot.world_clock) {
    worldClock.setWorldClock(db, bid, {
      branch_id: branchId,
      current_story_time: preSnapshot.world_clock.current_story_time,
      calendar_unit: preSnapshot.world_clock.calendar_unit ?? preSnapshot.world_clock.time_unit ?? 'day',
      story_time_label: preSnapshot.world_clock.story_time_label ?? preSnapshot.world_clock.time_label ?? '',
      status: preSnapshot.world_clock.status ?? (preSnapshot.world_clock.paused ? 'paused' : 'running'),
    });
  }
}

function replayConfirmedActions(...args) {
  const { db, bookId, rest } = resolveArgs(args);
  const snapshotRef = rest[0];
  const explicitActions = rest[1] ?? null;
  const options = rest[2] && typeof rest[2] === 'object' ? rest[2] : {};
  const bid = ensureBook(db, bookId);

  let snapshotRow = null;
  if (typeof snapshotRef === 'number' || (typeof snapshotRef === 'string' && /^\d+$/.test(snapshotRef))) {
    snapshotRow = db.get(
      'SELECT * FROM action_execution_snapshots WHERE id = ? AND book_id = ?',
      [Number(snapshotRef), bid]
    );
    if (!snapshotRow) {
      throw new DomainError('SNAPSHOT_NOT_FOUND', '动作执行快照不存在', 404);
    }
  } else if (snapshotRef && typeof snapshotRef === 'object') {
    snapshotRow = snapshotRef;
  } else {
    throw new DomainError('VALIDATION_ERROR', '需要提供 snapshot_id 或 snapshot 对象', 400);
  }

  const preSnapshot = snapshotRow.snapshot
    || parseJson(snapshotRow.snapshot_json, null);
  if (!preSnapshot || typeof preSnapshot !== 'object') {
    throw new DomainError('VALIDATION_ERROR', '快照数据无效', 400);
  }
  const branchId = ensureBranch(db, bid, snapshotRow.branch_id ?? preSnapshot.branch_id ?? null);
  const confirmedActions = Array.isArray(explicitActions)
    ? explicitActions
    : (Array.isArray(snapshotRow.confirmed_actions)
      ? snapshotRow.confirmed_actions
      : (parseJson(snapshotRow.confirmed_actions_json, []) || []));

  const summaryMeta = parseJson(snapshotRow.result_summary_json, {}) || {};
  const expectedState = buildStateSnapshotData(db, bid, branchId);
  const expectedHash = snapshotRow.state_hash || summaryMeta.state_hash || sha256({
    world_clock: expectedState.world_clock,
    character_states: expectedState.character_states,
    entity_states: expectedState.entity_states,
  });

  const REPLAY_ROLLBACK = Symbol('REPLAY_ROLLBACK');
  let replayedState = null;
  let replayAdjudication = null;
  let replayedHash = null;

  const execReplay = () => {
    try {
      db.savepoint('action_replay_verify', () => {
        restorePreSnapshotInSavepoint(db, bid, branchId, preSnapshot);
        replayAdjudication = adjudicateTurnActionsInternal(db, bid, {
          branch_id: branchId,
          story_time_order: snapshotRow.story_time_order ?? preSnapshot.world_clock?.current_story_time ?? null,
          intents: confirmedActions,
          actor: 'deterministic_replay',
          capture_snapshot: false,
          trigger_propagation: Boolean(options.trigger_propagation),
        });
        replayedState = buildStateSnapshotData(db, bid, branchId);
        replayedHash = sha256({
          world_clock: replayedState.world_clock,
          character_states: replayedState.character_states,
          entity_states: replayedState.entity_states,
        });
        if (options.commit !== true) {
          throw REPLAY_ROLLBACK;
        }
      });
    } catch (err) {
      if (err !== REPLAY_ROLLBACK) throw err;
    }
  };

  if (db.inTransaction()) execReplay();
  else db.transaction(execReplay);

  const parity = {
    world_clock_match: canonicalStringify(replayedState.world_clock) === canonicalStringify(expectedState.world_clock),
    character_states_match: canonicalStringify(replayedState.character_states) === canonicalStringify(expectedState.character_states),
    entity_states_match: canonicalStringify(replayedState.entity_states) === canonicalStringify(expectedState.entity_states),
    state_hash_match: replayedHash === expectedHash,
  };

  return {
    book_id: bid,
    branch_id: branchId,
    snapshot_id: snapshotRow.id ?? null,
    llm_calls: 0,
    matched: parity.state_hash_match && parity.world_clock_match && parity.character_states_match && parity.entity_states_match,
    expected_state_hash: expectedHash,
    replayed_state_hash: replayedHash,
    parity,
    replayed_state: replayedState,
    adjudication: replayAdjudication,
  };
}

module.exports = {
  adjudicateTurnActions,
  captureExecutionSnapshot,
  replayConfirmedActions,
  buildStateSnapshotData,
};
