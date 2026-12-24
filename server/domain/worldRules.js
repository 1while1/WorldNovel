const db = require('../db');
const { DomainError } = require('./errors');

const RULE_TYPES = new Set([
  'enum_membership',
  'unique_item_owner',
  'entity_ref_exists',
  'life_status_guard',
  'custom_guard',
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
  const config = input.config && typeof input.config === 'object' ? input.config : {};
  const time = new Date().toISOString();
  try {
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
    return getRule(bid, res.lastInsertRowid);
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
    if (!patch.config || typeof patch.config !== 'object') {
      throw new DomainError('VALIDATION_ERROR', 'config 必须是对象', 400, { field: 'config' });
    }
    fields.push('config_json = ?');
    params.push(JSON.stringify(patch.config));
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
  db.run(`UPDATE world_rules SET ${fields.join(', ')} WHERE id = ? AND book_id = ?`, params);
  return getRule(existing.book_id, existing.id);
}

function deleteRule(bookId, ruleId) {
  const existing = getRule(bookId, ruleId);
  db.run('DELETE FROM world_rules WHERE id = ? AND book_id = ?', [existing.id, existing.book_id]);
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

// ---- Commit-time rule evaluation ----

function validateEventRules(bookId, event, changes) {
  const exists = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'world_rules'");
  if (!exists) return [];
  const rules = db.all(
    'SELECT * FROM world_rules WHERE book_id = ? AND enabled = 1 ORDER BY id',
    [bookId]
  ).map(hydrateRule);
  if (!rules.length) return [];

  const violations = [];

  // 1) entity_ref_exists
  const refRules = rules.filter(r => r.rule_type === 'entity_ref_exists');
  if (refRules.length) {
    for (const change of changes) {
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
                rule_key: rule.rule_key,
                rule_type: rule.rule_type,
                enforcement: rule.enforcement,
                severity: rule.severity,
                message: `实体 #${change.subject_ref} 字段「${change.field_key}」引用目标无效（${check.reason}）`,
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
                rule_key: rule.rule_key,
                rule_type: rule.rule_type,
                enforcement: rule.enforcement,
                severity: rule.severity,
                message: `人物 #${change.subject_ref} 字段「${change.field_key}」引用目标无效（${check.reason}）`,
                details: { character_id: Number(change.subject_ref), field_key: change.field_key, ...check },
              });
            }
          }
        }
      }
    }
  }

  // 2) life_status_guard: dead characters cannot mutate guarded fields unless resurrected in same event
  const lifeRules = rules.filter(r => r.rule_type === 'life_status_guard');
  if (lifeRules.length) {
    const charChanges = changes.filter(c => c.change_kind === 'character_state');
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
        // If resurrected in the same event, allow
        if (nextLifeChange && !deadValues.has(nextLife)) continue;
        for (const c of list) {
          if (blockedFields.has(c.field_key)) {
            violations.push({
              rule_key: rule.rule_key,
              rule_type: rule.rule_type,
              enforcement: rule.enforcement,
              severity: rule.severity,
              message: `人物 #${cid} 当前生存状态为「${currentLife}」，违反规则「${rule.name}」：禁止变更字段「${c.field_key}」`,
              details: { character_id: cid, field_key: c.field_key, current_life_status: currentLife },
            });
          }
        }
      }
    }
  }

  // 3) unique_item_owner: compute post-event possessions & item holders across all changes atomically
  const uniqueRules = rules.filter(r => r.rule_type === 'unique_item_owner');
  if (uniqueRules.length) {
    const uniqueItems = db.all(
      "SELECT id, name FROM world_entities WHERE book_id = ? AND entity_type = 'item' AND is_unique = 1 AND archived_at IS NULL",
      [bookId]
    );
    if (uniqueItems.length) {
      // Build post-event character possessions map: characterId -> array
      const possMap = new Map();
      for (const row of db.all(
        "SELECT character_id, value_json FROM character_state_values WHERE book_id = ? AND field_key = 'possession'",
        [bookId]
      )) {
        const val = parseJson(row.value_json, []);
        possMap.set(Number(row.character_id), Array.isArray(val) ? val : []);
      }
      for (const c of changes) {
        if (c.change_kind === 'character_state' && c.field_key === 'possession') {
          possMap.set(Number(c.subject_ref), Array.isArray(c.new_value) ? c.new_value : []);
        }
      }
      // Build post-event item holder map: entityId -> characterId | null
      const holderMap = new Map();
      for (const row of db.all(
        "SELECT entity_id, value_json FROM entity_state_values WHERE book_id = ? AND field_key = 'holder'",
        [bookId]
      )) {
        const id = parseRefTargetId(parseJson(row.value_json));
        if (Number.isInteger(id) && id > 0) holderMap.set(Number(row.entity_id), id);
      }
      for (const c of changes) {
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
              rule_key: rule.rule_key,
              rule_type: rule.rule_type,
              enforcement: rule.enforcement,
              severity: rule.severity,
              message: `唯一物品「${item.name}」(#${item.id}) 同时归属多位人物 (${ownerIds.join(', ')})`,
              details: { entity_id: Number(item.id), item_name: item.name, owner_character_ids: ownerIds },
            });
          }
        }
      }
    }
  }

  const blocking = violations.filter(v => v.enforcement === 'block');
  if (blocking.length) {
    throw new DomainError(
      'WORLD_RULE_VIOLATION',
      blocking[0].message,
      400,
      { rule_key: blocking[0].rule_key, rule_type: blocking[0].rule_type, violations: blocking }
    );
  }
  return violations;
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
  validateEventRules,
  collectWorldRuleAuditIssues,
};
