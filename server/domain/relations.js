const crypto = require('crypto');
const db = require('../db');
const { DomainError } = require('./errors');
const graphIndex = require('../evidence/graphIndex');

const DIRECTIONS = new Set(['none', 'a_to_b', 'b_to_a', 'both']);
const POLARITIES = new Set(['positive', 'neutral', 'negative', 'mixed']);
const LIFECYCLES = new Set(['active', 'dormant', 'ended']);
const SECRECY = new Set(['public', 'secret']);
const MUTUALLY_EXCLUSIVE_RELATION_TYPES = {
  ally: ['enemy'],
  lover: ['enemy'],
  enemy: ['ally', 'lover'],
};
const PUBLIC_ID_RE = /^rel_[a-zA-Z0-9_-]+$/;
const UNVOLUMED_SORT_ORDER = 2147483647;
const MUTABLE_FIELDS = new Set([
  'relation_type_id',
  'direction',
  'strength',
  'polarity',
  'lifecycle',
  'secrecy',
  'note',
  'trust_a_to_b',
  'trust_b_to_a',
]);

function normalizeTrustScore(value, field = 'trust_score', fallback = 0.5) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 1) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是 0.0 到 1.0 之间的数字`, 400, { field });
  }
  return Math.round(num * 10000) / 10000;
}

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

function getCharacter(bookId, characterId, field) {
  const id = positiveId(characterId, field);
  const row = db.get('SELECT id, name FROM characters WHERE id = ? AND book_id = ?', [id, bookId]);
  if (!row) throw new DomainError('CROSS_BOOK_REFERENCE', '关系人物不属于当前书籍', 400, { field });
  return row;
}

function getRelationType(bookId, relationTypeId) {
  const id = positiveId(relationTypeId, 'relation_type_id');
  const row = db.get(
    'SELECT * FROM relation_type_definitions WHERE id = ? AND book_id = ?',
    [id, bookId]
  );
  if (!row) {
    throw new DomainError('CROSS_BOOK_REFERENCE', '关系类型不属于当前书籍', 400, {
      field: 'relation_type_id',
    });
  }
  return row;
}

function generatePublicId() {
  return `rel_${crypto.randomBytes(8).toString('hex')}`;
}

function reverseDirection(direction) {
  if (direction === 'a_to_b') return 'b_to_a';
  if (direction === 'b_to_a') return 'a_to_b';
  return direction;
}

function snapshotFromRow(row) {
  if (!row) return null;
  return {
    endpoint_a: Number(row.endpoint_a),
    endpoint_b: Number(row.endpoint_b),
    relation_type_id: Number(row.relation_type_id),
    direction: row.direction,
    strength: Number(row.strength),
    polarity: row.polarity,
    lifecycle: row.lifecycle,
    secrecy: row.secrecy,
    note: row.note || '',
    trust_a_to_b: row.trust_a_to_b !== undefined && row.trust_a_to_b !== null ? Number(row.trust_a_to_b) : 0.5,
    trust_b_to_a: row.trust_b_to_a !== undefined && row.trust_b_to_a !== null ? Number(row.trust_b_to_a) : 0.5,
  };
}

function relationRow(bookId, publicId) {
  return db.get(
    'SELECT * FROM character_relations WHERE public_id = ? AND book_id = ?',
    [publicId, bookId]
  );
}

function validateSnapshot(bookId, value, publicId, current = null, context = null) {
  if (!value || typeof value !== 'object') {
    throw new DomainError('VALIDATION_ERROR', '关系快照必须是对象', 400);
  }
  let rawA = value.endpoint_a !== undefined ? value.endpoint_a : value.character_a_id;
  let rawB = value.endpoint_b !== undefined ? value.endpoint_b : value.character_b_id;
  if (rawA === undefined && current) rawA = current.endpoint_a;
  if (rawB === undefined && current) rawB = current.endpoint_b;
  let characterA;
  let characterB;
  if (context) {
    const idA = positiveId(rawA, 'character_a_id');
    characterA = context.charactersById.get(idA);
    if (!characterA) throw new DomainError('CROSS_BOOK_REFERENCE', '关系人物不属于当前书籍', 400, { field: 'character_a_id' });
    const idB = positiveId(rawB, 'character_b_id');
    characterB = context.charactersById.get(idB);
    if (!characterB) throw new DomainError('CROSS_BOOK_REFERENCE', '关系人物不属于当前书籍', 400, { field: 'character_b_id' });
  } else {
    characterA = getCharacter(bookId, rawA, 'character_a_id');
    characterB = getCharacter(bookId, rawB, 'character_b_id');
  }
  if (characterA.id === characterB.id) {
    throw new DomainError('VALIDATION_ERROR', '人物不能与自己建立关系', 400);
  }
  const swapped = characterA.id > characterB.id;
  const endpointA = Math.min(characterA.id, characterB.id);
  const endpointB = Math.max(characterA.id, characterB.id);
  const rawTypeId = value.relation_type_id === undefined && current
    ? current.relation_type_id
    : value.relation_type_id;
  let type;
  if (context) {
    const tid = positiveId(rawTypeId, 'relation_type_id');
    type = context.typesById.get(tid);
    if (!type) {
      throw new DomainError('CROSS_BOOK_REFERENCE', '关系类型不属于当前书籍', 400, {
        field: 'relation_type_id',
      });
    }
  } else {
    type = getRelationType(bookId, rawTypeId);
  }
  let direction = text(value.direction) || (current && current.direction) || type.default_direction;
  if (!DIRECTIONS.has(direction)) throw new DomainError('VALIDATION_ERROR', '关系方向无效', 400);
  if (swapped && (value.endpoint_a === undefined || value.endpoint_b === undefined)) {
    direction = reverseDirection(direction);
  }
  const strength = value.strength === undefined
    ? (current ? Number(current.strength) : 3)
    : Number(value.strength);
  if (!Number.isInteger(strength) || strength < 1 || strength > 5) {
    throw new DomainError('VALIDATION_ERROR', '关系强度必须是 1 到 5', 400);
  }
  const polarity = text(value.polarity) || (current && current.polarity) || type.default_polarity;
  const lifecycle = text(value.lifecycle) || (current && current.lifecycle) || 'active';
  const secrecy = text(value.secrecy) || (current && current.secrecy) || 'public';
  if (!POLARITIES.has(polarity)) throw new DomainError('VALIDATION_ERROR', '关系极性无效', 400);
  if (!LIFECYCLES.has(lifecycle)) throw new DomainError('VALIDATION_ERROR', '关系生命周期无效', 400);
  if (!SECRECY.has(secrecy)) throw new DomainError('VALIDATION_ERROR', '关系保密性无效', 400);

  if (context) {
    const dupKey = `${endpointA}:${endpointB}:${type.id}`;
    const existingPublicId = context.projectedByKey.get(dupKey);
    if (existingPublicId && existingPublicId !== publicId) {
      throw new DomainError('RELATION_EXISTS', '这对人物已经存在相同类型的关系', 409, {
        public_id: existingPublicId,
      });
    }
  } else {
    const duplicate = db.get(
      `SELECT public_id FROM character_relations
       WHERE book_id = ? AND endpoint_a = ? AND endpoint_b = ? AND relation_type_id = ?
         AND public_id != ?`,
      [bookId, endpointA, endpointB, type.id, publicId]
    );
    if (duplicate) {
      throw new DomainError('RELATION_EXISTS', '这对人物已经存在相同类型的关系', 409, {
        public_id: duplicate.public_id,
      });
    }
    if (lifecycle === 'active') {
      const conflictingKeys = MUTUALLY_EXCLUSIVE_RELATION_TYPES[type.type_key];
      if (conflictingKeys && conflictingKeys.length > 0) {
        const placeholders = conflictingKeys.map(() => '?').join(',');
        const conflict = db.get(
          `SELECT r.public_id, t.type_key
           FROM character_relations r
           JOIN relation_type_definitions t ON t.id = r.relation_type_id
           WHERE r.book_id = ? AND r.endpoint_a = ? AND r.endpoint_b = ?
             AND r.lifecycle = 'active' AND r.public_id != ?
             AND COALESCE(r.secrecy, 'public') = ?
             AND t.type_key IN (${placeholders})
           LIMIT 1`,
          [bookId, endpointA, endpointB, publicId, secrecy, ...conflictingKeys]
        );
        if (conflict) {
          throw new DomainError(
            'CONFLICTING_RELATION',
            `这对人物已存在互斥的有效关系（${conflict.type_key} 与 ${type.type_key} 不能同时生效）`,
            409,
            {
              field: 'relation_type_id',
              conflicting_public_id: conflict.public_id,
              conflicting_type_key: conflict.type_key,
              type_key: type.type_key,
            }
          );
        }
      }
    }
  }
  const rawTrustAtoB = swapped && (value.endpoint_a === undefined || value.endpoint_b === undefined)
    ? value.trust_b_to_a
    : value.trust_a_to_b;
  const rawTrustBtoA = swapped && (value.endpoint_a === undefined || value.endpoint_b === undefined)
    ? value.trust_a_to_b
    : value.trust_b_to_a;
  const trustAtoB = normalizeTrustScore(
    rawTrustAtoB,
    'trust_a_to_b',
    current && current.trust_a_to_b !== undefined ? Number(current.trust_a_to_b) : 0.5
  );
  const trustBtoA = normalizeTrustScore(
    rawTrustBtoA,
    'trust_b_to_a',
    current && current.trust_b_to_a !== undefined ? Number(current.trust_b_to_a) : 0.5
  );
  return {
    endpoint_a: endpointA,
    endpoint_b: endpointB,
    relation_type_id: type.id,
    direction,
    strength,
    polarity,
    lifecycle,
    secrecy,
    note: value.note === undefined ? (current ? current.note || '' : '') : text(value.note),
    trust_a_to_b: trustAtoB,
    trust_b_to_a: trustBtoA,
  };
}

function same(left, right) {
  if (JSON.stringify(left) === JSON.stringify(right)) return true;
  if (left && right && typeof left === 'object' && typeof right === 'object' && !Array.isArray(left) && !Array.isArray(right)) {
    const lNorm = { trust_a_to_b: 0.5, trust_b_to_a: 0.5, ...left };
    const rNorm = { trust_a_to_b: 0.5, trust_b_to_a: 0.5, ...right };
    return JSON.stringify(lNorm) === JSON.stringify(rNorm);
  }
  return false;
}

function normalizeRelationChange(bookId, raw, options = {}) {
  const bid = ensureBook(bookId);
  const fieldKey = text(raw.field_key) || 'snapshot';
  let publicId = text(raw.subject_ref);
  if (!publicId && fieldKey === 'snapshot') publicId = generatePublicId();
  if (!PUBLIC_ID_RE.test(publicId)) {
    throw new DomainError('VALIDATION_ERROR', '关系 public_id 无效', 400, { field: 'subject_ref' });
  }
  const row = relationRow(bid, publicId);
  const current = snapshotFromRow(row);
  if (fieldKey === 'snapshot') {
    const next = validateSnapshot(bid, raw.new_value, publicId, current);
    if (options.checkOld !== false && Object.hasOwn(raw, 'old_value') && !same(raw.old_value, current)) {
      throw new DomainError('STALE_OLD_VALUE', '关系当前值已经变化', 409, {
        subject_ref: publicId,
        expected: raw.old_value,
        actual: current,
      });
    }
    return {
      change_kind: 'relation',
      subject_ref: publicId,
      field_key: 'snapshot',
      old_value: Object.hasOwn(raw, 'old_value') ? raw.old_value : current,
      new_value: next,
      metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
    };
  }
  if (!MUTABLE_FIELDS.has(fieldKey)) {
    throw new DomainError('VALIDATION_ERROR', `关系字段“${fieldKey}”不可修改`, 400);
  }
  if (!current) throw new DomainError('RELATION_NOT_FOUND', '关系不存在', 404);
  const nextValue = raw.new_value;
  const candidate = validateSnapshot(bid, { ...current, [fieldKey]: nextValue }, publicId, current);
  if (options.checkOld !== false && Object.hasOwn(raw, 'old_value') && !same(raw.old_value, current[fieldKey])) {
    throw new DomainError('STALE_OLD_VALUE', `关系的“${fieldKey}”已经变化`, 409, {
      expected: raw.old_value,
      actual: current[fieldKey],
    });
  }
  return {
    change_kind: 'relation',
    subject_ref: publicId,
    field_key: fieldKey,
    old_value: Object.hasOwn(raw, 'old_value') ? raw.old_value : current[fieldKey],
    new_value: candidate[fieldKey],
    metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
  };
}

function applyRelationProjection(bookId, eventId, change) {
  const currentRow = relationRow(bookId, change.subject_ref);
  const current = snapshotFromRow(currentRow);
  let next;
  if (change.field_key === 'snapshot') {
    next = validateSnapshot(bookId, change.new_value, change.subject_ref, current);
  } else {
    if (!current) throw new DomainError('RELATION_NOT_FOUND', '关系不存在', 404);
    next = validateSnapshot(
      bookId,
      { ...current, [change.field_key]: change.new_value },
      change.subject_ref,
      current
    );
  }
  db.run(
    `INSERT INTO character_relations
     (public_id, book_id, endpoint_a, endpoint_b, relation_type_id, direction,
      strength, polarity, lifecycle, secrecy, note, trust_a_to_b, trust_b_to_a,
      source_event_id, last_event_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(public_id) DO UPDATE SET
       endpoint_a = excluded.endpoint_a,
       endpoint_b = excluded.endpoint_b,
       relation_type_id = excluded.relation_type_id,
       direction = excluded.direction,
       strength = excluded.strength,
       polarity = excluded.polarity,
       lifecycle = excluded.lifecycle,
       secrecy = excluded.secrecy,
       note = excluded.note,
       trust_a_to_b = excluded.trust_a_to_b,
       trust_b_to_a = excluded.trust_b_to_a,
       last_event_id = excluded.last_event_id,
       updated_at = excluded.updated_at`,
    [
      change.subject_ref,
      bookId,
      next.endpoint_a,
      next.endpoint_b,
      next.relation_type_id,
      next.direction,
      next.strength,
      next.polarity,
      next.lifecycle,
      next.secrecy,
      next.note,
      next.trust_a_to_b,
      next.trust_b_to_a,
      currentRow ? currentRow.source_event_id : eventId,
      eventId,
      new Date().toISOString(),
    ]
  );
  graphIndex.syncRelation(bookId, change.subject_ref);
  return relationRow(bookId, change.subject_ref);
}

function relationChecksum(bookId) {
  const rows = db.all(
    `SELECT public_id, endpoint_a, endpoint_b, relation_type_id, direction,
       strength, polarity, lifecycle, secrecy, note, trust_a_to_b, trust_b_to_a,
       source_event_id, last_event_id
     FROM character_relations WHERE book_id = ? ORDER BY public_id`,
    [bookId]
  );
  return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

function updateRelationWatermark(bookId, lastEventId, rebuiltAt = null) {
  const checksum = relationChecksum(bookId);
  db.run(
    `INSERT INTO projection_watermarks
     (book_id, projection_name, last_event_id, rebuilt_at, checksum)
     VALUES (?, 'relations', ?, ?, ?)
     ON CONFLICT(book_id, projection_name) DO UPDATE SET
       last_event_id = excluded.last_event_id,
       rebuilt_at = excluded.rebuilt_at,
       checksum = excluded.checksum`,
    [bookId, lastEventId || 0, rebuiltAt, checksum]
  );
  return checksum;
}

function effectiveRelationEvents(bookId, cutoff = null) {
  const { CHRONOLOGICAL_ORDER_SQL, NARRATIVE_ORDER_SQL } = require('./storyLedger');
  const params = [bookId];
  let maxClause = '';
  let orderSql = CHRONOLOGICAL_ORDER_SQL;
  if (cutoff !== null) {
    orderSql = NARRATIVE_ORDER_SQL;
    maxClause = `AND e.chapter_id IS NOT NULL
       AND (
         COALESCE(v.sort_order, ${UNVOLUMED_SORT_ORDER}) < ?
         OR (COALESCE(v.sort_order, ${UNVOLUMED_SORT_ORDER}) = ? AND COALESCE(c.sort_order, ${UNVOLUMED_SORT_ORDER}) < ?)
         OR (COALESCE(v.sort_order, ${UNVOLUMED_SORT_ORDER}) = ? AND COALESCE(c.sort_order, ${UNVOLUMED_SORT_ORDER}) = ? AND c.id <= ?)
       )`;
    const chapterId = cutoff.chapterId !== undefined ? cutoff.chapterId : 2147483647;
    params.push(cutoff.volumeSort, cutoff.volumeSort, cutoff.chapterSort, cutoff.volumeSort, cutoff.chapterSort, chapterId);
  }
  return db.all(
    `SELECT e.id
     FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
       ${maxClause}
     ORDER BY ${orderSql}`,
    params
  );
}

function rebuildRelationProjectionInternal(bookId) {
  const { CHRONOLOGICAL_ORDER_SQL } = require('./storyLedger');
  db.run('DELETE FROM character_relations WHERE book_id = ?', [bookId]);
  const rows = db.all(
    `SELECT e.id AS event_id, ec.id AS change_id, ec.subject_ref, ec.field_key, ec.new_value_json
     FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     LEFT JOIN story_event_changes ec
       ON ec.event_id = e.id AND ec.change_kind = 'relation'
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
     ORDER BY ${CHRONOLOGICAL_ORDER_SQL}, ec.sort_order, ec.id`,
    [bookId]
  );
  let lastEventId = 0;
  const changes = [];
  for (const row of rows) {
    lastEventId = Math.max(lastEventId, row.event_id);
    if (row.change_id !== null) changes.push(row);
  }
  if (changes.length > 0) {
    const charactersById = new Map(
      db.all('SELECT id, name FROM characters WHERE book_id = ?', [bookId]).map(row => [Number(row.id), row])
    );
    const typesById = new Map(
      db.all('SELECT * FROM relation_type_definitions WHERE book_id = ?', [bookId]).map(row => [Number(row.id), row])
    );
    const projectedByPublicId = new Map();
    const projectedByKey = new Map();
    const context = { charactersById, typesById, projectedByKey };
    for (const row of changes) {
      const publicId = row.subject_ref;
      const currentRow = projectedByPublicId.get(publicId) || null;
      const current = snapshotFromRow(currentRow);
      const newValue = JSON.parse(row.new_value_json);
      let next;
      if (row.field_key === 'snapshot') {
        next = validateSnapshot(bookId, newValue, publicId, current, context);
      } else {
        if (!current) throw new DomainError('RELATION_NOT_FOUND', '关系不存在', 404);
        next = validateSnapshot(
          bookId,
          { ...current, [row.field_key]: newValue },
          publicId,
          current,
          context
        );
      }
      if (currentRow) {
        const oldKey = `${currentRow.endpoint_a}:${currentRow.endpoint_b}:${currentRow.relation_type_id}`;
        if (projectedByKey.get(oldKey) === publicId) projectedByKey.delete(oldKey);
      }
      const nextKey = `${next.endpoint_a}:${next.endpoint_b}:${next.relation_type_id}`;
      projectedByKey.set(nextKey, publicId);
      projectedByPublicId.set(publicId, {
        ...next,
        public_id: publicId,
        source_event_id: currentRow ? currentRow.source_event_id : row.event_id,
        last_event_id: row.event_id,
      });
    }
    const updatedAt = new Date().toISOString();
    for (const rel of projectedByPublicId.values()) {
      db.run(
        `INSERT INTO character_relations
         (public_id, book_id, endpoint_a, endpoint_b, relation_type_id, direction,
          strength, polarity, lifecycle, secrecy, note, trust_a_to_b, trust_b_to_a,
          source_event_id, last_event_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          rel.public_id,
          bookId,
          rel.endpoint_a,
          rel.endpoint_b,
          rel.relation_type_id,
          rel.direction,
          rel.strength,
          rel.polarity,
          rel.lifecycle,
          rel.secrecy,
          rel.note,
          rel.trust_a_to_b !== undefined ? rel.trust_a_to_b : 0.5,
          rel.trust_b_to_a !== undefined ? rel.trust_b_to_a : 0.5,
          rel.source_event_id,
          rel.last_event_id,
          updatedAt,
        ]
      );
    }
  }
  const rebuiltAt = new Date().toISOString();
  const checksum = updateRelationWatermark(bookId, lastEventId, rebuiltAt);
  graphIndex.invalidateBookGraph(bookId);
  return {
    projection: 'relations',
    last_event_id: lastEventId,
    checksum,
    rebuilt_at: rebuiltAt,
  };
}

function listRelationTypes(bookId) {
  const bid = ensureBook(bookId);
  return db.all(
    'SELECT * FROM relation_type_definitions WHERE book_id = ? ORDER BY sort_order, id',
    [bid]
  );
}

function createRelationType(bookId, input = {}) {
  const bid = ensureBook(bookId);
  const typeKey = text(input.type_key);
  const forward = text(input.forward_label);
  const reverse = text(input.reverse_label) || forward;
  const direction = text(input.default_direction) || 'both';
  const polarity = text(input.default_polarity) || 'neutral';
  if (!/^[a-z][a-z0-9_]*$/.test(typeKey) || !forward) {
    throw new DomainError('VALIDATION_ERROR', '关系类型 key 或标签无效', 400);
  }
  if (!DIRECTIONS.has(direction) || !POLARITIES.has(polarity)) {
    throw new DomainError('VALIDATION_ERROR', '关系类型默认语义无效', 400);
  }
  const time = new Date().toISOString();
  try {
    const result = db.run(
      `INSERT INTO relation_type_definitions
       (book_id, type_key, forward_label, reverse_label, default_direction,
        default_polarity, sort_order, is_system, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [bid, typeKey, forward, reverse, direction, polarity, Number(input.sort_order) || 0, time, time]
    );
    return db.get('SELECT * FROM relation_type_definitions WHERE id = ?', [result.lastInsertRowid]);
  } catch (err) {
    if (/UNIQUE/.test(err.message)) throw new DomainError('RELATION_TYPE_EXISTS', '关系类型已经存在', 409);
    throw err;
  }
}

function updateRelationType(bookId, typeId, patch = {}) {
  const bid = ensureBook(bookId);
  const type = getRelationType(bid, typeId);
  const used = db.get(
    'SELECT 1 AS used FROM character_relations WHERE book_id = ? AND relation_type_id = ? LIMIT 1',
    [bid, type.id]
  );
  if (used && ['type_key', 'default_direction', 'default_polarity'].some(key => patch[key] !== undefined)) {
    throw new DomainError('RELATION_TYPE_IN_USE', '已使用关系类型不能修改底层语义', 409);
  }
  const fields = [];
  const params = [];
  for (const field of ['forward_label', 'reverse_label']) {
    if (patch[field] === undefined) continue;
    const value = text(patch[field]);
    if (!value) throw new DomainError('VALIDATION_ERROR', '关系标签不能为空', 400);
    fields.push(`${field} = ?`);
    params.push(value);
  }
  if (patch.sort_order !== undefined) {
    fields.push('sort_order = ?');
    params.push(Number(patch.sort_order) || 0);
  }
  if (!fields.length) return type;
  fields.push('updated_at = ?');
  params.push(new Date().toISOString(), type.id, bid);
  db.run(
    `UPDATE relation_type_definitions SET ${fields.join(', ')}
     WHERE id = ? AND book_id = ?`,
    params
  );
  return getRelationType(bid, type.id);
}

function labelFromFocus(row, focusId) {
  if (row.direction === 'a_to_b') {
    return focusId === row.endpoint_a ? row.forward_label : row.reverse_label;
  }
  if (row.direction === 'b_to_a') {
    return focusId === row.endpoint_b ? row.forward_label : row.reverse_label;
  }
  return row.forward_label;
}

function decorate(row, focusId) {
  return {
    ...row,
    endpoint_a: { id: Number(row.endpoint_a), name: row.endpoint_a_name },
    endpoint_b: { id: Number(row.endpoint_b), name: row.endpoint_b_name },
    relation_type: {
      id: Number(row.relation_type_id),
      key: row.type_key,
      forward_label: row.forward_label,
      reverse_label: row.reverse_label,
      label_from_focus: labelFromFocus(row, focusId),
    },
  };
}

function currentRows(bookId) {
  return db.all(
    `SELECT r.*, a.name AS endpoint_a_name, b.name AS endpoint_b_name,
       t.type_key, t.forward_label, t.reverse_label
     FROM character_relations r
     JOIN characters a ON a.id = r.endpoint_a
     JOIN characters b ON b.id = r.endpoint_b
     JOIN relation_type_definitions t ON t.id = r.relation_type_id
     WHERE r.book_id = ?`,
    [bookId]
  );
}

function rowsAsOf(bookId, chapterId) {
  const { NARRATIVE_ORDER_SQL } = require('./storyLedger');
  const chapter = db.get(
    `SELECT c.id,
       COALESCE(v.sort_order, ${UNVOLUMED_SORT_ORDER}) AS volume_sort_order,
       COALESCE(c.sort_order, ${UNVOLUMED_SORT_ORDER}) AS chapter_sort_order
     FROM chapters c
     LEFT JOIN volumes v ON v.id = c.volume_id
     WHERE c.id = ? AND c.book_id = ?`,
    [chapterId, bookId]
  );
  if (!chapter) throw new DomainError('CROSS_BOOK_REFERENCE', '快照章节不属于当前书籍', 400);
  const projected = new Map();
  const changes = db.all(
    `SELECT e.id AS event_id, ec.subject_ref, ec.field_key, ec.new_value_json
     FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     JOIN story_event_changes ec
       ON ec.event_id = e.id AND ec.change_kind = 'relation'
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
       AND e.chapter_id IS NOT NULL
       AND (
         COALESCE(v.sort_order, ${UNVOLUMED_SORT_ORDER}) < ?
         OR (COALESCE(v.sort_order, ${UNVOLUMED_SORT_ORDER}) = ? AND COALESCE(c.sort_order, ${UNVOLUMED_SORT_ORDER}) <= ?)
       )
     ORDER BY ${NARRATIVE_ORDER_SQL}, ec.sort_order, ec.id`,
    [bookId, chapter.volume_sort_order, chapter.volume_sort_order, chapter.chapter_sort_order]
  );
  for (const change of changes) {
    const value = JSON.parse(change.new_value_json);
    if (change.field_key === 'snapshot') projected.set(change.subject_ref, { ...value, public_id: change.subject_ref, last_event_id: change.event_id });
    else if (projected.has(change.subject_ref)) {
      projected.set(change.subject_ref, {
        ...projected.get(change.subject_ref),
        [change.field_key]: value,
        last_event_id: change.event_id,
      });
    }
  }
  const characters = new Map(db.all('SELECT id, name FROM characters WHERE book_id = ?', [bookId]).map(row => [row.id, row.name]));
  const types = new Map(listRelationTypes(bookId).map(row => [row.id, row]));
  return [...projected.values()].map(row => {
    const type = types.get(Number(row.relation_type_id));
    return {
      ...row,
      endpoint_a_name: characters.get(Number(row.endpoint_a)) || '',
      endpoint_b_name: characters.get(Number(row.endpoint_b)) || '',
      type_key: type ? type.type_key : '',
      forward_label: type ? type.forward_label : '',
      reverse_label: type ? type.reverse_label : '',
    };
  });
}

function resolveRelationRows(bid, filters = {}) {
  if (filters.as_of_story_time !== undefined && filters.as_of_story_time !== '') {
    const asOf = require('./temporalState').getAsOfState(bid, {
      as_of_story_time: filters.as_of_story_time,
      branch_id: filters.branch_id,
      mode: 'story_time',
    });
    return asOf.relations;
  }
  if (filters.as_of_scene !== undefined && filters.as_of_scene !== '') {
    const asOf = require('./temporalState').getAsOfState(bid, {
      as_of_scene: filters.as_of_scene,
      branch_id: filters.branch_id,
      mode: filters.mode,
    });
    return asOf.relations;
  }
  if (filters.branch_id !== undefined && filters.branch_id !== '') {
    const asOf = require('./temporalState').getAsOfState(bid, {
      as_of_chapter: filters.as_of_chapter,
      branch_id: filters.branch_id,
      mode: filters.mode,
    });
    return asOf.relations;
  }
  if (filters.as_of_chapter) {
    return rowsAsOf(bid, positiveId(filters.as_of_chapter, 'as_of_chapter'));
  }
  return currentRows(bid);
}

function filterAndSortRelations(rows, filters = {}, focusId = null) {
  return rows.filter(row => {
    if (focusId !== null && Number(row.endpoint_a) !== focusId && Number(row.endpoint_b) !== focusId) return false;
    if (filters.lifecycle && filters.lifecycle !== 'all' && row.lifecycle !== filters.lifecycle) return false;
    if (filters.secrecy && filters.secrecy !== 'all' && row.secrecy !== filters.secrecy) return false;
    if (filters.type && row.type_key !== filters.type && String(row.relation_type_id) !== String(filters.type)) return false;
    if (filters.direction && row.direction !== filters.direction) return false;
    if (filters.polarity && row.polarity !== filters.polarity) return false;
    if (filters.strength_min && Number(row.strength) < Number(filters.strength_min)) return false;
    return true;
  }).sort((left, right) =>
    Number(right.strength) - Number(left.strength) ||
    String(left.public_id).localeCompare(String(right.public_id))
  ).map(row => decorate(row, focusId !== null ? focusId : Number(row.endpoint_a)));
}

function listBookRelations(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const rows = resolveRelationRows(bid, filters);
  return filterAndSortRelations(rows, filters, null);
}

function getRelations(bookId, characterId, filters = {}) {
  const bid = ensureBook(bookId);
  const focusId = positiveId(characterId, 'character_id');
  getCharacter(bid, focusId, 'character_id');
  const rows = resolveRelationRows(bid, filters);
  return filterAndSortRelations(rows, filters, focusId);
}

function recordRelationChange(bookId, input = {}, actor = 'author') {
  const bid = ensureBook(bookId);
  const eventInput = input.event || {};
  const relation = input.relation || {};
  const publicId = text(relation.public_id) || generatePublicId();
  const oldRow = relationRow(bid, publicId);
  const oldValue = snapshotFromRow(oldRow);
  const newValue = validateSnapshot(bid, relation, publicId, oldValue);
  const ledger = require('./storyLedger');
  return ledger.commitEvent(bid, {
    ...eventInput,
    title: text(eventInput.title) || '人物关系发生变化',
    changes: [{
      change_kind: 'relation',
      subject_ref: publicId,
      field_key: 'snapshot',
      old_value: oldValue,
      new_value: newValue,
    }],
  }, actor);
}

function isDbLike(candidate) {
  return Boolean(candidate && typeof candidate === 'object' && typeof candidate.get === 'function' && typeof candidate.run === 'function');
}

function getDirectionalTrust(dbOrBookId, bookIdOrFrom, fromOrTo, maybeTo) {
  const conn = isDbLike(dbOrBookId) ? dbOrBookId : db;
  const bookId = isDbLike(dbOrBookId) ? bookIdOrFrom : dbOrBookId;
  const fromCharId = isDbLike(dbOrBookId) ? fromOrTo : bookIdOrFrom;
  const toCharId = isDbLike(dbOrBookId) ? maybeTo : fromOrTo;

  const bid = ensureBook(bookId);
  const fromId = positiveId(fromCharId, 'from_character_id');
  const toId = positiveId(toCharId, 'to_character_id');
  if (fromId === toId) {
    return {
      book_id: bid,
      from_character_id: fromId,
      to_character_id: toId,
      trust_score: 1.0,
      trust: 1.0,
      relation_public_id: null,
      exists: true,
    };
  }
  const endpointA = Math.min(fromId, toId);
  const endpointB = Math.max(fromId, toId);
  const row = conn.get(
    `SELECT public_id, endpoint_a, endpoint_b, trust_a_to_b, trust_b_to_a, lifecycle, strength
     FROM character_relations
     WHERE book_id = ? AND endpoint_a = ? AND endpoint_b = ?
     ORDER BY CASE WHEN lifecycle = 'active' THEN 0 ELSE 1 END, strength DESC, public_id ASC
     LIMIT 1`,
    [bid, endpointA, endpointB]
  );
  if (!row) {
    return {
      book_id: bid,
      from_character_id: fromId,
      to_character_id: toId,
      trust_score: 0.5,
      trust: 0.5,
      relation_public_id: null,
      exists: false,
    };
  }
  const score = fromId === Number(row.endpoint_a)
    ? (row.trust_a_to_b !== undefined && row.trust_a_to_b !== null ? Number(row.trust_a_to_b) : 0.5)
    : (row.trust_b_to_a !== undefined && row.trust_b_to_a !== null ? Number(row.trust_b_to_a) : 0.5);
  return {
    book_id: bid,
    from_character_id: fromId,
    to_character_id: toId,
    trust_score: score,
    trust: score,
    trust_a_to_b: row.trust_a_to_b !== undefined && row.trust_a_to_b !== null ? Number(row.trust_a_to_b) : 0.5,
    trust_b_to_a: row.trust_b_to_a !== undefined && row.trust_b_to_a !== null ? Number(row.trust_b_to_a) : 0.5,
    relation_public_id: row.public_id,
    exists: true,
  };
}

function setDirectionalTrust(dbOrBookId, bookIdOrFrom, fromOrTo, toOrScore, maybeScore, maybeOptions = {}) {
  const usingExplicitDb = isDbLike(dbOrBookId);
  const conn = usingExplicitDb ? dbOrBookId : db;
  const bookId = usingExplicitDb ? bookIdOrFrom : dbOrBookId;
  const fromCharId = usingExplicitDb ? fromOrTo : bookIdOrFrom;
  const toCharId = usingExplicitDb ? toOrScore : fromOrTo;
  const rawScore = usingExplicitDb ? maybeScore : toOrScore;
  const options = usingExplicitDb ? (maybeOptions || {}) : (maybeScore && typeof maybeScore === 'object' ? maybeScore : {});

  const bid = ensureBook(bookId);
  const fromChar = getCharacter(bid, fromCharId, 'from_character_id');
  const toChar = getCharacter(bid, toCharId, 'to_character_id');
  if (fromChar.id === toChar.id) {
    throw new DomainError('VALIDATION_ERROR', '不能设置人物对自身的定向信任度', 400);
  }
  const score = normalizeTrustScore(rawScore, 'trust_score', 0.5);
  const endpointA = Math.min(fromChar.id, toChar.id);
  const endpointB = Math.max(fromChar.id, toChar.id);
  const targetCol = fromChar.id === endpointA ? 'trust_a_to_b' : 'trust_b_to_a';

  let row = options.relation_public_id
    ? conn.get('SELECT * FROM character_relations WHERE book_id = ? AND public_id = ?', [bid, String(options.relation_public_id)])
    : conn.get(
      `SELECT * FROM character_relations
       WHERE book_id = ? AND endpoint_a = ? AND endpoint_b = ?
       ORDER BY CASE WHEN lifecycle = 'active' THEN 0 ELSE 1 END, strength DESC, public_id ASC
       LIMIT 1`,
      [bid, endpointA, endpointB]
    );

  const now = new Date().toISOString();
  if (!row) {
    let typeRow = options.relation_type_id
      ? getRelationType(bid, options.relation_type_id)
      : conn.get(
        `SELECT * FROM relation_type_definitions
         WHERE book_id = ?
         ORDER BY CASE WHEN type_key = 'acquaintance' THEN 0 WHEN type_key = 'ally' THEN 1 ELSE 2 END, sort_order, id
         LIMIT 1`,
        [bid]
      );
    if (!typeRow) {
      typeRow = createRelationType(bid, {
        type_key: 'trust_link',
        forward_label: '认识',
        reverse_label: '认识',
        default_direction: 'both',
        default_polarity: 'neutral',
      });
    }
    const trustAtoB = targetCol === 'trust_a_to_b' ? score : 0.5;
    const trustBtoA = targetCol === 'trust_b_to_a' ? score : 0.5;
    recordRelationChange(bid, {
      event: {
        chapter_id: options.chapter_id ?? null,
        story_time_order: options.story_time_order,
        title: `建立定向信任：${fromChar.name} -> ${toChar.name}`,
        summary: `设置定向信任度为 ${score}`,
      },
      relation: {
        character_a_id: endpointA,
        character_b_id: endpointB,
        relation_type_id: typeRow.id,
        direction: 'both',
        strength: 3,
        polarity: 'neutral',
        lifecycle: 'active',
        secrecy: 'public',
        trust_a_to_b: trustAtoB,
        trust_b_to_a: trustBtoA,
      },
    }, options.actor || 'author');
    row = conn.get(
      `SELECT * FROM character_relations
       WHERE book_id = ? AND endpoint_a = ? AND endpoint_b = ?
       ORDER BY updated_at DESC, public_id DESC
       LIMIT 1`,
      [bid, endpointA, endpointB]
    );
  } else {
    conn.run(
      `UPDATE character_relations SET ${targetCol} = ?, updated_at = ? WHERE book_id = ? AND public_id = ?`,
      [score, now, bid, row.public_id]
    );
    row = conn.get('SELECT * FROM character_relations WHERE book_id = ? AND public_id = ?', [bid, row.public_id]);
  }

  return {
    book_id: bid,
    from_character_id: fromChar.id,
    to_character_id: toChar.id,
    trust_score: score,
    trust: score,
    trust_a_to_b: Number(row.trust_a_to_b),
    trust_b_to_a: Number(row.trust_b_to_a),
    relation_public_id: row.public_id,
  };
}

module.exports = {
  normalizeRelationChange,
  applyRelationProjection,
  updateRelationWatermark,
  rebuildRelationProjectionInternal,
  relationChecksum,
  listRelationTypes,
  createRelationType,
  updateRelationType,
  listBookRelations,
  getRelations,
  recordRelationChange,
  getDirectionalTrust,
  setDirectionalTrust,
  generatePublicId,
  snapshotFromRow,
  MUTABLE_FIELDS,
  PUBLIC_ID_RE,
};
