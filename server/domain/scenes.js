const db = require('../db');
const { DomainError } = require('./errors');

const UNVOLUMED_SORT_ORDER = 2147483647;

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

function ensureBook(bookId) {
  const id = positiveId(bookId, 'book_id');
  if (!db.get('SELECT id FROM books WHERE id = ?', [id])) {
    throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404);
  }
  return id;
}

function validateChapter(bookId, chapterId) {
  const cid = positiveId(chapterId, 'chapter_id');
  const row = db.get('SELECT id, title FROM chapters WHERE id = ? AND book_id = ?', [cid, bookId]);
  if (!row) {
    throw new DomainError('CROSS_BOOK_REFERENCE', '场景所属章节不存在或不属于当前书籍', 400, { field: 'chapter_id' });
  }
  return cid;
}

function validateCharacter(bookId, characterId) {
  const cid = positiveId(characterId, 'pov_character_id', true);
  if (cid === null) return null;
  if (!db.get('SELECT id FROM characters WHERE id = ? AND book_id = ?', [cid, bookId])) {
    throw new DomainError('CROSS_BOOK_REFERENCE', 'POV 人物不属于当前书籍', 400, { field: 'pov_character_id' });
  }
  return cid;
}

function validateLocationEntity(bookId, entityId) {
  const eid = positiveId(entityId, 'location_entity_id', true);
  if (eid === null) return null;
  if (!db.get('SELECT id FROM world_entities WHERE id = ? AND book_id = ?', [eid, bookId])) {
    throw new DomainError('CROSS_BOOK_REFERENCE', '地点实体不属于当前书籍', 400, { field: 'location_entity_id' });
  }
  return eid;
}

const SCENE_SELECT = `
  SELECT sc.*,
    c.title AS chapter_title,
    c.sort_order AS chapter_sort_order,
    c.volume_id AS volume_id,
    v.title AS volume_title,
    v.sort_order AS volume_sort_order,
    ch.name AS pov_character_name,
    we.name AS location_entity_name
  FROM scenes sc
  JOIN chapters c ON c.id = sc.chapter_id
  LEFT JOIN volumes v ON v.id = c.volume_id
  LEFT JOIN characters ch ON ch.id = sc.pov_character_id
  LEFT JOIN world_entities we ON we.id = sc.location_entity_id
`;

function getScene(bookId, sceneId) {
  const bid = ensureBook(bookId);
  const sid = positiveId(sceneId, 'scene_id');
  const row = db.get(`${SCENE_SELECT} WHERE sc.id = ? AND sc.book_id = ?`, [sid, bid]);
  if (!row) throw new DomainError('SCENE_NOT_FOUND', '场景不存在', 404);
  return row;
}

function listScenes(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const clauses = ['sc.book_id = ?'];
  const params = [bid];
  if (filters.chapter_id !== undefined && filters.chapter_id !== '') {
    clauses.push('sc.chapter_id = ?');
    params.push(positiveId(filters.chapter_id, 'chapter_id'));
  }
  if (filters.pov_character_id !== undefined && filters.pov_character_id !== '') {
    clauses.push('sc.pov_character_id = ?');
    params.push(positiveId(filters.pov_character_id, 'pov_character_id'));
  }
  if (filters.location_entity_id !== undefined && filters.location_entity_id !== '') {
    clauses.push('sc.location_entity_id = ?');
    params.push(positiveId(filters.location_entity_id, 'location_entity_id'));
  }
  if (filters.story_time_order !== undefined && filters.story_time_order !== '') {
    clauses.push('sc.story_time_order = ?');
    params.push(optionalFiniteNumber(filters.story_time_order, 'story_time_order'));
  }
  const orderBy = text(filters.order_by) === 'story_time'
    ? `ORDER BY CASE WHEN sc.story_time_order IS NULL THEN 1 ELSE 0 END,
         sc.story_time_order,
         COALESCE(v.sort_order, ${UNVOLUMED_SORT_ORDER}),
         COALESCE(c.sort_order, ${UNVOLUMED_SORT_ORDER}),
         sc.scene_order, sc.id`
    : `ORDER BY COALESCE(v.sort_order, ${UNVOLUMED_SORT_ORDER}),
         COALESCE(c.sort_order, ${UNVOLUMED_SORT_ORDER}),
         sc.scene_order, sc.id`;
  return db.all(`${SCENE_SELECT} WHERE ${clauses.join(' AND ')} ${orderBy}`, params);
}

function createScene(bookId, input = {}) {
  const bid = ensureBook(bookId);
  const chapterId = validateChapter(bid, input.chapter_id);
  const povCharacterId = validateCharacter(bid, input.pov_character_id);
  const locationEntityId = validateLocationEntity(bid, input.location_entity_id);
  const storyTimeOrder = optionalFiniteNumber(input.story_time_order, 'story_time_order');
  let sceneOrder;
  if (input.scene_order !== undefined && input.scene_order !== null && input.scene_order !== '') {
    sceneOrder = Math.max(0, Math.floor(Number(input.scene_order) || 0));
  } else {
    const maxRow = db.get('SELECT COALESCE(MAX(scene_order), -1) AS m FROM scenes WHERE book_id = ? AND chapter_id = ?', [bid, chapterId]);
    sceneOrder = Number(maxRow ? maxRow.m : -1) + 1;
  }
  const time = new Date().toISOString();
  const result = db.run(
    `INSERT INTO scenes
     (book_id, chapter_id, scene_order, title, pov_character_id, location_entity_id,
      location_label, abstract_act, story_time_order, story_time_label, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      bid,
      chapterId,
      sceneOrder,
      text(input.title),
      povCharacterId,
      locationEntityId,
      text(input.location_label),
      text(input.abstract_act),
      storyTimeOrder,
      text(input.story_time_label),
      time,
      time,
    ]
  );
  return getScene(bid, result.lastInsertRowid);
}

function updateScene(bookId, sceneId, patch = {}) {
  const existing = getScene(bookId, sceneId);
  const fields = [];
  const params = [];
  let affectsOrdering = false;

  if (patch.chapter_id !== undefined) {
    const cid = validateChapter(existing.book_id, patch.chapter_id);
    if (cid !== existing.chapter_id) affectsOrdering = true;
    fields.push('chapter_id = ?');
    params.push(cid);
  }
  if (patch.scene_order !== undefined) {
    const order = Math.max(0, Math.floor(Number(patch.scene_order) || 0));
    if (order !== existing.scene_order) affectsOrdering = true;
    fields.push('scene_order = ?');
    params.push(order);
  }
  if (patch.title !== undefined) {
    fields.push('title = ?');
    params.push(text(patch.title));
  }
  if (patch.pov_character_id !== undefined) {
    fields.push('pov_character_id = ?');
    params.push(validateCharacter(existing.book_id, patch.pov_character_id));
  }
  if (patch.location_entity_id !== undefined) {
    fields.push('location_entity_id = ?');
    params.push(validateLocationEntity(existing.book_id, patch.location_entity_id));
  }
  if (patch.location_label !== undefined) {
    fields.push('location_label = ?');
    params.push(text(patch.location_label));
  }
  if (patch.abstract_act !== undefined) {
    fields.push('abstract_act = ?');
    params.push(text(patch.abstract_act));
  }
  if (patch.story_time_order !== undefined) {
    const sto = optionalFiniteNumber(patch.story_time_order, 'story_time_order');
    if (sto !== existing.story_time_order) affectsOrdering = true;
    fields.push('story_time_order = ?');
    params.push(sto);
  }
  if (patch.story_time_label !== undefined) {
    fields.push('story_time_label = ?');
    params.push(text(patch.story_time_label));
  }

  if (!fields.length) return existing;
  fields.push('updated_at = ?');
  params.push(new Date().toISOString(), existing.id, existing.book_id);
  db.run(`UPDATE scenes SET ${fields.join(', ')} WHERE id = ? AND book_id = ?`, params);

  if (affectsOrdering) {
    const hasLinkedEvents = db.get(
      'SELECT 1 AS hit FROM story_events WHERE book_id = ? AND scene_id = ? AND branch_id IS NULL LIMIT 1',
      [existing.book_id, existing.id]
    );
    if (hasLinkedEvents) {
      require('./storyLedger').rebuildProjectionsAfterStructureChange(existing.book_id, `scene_update:${existing.id}`);
    }
  }
  return getScene(existing.book_id, existing.id);
}

function deleteScene(bookId, sceneId) {
  const existing = getScene(bookId, sceneId);
  const hasLinkedEvents = db.get(
    'SELECT 1 AS hit FROM story_events WHERE book_id = ? AND scene_id = ? AND branch_id IS NULL LIMIT 1',
    [existing.book_id, existing.id]
  );
  db.run('DELETE FROM scenes WHERE id = ? AND book_id = ?', [existing.id, existing.book_id]);
  if (hasLinkedEvents) {
    require('./storyLedger').rebuildProjectionsAfterStructureChange(existing.book_id, `scene_delete:${existing.id}`);
  }
  return { deleted: true, scene_id: existing.id };
}

module.exports = {
  getScene,
  listScenes,
  createScene,
  updateScene,
  deleteScene,
};
