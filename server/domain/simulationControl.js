const crypto = require('crypto');
const db = require('../db');
const { DomainError } = require('./errors');

function isDbLike(candidate) {
  return Boolean(candidate && typeof candidate === 'object' && typeof candidate.get === 'function' && typeof candidate.run === 'function');
}

function parseJson(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function decorateCheckpoint(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    book_id: Number(row.book_id),
    branch_id: row.branch_id != null ? Number(row.branch_id) : null,
    seq: Number(row.seq),
    turn_index: Number(row.turn_index ?? 0),
    world_day: Number(row.world_day ?? 1),
    world_minute: Number(row.world_minute ?? 0),
    pending_queue: parseJson(row.pending_queue_json, []),
    actor_plans: parseJson(row.actor_plans_json, []),
    completed_actions: parseJson(row.completed_actions_json, []),
    budgets: parseJson(row.budgets_json, {}),
    state_snapshot: parseJson(row.state_snapshot_json, {}),
  };
}

function decorateAction(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    book_id: Number(row.book_id),
    turn_index: Number(row.turn_index ?? 0),
    resource_deducted: Number(row.resource_deducted ?? 0),
    event_delivered: Number(row.event_delivered ?? 0),
    payload: parseJson(row.payload_json, {}),
  };
}

function decorateCassette(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    book_id: Number(row.book_id),
    turn_index: Number(row.turn_index ?? 0),
    prompt: parseJson(row.prompt_json, {}),
    response: parseJson(row.response_json, {}),
    prompt_tokens: Number(row.prompt_tokens ?? 0),
    completion_tokens: Number(row.completion_tokens ?? 0),
    cost_usd: Number(row.cost_usd ?? 0),
  };
}

function requireSession(conn, sessionId) {
  const sid = text(sessionId);
  if (!sid) {
    throw new DomainError('VALIDATION_ERROR', 'session_id 不能为空', 400, { field: 'session_id' });
  }
  const row = conn.get('SELECT * FROM simulation_sessions WHERE id = ?', [sid]);
  if (!row) {
    throw new DomainError('SIMULATION_NOT_FOUND', `推演会话 ${sid} 不存在`, 404);
  }
  return row;
}

// ---------- Checkpoints ----------

function saveSimulationCheckpoint(dbOrInput, maybeInput) {
  const usingDb = isDbLike(dbOrInput);
  const conn = usingDb ? dbOrInput : db;
  const input = usingDb ? (maybeInput || {}) : (dbOrInput || {});

  const sessionId = text(input.session_id ?? input.sessionId);
  const session = requireSession(conn, sessionId);
  const bookId = Number(input.book_id ?? input.bookId ?? session.book_id);
  const rawBranch = input.branch_id ?? input.branchId ?? session.branch_id;
  const branchId = rawBranch !== undefined && rawBranch !== null && rawBranch !== '' && Number.isInteger(Number(rawBranch))
    ? Number(rawBranch)
    : null;

  const lastRow = conn.get(
    'SELECT MAX(seq) AS max_seq FROM simulation_checkpoints WHERE session_id = ?',
    [sessionId]
  );
  const nextSeq = Number(input.seq ?? ((lastRow && lastRow.max_seq != null ? Number(lastRow.max_seq) : 0) + 1));
  const turnIndex = Number(input.turn_index ?? input.turnIndex ?? session.current_turn_index ?? session.current_turn ?? 0);
  const phase = text(input.phase ?? input.current_phase) || session.current_phase || 'turn_committed';
  const worldDay = Number(input.world_day ?? input.worldDay ?? session.world_clock_day ?? 1);
  const worldMinute = Number(input.world_minute ?? input.worldMinute ?? session.world_clock_minute ?? 0);

  const pendingQueue = input.pending_queue ?? input.pendingQueue ?? parseJson(session.pending_queue_json, []);
  const actorPlans = input.actor_plans ?? input.actorPlans ?? parseJson(session.actor_plans_json, []);
  const completedActions = input.completed_actions ?? input.completedActions ?? parseJson(session.completed_actions_json, []);
  const budgets = input.budgets ?? {
    max_llm_calls: session.max_llm_calls,
    used_llm_calls: Number(session.used_llm_calls ?? 0),
    max_tokens: session.max_tokens,
    used_tokens: Number(session.used_tokens ?? 0),
    max_cost_usd: session.max_cost_usd,
    used_cost_usd: Number(session.used_cost_usd ?? 0),
  };
  const stateSnapshot = input.state_snapshot ?? input.stateSnapshot ?? {};
  const now = new Date().toISOString();

  const work = () => {
    const inserted = conn.run(
      `INSERT INTO simulation_checkpoints
       (session_id, book_id, branch_id, seq, turn_index, phase, world_day, world_minute,
        pending_queue_json, actor_plans_json, completed_actions_json, budgets_json,
        state_snapshot_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sessionId,
        bookId,
        branchId,
        nextSeq,
        turnIndex,
        phase,
        worldDay,
        worldMinute,
        JSON.stringify(pendingQueue),
        JSON.stringify(actorPlans),
        JSON.stringify(completedActions),
        JSON.stringify(budgets),
        JSON.stringify(stateSnapshot),
        now,
      ]
    );
    conn.run(
      `UPDATE simulation_sessions
       SET checkpoint_seq = ?,
           current_turn_index = ?,
           current_phase = ?,
           world_clock_day = ?,
           world_clock_minute = ?,
           pending_queue_json = ?,
           actor_plans_json = ?,
           completed_actions_json = ?,
           budgets_json = ?,
           updated_at = ?
       WHERE id = ?`,
      [
        nextSeq,
        turnIndex,
        phase,
        worldDay,
        worldMinute,
        JSON.stringify(pendingQueue),
        JSON.stringify(actorPlans),
        JSON.stringify(completedActions),
        JSON.stringify(budgets),
        now,
        sessionId,
      ]
    );
    return decorateCheckpoint(conn.get('SELECT * FROM simulation_checkpoints WHERE id = ?', [inserted.lastInsertRowid]));
  };

  return typeof conn.transaction === 'function' && !(typeof conn.inTransaction === 'function' && conn.inTransaction())
    ? conn.transaction(work)
    : work();
}

function getLatestCheckpoint(dbOrSessionId, maybeSessionId) {
  const usingDb = isDbLike(dbOrSessionId);
  const conn = usingDb ? dbOrSessionId : db;
  const sessionId = text(usingDb ? maybeSessionId : dbOrSessionId);
  const row = conn.get(
    'SELECT * FROM simulation_checkpoints WHERE session_id = ? ORDER BY seq DESC, id DESC LIMIT 1',
    [sessionId]
  );
  return decorateCheckpoint(row);
}

function listSimulationCheckpoints(dbOrSessionId, maybeSessionId) {
  const usingDb = isDbLike(dbOrSessionId);
  const conn = usingDb ? dbOrSessionId : db;
  const sessionId = text(usingDb ? maybeSessionId : dbOrSessionId);
  return conn.all(
    'SELECT * FROM simulation_checkpoints WHERE session_id = ? ORDER BY seq ASC, id ASC',
    [sessionId]
  ).map(decorateCheckpoint);
}

function getCheckpointById(dbOrId, maybeId) {
  const usingDb = isDbLike(dbOrId);
  const conn = usingDb ? dbOrId : db;
  const id = Number(usingDb ? maybeId : dbOrId);
  if (!Number.isInteger(id) || id <= 0) return null;
  return decorateCheckpoint(conn.get('SELECT * FROM simulation_checkpoints WHERE id = ?', [id]));
}

// ---------- Idempotent Action Ledger ----------

function hasCompletedAction(dbOrKey, maybeKey) {
  const usingDb = isDbLike(dbOrKey);
  const conn = usingDb ? dbOrKey : db;
  const key = text(usingDb ? maybeKey : dbOrKey);
  if (!key) return false;
  return Boolean(conn.get('SELECT id FROM simulation_action_ledger WHERE idempotency_key = ?', [key]));
}

function recordActionOnce(dbOrInput, maybeInput) {
  const usingDb = isDbLike(dbOrInput);
  const conn = usingDb ? dbOrInput : db;
  const input = usingDb ? (maybeInput || {}) : (dbOrInput || {});

  const key = text(input.idempotency_key ?? input.idempotencyKey);
  if (!key) {
    throw new DomainError('VALIDATION_ERROR', 'idempotency_key 不能为空', 400, { field: 'idempotency_key' });
  }
  const existing = conn.get('SELECT * FROM simulation_action_ledger WHERE idempotency_key = ?', [key]);
  if (existing) {
    return {
      recorded: false,
      duplicate: true,
      action: decorateAction(existing),
    };
  }

  const sessionId = text(input.session_id ?? input.sessionId);
  const session = requireSession(conn, sessionId);
  const bookId = Number(input.book_id ?? input.bookId ?? session.book_id);
  const turnIndex = Number(input.turn_index ?? input.turnIndex ?? 0);
  const phase = text(input.phase) || 'action';
  const actionType = text(input.action_type ?? input.actionType) || 'step';
  const resourceDeducted = input.resource_deducted || input.resourceDeducted ? 1 : 0;
  const eventDelivered = input.event_delivered || input.eventDelivered ? 1 : 0;
  const payload = input.payload ?? {};
  const now = new Date().toISOString();

  const inserted = conn.run(
    `INSERT INTO simulation_action_ledger
     (idempotency_key, session_id, book_id, turn_index, phase, action_type,
      resource_deducted, event_delivered, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      key,
      sessionId,
      bookId,
      turnIndex,
      phase,
      actionType,
      resourceDeducted,
      eventDelivered,
      JSON.stringify(payload),
      now,
    ]
  );
  return {
    recorded: true,
    duplicate: false,
    action: decorateAction(conn.get('SELECT * FROM simulation_action_ledger WHERE id = ?', [inserted.lastInsertRowid])),
  };
}

function listSessionActions(dbOrSessionId, maybeSessionId) {
  const usingDb = isDbLike(dbOrSessionId);
  const conn = usingDb ? dbOrSessionId : db;
  const sessionId = text(usingDb ? maybeSessionId : dbOrSessionId);
  return conn.all(
    'SELECT * FROM simulation_action_ledger WHERE session_id = ? ORDER BY turn_index ASC, id ASC',
    [sessionId]
  ).map(decorateAction);
}

// ---------- Budget Guard ----------

function checkAndConsumeBudget(dbOrSessionId, sessionIdOrUsage, maybeUsage) {
  const usingDb = isDbLike(dbOrSessionId);
  const conn = usingDb ? dbOrSessionId : db;
  let sessionId;
  let usage;
  if (usingDb) {
    if (sessionIdOrUsage && typeof sessionIdOrUsage === 'object') {
      usage = sessionIdOrUsage;
      sessionId = usage.session_id ?? usage.sessionId;
    } else {
      sessionId = sessionIdOrUsage;
      usage = maybeUsage || {};
    }
  } else {
    if (dbOrSessionId && typeof dbOrSessionId === 'object') {
      usage = dbOrSessionId;
      sessionId = usage.session_id ?? usage.sessionId;
    } else {
      sessionId = dbOrSessionId;
      usage = sessionIdOrUsage || {};
    }
  }

  const session = requireSession(conn, sessionId);
  const deltaCalls = Math.max(0, Number(usage.llm_calls ?? usage.llmCalls ?? 1));
  const deltaTokens = Math.max(0, Number(usage.tokens ?? usage.total_tokens ?? 0));
  const reservedTokens = Math.max(
    0,
    Number(usage.reserved_tokens ?? usage.reservedTokens ?? usage.estimated_tokens ?? usage.estimatedTokens ?? 0)
  );
  const deltaCost = Math.max(0, Number(usage.cost_usd ?? usage.costUsd ?? 0));
  const dryRun = Boolean(usage.dryRun ?? usage.dry_run);

  const usedCalls = Number(session.used_llm_calls ?? 0);
  const usedTokens = Number(session.used_tokens ?? 0);
  const usedCost = Number(session.used_cost_usd ?? 0);

  const maxCalls = session.max_llm_calls != null ? Number(session.max_llm_calls) : null;
  const maxTokens = session.max_tokens != null ? Number(session.max_tokens) : null;
  const maxCost = session.max_cost_usd != null ? Number(session.max_cost_usd) : null;

  const effectiveTokensCheck = Math.max(deltaTokens, reservedTokens);
  const exceeded = [];
  if (maxCalls != null && usedCalls + deltaCalls > maxCalls) exceeded.push('max_llm_calls');
  if (maxTokens != null && usedTokens + effectiveTokensCheck > maxTokens) exceeded.push('max_tokens');
  if (maxCost != null && usedCost + deltaCost > maxCost + 1e-9) exceeded.push('max_cost_usd');

  const now = new Date().toISOString();
  if (exceeded.length > 0) {
    if (!dryRun || usage.pauseOnExceed !== false) {
      conn.run(
        `UPDATE simulation_sessions
         SET status = 'paused', pause_reason = 'budget_exhausted', reason = 'budget_exhausted', updated_at = ?
         WHERE id = ?`,
        [now, session.id]
      );
    }
    return {
      allowed: false,
      dryRun,
      pauseReason: 'budget_exhausted',
      pause_reason: 'budget_exhausted',
      exceeded,
      reservedTokens,
      used: { llm_calls: usedCalls, tokens: usedTokens, cost_usd: usedCost },
      limits: { max_llm_calls: maxCalls, max_tokens: maxTokens, max_cost_usd: maxCost },
      remaining: {
        llm_calls: maxCalls != null ? Math.max(0, maxCalls - usedCalls) : null,
        tokens: maxTokens != null ? Math.max(0, maxTokens - usedTokens) : null,
        cost_usd: maxCost != null ? Math.max(0, Math.round((maxCost - usedCost) * 1000000) / 1000000) : null,
      },
    };
  }

  if (dryRun) {
    return {
      allowed: true,
      dryRun: true,
      pauseReason: null,
      pause_reason: null,
      exceeded: [],
      reservedTokens,
      used: { llm_calls: usedCalls, tokens: usedTokens, cost_usd: usedCost },
      limits: { max_llm_calls: maxCalls, max_tokens: maxTokens, max_cost_usd: maxCost },
      remaining: {
        llm_calls: maxCalls != null ? Math.max(0, maxCalls - usedCalls) : null,
        tokens: maxTokens != null ? Math.max(0, maxTokens - usedTokens) : null,
        cost_usd: maxCost != null ? Math.max(0, Math.round((maxCost - usedCost) * 1000000) / 1000000) : null,
      },
    };
  }

  const nextCalls = usedCalls + deltaCalls;
  const nextTokens = usedTokens + deltaTokens;
  const nextCost = Math.round((usedCost + deltaCost) * 1000000) / 1000000;
  const existingBudgets = parseJson(session.budgets_json, {});
  const updatedBudgets = {
    ...existingBudgets,
    max_llm_calls: maxCalls,
    used_llm_calls: nextCalls,
    max_tokens: maxTokens,
    used_tokens: nextTokens,
    max_cost_usd: maxCost,
    used_cost_usd: nextCost,
  };

  conn.run(
    `UPDATE simulation_sessions
     SET used_llm_calls = ?, used_tokens = ?, used_cost_usd = ?, budgets_json = ?, updated_at = ?
     WHERE id = ?`,
    [nextCalls, nextTokens, nextCost, JSON.stringify(updatedBudgets), now, session.id]
  );

  return {
    allowed: true,
    pauseReason: null,
    pause_reason: null,
    exceeded: [],
    used: { llm_calls: nextCalls, tokens: nextTokens, cost_usd: nextCost },
    limits: { max_llm_calls: maxCalls, max_tokens: maxTokens, max_cost_usd: maxCost },
    remaining: {
      llm_calls: maxCalls != null ? Math.max(0, maxCalls - nextCalls) : null,
      tokens: maxTokens != null ? Math.max(0, maxTokens - nextTokens) : null,
      cost_usd: maxCost != null ? Math.max(0, Math.round((maxCost - nextCost) * 1000000) / 1000000) : null,
    },
  };
}

function checkBudgetPreCall(dbOrSessionId, sessionIdOrUsage, maybeUsage) {
  const usingDb = isDbLike(dbOrSessionId);
  const baseUsage = usingDb
    ? (maybeUsage || {})
    : ((dbOrSessionId && typeof dbOrSessionId === 'object') ? dbOrSessionId : (sessionIdOrUsage || {}));
  const merged = { ...baseUsage, dryRun: true };
  if (usingDb) {
    return checkAndConsumeBudget(dbOrSessionId, sessionIdOrUsage, merged);
  }
  if (dbOrSessionId && typeof dbOrSessionId === 'object') {
    return checkAndConsumeBudget(merged);
  }
  return checkAndConsumeBudget(dbOrSessionId, merged);
}

// ---------- LLM Cassettes & Deterministic Replay ----------

function computeRequestHash(prompt, model = '', stepKey = '') {
  const payload = JSON.stringify({ model: String(model || ''), stepKey: String(stepKey || ''), prompt: prompt ?? {} });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function recordLlmCassette(dbOrInput, maybeInput) {
  const usingDb = isDbLike(dbOrInput);
  const conn = usingDb ? dbOrInput : db;
  const input = usingDb ? (maybeInput || {}) : (dbOrInput || {});

  const sessionId = text(input.session_id ?? input.sessionId);
  const session = requireSession(conn, sessionId);
  const bookId = Number(input.book_id ?? input.bookId ?? session.book_id);
  const turnIndex = Number(input.turn_index ?? input.turnIndex ?? 0);
  const stepKey = text(input.step_key ?? input.stepKey) || 'step';
  const model = text(input.model) || 'default';
  const prompt = input.prompt ?? parseJson(input.prompt_json, {});
  const response = input.response ?? parseJson(input.response_json, {});
  const requestHash = text(input.request_hash ?? input.requestHash) || computeRequestHash(prompt, model, stepKey);
  const promptTokens = Math.max(0, Number(input.prompt_tokens ?? input.promptTokens ?? 0));
  const completionTokens = Math.max(0, Number(input.completion_tokens ?? input.completionTokens ?? 0));
  const costUsd = Math.max(0, Number(input.cost_usd ?? input.costUsd ?? 0));
  const now = new Date().toISOString();

  const inserted = conn.run(
    `INSERT INTO simulation_llm_cassettes
     (session_id, book_id, turn_index, step_key, request_hash, model,
      prompt_json, response_json, prompt_tokens, completion_tokens, cost_usd, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      sessionId,
      bookId,
      turnIndex,
      stepKey,
      requestHash,
      model,
      JSON.stringify(prompt),
      JSON.stringify(response),
      promptTokens,
      completionTokens,
      costUsd,
      now,
    ]
  );

  return decorateCassette(conn.get('SELECT * FROM simulation_llm_cassettes WHERE id = ?', [inserted.lastInsertRowid]));
}

function findLlmCassette(dbOrQuery, maybeQuery) {
  const usingDb = isDbLike(dbOrQuery);
  const conn = usingDb ? dbOrQuery : db;
  const query = usingDb ? (maybeQuery || {}) : (dbOrQuery || {});

  const sessionId = text(query.session_id ?? query.sessionId);
  if (!sessionId) return null;

  const requestHash = text(query.request_hash ?? query.requestHash);
  if (requestHash) {
    const byHash = conn.get(
      'SELECT * FROM simulation_llm_cassettes WHERE session_id = ? AND request_hash = ? ORDER BY id ASC LIMIT 1',
      [sessionId, requestHash]
    );
    if (byHash) return decorateCassette(byHash);
  }

  const turnIndex = query.turn_index ?? query.turnIndex;
  const stepKey = text(query.step_key ?? query.stepKey);
  if (turnIndex !== undefined && turnIndex !== null && stepKey) {
    const byStep = conn.get(
      `SELECT * FROM simulation_llm_cassettes
       WHERE session_id = ? AND turn_index = ? AND step_key = ?
       ORDER BY id ASC LIMIT 1`,
      [sessionId, Number(turnIndex), stepKey]
    );
    if (byStep) return decorateCassette(byStep);
  }

  return null;
}

function listLlmCassettes(dbOrSessionId, maybeSessionId) {
  const usingDb = isDbLike(dbOrSessionId);
  const conn = usingDb ? dbOrSessionId : db;
  const sessionId = text(usingDb ? maybeSessionId : dbOrSessionId);
  return conn.all(
    'SELECT * FROM simulation_llm_cassettes WHERE session_id = ? ORDER BY turn_index ASC, id ASC',
    [sessionId]
  ).map(decorateCassette);
}

function extractTrajectorySignature(conn, input) {
  if (typeof input === 'string') {
    const latest = getLatestCheckpoint(conn, input);
    const actions = listSessionActions(conn, input);
    return {
      session_id: input,
      world_day: latest ? latest.world_day : null,
      world_minute: latest ? latest.world_minute : null,
      turn_index: latest ? latest.turn_index : 0,
      state_snapshot: latest ? latest.state_snapshot : {},
      completed_actions: latest ? latest.completed_actions : [],
      action_signatures: actions.map(a => ({
        turn_index: a.turn_index,
        phase: a.phase,
        action_type: a.action_type,
        resource_deducted: a.resource_deducted,
        event_delivered: a.event_delivered,
        payload: a.payload,
      })),
    };
  }
  if (input && input.sessionId) {
    return extractTrajectorySignature(conn, input.sessionId);
  }
  return {
    session_id: input?.session_id || null,
    world_day: input?.world_day ?? null,
    world_minute: input?.world_minute ?? null,
    turn_index: input?.turn_index ?? 0,
    state_snapshot: input?.state_snapshot ?? {},
    completed_actions: input?.completed_actions ?? [],
    action_signatures: input?.action_signatures ?? [],
  };
}

function compareReplayTrajectories(dbOrA, aOrB, maybeB) {
  const usingDb = isDbLike(dbOrA);
  const conn = usingDb ? dbOrA : db;
  const rawA = usingDb ? aOrB : dbOrA;
  const rawB = usingDb ? maybeB : aOrB;

  const sigA = extractTrajectorySignature(conn, rawA);
  const sigB = extractTrajectorySignature(conn, rawB);
  const diffs = [];

  for (const field of ['world_day', 'world_minute', 'turn_index']) {
    if (sigA[field] !== sigB[field]) {
      diffs.push({ field, baseline: sigA[field], replay: sigB[field] });
    }
  }
  if (JSON.stringify(sigA.state_snapshot) !== JSON.stringify(sigB.state_snapshot)) {
    diffs.push({ field: 'state_snapshot', baseline: sigA.state_snapshot, replay: sigB.state_snapshot });
  }
  if (JSON.stringify(sigA.completed_actions) !== JSON.stringify(sigB.completed_actions)) {
    diffs.push({ field: 'completed_actions', baseline: sigA.completed_actions, replay: sigB.completed_actions });
  }
  if (JSON.stringify(sigA.action_signatures) !== JSON.stringify(sigB.action_signatures)) {
    diffs.push({ field: 'action_signatures', baseline: sigA.action_signatures, replay: sigB.action_signatures });
  }

  return {
    equivalent: diffs.length === 0,
    diff_count: diffs.length,
    diffs,
    baseline: sigA,
    replay: sigB,
  };
}

// ---------- Diff & Per-Delta Rejection Before Canon Promotion ----------

function buildSimulationDiff(dbOrSessionId, sessionIdOrOptions, maybeOptions = {}) {
  const usingDb = isDbLike(dbOrSessionId);
  const conn = usingDb ? dbOrSessionId : db;
  const sessionId = usingDb ? sessionIdOrOptions : dbOrSessionId;
  const options = usingDb ? (maybeOptions || {}) : (sessionIdOrOptions || {});

  const session = requireSession(conn, sessionId);
  const checkpoint = options.checkpointId ?? options.checkpoint_id
    ? getCheckpointById(conn, options.checkpointId ?? options.checkpoint_id)
    : getLatestCheckpoint(conn, session.id);

  const scratchpad = parseJson(session.scratchpad_json, {});
  const rejectedSet = new Set(
    [
      ...(Array.isArray(scratchpad.rejectedDeltaIds) ? scratchpad.rejectedDeltaIds : []),
      ...(Array.isArray(checkpoint?.state_snapshot?.rejected_delta_ids) ? checkpoint.state_snapshot.rejected_delta_ids : []),
    ].map(String)
  );

  const rawDeltas = [];
  if (Array.isArray(checkpoint?.state_snapshot?.deltas)) {
    for (const d of checkpoint.state_snapshot.deltas) {
      rawDeltas.push({
        id: String(d.id ?? `cp_${checkpoint.seq}_${rawDeltas.length}`),
        kind: d.kind || d.change_kind || 'state_change',
        target: d.target || d.subject_ref || '',
        field: d.field || d.field_key || '',
        before: d.before ?? d.old_value ?? null,
        after: d.after ?? d.new_value ?? null,
        summary: d.summary || '',
        turn_index: d.turn_index ?? checkpoint.turn_index,
      });
    }
  }
  if (Array.isArray(scratchpad.proposals)) {
    for (const p of scratchpad.proposals) {
      const id = String(p.id ?? `sp_${rawDeltas.length}`);
      if (rawDeltas.some(d => d.id === id)) continue;
      rawDeltas.push({
        id,
        kind: p.kind || 'proposal',
        target: p.target || '',
        field: p.field || '',
        before: p.before ?? null,
        after: p.after ?? p.summary ?? null,
        summary: p.title || p.summary || '',
        turn_index: p.turn ?? session.current_turn_index ?? 0,
      });
    }
  }

  const annotated = rawDeltas.map(d => ({
    ...d,
    status: rejectedSet.has(d.id) ? 'rejected' : 'pending',
  }));

  return {
    session_id: session.id,
    book_id: Number(session.book_id),
    checkpoint_id: checkpoint ? checkpoint.id : null,
    checkpoint_seq: checkpoint ? checkpoint.seq : 0,
    world_day: checkpoint ? checkpoint.world_day : Number(session.world_clock_day ?? 1),
    total_deltas: annotated.length,
    pending_deltas: annotated.filter(d => d.status === 'pending'),
    rejected_deltas: annotated.filter(d => d.status === 'rejected'),
    deltas: annotated,
  };
}

function rejectSimulationDelta(dbOrSessionId, sessionIdOrDeltaId, deltaIdOrReason, maybeReason = '') {
  const usingDb = isDbLike(dbOrSessionId);
  const conn = usingDb ? dbOrSessionId : db;
  const sessionId = usingDb ? sessionIdOrDeltaId : dbOrSessionId;
  const deltaId = String(usingDb ? deltaIdOrReason : sessionIdOrDeltaId);
  const reason = text(usingDb ? maybeReason : deltaIdOrReason);

  if (!deltaId) {
    throw new DomainError('VALIDATION_ERROR', 'delta_id 不能为空', 400, { field: 'delta_id' });
  }
  const session = requireSession(conn, sessionId);
  const scratchpad = parseJson(session.scratchpad_json, {});
  const rejectedIds = new Set(Array.isArray(scratchpad.rejectedDeltaIds) ? scratchpad.rejectedDeltaIds.map(String) : []);
  rejectedIds.add(deltaId);
  const rejectionReasons = scratchpad.rejectionReasons && typeof scratchpad.rejectionReasons === 'object'
    ? { ...scratchpad.rejectionReasons }
    : {};
  if (reason) rejectionReasons[deltaId] = reason;

  const updatedScratchpad = {
    ...scratchpad,
    rejectedDeltaIds: [...rejectedIds],
    rejectionReasons,
  };
  const now = new Date().toISOString();
  conn.run(
    'UPDATE simulation_sessions SET scratchpad_json = ?, updated_at = ? WHERE id = ?',
    [JSON.stringify(updatedScratchpad), now, session.id]
  );

  const latest = getLatestCheckpoint(conn, session.id);
  if (latest) {
    const snap = { ...(latest.state_snapshot || {}) };
    const snapRejected = new Set(Array.isArray(snap.rejected_delta_ids) ? snap.rejected_delta_ids.map(String) : []);
    snapRejected.add(deltaId);
    snap.rejected_delta_ids = [...snapRejected];
    conn.run(
      'UPDATE simulation_checkpoints SET state_snapshot_json = ? WHERE id = ?',
      [JSON.stringify(snap), latest.id]
    );
  }

  return {
    session_id: session.id,
    rejected_delta_id: deltaId,
    reason,
    diff: buildSimulationDiff(conn, session.id),
  };
}

// ---------- Startup Restart Recovery ----------

function recoverInterruptedSimulations(conn = db) {
  const activeDb = isDbLike(conn) ? conn : db;
  const running = activeDb.all("SELECT id FROM simulation_sessions WHERE status = 'running'");
  if (!running.length) {
    return { recovered: 0, session_ids: [] };
  }
  const now = new Date().toISOString();
  const ids = running.map(r => r.id);
  activeDb.run(
    `UPDATE simulation_sessions
     SET status = 'paused',
         pause_reason = 'server_restart_recovery',
         reason = 'server_restart_recovery',
         updated_at = ?
     WHERE status = 'running'`,
    [now]
  );
  return {
    recovered: ids.length,
    session_ids: ids,
  };
}

module.exports = {
  saveSimulationCheckpoint,
  getLatestCheckpoint,
  listSimulationCheckpoints,
  getCheckpointById,
  hasCompletedAction,
  recordActionOnce,
  listSessionActions,
  checkAndConsumeBudget,
  checkBudgetPreCall,
  computeRequestHash,
  recordLlmCassette,
  findLlmCassette,
  listLlmCassettes,
  compareReplayTrajectories,
  buildSimulationDiff,
  rejectSimulationDelta,
  recoverInterruptedSimulations,
};
