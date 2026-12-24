const crypto = require('crypto');
const db = require('../db');
const { DomainError } = require('./errors');
const epistemic = require('./epistemic');
const causalGraph = require('./causalGraph');

const ACTOR_TYPES = new Set(['character', 'faction']);
const IMPORTANCE_TIERS = new Set(['primary', 'secondary', 'background']);
const VISIBILITIES = new Set(['hidden', 'clue_only', 'public']);

const DEFAULT_TIER_POLICY = {
  primary: {
    cadenceDays: 1,
    llmCallsPerTick: 1,
    estimatedCostPerCallUsd: 0.004,
    mode: 'high_fidelity',
  },
  secondary: {
    cadenceDays: 5,
    llmCallsPerTick: 1,
    estimatedCostPerCallUsd: 0.0015,
    mode: 'compressed',
  },
  background: {
    cadenceDays: 10,
    llmCallsPerTick: 0,
    estimatedCostPerCallUsd: 0,
    mode: 'deterministic_rule',
  },
};

function isDbLike(candidate) {
  return Boolean(candidate && typeof candidate === 'object' && typeof candidate.get === 'function' && typeof candidate.run === 'function');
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

function parseJson(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function ensureBook(conn, bookId) {
  const id = positiveId(bookId, 'book_id');
  if (!conn.get('SELECT id FROM books WHERE id = ?', [id])) {
    throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404);
  }
  return id;
}

function ensureBranch(conn, bookId, branchId) {
  const bid = positiveId(branchId, 'branch_id', true);
  if (bid === null) return null;
  const row = conn.get('SELECT id FROM timeline_branches WHERE id = ? AND book_id = ?', [bid, bookId]);
  if (!row) throw new DomainError('BRANCH_NOT_FOUND', '时间线分支不存在或不属于当前书籍', 404, { field: 'branch_id' });
  return bid;
}

function resolveActorMeta(conn, bookId, actorType, actorId) {
  if (actorType === 'character') {
    const row = conn.get('SELECT id, name, role FROM characters WHERE id = ? AND book_id = ?', [actorId, bookId]);
    if (!row) throw new DomainError('CHARACTER_NOT_FOUND', `角色 #${actorId} 不存在或不属于当前书籍`, 404);
    return { id: Number(row.id), name: row.name, actor_type: 'character' };
  }
  const row = conn.get(
    'SELECT id, name, entity_type FROM world_entities WHERE id = ? AND book_id = ?',
    [actorId, bookId]
  );
  if (!row) throw new DomainError('WORLD_ENTITY_NOT_FOUND', `势力实体 #${actorId} 不存在或不属于当前书籍`, 404);
  return { id: Number(row.id), name: row.name, actor_type: 'faction', entity_type: row.entity_type };
}

function decorateProfile(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    book_id: Number(row.book_id),
    branch_id: row.branch_id != null ? Number(row.branch_id) : null,
    actor_id: Number(row.actor_id),
    offscreen_enabled: Number(row.offscreen_enabled ?? 1),
    last_tick_day: Number(row.last_tick_day ?? 0),
    last_tick_minute: Number(row.last_tick_minute ?? 0),
    goals: parseJson(row.goals_json, []),
    plans: parseJson(row.plans_json, []),
    resources: parseJson(row.resources_json, {}),
  };
}

function decorateOffscreenEvent(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    book_id: Number(row.book_id),
    branch_id: row.branch_id != null ? Number(row.branch_id) : null,
    actor_id: Number(row.actor_id),
    occurred_day: Number(row.occurred_day),
    occurred_minute: Number(row.occurred_minute ?? 0),
    location_id: row.location_id != null ? Number(row.location_id) : null,
    participants: parseJson(row.participants_json, []),
    resource_deltas: parseJson(row.resource_deltas_json, {}),
    state_deltas: parseJson(row.state_deltas_json, {}),
    llm_calls: Number(row.llm_calls ?? 0),
    estimated_cost_usd: Number(row.estimated_cost_usd ?? 0),
  };
}

function decorateClue(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    book_id: Number(row.book_id),
    branch_id: row.branch_id != null ? Number(row.branch_id) : null,
    offscreen_event_id: Number(row.offscreen_event_id),
    location_id: row.location_id != null ? Number(row.location_id) : null,
    entity_id: row.entity_id != null ? Number(row.entity_id) : null,
    discovered_by: parseJson(row.discovered_by_json, []),
    discovered_at_day: row.discovered_at_day != null ? Number(row.discovered_at_day) : null,
  };
}

function normalizeTier(raw) {
  const val = text(raw).toLowerCase();
  if (!val) return 'secondary';
  if (val === 'core') return 'primary';
  if (val === 'major') return 'secondary';
  if (IMPORTANCE_TIERS.has(val)) return val;
  throw new DomainError('VALIDATION_ERROR', `importance_tier 无效：${raw}（应为 primary/secondary/background）`, 400, { field: 'importance_tier' });
}

function upsertActorEvolutionProfile(dbOrBookId, bookIdOrInput, maybeInput) {
  const usingDb = isDbLike(dbOrBookId);
  const conn = usingDb ? dbOrBookId : db;
  let bookId;
  let input;
  if (usingDb) {
    if (bookIdOrInput && typeof bookIdOrInput === 'object') {
      input = bookIdOrInput;
      bookId = input.book_id ?? input.bookId;
    } else {
      bookId = bookIdOrInput;
      input = maybeInput || {};
    }
  } else {
    bookId = dbOrBookId;
    input = bookIdOrInput || {};
  }

  const bid = ensureBook(conn, bookId);
  const branchId = ensureBranch(conn, bid, input.branch_id ?? input.branchId);
  const actorType = text(input.actor_type ?? input.actorType);
  if (!ACTOR_TYPES.has(actorType)) {
    throw new DomainError('VALIDATION_ERROR', 'actor_type 必须是 character 或 faction', 400, { field: 'actor_type' });
  }
  const actorId = positiveId(input.actor_id ?? input.actorId, 'actor_id');
  resolveActorMeta(conn, bid, actorType, actorId);

  const importanceTier = normalizeTier(input.importance_tier ?? input.importanceTier);
  const offscreenEnabled = input.offscreen_enabled === false || input.offscreen_enabled === 0 || input.offscreenEnabled === false ? 0 : 1;
  const goals = Array.isArray(input.goals) ? input.goals : parseJson(input.goals_json, []);
  const plans = Array.isArray(input.plans) ? input.plans : parseJson(input.plans_json, []);
  const resources = input.resources && typeof input.resources === 'object' && !Array.isArray(input.resources)
    ? input.resources
    : parseJson(input.resources_json, {});
  const lastTickDay = Number(input.last_tick_day ?? input.lastTickDay ?? 0);
  const lastTickMinute = Number(input.last_tick_minute ?? input.lastTickMinute ?? 0);
  const now = new Date().toISOString();

  const existing = conn.get(
    `SELECT id FROM actor_evolution_profiles
     WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0)
       AND actor_type = ? AND actor_id = ?`,
    [bid, branchId, actorType, actorId]
  );

  if (existing) {
    conn.run(
      `UPDATE actor_evolution_profiles
       SET importance_tier = ?,
           offscreen_enabled = ?,
           goals_json = ?,
           plans_json = ?,
           resources_json = ?,
           last_tick_day = ?,
           last_tick_minute = ?,
           updated_at = ?
       WHERE id = ?`,
      [
        importanceTier,
        offscreenEnabled,
        JSON.stringify(goals),
        JSON.stringify(plans),
        JSON.stringify(resources),
        lastTickDay,
        lastTickMinute,
        now,
        existing.id,
      ]
    );
  } else {
    conn.run(
      `INSERT INTO actor_evolution_profiles
       (book_id, branch_id, actor_type, actor_id, importance_tier, offscreen_enabled,
        goals_json, plans_json, resources_json, last_tick_day, last_tick_minute, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bid,
        branchId,
        actorType,
        actorId,
        importanceTier,
        offscreenEnabled,
        JSON.stringify(goals),
        JSON.stringify(plans),
        JSON.stringify(resources),
        lastTickDay,
        lastTickMinute,
        now,
        now,
      ]
    );
  }

  // Sync importance_tier onto base table if present
  if (actorType === 'character') {
    try {
      conn.run('UPDATE characters SET importance_tier = ? WHERE id = ? AND book_id = ?', [importanceTier, actorId, bid]);
    } catch (_) { /* ignore if column absent */ }
  } else {
    try {
      conn.run('UPDATE world_entities SET importance_tier = ? WHERE id = ? AND book_id = ?', [importanceTier, actorId, bid]);
    } catch (_) { /* ignore if column absent */ }
  }

  const row = conn.get(
    `SELECT * FROM actor_evolution_profiles
     WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0)
       AND actor_type = ? AND actor_id = ?`,
    [bid, branchId, actorType, actorId]
  );
  return decorateProfile(row);
}

function listActorEvolutionProfiles(dbOrBookId, bookIdOrFilters, maybeFilters = {}) {
  const usingDb = isDbLike(dbOrBookId);
  const conn = usingDb ? dbOrBookId : db;
  const bookId = usingDb ? bookIdOrFilters : dbOrBookId;
  const filters = usingDb ? (maybeFilters || {}) : (bookIdOrFilters || {});

  const bid = ensureBook(conn, bookId);
  const clauses = ['book_id = ?'];
  const params = [bid];
  const branchId = ensureBranch(conn, bid, filters.branch_id ?? filters.branchId);
  if (branchId != null) {
    clauses.push('(branch_id IS NULL OR branch_id = ?)');
    params.push(branchId);
  } else {
    clauses.push('branch_id IS NULL');
  }
  if (filters.actor_type) {
    clauses.push('actor_type = ?');
    params.push(text(filters.actor_type));
  }
  if (filters.importance_tier) {
    clauses.push('importance_tier = ?');
    params.push(normalizeTier(filters.importance_tier));
  }
  const rows = conn.all(
    `SELECT * FROM actor_evolution_profiles WHERE ${clauses.join(' AND ')} ORDER BY id ASC`,
    params
  );
  if (branchId == null) {
    return rows.map(decorateProfile);
  }
  const byActorKey = new Map();
  for (const row of rows) {
    const key = `${row.actor_type}:${row.actor_id}`;
    const prev = byActorKey.get(key);
    if (!prev || (prev.branch_id == null && row.branch_id != null)) {
      byActorKey.set(key, row);
    }
  }
  return [...byActorKey.values()].map(decorateProfile);
}

function getOffscreenWatermark(dbOrBookId, bookIdOrOptions, maybeOptions = {}) {
  const usingDb = isDbLike(dbOrBookId);
  const conn = usingDb ? dbOrBookId : db;
  let bookId;
  let options;
  if (usingDb) {
    if (bookIdOrOptions && typeof bookIdOrOptions === 'object') {
      options = bookIdOrOptions;
      bookId = options.book_id ?? options.bookId;
    } else {
      bookId = bookIdOrOptions;
      options = maybeOptions || {};
    }
  } else {
    bookId = dbOrBookId;
    options = bookIdOrOptions || {};
  }

  const bid = ensureBook(conn, bookId);
  const branchId = ensureBranch(conn, bid, options.branch_id ?? options.branchId);
  const scopeKey = text(options.scope_key ?? options.scopeKey) || 'global';
  const row = conn.get(
    `SELECT * FROM offscreen_watermarks
     WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0) AND scope_key = ?`,
    [bid, branchId, scopeKey]
  );
  if (!row) {
    return {
      book_id: bid,
      branch_id: branchId,
      scope_key: scopeKey,
      last_processed_day: 0,
      last_processed_minute: 0,
      last_event_id: null,
      updated_at: null,
    };
  }
  return {
    ...row,
    id: Number(row.id),
    book_id: Number(row.book_id),
    branch_id: row.branch_id != null ? Number(row.branch_id) : null,
    last_processed_day: Number(row.last_processed_day ?? 0),
    last_processed_minute: Number(row.last_processed_minute ?? 0),
    last_event_id: row.last_event_id != null ? Number(row.last_event_id) : null,
  };
}

function listOffscreenWatermarks(dbOrBookId, bookIdOrFilters, maybeFilters = {}) {
  const usingDb = isDbLike(dbOrBookId);
  const conn = usingDb ? dbOrBookId : db;
  const bookId = usingDb ? bookIdOrFilters : dbOrBookId;
  const filters = usingDb ? (maybeFilters || {}) : (bookIdOrFilters || {});
  const bid = ensureBook(conn, bookId);
  const branchId = ensureBranch(conn, bid, filters.branch_id ?? filters.branchId);
  return conn.all(
    `SELECT * FROM offscreen_watermarks
     WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0)
     ORDER BY scope_key ASC`,
    [bid, branchId]
  );
}

function listOffscreenEvents(dbOrBookId, bookIdOrFilters, maybeFilters = {}) {
  const usingDb = isDbLike(dbOrBookId);
  const conn = usingDb ? dbOrBookId : db;
  const bookId = usingDb ? bookIdOrFilters : dbOrBookId;
  const filters = usingDb ? (maybeFilters || {}) : (bookIdOrFilters || {});
  const bid = ensureBook(conn, bookId);
  const branchId = ensureBranch(conn, bid, filters.branch_id ?? filters.branchId);
  const clauses = ['book_id = ?'];
  const params = [bid];
  if (branchId != null) {
    clauses.push('(branch_id IS NULL OR branch_id = ?)');
    params.push(branchId);
  } else {
    clauses.push('branch_id IS NULL');
  }
  if (filters.location_id !== undefined && filters.location_id !== '') {
    clauses.push('location_id = ?');
    params.push(positiveId(filters.location_id, 'location_id'));
  }
  if (filters.actor_type) {
    clauses.push('actor_type = ?');
    params.push(text(filters.actor_type));
  }
  if (filters.actor_id !== undefined && filters.actor_id !== '') {
    clauses.push('actor_id = ?');
    params.push(positiveId(filters.actor_id, 'actor_id'));
  }
  return conn.all(
    `SELECT * FROM offscreen_events WHERE ${clauses.join(' AND ')} ORDER BY occurred_day ASC, occurred_minute ASC, id ASC`,
    params
  ).map(decorateOffscreenEvent);
}

function listOffscreenClues(dbOrBookId, bookIdOrFilters, maybeFilters = {}) {
  const usingDb = isDbLike(dbOrBookId);
  const conn = usingDb ? dbOrBookId : db;
  const bookId = usingDb ? bookIdOrFilters : dbOrBookId;
  const filters = usingDb ? (maybeFilters || {}) : (bookIdOrFilters || {});
  const bid = ensureBook(conn, bookId);
  const branchId = ensureBranch(conn, bid, filters.branch_id ?? filters.branchId);
  const clauses = ['c.book_id = ?'];
  const params = [bid];
  if (branchId != null) {
    clauses.push('(c.branch_id IS NULL OR c.branch_id = ?)');
    params.push(branchId);
  } else {
    clauses.push('c.branch_id IS NULL');
  }
  if (filters.location_id !== undefined && filters.location_id !== '') {
    clauses.push('c.location_id = ?');
    params.push(positiveId(filters.location_id, 'location_id'));
  }
  return conn.all(
    `SELECT c.*, e.occurred_day, e.occurred_minute, e.action_type, e.summary AS event_summary, e.visibility
     FROM offscreen_clues c
     JOIN offscreen_events e ON e.id = c.offscreen_event_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY e.occurred_day ASC, c.id ASC`,
    params
  ).map(decorateClue);
}

function buildDeterministicStep({ profile, actorMeta, day, tierConfig, protagonistLocationId }) {
  const plans = Array.isArray(profile.plans) ? profile.plans : [];
  const activePlan = plans.find(p => p && p.status !== 'completed') || plans[0] || null;
  const planTitle = activePlan
    ? (typeof activePlan === 'string' ? activePlan : (activePlan.title || activePlan.action || activePlan.name || '自主推进计划'))
    : '常规势力运作';
  const locationId = (activePlan && activePlan.location_id != null ? Number(activePlan.location_id) : null)
    ?? protagonistLocationId
    ?? null;
  const actionType = (activePlan && activePlan.action_type) || (profile.actor_type === 'faction' ? 'faction_plan_step' : 'character_plan_step');

  const resourceDeltas = {};
  if (activePlan && activePlan.resource_deltas && typeof activePlan.resource_deltas === 'object') {
    for (const [k, v] of Object.entries(activePlan.resource_deltas)) {
      const n = Number(v);
      if (Number.isFinite(n)) resourceDeltas[k] = n;
    }
  } else if (profile.resources && typeof profile.resources === 'object') {
    const keys = Object.keys(profile.resources);
    if (keys.length > 0) {
      const k = keys[0];
      resourceDeltas[k] = profile.actor_type === 'faction' ? 10 : -1;
    }
  }

  const stateDeltas = activePlan && activePlan.state_deltas && typeof activePlan.state_deltas === 'object'
    ? { ...activePlan.state_deltas }
    : { last_plan_progress: `day_${day}:${planTitle}` };

  const visibility = activePlan && VISIBILITIES.has(activePlan.visibility) ? activePlan.visibility : 'clue_only';
  const participants = Array.isArray(activePlan?.participants) && activePlan.participants.length
    ? activePlan.participants
    : [{ actor_type: profile.actor_type, actor_id: profile.actor_id, name: actorMeta.name }];

  const clueText = activePlan?.clue_text
    || `第${day}日留下的痕迹：${actorMeta.name}执行了「${planTitle}」`;

  return {
    action_type: actionType,
    summary: `第${day}日，${actorMeta.name}在后台推进「${planTitle}」`,
    occurred_day: day,
    occurred_minute: Number(activePlan?.occurred_minute ?? 480),
    location_id: locationId,
    participants,
    resource_deltas: resourceDeltas,
    state_deltas: stateDeltas,
    visibility,
    clue_text: clueText,
    llm_calls: tierConfig.llmCallsPerTick,
    estimated_cost_usd: Math.round(tierConfig.llmCallsPerTick * tierConfig.estimatedCostPerCallUsd * 1000000) / 1000000,
  };
}

function runOffscreenEvolution(dbOrOptions, maybeOptions) {
  const usingDb = isDbLike(dbOrOptions);
  const conn = usingDb ? dbOrOptions : db;
  const options = usingDb ? (maybeOptions || {}) : (dbOrOptions || {});

  const bid = ensureBook(conn, options.bookId ?? options.book_id);
  const branchId = ensureBranch(conn, bid, options.branchId ?? options.branch_id);
  const fromDay = Math.max(1, Number(options.fromDay ?? options.from_day ?? 1));
  const toDay = Math.max(fromDay, Number(options.toDay ?? options.to_day ?? fromDay));
  const offscreenEnabled = options.offscreenEnabled !== false && options.offscreen_enabled !== false;
  const scopeKey = text(options.scopeKey ?? options.scope_key) || 'global';
  const protagonistId = options.protagonistId ?? options.protagonist_id ?? null;
  const protagonistLocationId = options.protagonistLocationId ?? options.protagonist_location_id ?? null;
  const excludeActorIds = new Set(
    Array.isArray(options.excludeActorIds ?? options.exclude_actor_ids)
      ? (options.excludeActorIds ?? options.exclude_actor_ids).map(String)
      : []
  );
  const stepHandler = typeof options.stepHandler === 'function' ? options.stepHandler : null;

  const tierPolicy = {
    primary: { ...DEFAULT_TIER_POLICY.primary, ...(options.tierPolicy?.primary || {}) },
    secondary: { ...DEFAULT_TIER_POLICY.secondary, ...(options.tierPolicy?.secondary || {}) },
    background: { ...DEFAULT_TIER_POLICY.background, ...(options.tierPolicy?.background || {}) },
  };

  if (!offscreenEnabled) {
    return {
      book_id: bid,
      branch_id: branchId,
      scope_key: scopeKey,
      offscreen_enabled: false,
      executed: false,
      skipped_by_watermark: false,
      from_day: fromDay,
      to_day: toDay,
      effective_from_day: null,
      events: [],
      clues: [],
      llm_calls: 0,
      estimated_cost_usd: 0,
      tier_breakdown: { primary: 0, secondary: 0, background: 0 },
      watermark: getOffscreenWatermark(conn, bid, { branchId, scopeKey }),
    };
  }

  const watermark = getOffscreenWatermark(conn, bid, { branchId, scopeKey });
  const effectiveFromDay = Math.max(fromDay, watermark.last_processed_day + 1);
  if (effectiveFromDay > toDay) {
    return {
      book_id: bid,
      branch_id: branchId,
      scope_key: scopeKey,
      offscreen_enabled: true,
      executed: false,
      skipped_by_watermark: true,
      from_day: fromDay,
      to_day: toDay,
      effective_from_day: effectiveFromDay,
      events: [],
      clues: [],
      llm_calls: 0,
      estimated_cost_usd: 0,
      tier_breakdown: { primary: 0, secondary: 0, background: 0 },
      watermark,
    };
  }

  const profiles = listActorEvolutionProfiles(conn, bid, { branchId })
    .filter(p => p.offscreen_enabled === 1)
    .filter(p => !(p.actor_type === 'character' && protagonistId != null && Number(p.actor_id) === Number(protagonistId)))
    .filter(p => !excludeActorIds.has(`${p.actor_type}:${p.actor_id}`) && !excludeActorIds.has(String(p.actor_id)));

  const createdEvents = [];
  const createdClues = [];
  let totalLlmCalls = 0;
  let totalCostUsd = 0;
  const tierBreakdown = { primary: 0, secondary: 0, background: 0 };
  let lastEventId = watermark.last_event_id;
  const now = new Date().toISOString();

  const runWork = () => {
    for (const profile of profiles) {
      const tier = IMPORTANCE_TIERS.has(profile.importance_tier) ? profile.importance_tier : 'secondary';
      const tierConfig = tierPolicy[tier] || DEFAULT_TIER_POLICY.secondary;
      const cadence = Math.max(1, Number(tierConfig.cadenceDays || 1));
      const actorMeta = resolveActorMeta(conn, bid, profile.actor_type, profile.actor_id);
      const currentResources = { ...(profile.resources || {}) };

      for (let day = effectiveFromDay; day <= toDay; day += 1) {
        const offset = day - fromDay;
        if (offset % cadence !== 0 && day !== toDay) continue;

        const idempotencyKey = `offscreen:${bid}:${branchId ?? 0}:${scopeKey}:${profile.actor_type}:${profile.actor_id}:d${day}`;
        const existingEvent = conn.get('SELECT id FROM offscreen_events WHERE idempotency_key = ?', [idempotencyKey]);
        if (existingEvent) continue;

        const step = stepHandler
          ? stepHandler({
            profile: { ...profile, resources: { ...currentResources } },
            actor: actorMeta,
            day,
            tier,
            tierConfig,
            protagonistLocationId,
          })
          : buildDeterministicStep({ profile: { ...profile, resources: currentResources }, actorMeta, day, tierConfig, protagonistLocationId });

        if (!step) continue;

        const resourceDeltas = step.resource_deltas && typeof step.resource_deltas === 'object' ? step.resource_deltas : {};
        for (const [k, delta] of Object.entries(resourceDeltas)) {
          const prevVal = Number(currentResources[k] ?? 0);
          const d = Number(delta);
          if (Number.isFinite(d)) {
            currentResources[k] = Math.max(0, Math.round((prevVal + d) * 10000) / 10000);
          }
        }

        const stateDeltas = step.state_deltas && typeof step.state_deltas === 'object' ? step.state_deltas : {};
        const participants = Array.isArray(step.participants) ? step.participants : [{ actor_type: profile.actor_type, actor_id: profile.actor_id }];
        const visibility = VISIBILITIES.has(step.visibility) ? step.visibility : 'clue_only';
        const llmCalls = tier === 'background' ? 0 : Math.max(0, Number(step.llm_calls ?? tierConfig.llmCallsPerTick ?? 0));
        const costUsd = tier === 'background'
          ? 0
          : Math.max(0, Number(step.estimated_cost_usd ?? (llmCalls * tierConfig.estimatedCostPerCallUsd)));

        const insertedEv = conn.run(
          `INSERT INTO offscreen_events
           (book_id, branch_id, actor_type, actor_id, action_type, summary,
            occurred_day, occurred_minute, location_id, participants_json,
            resource_deltas_json, state_deltas_json, origin, visibility,
            tier_used, llm_calls, estimated_cost_usd, idempotency_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'offscreen', ?, ?, ?, ?, ?, ?)`,
          [
            bid,
            branchId,
            profile.actor_type,
            profile.actor_id,
            text(step.action_type) || 'autonomous_action',
            text(step.summary) || `${actorMeta.name} 后台行动`,
            day,
            Number(step.occurred_minute ?? 480),
            step.location_id != null ? Number(step.location_id) : null,
            JSON.stringify(participants),
            JSON.stringify(resourceDeltas),
            JSON.stringify(stateDeltas),
            visibility,
            tier,
            llmCalls,
            costUsd,
            idempotencyKey,
            now,
          ]
        );
        const eventId = Number(insertedEv.lastInsertRowid);
        lastEventId = eventId;
        const evRow = decorateOffscreenEvent(conn.get('SELECT * FROM offscreen_events WHERE id = ?', [eventId]));
        createdEvents.push(evRow);
        totalLlmCalls += llmCalls;
        totalCostUsd += costUsd;
        tierBreakdown[tier] = (tierBreakdown[tier] || 0) + 1;

        // Generate visible clue at occurrence location for clue_only/public events
        if (visibility !== 'hidden' && (step.clue_text || step.summary)) {
          const insertedClue = conn.run(
            `INSERT INTO offscreen_clues
             (book_id, branch_id, offscreen_event_id, location_id, entity_id,
              clue_text, discovered_by_json, discovered_at_day, created_at)
             VALUES (?, ?, ?, ?, ?, ?, '[]', NULL, ?)`,
            [
              bid,
              branchId,
              eventId,
              step.location_id != null ? Number(step.location_id) : null,
              profile.actor_type === 'faction' ? profile.actor_id : (step.entity_id != null ? Number(step.entity_id) : null),
              text(step.clue_text) || text(step.summary),
              now,
            ]
          );
          const clueRow = decorateClue(conn.get('SELECT * FROM offscreen_clues WHERE id = ?', [insertedClue.lastInsertRowid]));
          createdClues.push(clueRow);
        }
      }

      if (branchId != null && profile.branch_id == null) {
        const existingBranchProfile = conn.get(
          `SELECT id FROM actor_evolution_profiles
           WHERE book_id = ? AND branch_id = ? AND actor_type = ? AND actor_id = ?`,
          [bid, branchId, profile.actor_type, profile.actor_id]
        );
        if (existingBranchProfile) {
          conn.run(
            `UPDATE actor_evolution_profiles
             SET resources_json = ?, last_tick_day = ?, last_tick_minute = 1439, updated_at = ?
             WHERE id = ?`,
            [JSON.stringify(currentResources), toDay, now, existingBranchProfile.id]
          );
        } else {
          conn.run(
            `INSERT INTO actor_evolution_profiles
             (book_id, branch_id, actor_type, actor_id, importance_tier, offscreen_enabled,
              goals_json, plans_json, resources_json, last_tick_day, last_tick_minute, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1439, ?, ?)`,
            [
              bid,
              branchId,
              profile.actor_type,
              profile.actor_id,
              profile.importance_tier,
              profile.offscreen_enabled,
              JSON.stringify(Array.isArray(profile.goals) ? profile.goals : []),
              JSON.stringify(Array.isArray(profile.plans) ? profile.plans : []),
              JSON.stringify(currentResources),
              toDay,
              now,
              now,
            ]
          );
        }
      } else {
        conn.run(
          `UPDATE actor_evolution_profiles
           SET resources_json = ?, last_tick_day = ?, last_tick_minute = 1439, updated_at = ?
           WHERE id = ?`,
          [JSON.stringify(currentResources), toDay, now, profile.id]
        );
      }
    }

    // Update watermark idempotently
    const existingWm = conn.get(
      `SELECT id FROM offscreen_watermarks
       WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0) AND scope_key = ?`,
      [bid, branchId, scopeKey]
    );
    if (existingWm) {
      conn.run(
        `UPDATE offscreen_watermarks
         SET last_processed_day = ?, last_processed_minute = 1439, last_event_id = ?, updated_at = ?
         WHERE id = ?`,
        [toDay, lastEventId, now, existingWm.id]
      );
    } else {
      conn.run(
        `INSERT INTO offscreen_watermarks
         (book_id, branch_id, scope_key, last_processed_day, last_processed_minute, last_event_id, updated_at)
         VALUES (?, ?, ?, ?, 1439, ?, ?)`,
        [bid, branchId, scopeKey, toDay, lastEventId, now]
      );
    }
  };

  const alreadyInTx = Boolean(options._inSavepoint) || (typeof conn.inTransaction === 'function' && conn.inTransaction());
  if (!alreadyInTx && typeof conn.transaction === 'function') {
    conn.transaction(runWork);
  } else {
    runWork();
  }

  createdEvents.sort((a, b) => (a.occurred_day - b.occurred_day) || (a.occurred_minute - b.occurred_minute) || (a.id - b.id));

  return {
    book_id: bid,
    branch_id: branchId,
    scope_key: scopeKey,
    offscreen_enabled: true,
    executed: true,
    skipped_by_watermark: false,
    from_day: fromDay,
    to_day: toDay,
    effective_from_day: effectiveFromDay,
    events: createdEvents,
    clues: createdClues,
    llm_calls: totalLlmCalls,
    estimated_cost_usd: Math.round(totalCostUsd * 1000000) / 1000000,
    tier_breakdown: tierBreakdown,
    watermark: getOffscreenWatermark(conn, bid, { branchId, scopeKey }),
  };
}

function ensureOffscreenEventStoryAnchor(conn, bookId, branchId, clueOrEventRow) {
  const offscreenEventId = Number(clueOrEventRow.offscreen_event_id ?? clueOrEventRow.id);
  const titlePrefix = `[offscreen_event:${offscreenEventId}]`;
  const existing = conn.get(
    `SELECT id FROM story_events
     WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0)
       AND origin = 'offscreen' AND title LIKE ?
     ORDER BY id ASC LIMIT 1`,
    [bookId, branchId, `${titlePrefix}%`]
  );
  if (existing) return Number(existing.id);

  const summary = text(clueOrEventRow.event_summary || clueOrEventRow.summary || clueOrEventRow.clue_text)
    || `离场演化事件 #${offscreenEventId}`;
  const title = `${titlePrefix} ${summary}`.slice(0, 180);
  const occurredDay = Number(clueOrEventRow.occurred_day ?? 1);
  const now = new Date().toISOString();
  const res = conn.run(
    `INSERT INTO story_events
     (book_id, branch_id, title, summary, chapter_id, story_time_order, narrative_sequence,
      importance, origin, created_by, created_at)
     VALUES (?, ?, ?, ?, NULL, ?, 0, 'normal', 'offscreen', 'offscreen_engine', ?)`,
    [bookId, branchId, title, summary, occurredDay, now]
  );
  return Number(res.lastInsertRowid);
}

function discoverOffscreenClues(dbOrOptions, maybeOptions) {
  const usingDb = isDbLike(dbOrOptions);
  const conn = usingDb ? dbOrOptions : db;
  const options = usingDb ? (maybeOptions || {}) : (dbOrOptions || {});

  const bid = ensureBook(conn, options.bookId ?? options.book_id);
  const branchId = ensureBranch(conn, bid, options.branchId ?? options.branch_id);
  const characterId = positiveId(options.characterId ?? options.character_id, 'character_id');
  const char = conn.get('SELECT id, name FROM characters WHERE id = ? AND book_id = ?', [characterId, bid]);
  if (!char) throw new DomainError('CHARACTER_NOT_FOUND', '人物不存在或不属于当前书籍', 404);
  const locationId = positiveId(options.locationId ?? options.location_id, 'location_id', true);
  const currentDay = options.currentDay ?? options.current_day ?? null;

  const clauses = ['c.book_id = ?', "e.visibility IN ('clue_only', 'public')"];
  const params = [bid];
  if (branchId != null) {
    clauses.push('c.branch_id = ?');
    params.push(branchId);
  } else {
    clauses.push('c.branch_id IS NULL');
  }
  if (locationId != null) {
    clauses.push('c.location_id = ?');
    params.push(locationId);
  }
  if (currentDay != null) {
    clauses.push('e.occurred_day <= ?');
    params.push(Number(currentDay));
  }

  const clueRows = conn.all(
    `SELECT c.*, e.occurred_day, e.occurred_minute, e.action_type, e.summary AS event_summary,
            e.actor_type, e.actor_id, e.visibility
     FROM offscreen_clues c
     JOIN offscreen_events e ON e.id = c.offscreen_event_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY e.occurred_day ASC, c.id ASC`,
    params
  );

  const newlyDiscovered = [];
  const createdBeliefs = [];

  for (const row of clueRows) {
    const discoveredBy = parseJson(row.discovered_by_json, []);
    const list = Array.isArray(discoveredBy) ? discoveredBy.map(Number) : [];
    if (list.includes(characterId)) continue;

    list.push(characterId);
    const discoveredAtDay = currentDay != null ? Number(currentDay) : Number(row.occurred_day);
    conn.run(
      'UPDATE offscreen_clues SET discovered_by_json = ?, discovered_at_day = COALESCE(discovered_at_day, ?) WHERE id = ?',
      [JSON.stringify(list), discoveredAtDay, row.id]
    );

    const factKey = `offscreen_event:${row.offscreen_event_id}`;
    const beliefRes = epistemic.commitBeliefViaLedger(bid, {
      character_id: characterId,
      subject_kind: 'world_entity_state',
      subject_ref: row.entity_id != null ? String(row.entity_id) : (row.location_id != null ? String(row.location_id) : String(row.offscreen_event_id)),
      fact_key: factKey,
      status: 'known',
      belief_claim: row.clue_text || row.event_summary,
      branch_id: branchId,
      story_time_order: discoveredAtDay,
      confidence: 0.9,
      note: `主角在地点 #${locationId ?? '未知'} 通过可见线索了解离场变化`,
      revision_reason: 'clue_discovered',
      last_recalled_day: discoveredAtDay,
    }, 'offscreen_discovery');

    let anchorEventId = null;
    const discoveryEventId = beliefRes?.event_id != null ? Number(beliefRes.event_id) : null;
    if (discoveryEventId != null) {
      try {
        anchorEventId = ensureOffscreenEventStoryAnchor(conn, bid, branchId, row);
        causalGraph.createCausalEdge(bid, {
          source_event_id: anchorEventId,
          target_event_id: discoveryEventId,
          edge_type: 'enables',
          branch_id: branchId,
          actor_character_id: characterId,
          precondition_key: factKey,
          note: `离场事件 #${row.offscreen_event_id} 留下线索并促成角色 #${characterId} 认知更新`,
        });
      } catch (err) {
        if (err?.code !== 'CAUSAL_EDGE_EXISTS') {
          throw err;
        }
      }
    }

    newlyDiscovered.push({
      ...decorateClue({
        ...row,
        discovered_by_json: JSON.stringify(list),
        discovered_at_day: discoveredAtDay,
      }),
      offscreen_anchor_event_id: anchorEventId,
      discovery_event_id: discoveryEventId,
    });
    createdBeliefs.push(beliefRes.belief);
  }

  return {
    book_id: bid,
    branch_id: branchId,
    character_id: characterId,
    location_id: locationId,
    current_day: currentDay != null ? Number(currentDay) : null,
    discovered_count: newlyDiscovered.length,
    clues: newlyDiscovered,
    beliefs: createdBeliefs,
  };
}

function compareOffscreenEvolution(dbOrOptions, maybeOptions) {
  const usingDb = isDbLike(dbOrOptions);
  const conn = usingDb ? dbOrOptions : db;
  const options = usingDb ? (maybeOptions || {}) : (dbOrOptions || {});
  const bid = ensureBook(conn, options.bookId ?? options.book_id);
  const branchId = ensureBranch(conn, bid, options.branchId ?? options.branch_id);

  // Run paired comparisons inside SQLite SAVEPOINTs so the main DB state is NEVER mutated
  function runInRollbackSandbox(runOpts) {
    const sp = `offscreen_cmp_${crypto.randomBytes(6).toString('hex')}`;
    conn.exec(`SAVEPOINT ${sp}`);
    try {
      const result = runOffscreenEvolution(conn, {
        ...runOpts,
        _inSavepoint: true,
        bookId: bid,
        branchId,
        scopeKey: `${options.scopeKey || 'compare'}_${sp}`,
      });
      const profilesAfter = listActorEvolutionProfiles(conn, bid, { branchId });
      return {
        llm_calls: result.llm_calls,
        estimated_cost_usd: result.estimated_cost_usd,
        event_count: result.events.length,
        clue_count: result.clues.length,
        tier_breakdown: result.tier_breakdown,
        events: result.events,
        resources_by_actor: Object.fromEntries(
          profilesAfter.map(p => [`${p.actor_type}:${p.actor_id}`, p.resources])
        ),
      };
    } finally {
      conn.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      conn.exec(`RELEASE SAVEPOINT ${sp}`);
    }
  }

  const enabledRun = runInRollbackSandbox({ ...options, offscreenEnabled: true });
  const disabledRun = runInRollbackSandbox({ ...options, offscreenEnabled: false });

  let intermediaryAblation = null;
  const removeIntermediaryId = options.removeIntermediaryId ?? options.remove_intermediary_id;
  if (removeIntermediaryId !== undefined && removeIntermediaryId !== null && removeIntermediaryId !== '') {
    const ablatedRun = runInRollbackSandbox({
      ...options,
      offscreenEnabled: true,
      excludeActorIds: [String(removeIntermediaryId)],
    });
    intermediaryAblation = {
      removed_actor: String(removeIntermediaryId),
      with_intermediary_events: enabledRun.event_count,
      without_intermediary_events: ablatedRun.event_count,
      event_count_delta: enabledRun.event_count - ablatedRun.event_count,
      cost_delta_usd: Math.round((enabledRun.estimated_cost_usd - ablatedRun.estimated_cost_usd) * 1000000) / 1000000,
      resources_without_intermediary: ablatedRun.resources_by_actor,
    };
  }

  return {
    book_id: bid,
    branch_id: branchId,
    enabled: enabledRun,
    disabled: disabledRun,
    delta: {
      event_count_diff: enabledRun.event_count - disabledRun.event_count,
      clue_count_diff: enabledRun.clue_count - disabledRun.clue_count,
      llm_calls_diff: enabledRun.llm_calls - disabledRun.llm_calls,
      estimated_cost_usd_diff: Math.round((enabledRun.estimated_cost_usd - disabledRun.estimated_cost_usd) * 1000000) / 1000000,
    },
    ...(intermediaryAblation ? { intermediary_ablation: intermediaryAblation } : {}),
  };
}

module.exports = {
  ACTOR_TYPES,
  IMPORTANCE_TIERS,
  VISIBILITIES,
  DEFAULT_TIER_POLICY,
  upsertActorEvolutionProfile,
  listActorEvolutionProfiles,
  getOffscreenWatermark,
  listOffscreenWatermarks,
  listOffscreenEvents,
  listOffscreenClues,
  runOffscreenEvolution,
  discoverOffscreenClues,
  compareOffscreenEvolution,
};
