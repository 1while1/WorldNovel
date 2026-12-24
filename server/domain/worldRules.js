const db = require('../db');
const anchors = require('../evidence/anchors');
const graphIndex = require('../evidence/graphIndex');
const {
  validateCustomGuardConfig,
  validateConsequenceRuleConfig,
  evaluateCustomGuard,
  findShortestPassablePath,
} = require('./customGuardEvaluator');
const { DomainError } = require('./errors');

const RULE_TYPES = new Set([
  'enum_membership',
  'unique_item_owner',
  'entity_ref_exists',
  'life_status_guard',
  'custom_guard',
  'consequence_rule',
]);
const ENFORCEMENTS = new Set(['block', 'warn']);
const SEVERITIES = new Set(['high', 'medium', 'low']);

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function positiveId(value, field) {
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

function parseJson(value, fallback = null) {
  try { return JSON.parse(value); } catch (_) { return fallback; }
}

function hydrateRule(row) {
  if (!row) return null;
  return {
    ...row,
    config: parseJson(row.config_json, {}) || {},
    enabled: Boolean(row.enabled),
  };
}

function parseOptionalBoolean(value, field = 'enabled') {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 0) return false;
    if (value === 1) return true;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'false' || normalized === '0') return false;
  if (normalized === 'true' || normalized === '1') return true;
  throw new DomainError('VALIDATION_ERROR', `${field} 必须是布尔值`, 400, { field });
}

function listRules(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const clauses = ['book_id = ?'];
  const params = [bid];
  const enabled = parseOptionalBoolean(filters.enabled, 'enabled');
  if (enabled !== undefined) {
    clauses.push('enabled = ?');
    params.push(enabled ? 1 : 0);
  }
  if (filters.rule_type) {
    clauses.push('rule_type = ?');
    params.push(text(filters.rule_type));
  }
  return db.all(
    `SELECT * FROM world_rules WHERE ${clauses.join(' AND ')} ORDER BY id`,
    params
  ).map(hydrateRule);
}

function getRule(bookId, ruleId) {
  const bid = ensureBook(bookId);
  const id = positiveId(ruleId, 'rule_id');
  const row = db.get('SELECT * FROM world_rules WHERE id = ? AND book_id = ?', [id, bid]);
  if (!row) throw new DomainError('WORLD_RULE_NOT_FOUND', '世界规则不存在', 404);
  return hydrateRule(row);
}

function createRule(bookId, input = {}) {
  const bid = ensureBook(bookId);
  const ruleKey = text(input.rule_key);
  const name = text(input.name);
  const ruleType = text(input.rule_type);
  const enforcement = text(input.enforcement) || 'block';
  const severity = text(input.severity) || 'high';
  if (!/^[a-z][a-z0-9_]*$/.test(ruleKey)) {
    throw new DomainError('VALIDATION_ERROR', 'rule_key 无效', 400, { field: 'rule_key' });
  }
  if (!name) throw new DomainError('VALIDATION_ERROR', '规则名称不能为空', 400, { field: 'name' });
  if (!RULE_TYPES.has(ruleType)) {
    throw new DomainError('VALIDATION_ERROR', 'rule_type 无效', 400, { field: 'rule_type' });
  }
  if (!ENFORCEMENTS.has(enforcement)) {
    throw new DomainError('VALIDATION_ERROR', 'enforcement 无效', 400, { field: 'enforcement' });
  }
  if (!SEVERITIES.has(severity)) {
    throw new DomainError('VALIDATION_ERROR', 'severity 无效', 400, { field: 'severity' });
  }
  let config = input.config && typeof input.config === 'object' && !Array.isArray(input.config) ? input.config : {};
  if (ruleType === 'custom_guard') {
    const check = validateCustomGuardConfig(input.config);
    if (!check.valid) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `custom_guard 配置无效：${check.errors[0]}`,
        400,
        { field: 'config', errors: check.errors }
      );
    }
    config = check.normalized;
  } else if (ruleType === 'consequence_rule') {
    const check = validateConsequenceRuleConfig(input.config);
    if (!check.valid) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `consequence_rule 配置无效：${check.errors[0]}`,
        400,
        { field: 'config', errors: check.errors }
      );
    }
    config = check.normalized;
  }
  const time = new Date().toISOString();
  try {
    const createWork = () => {
      const res = db.run(
        `INSERT INTO world_rules
         (book_id, rule_key, name, description, rule_type, config_json, enforcement, severity, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          bid,
          ruleKey,
          name,
          text(input.description),
          ruleType,
          JSON.stringify(config),
          enforcement,
          severity,
          input.enabled === false ? 0 : 1,
          time,
          time,
        ]
      );
      graphIndex.syncWorldRule(bid, res.lastInsertRowid);
      return res.lastInsertRowid;
    };
    const ruleId = db.inTransaction() ? createWork() : db.transaction(createWork);
    return getRule(bid, ruleId);
  } catch (err) {
    if (/UNIQUE/.test(err.message)) {
      throw new DomainError('WORLD_RULE_EXISTS', '规则 key 已经存在', 409);
    }
    throw err;
  }
}

function updateRule(bookId, ruleId, patch = {}) {
  const existing = getRule(bookId, ruleId);
  const fields = [];
  const params = [];
  if (patch.name !== undefined) {
    const name = text(patch.name);
    if (!name) throw new DomainError('VALIDATION_ERROR', '规则名称不能为空', 400, { field: 'name' });
    fields.push('name = ?');
    params.push(name);
  }
  if (patch.description !== undefined) {
    fields.push('description = ?');
    params.push(text(patch.description));
  }
  if (patch.config !== undefined) {
    if (!patch.config || typeof patch.config !== 'object' || Array.isArray(patch.config)) {
      throw new DomainError('VALIDATION_ERROR', 'config 必须是对象', 400, { field: 'config' });
    }
    let nextConfig = patch.config;
    if (existing.rule_type === 'custom_guard') {
      const check = validateCustomGuardConfig(patch.config);
      if (!check.valid) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `custom_guard 配置无效：${check.errors[0]}`,
          400,
          { field: 'config', errors: check.errors }
        );
      }
      nextConfig = check.normalized;
    } else if (existing.rule_type === 'consequence_rule') {
      const check = validateConsequenceRuleConfig(patch.config);
      if (!check.valid) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `consequence_rule 配置无效：${check.errors[0]}`,
          400,
          { field: 'config', errors: check.errors }
        );
      }
      nextConfig = check.normalized;
    }
    fields.push('config_json = ?');
    params.push(JSON.stringify(nextConfig));
  }
  if (patch.enforcement !== undefined) {
    const enforcement = text(patch.enforcement);
    if (!ENFORCEMENTS.has(enforcement)) {
      throw new DomainError('VALIDATION_ERROR', 'enforcement 无效', 400, { field: 'enforcement' });
    }
    fields.push('enforcement = ?');
    params.push(enforcement);
  }
  if (patch.severity !== undefined) {
    const severity = text(patch.severity);
    if (!SEVERITIES.has(severity)) {
      throw new DomainError('VALIDATION_ERROR', 'severity 无效', 400, { field: 'severity' });
    }
    fields.push('severity = ?');
    params.push(severity);
  }
  if (patch.enabled !== undefined) {
    fields.push('enabled = ?');
    params.push(patch.enabled ? 1 : 0);
  }
  if (!fields.length) return existing;
  fields.push('updated_at = ?');
  params.push(new Date().toISOString(), existing.id, existing.book_id);
  const updateWork = () => {
    db.run(`UPDATE world_rules SET ${fields.join(', ')} WHERE id = ? AND book_id = ?`, params);
    graphIndex.syncWorldRule(existing.book_id, existing.id);
  };
  if (db.inTransaction()) updateWork();
  else db.transaction(updateWork);
  return getRule(existing.book_id, existing.id);
}

function deleteRule(bookId, ruleId) {
  const existing = getRule(bookId, ruleId);
  const deleteWork = () => {
    db.run('DELETE FROM world_rules WHERE id = ? AND book_id = ?', [existing.id, existing.book_id]);
    graphIndex.deleteWorldRule(existing.book_id, existing.id);
  };
  if (db.inTransaction()) deleteWork();
  else db.transaction(deleteWork);
  return { ok: true };
}

function activeRulesByType(bookId, ruleType) {
  const exists = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'world_rules'");
  if (!exists) return [];
  return db.all(
    'SELECT * FROM world_rules WHERE book_id = ? AND rule_type = ? AND enabled = 1 ORDER BY id',
    [bookId, ruleType]
  ).map(hydrateRule);
}

function isRuleBlocking(bookId, ruleType) {
  const rules = activeRulesByType(bookId, ruleType);
  if (!rules.length) {
    // Default strict for enum_membership even on books created without seedBook
    return ruleType === 'enum_membership';
  }
  return rules.some(r => r.enforcement === 'block');
}

// ---- Helper: verify entity_ref target exists and is not archived ----

function parseRefTargetId(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const match = trimmed.match(/^(?:character|entity|location|faction|item|rule|lore):(\d+)$/);
    if (match) return Number(match[1]);
  }
  if (typeof value === 'object' && value.id != null) {
    const id = Number(value.id);
    if (Number.isInteger(id) && id > 0) return id;
  }
  return NaN;
}

function checkEntityRefTarget(bookId, targetType, value) {
  if (value === null || value === undefined || value === '') return { ok: true };
  const targetId = parseRefTargetId(value);
  if (!Number.isInteger(targetId) || targetId <= 0) {
    return { ok: false, reason: 'invalid_ref_format', value };
  }
  if (targetType === 'character') {
    const row = db.get(
      'SELECT id, archived_at FROM characters WHERE id = ? AND book_id = ?',
      [targetId, bookId]
    );
    if (!row) return { ok: false, reason: 'missing_character', target_id: targetId };
    if (row.archived_at) return { ok: false, reason: 'archived_character', target_id: targetId };
    return { ok: true, target_id: targetId };
  }
  const row = db.get(
    'SELECT id, entity_type, archived_at FROM world_entities WHERE id = ? AND book_id = ?',
    [targetId, bookId]
  );
  if (!row) {
    if (!targetType || targetType === 'any') {
      const charRow = db.get('SELECT id, archived_at FROM characters WHERE id = ? AND book_id = ?', [targetId, bookId]);
      if (charRow && !charRow.archived_at) return { ok: true, target_id: targetId };
    }
    return { ok: false, reason: 'missing_entity', target_id: targetId };
  }
  if (row.archived_at) return { ok: false, reason: 'archived_entity', target_id: targetId };
  if (targetType && targetType !== 'any' && row.entity_type !== targetType) {
    return { ok: false, reason: 'entity_type_mismatch', target_id: targetId, expected_type: targetType, actual_type: row.entity_type };
  }
  return { ok: true, target_id: targetId };
}

function itemMatchesPossessionEntry(item, entry) {
  if (entry === null || entry === undefined) return false;
  if (typeof entry === 'number') return entry === Number(item.id);
  const s = String(entry).trim();
  return s === item.name || s === String(item.id) || s === `item:${item.id}` || s === `entity:${item.id}`;
}

// ---- Commit-time & preview rule evaluation ----

function hasTable(name) {
  try {
    return Boolean(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]));
  } catch (_) {
    return false;
  }
}

function loadActiveBookLinks(bookId, branchId = null, options = {}) {
  if (!hasTable('world_entity_links') || !hasTable('world_entities')) return [];
  const clauses = ['l.book_id = ?'];
  const params = [bookId];
  if (branchId != null) {
    clauses.push('(l.branch_id IS NULL OR l.branch_id = ?)');
    params.push(branchId);
  } else {
    clauses.push('l.branch_id IS NULL');
  }
  if (options.asOfEventId != null && Number.isInteger(Number(options.asOfEventId))) {
    const asOfEid = Number(options.asOfEventId);
    clauses.push('(l.valid_from_event_id IS NULL OR l.valid_from_event_id <= ?)');
    clauses.push('(l.valid_to_event_id IS NULL OR l.valid_to_event_id >= ?)');
    params.push(asOfEid, asOfEid);
  }
  const rows = db.all(
    `SELECT l.id, l.source_entity_id, l.target_entity_id, l.link_type, l.label, l.symmetric, l.note,
       l.metadata_json, l.valid_from_event_id, l.valid_to_event_id, l.branch_id,
       se.name AS source_entity_name, se.entity_type AS source_entity_type, se.archived_at AS source_archived_at,
       te.name AS target_entity_name, te.entity_type AS target_entity_type, te.archived_at AS target_archived_at
     FROM world_entity_links l
     LEFT JOIN world_entities se ON se.id = l.source_entity_id AND se.book_id = l.book_id
     LEFT JOIN world_entities te ON te.id = l.target_entity_id AND te.book_id = l.book_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY l.id`,
    params
  );
  return rows.map(r => ({
    id: r.id,
    source_entity_id: r.source_entity_id,
    target_entity_id: r.target_entity_id,
    link_type: r.link_type,
    label: r.label || '',
    symmetric: Boolean(r.symmetric),
    note: r.note || '',
    metadata: parseJson(r.metadata_json, {}) || {},
    valid_from_event_id: r.valid_from_event_id ?? null,
    valid_to_event_id: r.valid_to_event_id ?? null,
    branch_id: r.branch_id ?? null,
    source_entity_name: r.source_entity_name || '',
    source_entity_type: r.source_entity_type || '',
    source_archived: Boolean(r.source_archived_at),
    target_entity_name: r.target_entity_name || '',
    target_entity_type: r.target_entity_type || '',
    target_archived: Boolean(r.target_archived_at),
  }));
}

function validateTravelAction(bookId, params = {}) {
  const bid = ensureBook(bookId);
  const fromId = parseRefTargetId(params.fromLocationId ?? params.from_location_id);
  const toId = parseRefTargetId(params.toLocationId ?? params.to_location_id);
  if (!Number.isInteger(fromId) || fromId <= 0 || !Number.isInteger(toId) || toId <= 0) {
    return {
      valid: false,
      reachable: false,
      duration: null,
      hops: null,
      path: [],
      edges: [],
      violations: [{
        rule_id: null,
        rule_key: 'travel_invalid_location',
        rule_type: 'travel_topology',
        enforcement: 'block',
        severity: 'high',
        message: '移动动作的起点或终点地点 ID 无效',
        details: { from_location_id: params.fromLocationId ?? params.from_location_id ?? null, to_location_id: params.toLocationId ?? params.to_location_id ?? null },
      }],
    };
  }
  if (fromId === toId) {
    return { valid: true, reachable: true, duration: 0, hops: 0, path: [fromId], edges: [], violations: [] };
  }
  const links = loadActiveBookLinks(bid, params.branchId ?? params.branch_id ?? null, {
    asOfEventId: params.asOfEventId ?? params.as_of_event_id ?? null,
  }).filter(l => !l.source_archived && !l.target_archived);

  const result = findShortestPassablePath(links, fromId, toId, {
    linkType: params.linkType ?? params.link_type ?? null,
    maxHops: params.maxHops ?? params.max_hops ?? 64,
    requirePassable: params.requirePassable !== false,
  });

  if (!result.reachable) {
    return {
      valid: false,
      reachable: false,
      duration: null,
      hops: null,
      path: [],
      edges: [],
      violations: [{
        rule_id: null,
        rule_key: 'travel_topology_unreachable',
        rule_type: 'travel_topology',
        enforcement: 'block',
        severity: 'high',
        message: `地点 #${fromId} 到地点 #${toId} 之间无可达通行路径`,
        details: { from_location_id: fromId, to_location_id: toId, link_type: params.linkType ?? params.link_type ?? null },
      }],
    };
  }

  const rawBudget = params.availableTimeBudget ?? params.available_time_budget ?? params.maxDuration ?? params.max_duration;
  const budget = rawBudget !== undefined && rawBudget !== null && rawBudget !== '' ? Number(rawBudget) : null;
  if (budget !== null && Number.isFinite(budget) && result.duration > budget) {
    return {
      valid: false,
      reachable: true,
      duration: result.duration,
      hops: result.hops,
      path: result.path,
      edges: result.edges,
      violations: [{
        rule_id: null,
        rule_key: 'travel_time_budget_exceeded',
        rule_type: 'travel_topology',
        enforcement: 'block',
        severity: 'high',
        message: `从地点 #${fromId} 到地点 #${toId} 需耗时 ${result.duration}，超过可用时间预算 ${budget}`,
        details: {
          from_location_id: fromId,
          to_location_id: toId,
          required_duration: result.duration,
          available_time_budget: budget,
          path: result.path,
        },
      }],
    };
  }

  return {
    valid: true,
    reachable: true,
    duration: result.duration,
    hops: result.hops,
    path: result.path,
    edges: result.edges,
    violations: [],
  };
}

function loadCharacterStateMap(bookId, characterId) {
  const map = {};
  if (!hasTable('character_state_values')) return map;
  for (const row of db.all(
    'SELECT field_key, value_json FROM character_state_values WHERE book_id = ? AND character_id = ?',
    [bookId, characterId]
  )) {
    map[row.field_key] = parseJson(row.value_json);
  }
  return map;
}

function loadEntityStateMap(bookId, entityId) {
  const map = {};
  if (!hasTable('entity_state_values')) return map;
  for (const row of db.all(
    'SELECT field_key, value_json FROM entity_state_values WHERE book_id = ? AND entity_id = ?',
    [bookId, entityId]
  )) {
    map[row.field_key] = parseJson(row.value_json);
  }
  return map;
}

function buildEventGuardContexts(bookId, event, changes, activeLinks) {
  const safeEvent = event && typeof event === 'object'
    ? {
      id: event.id ?? null,
      title: event.title || '',
      summary: event.summary || '',
      chapter_id: event.chapter_id ?? null,
      scene_id: event.scene_id ?? null,
      branch_id: event.branch_id ?? null,
      importance: event.importance || '',
      origin: event.origin || '',
      story_time_order: event.story_time_order ?? null,
      story_time_label: event.story_time_label || '',
    }
    : {};

  const charStatesCache = new Map();
  const entityStatesCache = new Map();
  const charMetaCache = new Map();
  const entityMetaCache = new Map();

  // Pre-apply batch changes per subject so compound predicates see post-event state
  const pendingCharChanges = new Map();
  const pendingEntityChanges = new Map();
  for (const c of changes) {
    if (c.change_kind === 'character_state') {
      const cid = Number(c.subject_ref);
      if (Number.isInteger(cid) && cid > 0) {
        if (!pendingCharChanges.has(cid)) pendingCharChanges.set(cid, {});
        pendingCharChanges.get(cid)[c.field_key] = c.new_value;
      }
    } else if (c.change_kind === 'world_entity_state') {
      const eid = Number(c.subject_ref);
      if (Number.isInteger(eid) && eid > 0) {
        if (!pendingEntityChanges.has(eid)) pendingEntityChanges.set(eid, {});
        pendingEntityChanges.get(eid)[c.field_key] = c.new_value;
      }
    }
  }

  const contexts = [];
  for (const change of changes) {
    let subject = { id: null, type: 'unknown', entity_type: 'unknown', name: '' };
    let state = {};
    if (change.change_kind === 'character_state') {
      const cid = Number(change.subject_ref);
      if (Number.isInteger(cid) && cid > 0) {
        if (!charMetaCache.has(cid)) {
          charMetaCache.set(cid, db.get('SELECT id, name, role FROM characters WHERE id = ? AND book_id = ?', [cid, bookId]) || null);
        }
        const meta = charMetaCache.get(cid);
        subject = {
          id: cid,
          type: 'character',
          entity_type: 'character',
          name: meta ? meta.name : '',
          role: meta ? (meta.role || '') : '',
        };
        if (!charStatesCache.has(cid)) {
          charStatesCache.set(cid, { ...loadCharacterStateMap(bookId, cid), ...(pendingCharChanges.get(cid) || {}) });
        }
        state = charStatesCache.get(cid);
      }
    } else if (change.change_kind === 'world_entity_state') {
      const eid = Number(change.subject_ref);
      if (Number.isInteger(eid) && eid > 0) {
        if (!entityMetaCache.has(eid)) {
          entityMetaCache.set(eid, db.get('SELECT id, name, entity_type, is_unique, parent_entity_id FROM world_entities WHERE id = ? AND book_id = ?', [eid, bookId]) || null);
        }
        const meta = entityMetaCache.get(eid);
        subject = {
          id: eid,
          type: meta ? meta.entity_type : 'world_entity',
          entity_type: meta ? meta.entity_type : 'world_entity',
          name: meta ? meta.name : '',
          is_unique: meta ? Boolean(meta.is_unique) : false,
          parent_entity_id: meta ? (meta.parent_entity_id ?? null) : null,
        };
        if (!entityStatesCache.has(eid)) {
          entityStatesCache.set(eid, { ...loadEntityStateMap(bookId, eid), ...(pendingEntityChanges.get(eid) || {}) });
        }
        state = entityStatesCache.get(eid);
      }
    }
    contexts.push({
      change: {
        change_kind: change.change_kind,
        subject_ref: change.subject_ref,
        field_key: change.field_key,
        old_value: change.old_value ?? null,
        new_value: change.new_value ?? null,
      },
      event: safeEvent,
      subject,
      state,
      links: activeLinks,
    });
  }
  return contexts;
}

function evaluateEventRules(bookId, event, changes = [], options = {}) {
  const safeChanges = Array.isArray(changes) ? changes : [];
  const violations = [];
  const branchId = options.branchId !== undefined ? options.branchId : (event?.branch_id ?? null);
  const allLinks = loadActiveBookLinks(bookId, branchId);
  const activeLinks = allLinks.filter(l => !l.source_archived && !l.target_archived && l.source_entity_name && l.target_entity_name);

  if (hasTable('world_rules')) {
    const rules = db.all(
      'SELECT * FROM world_rules WHERE book_id = ? AND enabled = 1 ORDER BY id',
      [bookId]
    ).map(hydrateRule);

    // 1) entity_ref_exists
    const refRules = rules.filter(r => r.rule_type === 'entity_ref_exists');
    if (refRules.length) {
      for (const change of safeChanges) {
        if (change.new_value === null || change.new_value === undefined) continue;
        if (change.change_kind === 'world_entity_state') {
          const entity = db.get('SELECT entity_type FROM world_entities WHERE id = ? AND book_id = ?', [Number(change.subject_ref), bookId]);
          if (!entity) continue;
          const def = db.get(
            'SELECT value_type, ref_target_type FROM entity_field_definitions WHERE book_id = ? AND entity_type = ? AND field_key = ?',
            [bookId, entity.entity_type, change.field_key]
          );
          if (def && def.value_type === 'entity_ref') {
            const check = checkEntityRefTarget(bookId, def.ref_target_type || '', change.new_value);
            if (!check.ok) {
              for (const rule of refRules) {
                violations.push({
                  rule_id: rule.id,
                  rule_key: rule.rule_key,
                  rule_type: rule.rule_type,
                  enforcement: rule.enforcement,
                  severity: rule.severity,
                  message: `实体 #${change.subject_ref} 字段「${change.field_key}」引用目标无效（${check.reason}）`,
                  source_anchor: anchors.worldRule(rule.id),
                  details: { entity_id: Number(change.subject_ref), field_key: change.field_key, ...check },
                });
              }
            }
          }
        } else if (change.change_kind === 'character_state') {
          const def = db.get(
            'SELECT value_type, ref_target_type FROM state_field_definitions WHERE book_id = ? AND field_key = ?',
            [bookId, change.field_key]
          );
          if (def && def.value_type === 'entity_ref') {
            const check = checkEntityRefTarget(bookId, def.ref_target_type || '', change.new_value);
            if (!check.ok) {
              for (const rule of refRules) {
                violations.push({
                  rule_id: rule.id,
                  rule_key: rule.rule_key,
                  rule_type: rule.rule_type,
                  enforcement: rule.enforcement,
                  severity: rule.severity,
                  message: `人物 #${change.subject_ref} 字段「${change.field_key}」引用目标无效（${check.reason}）`,
                  source_anchor: anchors.worldRule(rule.id),
                  details: { character_id: Number(change.subject_ref), field_key: change.field_key, ...check },
                });
              }
            }
          }
        }
      }
    }

    // 2) enum_membership
    const enumRules = rules.filter(r => r.rule_type === 'enum_membership');
    if (enumRules.length) {
      for (const change of safeChanges) {
        if (change.new_value === null || change.new_value === undefined || change.new_value === '') continue;
        if (change.change_kind === 'character_state') {
          const def = db.get(
            'SELECT value_type, options_json FROM state_field_definitions WHERE book_id = ? AND field_key = ?',
            [bookId, change.field_key]
          );
          const opts = def ? (parseJson(def.options_json, []) || []) : [];
          if (def && (def.value_type === 'enum' || def.value_type === 'level') && opts.length > 0 && !opts.includes(change.new_value)) {
            for (const rule of enumRules) {
              violations.push({
                rule_id: rule.id,
                rule_key: rule.rule_key,
                rule_type: rule.rule_type,
                enforcement: rule.enforcement,
                severity: rule.severity,
                message: `人物 #${change.subject_ref} 字段「${change.field_key}」值「${change.new_value}」不在允许枚举选项内`,
                source_anchor: anchors.worldRule(rule.id),
                details: { character_id: Number(change.subject_ref), field_key: change.field_key, value: change.new_value, allowed_options: opts },
              });
            }
          }
        } else if (change.change_kind === 'world_entity_state') {
          const entity = db.get('SELECT entity_type FROM world_entities WHERE id = ? AND book_id = ?', [Number(change.subject_ref), bookId]);
          if (!entity) continue;
          const def = db.get(
            'SELECT value_type, options_json FROM entity_field_definitions WHERE book_id = ? AND entity_type = ? AND field_key = ?',
            [bookId, entity.entity_type, change.field_key]
          );
          const opts = def ? (parseJson(def.options_json, []) || []) : [];
          if (def && (def.value_type === 'enum' || def.value_type === 'level') && opts.length > 0 && !opts.includes(change.new_value)) {
            for (const rule of enumRules) {
              violations.push({
                rule_id: rule.id,
                rule_key: rule.rule_key,
                rule_type: rule.rule_type,
                enforcement: rule.enforcement,
                severity: rule.severity,
                message: `实体 #${change.subject_ref} 字段「${change.field_key}」值「${change.new_value}」不在允许枚举选项内`,
                source_anchor: anchors.worldRule(rule.id),
                details: { entity_id: Number(change.subject_ref), field_key: change.field_key, value: change.new_value, allowed_options: opts },
              });
            }
          }
        }
      }
    }

    // 3) life_status_guard: dead characters cannot mutate guarded fields unless resurrected in same event
    const lifeRules = rules.filter(r => r.rule_type === 'life_status_guard');
    if (lifeRules.length) {
      const charChanges = safeChanges.filter(c => c.change_kind === 'character_state');
      const byChar = new Map();
      for (const c of charChanges) {
        const cid = Number(c.subject_ref);
        if (!byChar.has(cid)) byChar.set(cid, []);
        byChar.get(cid).push(c);
      }
      for (const [cid, list] of byChar) {
        const currentRow = db.get(
          "SELECT value_json FROM character_state_values WHERE book_id = ? AND character_id = ? AND field_key = 'life_status'",
          [bookId, cid]
        );
        const currentLife = currentRow ? parseJson(currentRow.value_json) : null;
        const nextLifeChange = list.find(c => c.field_key === 'life_status');
        const nextLife = nextLifeChange ? nextLifeChange.new_value : currentLife;
        for (const rule of lifeRules) {
          const deadValues = new Set(Array.isArray(rule.config.dead_values) ? rule.config.dead_values : ['死亡', 'dead']);
          const blockedFields = new Set(Array.isArray(rule.config.blocked_fields) ? rule.config.blocked_fields : ['location', 'goal', 'possession']);
          if (!deadValues.has(currentLife)) continue;
          if (nextLifeChange && !deadValues.has(nextLife)) continue;
          for (const c of list) {
            if (blockedFields.has(c.field_key)) {
              violations.push({
                rule_id: rule.id,
                rule_key: rule.rule_key,
                rule_type: rule.rule_type,
                enforcement: rule.enforcement,
                severity: rule.severity,
                message: `人物 #${cid} 当前生存状态为「${currentLife}」，违反规则「${rule.name}」：禁止变更字段「${c.field_key}」`,
                source_anchor: anchors.worldRule(rule.id),
                details: { character_id: cid, field_key: c.field_key, current_life_status: currentLife },
              });
            }
          }
        }
      }
    }

    // 4) unique_item_owner: compute post-event possessions & item holders across all changes atomically
    const uniqueRules = rules.filter(r => r.rule_type === 'unique_item_owner');
    if (uniqueRules.length && hasTable('world_entities')) {
      const uniqueItems = db.all(
        "SELECT id, name FROM world_entities WHERE book_id = ? AND entity_type = 'item' AND is_unique = 1 AND archived_at IS NULL",
        [bookId]
      );
      if (uniqueItems.length) {
        const possMap = new Map();
        for (const row of db.all(
          "SELECT character_id, value_json FROM character_state_values WHERE book_id = ? AND field_key = 'possession'",
          [bookId]
        )) {
          const val = parseJson(row.value_json, []);
          possMap.set(Number(row.character_id), Array.isArray(val) ? val : []);
        }
        for (const c of safeChanges) {
          if (c.change_kind === 'character_state' && c.field_key === 'possession') {
            possMap.set(Number(c.subject_ref), Array.isArray(c.new_value) ? c.new_value : []);
          }
        }
        const holderMap = new Map();
        for (const row of db.all(
          "SELECT entity_id, value_json FROM entity_state_values WHERE book_id = ? AND field_key = 'holder'",
          [bookId]
        )) {
          const id = parseRefTargetId(parseJson(row.value_json));
          if (Number.isInteger(id) && id > 0) holderMap.set(Number(row.entity_id), id);
        }
        for (const c of safeChanges) {
          if (c.change_kind === 'world_entity_state' && c.field_key === 'holder') {
            const eid = Number(c.subject_ref);
            const id = parseRefTargetId(c.new_value);
            if (Number.isInteger(id) && id > 0) holderMap.set(eid, id);
            else holderMap.delete(eid);
          }
        }

        for (const item of uniqueItems) {
          const owners = new Set();
          for (const [cid, list] of possMap) {
            if (list.some(entry => itemMatchesPossessionEntry(item, entry))) {
              owners.add(cid);
            }
          }
          const explicitHolder = holderMap.get(Number(item.id));
          if (explicitHolder != null) owners.add(explicitHolder);
          if (owners.size > 1) {
            const ownerIds = [...owners].sort((a, b) => a - b);
            for (const rule of uniqueRules) {
              violations.push({
                rule_id: rule.id,
                rule_key: rule.rule_key,
                rule_type: rule.rule_type,
                enforcement: rule.enforcement,
                severity: rule.severity,
                message: `唯一物品「${item.name}」(#${item.id}) 同时归属多位人物 (${ownerIds.join(', ')})`,
                source_anchor: anchors.worldRule(rule.id),
                details: { entity_id: Number(item.id), item_name: item.name, owner_character_ids: ownerIds },
              });
            }
          }
        }
      }
    }

    // 5) custom_guard rules (event / both scope)
    const customRules = rules.filter(r => r.rule_type === 'custom_guard');
    if (customRules.length && safeChanges.length) {
      const contexts = buildEventGuardContexts(bookId, event, safeChanges, activeLinks);
      for (const rule of customRules) {
        const checked = validateCustomGuardConfig(rule.config);
        if (!checked.valid) continue;
        const cfg = checked.normalized;
        if (cfg.scope === 'audit') continue;
        for (const ctx of contexts) {
          const outcome = evaluateCustomGuard(cfg, ctx);
          if (outcome.violated) {
            violations.push({
              rule_id: rule.id,
              rule_key: rule.rule_key,
              rule_type: rule.rule_type,
              enforcement: rule.enforcement,
              severity: rule.severity,
              message: outcome.message || `触发自定义规则「${rule.name}」(${rule.rule_key})`,
              source_anchor: anchors.worldRule(rule.id),
              details: {
                change_kind: ctx.change.change_kind,
                subject_ref: ctx.change.subject_ref,
                field_key: ctx.change.field_key,
                character_id: ctx.change.change_kind === 'character_state' ? ctx.subject.id : null,
                entity_id: ctx.change.change_kind === 'world_entity_state' ? ctx.subject.id : null,
              },
            });
          }
        }
      }
    }
  }

  // 5.5) Optional topology travel validation for character location changes
  for (const change of safeChanges) {
    if (change.change_kind !== 'character_state' || change.field_key !== 'location') continue;
    const meta = (change.metadata && typeof change.metadata === 'object') ? change.metadata : {};
    const shouldCheckTravel = Boolean(
      options.enforceTravelRules
      || meta.enforce_travel_rules
      || meta.travel_budget !== undefined
      || meta.available_time_budget !== undefined
    );
    if (!shouldCheckTravel) continue;
    const fromId = parseRefTargetId(meta.from_location_id ?? change.old_value);
    const toId = parseRefTargetId(meta.to_location_id ?? change.new_value);
    if (!Number.isInteger(fromId) || fromId <= 0 || !Number.isInteger(toId) || toId <= 0) continue;
    const travelCheck = validateTravelAction(bookId, {
      fromLocationId: fromId,
      toLocationId: toId,
      branchId,
      availableTimeBudget: meta.available_time_budget ?? meta.travel_budget,
      linkType: meta.link_type ?? null,
      asOfEventId: options.asOfEventId ?? null,
    });
    if (!travelCheck.valid) {
      violations.push(...travelCheck.violations);
    }
  }

  // 6) Entity-link invariants for entities touched by this event
  if (allLinks.length && safeChanges.length) {
    const touchedEntityIds = new Set(
      safeChanges
        .filter(c => c.change_kind === 'world_entity_state')
        .map(c => Number(c.subject_ref))
        .filter(id => Number.isInteger(id) && id > 0)
    );
    if (touchedEntityIds.size > 0) {
      for (const link of allLinks) {
        if (!touchedEntityIds.has(Number(link.source_entity_id)) && !touchedEntityIds.has(Number(link.target_entity_id))) {
          continue;
        }
        if (link.source_archived || link.target_archived || !link.source_entity_name || !link.target_entity_name) {
          violations.push({
            rule_id: null,
            rule_key: 'entity_link_integrity',
            rule_type: 'entity_link_integrity',
            enforcement: 'warn',
            severity: 'medium',
            message: `受影响实体的关联 #${link.id} (${link.link_type}) 引用了已归档或缺失的实体`,
            source_anchor: anchors.worldEntityLink(link.id),
            details: {
              link_id: link.id,
              source_entity_id: link.source_entity_id,
              target_entity_id: link.target_entity_id,
              link_type: link.link_type,
              source_archived: link.source_archived,
              target_archived: link.target_archived,
            },
          });
        }
      }
    }
  }

  return violations;
}

function validateEventRules(bookId, event, changes, options = {}) {
  const violations = evaluateEventRules(bookId, event, changes, options);
  const skipBlocking = Boolean(options.allow_retcon || options.allowRetcon || options.skipBlocking);
  if (skipBlocking) {
    return violations;
  }
  const blocking = violations.filter(v => v.enforcement === 'block');
  if (blocking.length) {
    throw new DomainError(
      'WORLD_RULE_VIOLATION',
      blocking[0].message,
      400,
      { rule_id: blocking[0].rule_id, rule_key: blocking[0].rule_key, rule_type: blocking[0].rule_type, violations: blocking }
    );
  }
  return violations;
}

function testCustomGuardRule(bookId, payload = {}) {
  const bid = ensureBook(bookId);
  const rawConfig = payload.config;
  const check = validateCustomGuardConfig(rawConfig);
  if (!check.valid) {
    throw new DomainError(
      'VALIDATION_ERROR',
      `custom_guard 配置无效：${check.errors[0]}`,
      400,
      { field: 'config', errors: check.errors }
    );
  }
  const cfg = check.normalized;
  const ruleName = text(payload.name) || text(payload.rule_key) || 'custom_guard_preview';
  const ruleKey = text(payload.rule_key) || 'custom_guard_preview';
  const enforcement = ENFORCEMENTS.has(text(payload.enforcement)) ? text(payload.enforcement) : 'block';
  const severity = SEVERITIES.has(text(payload.severity)) ? text(payload.severity) : 'high';
  const branchId = payload.branch_id !== undefined && payload.branch_id !== null && payload.branch_id !== ''
    ? Number(payload.branch_id)
    : null;
  const activeLinks = loadActiveBookLinks(bid, branchId).filter(
    l => !l.source_archived && !l.target_archived && l.source_entity_name && l.target_entity_name
  );

  let contexts = [];
  if (payload.context && typeof payload.context === 'object' && !Array.isArray(payload.context)) {
    contexts = [{
      change: payload.context.change || {},
      event: payload.context.event || {},
      subject: payload.context.subject || {},
      state: payload.context.state || {},
      links: Array.isArray(payload.context.links) ? payload.context.links : activeLinks,
    }];
  } else if (Array.isArray(payload.changes) && payload.changes.length > 0) {
    contexts = buildEventGuardContexts(bid, payload.event || {}, payload.changes, activeLinks);
  } else {
    // Audit dry-run against current book characters & active world entities
    const chars = db.all('SELECT id, name, role FROM characters WHERE book_id = ? AND archived_at IS NULL ORDER BY id', [bid]);
    for (const ch of chars) {
      contexts.push({
        change: {},
        event: {},
        subject: { id: ch.id, type: 'character', entity_type: 'character', name: ch.name, role: ch.role || '' },
        state: loadCharacterStateMap(bid, ch.id),
        links: activeLinks,
      });
    }
    if (hasTable('world_entities')) {
      const entities = db.all('SELECT * FROM world_entities WHERE book_id = ? AND archived_at IS NULL ORDER BY id', [bid]);
      for (const ent of entities) {
        contexts.push({
          change: {},
          event: {},
          subject: {
            id: ent.id,
            type: ent.entity_type,
            entity_type: ent.entity_type,
            name: ent.name,
            is_unique: Boolean(ent.is_unique),
            parent_entity_id: ent.parent_entity_id ?? null,
          },
          state: loadEntityStateMap(bid, ent.id),
          links: activeLinks,
        });
      }
    }
  }

  let matched = false;
  const violations = [];
  for (const ctx of contexts) {
    const outcome = evaluateCustomGuard(cfg, ctx);
    if (outcome.matched) matched = true;
    if (outcome.violated) {
      violations.push({
        rule_id: null,
        rule_key: ruleKey,
        rule_type: 'custom_guard',
        enforcement,
        severity,
        message: outcome.message || `触发自定义规则「${ruleName}」(${ruleKey})`,
        source_anchor: null,
        details: {
          subject: ctx.subject,
          change: ctx.change,
        },
      });
    }
  }

  return {
    valid: true,
    matched,
    violations,
  };
}

// ---- Deterministic audit scan for stateAudit.js ----

function collectWorldRuleAuditIssues(bookId, issues, mk) {
  const hasEntities = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'world_entities'");
  if (!hasEntities) return;

  // 1) Invalid enum values in character_state_values (including legacy custom values -> warning)
  const charFieldDefs = new Map(
    db.all('SELECT field_key, value_type, options_json, ref_target_type FROM state_field_definitions WHERE book_id = ?', [bookId])
      .map(d => [d.field_key, { ...d, options: parseJson(d.options_json, []) || [] }])
  );
  const charStates = db.all(
    'SELECT character_id, field_key, value_json, last_event_id FROM character_state_values WHERE book_id = ?',
    [bookId]
  );
  for (const row of charStates) {
    const def = charFieldDefs.get(row.field_key);
    if (!def) continue;
    const val = parseJson(row.value_json);
    if (val === null || val === undefined) continue;
    if ((def.value_type === 'enum' || def.value_type === 'level') && def.options.length > 0 && !def.options.includes(val)) {
      issues.push(mk('invalid_enum_value', {
        character_id: row.character_id,
        field_key: row.field_key,
        event_id: row.last_event_id,
        message: `人物 #${row.character_id} 字段「${row.field_key}」当前值「${val}」不在允许枚举选项内`,
        details: { value: val, allowed_options: def.options, scope: 'character' },
      }));
    }
    if (def.value_type === 'entity_ref') {
      const check = checkEntityRefTarget(bookId, def.ref_target_type || '', val);
      if (!check.ok) {
        issues.push(mk('broken_entity_ref', {
          character_id: row.character_id,
          field_key: row.field_key,
          event_id: row.last_event_id,
          message: `人物 #${row.character_id} 字段「${row.field_key}」指向无效实体引用（${check.reason}）`,
          details: { value: val, ...check, scope: 'character' },
        }));
      }
    }
  }

  // 2) Entity state projection integrity + enum + broken entity_ref
  const worldEntities = require('./worldEntities');
  const entitiesById = new Map(
    db.all('SELECT * FROM world_entities WHERE book_id = ?', [bookId]).map(e => [Number(e.id), e])
  );
  const entityFieldDefs = new Map(
    db.all('SELECT entity_type, field_key, value_type, options_json, ref_target_type FROM entity_field_definitions WHERE book_id = ?', [bookId])
      .map(d => [`${d.entity_type}:${d.field_key}`, { ...d, options: parseJson(d.options_json, []) || [] }])
  );
  const entityProjRows = db.all(
    'SELECT entity_id, field_key, value_json, last_event_id FROM entity_state_values WHERE book_id = ?',
    [bookId]
  );
  const entityProjMap = new Map(entityProjRows.map(r => [`${r.entity_id}:${r.field_key}`, r]));
  const expectedEntityStates = worldEntities.computeExpectedEntityStates(bookId);

  for (const row of entityProjRows) {
    const entity = entitiesById.get(Number(row.entity_id));
    if (!entity) {
      issues.push(mk('broken_entity_ref', {
        field_key: row.field_key,
        event_id: row.last_event_id,
        message: `实体投影指向不存在的世界实体 #${row.entity_id}`,
        details: { entity_id: Number(row.entity_id), reason: 'orphan_entity' },
      }));
      continue;
    }
    const def = entityFieldDefs.get(`${entity.entity_type}:${row.field_key}`);
    const val = parseJson(row.value_json);
    if (def && val !== null && val !== undefined) {
      if ((def.value_type === 'enum' || def.value_type === 'level') && def.options.length > 0 && !def.options.includes(val)) {
        issues.push(mk('invalid_enum_value', {
          field_key: row.field_key,
          event_id: row.last_event_id,
          message: `世界实体「${entity.name}」(#${entity.id}) 字段「${row.field_key}」值「${val}」不在允许枚举选项内`,
          details: { entity_id: entity.id, entity_type: entity.entity_type, value: val, allowed_options: def.options, scope: 'world_entity' },
        }));
      }
      if (def.value_type === 'entity_ref') {
        const check = checkEntityRefTarget(bookId, def.ref_target_type || '', val);
        if (!check.ok) {
          issues.push(mk('broken_entity_ref', {
            field_key: row.field_key,
            event_id: row.last_event_id,
            message: `世界实体「${entity.name}」(#${entity.id}) 字段「${row.field_key}」引用目标无效（${check.reason}）`,
            details: { entity_id: entity.id, entity_type: entity.entity_type, value: val, ...check, scope: 'world_entity' },
          }));
        }
      }
    }
  }

  for (const [key, exp] of expectedEntityStates) {
    const proj = entityProjMap.get(key);
    if (!proj || JSON.stringify(parseJson(proj.value_json)) !== JSON.stringify(exp.value)) {
      issues.push(mk('entity_projection_mismatch', {
        field_key: exp.field_key,
        event_id: exp.last_event_id,
        message: `世界实体 #${exp.entity_id} 字段「${exp.field_key}」投影与事件重放不一致`,
        details: {
          entity_id: exp.entity_id,
          expected: exp.value,
          actual: proj ? parseJson(proj.value_json) : null,
        },
      }));
    }
  }

  // 3) Unique item duplication scan
  const uniqueItems = [...entitiesById.values()].filter(e => e.entity_type === 'item' && Number(e.is_unique) === 1 && !e.archived_at);
  if (uniqueItems.length) {
    const possRows = db.all(
      "SELECT character_id, value_json, last_event_id FROM character_state_values WHERE book_id = ? AND field_key = 'possession'",
      [bookId]
    );
    const holderRows = db.all(
      "SELECT entity_id, value_json, last_event_id FROM entity_state_values WHERE book_id = ? AND field_key = 'holder'",
      [bookId]
    );
    const holderByEntity = new Map(holderRows.map(r => [Number(r.entity_id), { holder: parseRefTargetId(parseJson(r.value_json)), event_id: r.last_event_id }]));
    for (const item of uniqueItems) {
      const owners = new Set();
      let lastEventId = null;
      for (const pr of possRows) {
        const list = parseJson(pr.value_json, []);
        if (Array.isArray(list) && list.some(entry => itemMatchesPossessionEntry(item, entry))) {
          owners.add(Number(pr.character_id));
          lastEventId = pr.last_event_id;
        }
      }
      const h = holderByEntity.get(Number(item.id));
      if (h && Number.isInteger(h.holder) && h.holder > 0) {
        owners.add(h.holder);
        lastEventId = lastEventId || h.event_id;
      }
      if (owners.size > 1) {
        const ownerIds = [...owners].sort((a, b) => a - b);
        issues.push(mk('unique_item_duplication', {
          field_key: 'possession',
          event_id: lastEventId,
          message: `唯一物品「${item.name}」(#${item.id}) 同时被多位人物持有 (${ownerIds.join(', ')})`,
          details: { entity_id: Number(item.id), item_name: item.name, owner_character_ids: ownerIds },
        }));
      }
    }
  }

  // 4) Dead character action scan across effective events in narrative order
  const lifeRules = activeRulesByType(bookId, 'life_status_guard');
  if (lifeRules.length) {
    const ledger = require('./storyLedger');
    const deadValues = new Set();
    const blockedFields = new Set();
    for (const rule of lifeRules) {
      for (const v of (Array.isArray(rule.config.dead_values) ? rule.config.dead_values : ['死亡', 'dead'])) deadValues.add(v);
      for (const f of (Array.isArray(rule.config.blocked_fields) ? rule.config.blocked_fields : ['location', 'goal', 'possession'])) blockedFields.add(f);
    }
    const lifeState = new Map();
    for (const ev of ledger.effectiveEvents(bookId)) {
      const changes = db.all(
        "SELECT subject_ref, field_key, new_value_json FROM story_event_changes WHERE event_id = ? AND change_kind = 'character_state' ORDER BY sort_order, id",
        [ev.id]
      );
      const byChar = new Map();
      for (const c of changes) {
        const cid = Number(c.subject_ref);
        if (!byChar.has(cid)) byChar.set(cid, []);
        byChar.get(cid).push({ field_key: c.field_key, new_value: parseJson(c.new_value_json) });
      }
      for (const [cid, list] of byChar) {
        const prevLife = lifeState.get(cid) || null;
        const lifeChange = list.find(c => c.field_key === 'life_status');
        const nextLife = lifeChange ? lifeChange.new_value : prevLife;
        if (deadValues.has(prevLife) && !(lifeChange && !deadValues.has(nextLife))) {
          for (const c of list) {
            if (blockedFields.has(c.field_key)) {
              issues.push(mk('world_rule_violation', {
                character_id: cid,
                field_key: c.field_key,
                event_id: ev.id,
                message: `事件 #${ev.id} 在人物 #${cid} 已处于「${prevLife}」状态后仍变更了「${c.field_key}」`,
                details: { rule_type: 'life_status_guard', life_status: prevLife, field_key: c.field_key },
              }));
            }
          }
        }
        if (lifeChange) lifeState.set(cid, nextLife);
      }
    }
  }

  // 5) Active custom_guard rules (audit / both scope) against current character & entity states
  const customRules = activeRulesByType(bookId, 'custom_guard');
  if (customRules.length) {
    const activeLinks = loadActiveBookLinks(bookId, null).filter(
      l => !l.source_archived && !l.target_archived && l.source_entity_name && l.target_entity_name
    );
    const activeChars = db.all(
      'SELECT id, name, role FROM characters WHERE book_id = ? AND archived_at IS NULL ORDER BY id',
      [bookId]
    );
    const charStatesById = new Map();
    for (const row of charStates) {
      const cid = Number(row.character_id);
      if (!charStatesById.has(cid)) charStatesById.set(cid, {});
      charStatesById.get(cid)[row.field_key] = parseJson(row.value_json);
    }
    const entityStatesById = new Map();
    for (const row of entityProjRows) {
      const eid = Number(row.entity_id);
      if (!entityStatesById.has(eid)) entityStatesById.set(eid, {});
      entityStatesById.get(eid)[row.field_key] = parseJson(row.value_json);
    }
    const activeEntities = [...entitiesById.values()].filter(e => !e.archived_at);

    for (const rule of customRules) {
      const checked = validateCustomGuardConfig(rule.config);
      if (!checked.valid) {
        issues.push(mk('world_rule_violation', {
          severity: 'medium',
          source_anchor: anchors.worldRule(rule.id),
          message: `自定义规则「${rule.name}」(${rule.rule_key}) 配置无效，无法执行体检：${checked.errors[0]}`,
          details: {
            reason: 'invalid_custom_guard_config',
            rule_id: rule.id,
            rule_key: rule.rule_key,
            rule_type: rule.rule_type,
            errors: checked.errors,
          },
        }));
        continue;
      }
      const cfg = checked.normalized;
      if (cfg.scope === 'event') continue;

      for (const ch of activeChars) {
        const ctx = {
          change: {},
          event: {},
          subject: { id: ch.id, type: 'character', entity_type: 'character', name: ch.name, role: ch.role || '' },
          state: charStatesById.get(Number(ch.id)) || {},
          links: activeLinks,
        };
        const outcome = evaluateCustomGuard(cfg, ctx);
        if (outcome.violated) {
          issues.push(mk('world_rule_violation', {
            character_id: ch.id,
            severity: rule.severity || 'high',
            source_anchor: anchors.worldRule(rule.id),
            message: outcome.message || `人物「${ch.name}」(#${ch.id}) 违反自定义规则「${rule.name}」`,
            details: {
              rule_id: rule.id,
              rule_key: rule.rule_key,
              rule_type: rule.rule_type,
              enforcement: rule.enforcement,
              character_id: ch.id,
              scope: 'character',
            },
          }));
        }
      }

      for (const ent of activeEntities) {
        const ctx = {
          change: {},
          event: {},
          subject: {
            id: ent.id,
            type: ent.entity_type,
            entity_type: ent.entity_type,
            name: ent.name,
            is_unique: Boolean(ent.is_unique),
            parent_entity_id: ent.parent_entity_id ?? null,
          },
          state: entityStatesById.get(Number(ent.id)) || {},
          links: activeLinks,
        };
        const outcome = evaluateCustomGuard(cfg, ctx);
        if (outcome.violated) {
          issues.push(mk('world_rule_violation', {
            severity: rule.severity || 'high',
            source_anchor: anchors.worldRule(rule.id),
            message: outcome.message || `世界实体「${ent.name}」(#${ent.id}) 违反自定义规则「${rule.name}」`,
            details: {
              rule_id: rule.id,
              rule_key: rule.rule_key,
              rule_type: rule.rule_type,
              enforcement: rule.enforcement,
              entity_id: ent.id,
              entity_type: ent.entity_type,
              scope: 'world_entity',
            },
          }));
        }
      }
    }
  }
}

module.exports = {
  RULE_TYPES,
  ENFORCEMENTS,
  SEVERITIES,
  listRules,
  getRule,
  createRule,
  updateRule,
  deleteRule,
  isRuleBlocking,
  checkEntityRefTarget,
  loadActiveBookLinks,
  findShortestPassablePath,
  validateTravelAction,
  evaluateEventRules,
  validateEventRules,
  testCustomGuardRule,
  collectWorldRuleAuditIssues,
};
