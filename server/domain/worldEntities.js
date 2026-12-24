const crypto = require('crypto');
const db = require('../db');
const { DomainError } = require('./errors');
const graphIndex = require('../evidence/graphIndex');

const ENTITY_TYPES = new Set(['location', 'faction', 'item', 'rule', 'lore']);
const VALUE_TYPES = new Set(['text', 'enum', 'list', 'level', 'entity_ref', 'number', 'resource']);
const REF_TARGET_TYPES = new Set(['', 'any', 'character', 'location', 'faction', 'item', 'rule', 'lore']);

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

function json(value) {
  return JSON.stringify(value === undefined ? null : value);
}

function parseJson(value) {
  try { return JSON.parse(value); } catch (_) { return null; }
}

function sameJson(left, right) {
  return json(left) === json(right);
}

function validateParent(bookId, parentEntityId, selfId = null) {
  const pid = positiveId(parentEntityId, 'parent_entity_id', true);
  if (pid === null) return null;
  if (selfId !== null && pid === selfId) {
    throw new DomainError('VALIDATION_ERROR', '实体不能将自身设为父级', 400, { field: 'parent_entity_id' });
  }
  const parent = db.get(
    'SELECT id, parent_entity_id FROM world_entities WHERE id = ? AND book_id = ?',
    [pid, bookId]
  );
  if (!parent) {
    throw new DomainError('CROSS_BOOK_REFERENCE', '父级实体不存在或不属于当前书籍', 400, {
      field: 'parent_entity_id',
    });
  }
  // Cycle detection when updating parent_entity_id
  if (selfId !== null) {
    let cursor = parent.parent_entity_id;
    const seen = new Set([pid]);
    while (cursor !== null && cursor !== undefined) {
      if (Number(cursor) === selfId) {
        throw new DomainError('VALIDATION_ERROR', '父级实体链存在循环引用', 400, {
          field: 'parent_entity_id',
        });
      }
      if (seen.has(Number(cursor))) break;
      seen.add(Number(cursor));
      const next = db.get('SELECT parent_entity_id FROM world_entities WHERE id = ? AND book_id = ?', [cursor, bookId]);
      cursor = next ? next.parent_entity_id : null;
    }
  }
  return pid;
}

function getEntity(bookId, entityId) {
  const bid = ensureBook(bookId);
  const eid = positiveId(entityId, 'entity_id');
  const row = db.get('SELECT * FROM world_entities WHERE id = ? AND book_id = ?', [eid, bid]);
  if (!row) throw new DomainError('WORLD_ENTITY_NOT_FOUND', '世界实体不存在', 404);
  return row;
}

function listEntities(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const clauses = ['book_id = ?'];
  const params = [bid];
  if (filters.entity_type) {
    const et = text(filters.entity_type);
    if (!ENTITY_TYPES.has(et)) {
      throw new DomainError('VALIDATION_ERROR', 'entity_type 无效', 400, { field: 'entity_type' });
    }
    clauses.push('entity_type = ?');
    params.push(et);
  }
  if (filters.include_archived !== true && filters.include_archived !== 'true') {
    clauses.push('archived_at IS NULL');
  }
  if (filters.parent_entity_id !== undefined && filters.parent_entity_id !== '') {
    clauses.push('parent_entity_id = ?');
    params.push(positiveId(filters.parent_entity_id, 'parent_entity_id'));
  }
  return db.all(
    `SELECT * FROM world_entities WHERE ${clauses.join(' AND ')} ORDER BY id`,
    params
  );
}

function createEntity(bookId, input = {}) {
  const bid = ensureBook(bookId);
  const entityType = text(input.entity_type);
  if (!ENTITY_TYPES.has(entityType)) {
    throw new DomainError('VALIDATION_ERROR', 'entity_type 无效', 400, { field: 'entity_type' });
  }
  const name = text(input.name);
  if (!name) {
    throw new DomainError('VALIDATION_ERROR', '实体名称不能为空', 400, { field: 'name' });
  }
  const summary = text(input.summary);
  const parentEntityId = validateParent(bid, input.parent_entity_id);
  const isUnique = input.is_unique ? 1 : 0;
  const legacyWorldEntryId = positiveId(input.legacy_world_entry_id, 'legacy_world_entry_id', true);
  const time = new Date().toISOString();
  const entityId = db.inTransaction()
    ? (() => {
      const res = db.run(
        `INSERT INTO world_entities
         (book_id, entity_type, name, summary, parent_entity_id, is_unique, legacy_world_entry_id, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        [bid, entityType, name, summary, parentEntityId, isUnique, legacyWorldEntryId, time, time]
      );
      graphIndex.syncWorldEntity(bid, res.lastInsertRowid);
      return res.lastInsertRowid;
    })()
    : db.transaction(() => {
      const res = db.run(
        `INSERT INTO world_entities
         (book_id, entity_type, name, summary, parent_entity_id, is_unique, legacy_world_entry_id, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        [bid, entityType, name, summary, parentEntityId, isUnique, legacyWorldEntryId, time, time]
      );
      graphIndex.syncWorldEntity(bid, res.lastInsertRowid);
      return res.lastInsertRowid;
    });
  return getEntity(bid, entityId);
}

function updateEntity(bookId, entityId, patch = {}) {
  const existing = getEntity(bookId, entityId);
  const fields = [];
  const params = [];
  if (patch.entity_type !== undefined) {
    const et = text(patch.entity_type);
    if (!ENTITY_TYPES.has(et)) {
      throw new DomainError('VALIDATION_ERROR', 'entity_type 无效', 400, { field: 'entity_type' });
    }
    fields.push('entity_type = ?');
    params.push(et);
  }
  if (patch.name !== undefined) {
    const name = text(patch.name);
    if (!name) throw new DomainError('VALIDATION_ERROR', '实体名称不能为空', 400, { field: 'name' });
    fields.push('name = ?');
    params.push(name);
  }
  if (patch.summary !== undefined) {
    fields.push('summary = ?');
    params.push(text(patch.summary));
  }
  if (patch.parent_entity_id !== undefined) {
    const pid = validateParent(existing.book_id, patch.parent_entity_id, existing.id);
    fields.push('parent_entity_id = ?');
    params.push(pid);
  }
  if (patch.is_unique !== undefined) {
    fields.push('is_unique = ?');
    params.push(patch.is_unique ? 1 : 0);
  }
  if (patch.archived_at !== undefined) {
    fields.push('archived_at = ?');
    params.push(patch.archived_at ? text(patch.archived_at) : null);
  }
  if (!fields.length) return existing;
  fields.push('updated_at = ?');
  params.push(new Date().toISOString(), existing.id, existing.book_id);
  const runUpdate = () => {
    db.run(
      `UPDATE world_entities SET ${fields.join(', ')} WHERE id = ? AND book_id = ?`,
      params
    );
    graphIndex.syncWorldEntity(existing.book_id, existing.id);
  };
  if (db.inTransaction()) runUpdate();
  else db.transaction(runUpdate);
  return getEntity(existing.book_id, existing.id);
}

function archiveEntity(bookId, entityId) {
  return updateEntity(bookId, entityId, { archived_at: new Date().toISOString() });
}

// ---- Compatibility bridge for legacy world_entries ----

function syncFromWorldEntry(bookId, entry) {
  const bid = ensureBook(bookId);
  const existing = db.get(
    'SELECT * FROM world_entities WHERE book_id = ? AND legacy_world_entry_id = ?',
    [bid, entry.id]
  );
  const time = new Date().toISOString();
  const title = text(entry.title) || `条目 #${entry.id}`;
  const content = entry.content === undefined || entry.content === null ? '' : String(entry.content);
  if (existing) {
    db.run(
      `UPDATE world_entities SET name = ?, summary = ?, archived_at = NULL, updated_at = ?
       WHERE id = ? AND book_id = ?`,
      [title, content, time, existing.id, bid]
    );
    graphIndex.syncWorldEntity(bid, existing.id);
    return getEntity(bid, existing.id);
  }
  const res = db.run(
    `INSERT INTO world_entities
     (book_id, entity_type, name, summary, parent_entity_id, is_unique, legacy_world_entry_id, archived_at, created_at, updated_at)
     VALUES (?, 'lore', ?, ?, NULL, 0, ?, NULL, ?, ?)`,
    [bid, title, content, entry.id, time, time]
  );
  graphIndex.syncWorldEntity(bid, res.lastInsertRowid);
  return getEntity(bid, res.lastInsertRowid);
}

function archiveByWorldEntry(bookId, entryId) {
  const bid = ensureBook(bookId);
  const existing = db.get(
    'SELECT id FROM world_entities WHERE book_id = ? AND legacy_world_entry_id = ?',
    [bid, entryId]
  );
  if (!existing) return null;
  const time = new Date().toISOString();
  db.run(
    'UPDATE world_entities SET archived_at = ?, legacy_world_entry_id = NULL, updated_at = ? WHERE id = ? AND book_id = ?',
    [time, time, existing.id, bid]
  );
  graphIndex.syncWorldEntity(bid, existing.id);
  return getEntity(bid, existing.id);
}

function listMergedWorldview(bookId) {
  const legacyEntries = db.all(
    'SELECT id, title, content FROM world_entries WHERE book_id = ? ORDER BY id',
    [bookId]
  );
  const mirroredLegacyIds = new Set();
  const entities = db.all(
    'SELECT * FROM world_entities WHERE book_id = ? AND archived_at IS NULL ORDER BY id',
    [bookId]
  );
  const items = [];
  for (const entity of entities) {
    if (entity.legacy_world_entry_id != null) {
      mirroredLegacyIds.add(Number(entity.legacy_world_entry_id));
    }
    items.push({
      id: entity.legacy_world_entry_id || entity.id,
      entity_id: entity.id,
      entity_type: entity.entity_type,
      title: entity.name,
      content: entity.summary,
    });
  }
  for (const entry of legacyEntries) {
    if (mirroredLegacyIds.has(Number(entry.id))) continue;
    items.push({
      id: entry.id,
      entity_id: null,
      entity_type: 'lore',
      title: entry.title,
      content: entry.content,
    });
  }
  return items;
}

// ---- Entity field definitions ----

function listEntityFields(bookId, entityType = null) {
  const bid = ensureBook(bookId);
  if (entityType) {
    const et = text(entityType);
    if (!ENTITY_TYPES.has(et)) {
      throw new DomainError('VALIDATION_ERROR', 'entity_type 无效', 400, { field: 'entity_type' });
    }
    return db.all(
      'SELECT * FROM entity_field_definitions WHERE book_id = ? AND entity_type = ? ORDER BY sort_order, id',
      [bid, et]
    ).map(row => ({ ...row, options: parseJson(row.options_json) || [] }));
  }
  return db.all(
    'SELECT * FROM entity_field_definitions WHERE book_id = ? ORDER BY entity_type, sort_order, id',
    [bid]
  ).map(row => ({ ...row, options: parseJson(row.options_json) || [] }));
}

function createEntityField(bookId, input = {}) {
  const bid = ensureBook(bookId);
  const entityType = text(input.entity_type);
  const fieldKey = text(input.field_key);
  const label = text(input.label);
  const valueType = text(input.value_type) || 'text';
  const refTargetType = text(input.ref_target_type);
  if (!ENTITY_TYPES.has(entityType)) {
    throw new DomainError('VALIDATION_ERROR', 'entity_type 无效', 400, { field: 'entity_type' });
  }
  if (!/^[a-z][a-z0-9_]*$/.test(fieldKey)) {
    throw new DomainError('INVALID_STATE_FIELD', 'field_key 无效', 400, { field: 'field_key' });
  }
  if (!label || !VALUE_TYPES.has(valueType)) {
    throw new DomainError('VALIDATION_ERROR', '字段名称或类型无效', 400);
  }
  if (!REF_TARGET_TYPES.has(refTargetType)) {
    throw new DomainError('VALIDATION_ERROR', 'ref_target_type 无效', 400, { field: 'ref_target_type' });
  }
  const rawOptions = input.options === undefined || input.options === null ? [] : input.options;
  if (!Array.isArray(rawOptions)) {
    throw new DomainError('VALIDATION_ERROR', 'options 必须是数组', 400, { field: 'options' });
  }
  const options = rawOptions.map(o => text(o)).filter(Boolean);
  if ((valueType === 'enum' || valueType === 'level') && !options.length) {
    throw new DomainError('VALIDATION_ERROR', `${valueType} 类型字段必须提供非空 options 候选项`, 400, {
      field: 'options',
      value_type: valueType,
    });
  }
  const time = new Date().toISOString();
  try {
    const res = db.run(
      `INSERT INTO entity_field_definitions
       (book_id, entity_type, field_key, label, value_type, options_json, ref_target_type, enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bid,
        entityType,
        fieldKey,
        label,
        valueType,
        json(options),
        refTargetType,
        input.enabled === false ? 0 : 1,
        Number(input.sort_order) || 0,
        time,
        time,
      ]
    );
    const created = db.get('SELECT * FROM entity_field_definitions WHERE id = ?', [res.lastInsertRowid]);
    return { ...created, options };
  } catch (err) {
    if (/UNIQUE/.test(err.message)) {
      throw new DomainError('STATE_FIELD_EXISTS', '实体状态字段已经存在', 409);
    }
    throw err;
  }
}

// ---- Entity state projection & ledger hooks ----

function entityStateProjection(bookId, entityId, fieldKey) {
  const row = db.get(
    `SELECT value_json, source_event_id, last_event_id
     FROM entity_state_values
     WHERE book_id = ? AND entity_id = ? AND field_key = ?`,
    [bookId, entityId, fieldKey]
  );
  return row ? { ...row, value: parseJson(row.value_json) } : null;
}

function getEntityCurrentStates(bookId, entityId) {
  const entity = getEntity(bookId, entityId);
  return db.all(
    `SELECT d.field_key, d.label, d.value_type, d.options_json, d.ref_target_type, d.sort_order,
       v.value_json, v.source_event_id, v.last_event_id
     FROM entity_field_definitions d
     LEFT JOIN entity_state_values v
       ON v.book_id = d.book_id AND v.entity_id = ? AND v.field_key = d.field_key
     WHERE d.book_id = ? AND d.entity_type = ? AND d.enabled = 1
     ORDER BY d.sort_order, d.id`,
    [entity.id, entity.book_id, entity.entity_type]
  ).map(row => ({
    field_key: row.field_key,
    label: row.label,
    value_type: row.value_type,
    options: parseJson(row.options_json) || [],
    ref_target_type: row.ref_target_type || '',
    value: row.value_json === null ? null : parseJson(row.value_json),
    source_event_id: row.source_event_id || null,
    last_event_id: row.last_event_id || null,
  }));
}

function normalizeEntityStateChange(bookId, raw, options = {}) {
  const bid = ensureBook(bookId);
  const entityId = positiveId(raw.subject_ref, 'subject_ref');
  const entity = db.get(
    'SELECT * FROM world_entities WHERE id = ? AND book_id = ?',
    [entityId, bid]
  );
  if (!entity) {
    throw new DomainError('CROSS_BOOK_REFERENCE', '世界实体不属于当前书籍或不存在', 400, {
      field: 'subject_ref',
    });
  }
  const fieldKey = text(raw.field_key);
  if (!fieldKey) {
    throw new DomainError('INVALID_STATE_FIELD', '实体状态字段不能为空', 400, { field: 'field_key' });
  }
  const definition = db.get(
    `SELECT * FROM entity_field_definitions
     WHERE book_id = ? AND entity_type = ? AND field_key = ? AND enabled = 1`,
    [bid, entity.entity_type, fieldKey]
  );
  if (!definition) {
    throw new DomainError(
      'STATE_FIELD_NOT_FOUND',
      `实体类型「${entity.entity_type}」的状态字段「${fieldKey}」不存在或未启用`,
      400,
      { field: 'field_key', entity_type: entity.entity_type }
    );
  }
  const ledger = require('./storyLedger');
  const worldRules = require('./worldRules');
  const strictEnum = options.strictEnum !== undefined
    ? options.strictEnum
    : worldRules.isRuleBlocking(bid, 'enum_membership');
  const newValue = ledger.normalizeStateValue(definition, raw.new_value, { strictEnum });
  const hasOld = Object.hasOwn(raw, 'old_value');
  const oldValue = hasOld ? ledger.normalizeStateValue(definition, raw.old_value, { strictEnum: false, strictResource: false }) : null;
  let current = null;
  let currentValue = null;
  if (options.branchId != null && options.checkOld === true) {
    const asOf = require('./temporalState').getAsOfState(bid, { branch_id: options.branchId });
    const entityEntry = asOf?.entities?.[String(entityId)] || asOf?.entities?.[entityId];
    const stateObj = entityEntry?.states?.[fieldKey];
    currentValue = stateObj !== undefined ? stateObj.value : null;
    current = stateObj ? { value: stateObj.value, last_event_id: stateObj.event_id ?? null } : null;
  } else {
    current = entityStateProjection(bid, entityId, fieldKey);
    currentValue = current ? current.value : null;
  }
  if (options.checkOld !== false && hasOld && !sameJson(oldValue, currentValue)) {
    throw new DomainError('STALE_OLD_VALUE', `“${definition.label}”的当前值已经变化`, 409, {
      entity_id: entityId,
      field_key: fieldKey,
      expected: oldValue,
      actual: currentValue,
      actual_event_id: current ? current.last_event_id : null,
    });
  }
  return {
    change_kind: 'world_entity_state',
    subject_ref: String(entityId),
    field_key: fieldKey,
    old_value: hasOld ? oldValue : currentValue,
    new_value: newValue,
    metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
  };
}

function applyEntityStateProjection(bookId, eventId, change, options = {}) {
  const entityId = Number(change.subject_ref);
  if (change.new_value === null) {
    db.run(
      'DELETE FROM entity_state_values WHERE book_id = ? AND entity_id = ? AND field_key = ?',
      [bookId, entityId, change.field_key]
    );
    if (!options.skipGraphSync) graphIndex.syncWorldEntityStates(bookId, entityId);
    return;
  }
  db.run(
    `INSERT INTO entity_state_values
     (book_id, entity_id, field_key, value_json, source_event_id, last_event_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(book_id, entity_id, field_key) DO UPDATE SET
       value_json = excluded.value_json,
       last_event_id = excluded.last_event_id,
       updated_at = excluded.updated_at`,
    [bookId, entityId, change.field_key, json(change.new_value), eventId, eventId, new Date().toISOString()]
  );
  if (!options.skipGraphSync) graphIndex.syncWorldEntityStates(bookId, entityId);
}

function entityStateChecksum(bookId) {
  const rows = db.all(
    `SELECT entity_id, field_key, value_json, source_event_id, last_event_id
     FROM entity_state_values WHERE book_id = ?
     ORDER BY entity_id, field_key`,
    [bookId]
  );
  return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

function updateEntityStateWatermark(bookId, lastEventId, rebuiltAt = null) {
  const checksum = entityStateChecksum(bookId);
  db.run(
    `INSERT INTO projection_watermarks
     (book_id, projection_name, last_event_id, rebuilt_at, checksum)
     VALUES (?, 'world_entities', ?, ?, ?)
     ON CONFLICT(book_id, projection_name) DO UPDATE SET
       last_event_id = excluded.last_event_id,
       rebuilt_at = excluded.rebuilt_at,
       checksum = excluded.checksum`,
    [bookId, lastEventId || 0, rebuiltAt, checksum]
  );
  return checksum;
}

function rebuildEntityStateProjectionInternal(bookId) {
  const { CHRONOLOGICAL_ORDER_SQL } = require('./storyLedger');
  db.run('DELETE FROM entity_state_values WHERE book_id = ?', [bookId]);
  const rows = db.all(
    `SELECT e.id AS event_id, ec.subject_ref, ec.field_key, ec.new_value_json
     FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     JOIN story_event_changes ec
       ON ec.event_id = e.id AND ec.change_kind = 'world_entity_state'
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
  for (const row of rows) {
    applyEntityStateProjection(bookId, row.event_id, {
      subject_ref: row.subject_ref,
      field_key: row.field_key,
      new_value: parseJson(row.new_value_json),
    }, { skipGraphSync: true });
    lastEventId = Math.max(lastEventId, row.event_id);
  }
  const rebuiltAt = new Date().toISOString();
  const checksum = updateEntityStateWatermark(bookId, lastEventId, rebuiltAt);
  graphIndex.invalidateBookGraph(bookId);
  return {
    projection: 'world_entities',
    last_event_id: lastEventId,
    checksum,
    rebuilt_at: rebuiltAt,
  };
}

function computeExpectedEntityStates(bookId) {
  const { CHRONOLOGICAL_ORDER_SQL } = require('./storyLedger');
  const bid = ensureBook(bookId);
  const expected = new Map();
  const rows = db.all(
    `SELECT e.id AS event_id, ec.subject_ref, ec.field_key, ec.new_value_json
     FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     JOIN story_event_changes ec
       ON ec.event_id = e.id AND ec.change_kind = 'world_entity_state'
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
     ORDER BY
       ${CHRONOLOGICAL_ORDER_SQL},
       ec.sort_order,
       ec.id`,
    [bid]
  );
  for (const row of rows) {
    const value = parseJson(row.new_value_json);
    const key = `${Number(row.subject_ref)}:${row.field_key}`;
    if (value === null) expected.delete(key);
    else expected.set(key, { entity_id: Number(row.subject_ref), field_key: row.field_key, value, last_event_id: row.event_id });
  }
  return expected;
}

// ---- World entity M2M links ----

function hydrateEntityLink(row) {
  if (!row) return null;
  const parsedMeta = parseJson(row.metadata_json);
  return {
    id: row.id,
    book_id: row.book_id,
    source_entity_id: row.source_entity_id,
    target_entity_id: row.target_entity_id,
    link_type: row.link_type,
    label: row.label || '',
    symmetric: Boolean(row.symmetric),
    note: row.note || '',
    metadata_json: row.metadata_json || '{}',
    metadata: parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta) ? parsedMeta : {},
    valid_from_event_id: row.valid_from_event_id ?? null,
    valid_to_event_id: row.valid_to_event_id ?? null,
    branch_id: row.branch_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    source_entity: {
      id: row.source_entity_id,
      name: row.source_name || '',
      entity_type: row.source_entity_type || '',
      archived: Boolean(row.source_archived_at),
    },
    target_entity: {
      id: row.target_entity_id,
      name: row.target_name || '',
      entity_type: row.target_entity_type || '',
      archived: Boolean(row.target_archived_at),
    },
  };
}

function getEntityLink(bookId, linkId) {
  const bid = ensureBook(bookId);
  const id = positiveId(linkId, 'link_id');
  const row = db.get(
    `SELECT l.*,
       se.name AS source_name, se.entity_type AS source_entity_type, se.archived_at AS source_archived_at,
       te.name AS target_name, te.entity_type AS target_entity_type, te.archived_at AS target_archived_at
     FROM world_entity_links l
     LEFT JOIN world_entities se ON se.id = l.source_entity_id
     LEFT JOIN world_entities te ON te.id = l.target_entity_id
     WHERE l.id = ? AND l.book_id = ?`,
    [id, bid]
  );
  if (!row) {
    throw new DomainError('WORLD_ENTITY_LINK_NOT_FOUND', '实体关联不存在', 404);
  }
  return hydrateEntityLink(row);
}

function validateLinkEventId(bookId, value, field) {
  const eid = positiveId(value, field, true);
  if (eid === null) return null;
  const row = db.get('SELECT id FROM story_events WHERE id = ? AND book_id = ?', [eid, bookId]);
  if (!row) {
    throw new DomainError('CROSS_BOOK_REFERENCE', `${field} 指向的事件不存在或不属于当前书籍`, 400, { field });
  }
  return eid;
}

function validateLinkBranchId(bookId, value) {
  const brId = positiveId(value, 'branch_id', true);
  if (brId === null) return null;
  const row = db.get('SELECT id FROM timeline_branches WHERE id = ? AND book_id = ?', [brId, bookId]);
  if (!row) {
    throw new DomainError('CROSS_BOOK_REFERENCE', 'branch_id 指向的分支不存在或不属于当前书籍', 400, { field: 'branch_id' });
  }
  return brId;
}

function normalizeLinkMetadata(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainError('VALIDATION_ERROR', 'metadata 必须是对象', 400, { field: 'metadata' });
  }
  return raw;
}

function assertNoDuplicateEntityLink(bookId, { sourceEntityId, targetEntityId, linkType, symmetric, branchId, excludeId = null }) {
  const branchClause = branchId === null ? 'branch_id IS NULL' : 'branch_id = ?';
  const baseParams = branchId === null ? [bookId, linkType] : [bookId, linkType, branchId];
  const excludeClause = excludeId != null ? ' AND id != ?' : '';
  const excludeParams = excludeId != null ? [excludeId] : [];

  const rows = db.all(
    `SELECT id, source_entity_id, target_entity_id, symmetric
     FROM world_entity_links
     WHERE book_id = ? AND link_type = ? AND ${branchClause}${excludeClause}
       AND (
         (source_entity_id = ? AND target_entity_id = ?)
         OR (source_entity_id = ? AND target_entity_id = ?)
       )`,
    [...baseParams, ...excludeParams, sourceEntityId, targetEntityId, targetEntityId, sourceEntityId]
  );

  for (const row of rows) {
    const exactMatch = Number(row.source_entity_id) === sourceEntityId && Number(row.target_entity_id) === targetEntityId;
    const reverseMatch = Number(row.source_entity_id) === targetEntityId && Number(row.target_entity_id) === sourceEntityId;
    if (exactMatch || (reverseMatch && (Boolean(symmetric) || Boolean(row.symmetric)))) {
      throw new DomainError('WORLD_ENTITY_LINK_EXISTS', '相同的实体关联已存在', 409, {
        existing_link_id: row.id,
        link_type: linkType,
      });
    }
  }
}

function listEntityLinks(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const clauses = ['l.book_id = ?'];
  const params = [bid];
  if (filters.entity_id !== undefined && filters.entity_id !== '') {
    const eid = positiveId(filters.entity_id, 'entity_id');
    clauses.push('(l.source_entity_id = ? OR l.target_entity_id = ?)');
    params.push(eid, eid);
  }
  if (filters.source_entity_id !== undefined && filters.source_entity_id !== '') {
    clauses.push('l.source_entity_id = ?');
    params.push(positiveId(filters.source_entity_id, 'source_entity_id'));
  }
  if (filters.target_entity_id !== undefined && filters.target_entity_id !== '') {
    clauses.push('l.target_entity_id = ?');
    params.push(positiveId(filters.target_entity_id, 'target_entity_id'));
  }
  if (filters.link_type !== undefined && text(filters.link_type)) {
    clauses.push('l.link_type = ?');
    params.push(text(filters.link_type));
  }
  if (filters.branch_id !== undefined && filters.branch_id !== '') {
    if (filters.branch_id === null || String(filters.branch_id).trim().toLowerCase() === 'null') {
      clauses.push('l.branch_id IS NULL');
    } else {
      clauses.push('l.branch_id = ?');
      params.push(positiveId(filters.branch_id, 'branch_id'));
    }
  }
  if (filters.as_of_event_id !== undefined && filters.as_of_event_id !== null && filters.as_of_event_id !== '') {
    const asOfEid = positiveId(filters.as_of_event_id, 'as_of_event_id');
    clauses.push('(l.valid_from_event_id IS NULL OR l.valid_from_event_id <= ?)');
    clauses.push('(l.valid_to_event_id IS NULL OR l.valid_to_event_id >= ?)');
    params.push(asOfEid, asOfEid);
  }
  if (filters.include_archived !== true && filters.include_archived !== 'true') {
    clauses.push('se.archived_at IS NULL AND te.archived_at IS NULL');
  }
  return db.all(
    `SELECT l.*,
       se.name AS source_name, se.entity_type AS source_entity_type, se.archived_at AS source_archived_at,
       te.name AS target_name, te.entity_type AS target_entity_type, te.archived_at AS target_archived_at
     FROM world_entity_links l
     LEFT JOIN world_entities se ON se.id = l.source_entity_id
     LEFT JOIN world_entities te ON te.id = l.target_entity_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY l.id`,
    params
  ).map(hydrateEntityLink);
}

function createEntityLink(bookId, payload = {}) {
  const bid = ensureBook(bookId);
  const sourceEntityId = positiveId(payload.source_entity_id, 'source_entity_id');
  const targetEntityId = positiveId(payload.target_entity_id, 'target_entity_id');
  if (sourceEntityId === targetEntityId) {
    throw new DomainError('VALIDATION_ERROR', '实体不能与自身建立关联', 400, { field: 'target_entity_id' });
  }
  const linkType = text(payload.link_type);
  if (!linkType) {
    throw new DomainError('VALIDATION_ERROR', 'link_type 不能为空', 400, { field: 'link_type' });
  }
  const sourceEntity = db.get(
    'SELECT id, archived_at FROM world_entities WHERE id = ? AND book_id = ?',
    [sourceEntityId, bid]
  );
  if (!sourceEntity) {
    throw new DomainError('CROSS_BOOK_REFERENCE', '源实体不存在或不属于当前书籍', 400, { field: 'source_entity_id' });
  }
  if (sourceEntity.archived_at) {
    throw new DomainError('VALIDATION_ERROR', '已归档的源实体不能建立新关联', 400, { field: 'source_entity_id' });
  }
  const targetEntity = db.get(
    'SELECT id, archived_at FROM world_entities WHERE id = ? AND book_id = ?',
    [targetEntityId, bid]
  );
  if (!targetEntity) {
    throw new DomainError('CROSS_BOOK_REFERENCE', '目标实体不存在或不属于当前书籍', 400, { field: 'target_entity_id' });
  }
  if (targetEntity.archived_at) {
    throw new DomainError('VALIDATION_ERROR', '已归档的目标实体不能建立新关联', 400, { field: 'target_entity_id' });
  }

  const label = text(payload.label);
  const symmetric = payload.symmetric ? 1 : 0;
  const note = text(payload.note);
  const metadata = normalizeLinkMetadata(payload.metadata);
  const validFromEventId = validateLinkEventId(bid, payload.valid_from_event_id, 'valid_from_event_id');
  const validToEventId = validateLinkEventId(bid, payload.valid_to_event_id, 'valid_to_event_id');
  const branchId = validateLinkBranchId(bid, payload.branch_id);

  assertNoDuplicateEntityLink(bid, {
    sourceEntityId,
    targetEntityId,
    linkType,
    symmetric: Boolean(symmetric),
    branchId,
  });

  const time = new Date().toISOString();
  const insertWork = () => {
    const res = db.run(
      `INSERT INTO world_entity_links
       (book_id, source_entity_id, target_entity_id, link_type, label, symmetric, note, metadata_json, valid_from_event_id, valid_to_event_id, branch_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bid,
        sourceEntityId,
        targetEntityId,
        linkType,
        label,
        symmetric,
        note,
        json(metadata),
        validFromEventId,
        validToEventId,
        branchId,
        time,
        time,
      ]
    );
    graphIndex.syncWorldEntityLink(bid, sourceEntityId, targetEntityId);
    return res.lastInsertRowid;
  };
  const linkId = db.inTransaction() ? insertWork() : db.transaction(insertWork);
  return getEntityLink(bid, linkId);
}

function updateEntityLink(bookId, linkId, patch = {}) {
  const existing = getEntityLink(bookId, linkId);
  const bid = existing.book_id;
  const fields = [];
  const params = [];

  let nextLinkType = existing.link_type;
  let nextSymmetric = existing.symmetric;
  let nextBranchId = existing.branch_id;

  if (patch.link_type !== undefined) {
    const linkType = text(patch.link_type);
    if (!linkType) {
      throw new DomainError('VALIDATION_ERROR', 'link_type 不能为空', 400, { field: 'link_type' });
    }
    nextLinkType = linkType;
    fields.push('link_type = ?');
    params.push(linkType);
  }
  if (patch.label !== undefined) {
    fields.push('label = ?');
    params.push(text(patch.label));
  }
  if (patch.symmetric !== undefined) {
    nextSymmetric = Boolean(patch.symmetric);
    fields.push('symmetric = ?');
    params.push(nextSymmetric ? 1 : 0);
  }
  if (patch.note !== undefined) {
    fields.push('note = ?');
    params.push(text(patch.note));
  }
  if (patch.metadata !== undefined) {
    const metadata = normalizeLinkMetadata(patch.metadata);
    fields.push('metadata_json = ?');
    params.push(json(metadata));
  }
  if (patch.valid_from_event_id !== undefined) {
    const eid = validateLinkEventId(bid, patch.valid_from_event_id, 'valid_from_event_id');
    fields.push('valid_from_event_id = ?');
    params.push(eid);
  }
  if (patch.valid_to_event_id !== undefined) {
    const eid = validateLinkEventId(bid, patch.valid_to_event_id, 'valid_to_event_id');
    fields.push('valid_to_event_id = ?');
    params.push(eid);
  }
  if (patch.branch_id !== undefined) {
    nextBranchId = validateLinkBranchId(bid, patch.branch_id);
    fields.push('branch_id = ?');
    params.push(nextBranchId);
  }

  if (!fields.length) return existing;

  assertNoDuplicateEntityLink(bid, {
    sourceEntityId: existing.source_entity_id,
    targetEntityId: existing.target_entity_id,
    linkType: nextLinkType,
    symmetric: nextSymmetric,
    branchId: nextBranchId,
    excludeId: existing.id,
  });

  fields.push('updated_at = ?');
  params.push(new Date().toISOString(), existing.id, bid);
  const updateWork = () => {
    db.run(
      `UPDATE world_entity_links SET ${fields.join(', ')} WHERE id = ? AND book_id = ?`,
      params
    );
    graphIndex.syncWorldEntityLink(bid, existing.source_entity_id, existing.target_entity_id);
  };
  if (db.inTransaction()) updateWork();
  else db.transaction(updateWork);
  return getEntityLink(bid, existing.id);
}

function deleteEntityLink(bookId, linkId) {
  const existing = getEntityLink(bookId, linkId);
  const deleteWork = () => {
    db.run('DELETE FROM world_entity_links WHERE id = ? AND book_id = ?', [existing.id, existing.book_id]);
    graphIndex.syncWorldEntityLink(existing.book_id, existing.source_entity_id, existing.target_entity_id);
  };
  if (db.inTransaction()) deleteWork();
  else db.transaction(deleteWork);
  return { deleted: true, id: existing.id };
}

function adjustEntityNumericResource(bookId, entityId, fieldKey, delta, options = {}) {
  const bid = ensureBook(bookId);
  const entity = getEntity(bid, entityId);
  const key = text(fieldKey);
  if (!key) {
    throw new DomainError('INVALID_STATE_FIELD', '实体状态字段不能为空', 400, { field: 'field_key' });
  }
  const definition = db.get(
    `SELECT * FROM entity_field_definitions
     WHERE book_id = ? AND entity_type = ? AND field_key = ? AND enabled = 1`,
    [bid, entity.entity_type, key]
  );
  if (!definition) {
    throw new DomainError('STATE_FIELD_NOT_FOUND', `实体字段「${key}」不存在或未启用`, 404, { field: 'field_key' });
  }
  if (definition.value_type !== 'number' && definition.value_type !== 'resource') {
    throw new DomainError('VALIDATION_ERROR', `字段「${key}」不是数值/资源类型（${definition.value_type}）`, 400, { field: 'field_key' });
  }
  const deltaNum = Number(delta);
  if (!Number.isFinite(deltaNum)) {
    throw new DomainError('VALIDATION_ERROR', '资源变化量必须是有限数字', 400, { field: 'delta' });
  }
  const current = entityStateProjection(bid, entity.id, key);
  const prevValue = current && Number.isFinite(Number(current.value)) ? Number(current.value) : 0;
  const nextValue = Math.round((prevValue + deltaNum) * 10000) / 10000;
  if (definition.value_type === 'resource' && nextValue < 0 && options.allowNegative !== true) {
    throw new DomainError('RESOURCE_INSUFFICIENT', `资源「${definition.label}」不足（当前 ${prevValue}，变化 ${deltaNum}）`, 409, {
      entity_id: entity.id,
      field_key: key,
      previous_value: prevValue,
      delta: deltaNum,
    });
  }
  const normalized = normalizeEntityStateChange(bid, {
    subject_ref: String(entity.id),
    field_key: key,
    old_value: current ? current.value : null,
    new_value: nextValue,
  }, { checkOld: false });
  if (options.commit !== false) {
    const ledger = require('./storyLedger');
    const committed = ledger.commitEvent(bid, {
      title: options.title || `${entity.name} 资源变化：${definition.label} ${deltaNum >= 0 ? '+' : ''}${deltaNum}`,
      summary: options.summary || `${entity.name} 的 ${definition.label} 从 ${prevValue} 变为 ${nextValue}`,
      chapter_id: options.chapter_id || null,
      story_time_order: options.story_time_order,
      branch_id: options.branch_id || null,
      origin: options.origin || 'manual',
      changes: [normalized],
    }, options.actor || 'author');
    return {
      entity_id: entity.id,
      field_key: key,
      previous_value: prevValue,
      delta: deltaNum,
      new_value: nextValue,
      event_id: committed.event.id,
    };
  }
  return {
    entity_id: entity.id,
    field_key: key,
    previous_value: prevValue,
    delta: deltaNum,
    new_value: nextValue,
    change: normalized,
  };
}

module.exports = {
  ENTITY_TYPES,
  VALUE_TYPES,
  getEntity,
  listEntities,
  createEntity,
  updateEntity,
  archiveEntity,
  syncFromWorldEntry,
  archiveByWorldEntry,
  listMergedWorldview,
  listEntityFields,
  createEntityField,
  entityStateProjection,
  getEntityCurrentStates,
  normalizeEntityStateChange,
  applyEntityStateProjection,
  adjustEntityNumericResource,
  entityStateChecksum,
  updateEntityStateWatermark,
  rebuildEntityStateProjectionInternal,
  computeExpectedEntityStates,
  getEntityLink,
  listEntityLinks,
  createEntityLink,
  updateEntityLink,
  deleteEntityLink,
};
