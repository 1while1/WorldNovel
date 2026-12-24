const crypto = require('crypto');
const db = require('../db');
const { DomainError } = require('./errors');
const { queryInChunks } = require('./batchQuery');
const graphIndex = require('../evidence/graphIndex');

const IMPORTANCE = new Set(['low', 'normal', 'high', 'critical']);
const ORIGINS = new Set(['manual', 'proposal', 'advisor', 'import', 'cascade', 'offscreen']);
const VALUE_TYPES = new Set(['text', 'enum', 'list', 'level', 'entity_ref', 'number', 'resource']);
const EVENT_AGENCIES = new Set(['intentional_action', 'natural_event', 'accidental_event', 'system_consequence']);

const CHRONOLOGICAL_ORDER_SQL = `CASE WHEN COALESCE(e.story_time_order, sc.story_time_order) IS NULL THEN 1 ELSE 0 END,
       COALESCE(e.story_time_order, sc.story_time_order),
       CASE WHEN e.chapter_id IS NULL THEN 1 ELSE 0 END,
       COALESCE(v.sort_order, 2147483647),
       COALESCE(c.sort_order, 2147483647),
       COALESCE(sc.scene_order, 0),
       e.narrative_sequence,
       e.id`;

const NARRATIVE_ORDER_SQL = `CASE WHEN e.chapter_id IS NULL THEN 1 ELSE 0 END,
       COALESCE(v.sort_order, 2147483647),
       COALESCE(c.sort_order, 2147483647),
       COALESCE(sc.scene_order, 0),
       e.narrative_sequence,
       e.id`;

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function optionalFiniteNumber(value, field) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是有限数字`, 400, { field });
  }
  return n;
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

// 共享值归一化：提案创建/更新与事件提交共用同一套形状规则，old_value 与 new_value 同归一。
// enum/level 字段在非空 options 下启用严格成员校验；传入 { strictEnum: false } 时保持非破坏式兼容（用于 old_value / 历史值迁移）。
function normalizeStateValue(definition, value, options = {}) {
  if (value === undefined) return null;
  const type = definition && definition.value_type;
  if (type === 'list') {
    if (value === null) return null;
    const arr = Array.isArray(value) ? value : [value];
    return arr
      .map(item => (typeof item === 'string' ? item.trim() : item))
      .filter(item => item !== '' && item !== null && item !== undefined);
  }
  if ((type === 'enum' || type === 'level') && value !== null && options.strictEnum !== false) {
    const allowed = Array.isArray(definition.options)
      ? definition.options
      : (parseJson(definition.options_json) || []);
    if (allowed.length > 0 && !allowed.includes(value)) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `字段「${definition.field_key || definition.label || type}」的值「${value}」不在允许选项内（${allowed.join('、')}）`,
        400,
        {
          field: 'new_value',
          field_key: definition.field_key || null,
          value,
          allowed_options: allowed,
          rule_key: 'enum_membership',
        }
      );
    }
  }
  if (type === 'number' || type === 'resource') {
    if (value === null) return null;
    const num = typeof value === 'number'
      ? value
      : (typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : NaN);
    if (!Number.isFinite(num)) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `字段「${definition.field_key || definition.label || type}」的值必须是有限数字`,
        400,
        {
          field: 'new_value',
          field_key: definition.field_key || null,
          value,
          rule_key: type === 'resource' ? 'resource_non_negative' : 'numeric_value',
        }
      );
    }
    if (type === 'resource' && num < 0 && options.strictResource !== false) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `资源字段「${definition.field_key || definition.label || type}」的值不能为负数（${num}）`,
        400,
        {
          field: 'new_value',
          field_key: definition.field_key || null,
          value: num,
          rule_key: 'resource_non_negative',
        }
      );
    }
    return num;
  }
  return value;
}

// STALE_OLD_VALUE 详情补充当前值来源事件的叙事位置（评审 §2）：模型据此判断“候选事实”与“当前值”
// 孰先孰后，而不是把 actual 直接写回 old_value 后重试——那会把并发冲突伪装成合法倒退。
function staleDetails(fieldKey, expected, actual, current) {
  const details = { field_key: fieldKey, expected, actual };
  const actualEventId = current ? (current.last_event_id || null) : null;
  details.actual_event_id = actualEventId;
  if (actualEventId) {
    const src = db.get(
      `SELECT e.id, e.chapter_id, e.narrative_sequence, c.title AS chapter_title
       FROM story_events e LEFT JOIN chapters c ON c.id = e.chapter_id
       WHERE e.id = ?`,
      [actualEventId]
    );
    if (src) {
      details.actual_event_ref = {
        event_id: src.id,
        chapter_id: src.chapter_id,
        chapter_title: src.chapter_title,
        narrative_sequence: src.narrative_sequence,
      };
    }
  }
  return details;
}

function stateProjection(bookId, characterId, fieldKey) {
  const row = db.get(
    `SELECT value_json, source_event_id, last_event_id
     FROM character_state_values
     WHERE book_id = ? AND character_id = ? AND field_key = ?`,
    [bookId, characterId, fieldKey]
  );
  return row ? { ...row, value: parseJson(row.value_json) } : null;
}

function validateStateChange(bookId, raw, options = {}) {
  const characterId = positiveId(raw.subject_ref, 'subject_ref');
  const character = db.get(
    'SELECT id FROM characters WHERE id = ? AND book_id = ?',
    [characterId, bookId]
  );
  if (!character) {
    throw new DomainError(
      'CROSS_BOOK_REFERENCE',
      '状态变化中的人物不属于当前书籍',
      400,
      { field: 'subject_ref' }
    );
  }
  const fieldKey = text(raw.field_key);
  if (!fieldKey || fieldKey === 'relation') {
    throw new DomainError(
      'INVALID_STATE_FIELD',
      '关系不能作为人物状态字段',
      400,
      { field: 'field_key' }
    );
  }
  const definition = db.get(
    `SELECT * FROM state_field_definitions
     WHERE book_id = ? AND field_key = ? AND enabled = 1`,
    [bookId, fieldKey]
  );
  if (!definition) {
    throw new DomainError(
      'STATE_FIELD_NOT_FOUND',
      `状态字段“${fieldKey}”不存在或未启用`,
      400,
      { field: 'field_key' }
    );
  }
  // 值归一化：list 型自动包装为数组，enum/level 在严格模式下校验候选项；old_value 允许历史自定义值以便平滑迁移。
  const strictEnum = options.strictEnum !== undefined
    ? options.strictEnum
    : require('./worldRules').isRuleBlocking(bookId, 'enum_membership');
  const newValue = normalizeStateValue(definition, raw.new_value, { strictEnum });
  const hasOld = Object.hasOwn(raw, 'old_value');
  const oldValue = hasOld ? normalizeStateValue(definition, raw.old_value, { strictEnum: false, strictResource: false }) : null;
  let current = null;
  let currentValue = null;
  if (options.branchId != null && options.checkOld === true) {
    const asOf = require('./temporalState').getAsOfState(bookId, { branch_id: options.branchId });
    const charEntry = asOf?.characters?.[String(characterId)] || asOf?.characters?.[characterId];
    const stateObj = charEntry?.states?.[fieldKey];
    currentValue = stateObj !== undefined ? stateObj.value : null;
    current = stateObj ? { value: stateObj.value, last_event_id: stateObj.event_id ?? null } : null;
  } else {
    current = stateProjection(bookId, characterId, fieldKey);
    currentValue = current ? current.value : null;
  }
  if (options.checkOld !== false && hasOld && !sameJson(oldValue, currentValue)) {
    throw new DomainError(
      'STALE_OLD_VALUE',
      `“${definition.label}”的当前值已经变化`,
      409,
      staleDetails(fieldKey, oldValue, currentValue, current)
    );
  }
  return {
    change_kind: 'character_state',
    subject_ref: String(characterId),
    field_key: fieldKey,
    old_value: hasOld ? oldValue : currentValue,
    new_value: newValue,
    metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
  };
}

function normalizePlotEventChange(bookId, raw) {
  return {
    change_kind: 'plot_event',
    subject_ref: text(raw.subject_ref) || String(bookId),
    field_key: text(raw.field_key) || 'plot',
    old_value: Object.hasOwn(raw, 'old_value') ? raw.old_value : null,
    new_value: Object.hasOwn(raw, 'new_value') ? raw.new_value : null,
    metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
  };
}

function normalizeChange(bookId, raw, options = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new DomainError('VALIDATION_ERROR', '事件变化必须是对象', 400, { field: 'changes' });
  }
  const kind = text(raw.change_kind);
  if (kind === 'character_state') return validateStateChange(bookId, raw, options);
  if (kind === 'relation') {
    const relations = require('./relations');
    return relations.normalizeRelationChange(bookId, raw, options);
  }
  if (kind === 'world_entity_state') {
    return require('./worldEntities').normalizeEntityStateChange(bookId, raw, options);
  }
  if (kind === 'thread_transition') {
    return require('./threads').normalizeThreadTransitionChange(bookId, raw, options);
  }
  if (kind === 'plot_event') {
    return normalizePlotEventChange(bookId, raw);
  }
  if (kind === 'belief_update') {
    return require('./epistemic').normalizeBeliefChange(bookId, raw, options);
  }
  if (kind === 'mental_state_update') {
    return require('./mentalState').normalizeMentalStateChange(bookId, raw, options);
  }
  throw new DomainError('VALIDATION_ERROR', 'change_kind 无效', 400, { field: 'change_kind' });
}

function normalizeEvent(bookId, input = {}, options = {}) {
  const bid = ensureBook(bookId);
  const title = text(input.title);
  if (!title) throw new DomainError('VALIDATION_ERROR', '事件标题不能为空', 400, { field: 'title' });
  const importance = text(input.importance) || 'normal';
  if (!IMPORTANCE.has(importance)) {
    throw new DomainError('VALIDATION_ERROR', 'importance 无效', 400, { field: 'importance' });
  }
  const origin = text(input.origin) || options.defaultOrigin || 'manual';
  if (!ORIGINS.has(origin)) {
    throw new DomainError('VALIDATION_ERROR', 'origin 无效', 400, { field: 'origin' });
  }
  let chapterId = positiveId(input.chapter_id, 'chapter_id', true);
  if (chapterId && !db.get('SELECT id FROM chapters WHERE id = ? AND book_id = ?', [chapterId, bid])) {
    throw new DomainError(
      'CROSS_BOOK_REFERENCE',
      '事件章节不属于当前书籍',
      400,
      { field: 'chapter_id' }
    );
  }
  const sceneId = positiveId(input.scene_id, 'scene_id', true);
  if (sceneId !== null) {
    const scene = db.get('SELECT id, chapter_id FROM scenes WHERE id = ? AND book_id = ?', [sceneId, bid]);
    if (!scene) {
      throw new DomainError('SCENE_NOT_FOUND', '事件场景不存在或不属于当前书籍', 404, { field: 'scene_id' });
    }
    if (chapterId === null) {
      chapterId = scene.chapter_id;
    } else if (Number(scene.chapter_id) !== Number(chapterId)) {
      throw new DomainError('VALIDATION_ERROR', '事件场景不属于指定的章节', 400, { field: 'scene_id' });
    }
  }
  const storyTimeOrder = optionalFiniteNumber(input.story_time_order, 'story_time_order');
  const storyTimeLabel = text(input.story_time_label);
  const branchId = positiveId(options.branchId !== undefined ? options.branchId : input.branch_id, 'branch_id', true);
  if (branchId !== null && !db.get('SELECT id FROM timeline_branches WHERE id = ? AND book_id = ?', [branchId, bid])) {
    throw new DomainError('BRANCH_NOT_FOUND', '事件所属分支不存在', 404, { field: 'branch_id' });
  }
  const replacesCanonicalId = positiveId(input.replaces_canonical_event_id, 'replaces_canonical_event_id', true);
  if (replacesCanonicalId !== null) {
    const target = db.get('SELECT id, branch_id FROM story_events WHERE id = ? AND book_id = ?', [replacesCanonicalId, bid]);
    if (!target || target.branch_id !== null) {
      throw new DomainError('EVENT_NOT_FOUND', 'replaces_canonical_event_id 必须指向本书正典事件', 404, {
        field: 'replaces_canonical_event_id',
      });
    }
  }
  const causalEdges = Array.isArray(input.causal_edges) ? input.causal_edges : [];
  const rawChanges = input.changes === undefined ? [] : input.changes;
  if (!Array.isArray(rawChanges)) {
    throw new DomainError('VALIDATION_ERROR', 'changes 必须是数组', 400, { field: 'changes' });
  }
  const isPlotEvent = text(input.event_kind) === 'plot_event'
    || text(input.change_kind) === 'plot_event'
    || sceneId !== null
    || causalEdges.length > 0
    || rawChanges.length === 0;
  if (!rawChanges.length && !isPlotEvent) {
    throw new DomainError('VALIDATION_ERROR', '故事事件至少需要一项变化', 400, { field: 'changes' });
  }
  const eventAgency = text(input.event_agency) || 'intentional_action';
  if (!EVENT_AGENCIES.has(eventAgency)) {
    throw new DomainError('VALIDATION_ERROR', 'event_agency 无效', 400, { field: 'event_agency' });
  }
  const rawPreconditions = input.preconditions !== undefined
    ? input.preconditions
    : (input.preconditions_json !== undefined
      ? (typeof input.preconditions_json === 'string' ? parseJson(input.preconditions_json) : input.preconditions_json)
      : null);
  const rawActorIntentions = input.actor_intentions !== undefined
    ? input.actor_intentions
    : (input.actor_intentions_json !== undefined
      ? (typeof input.actor_intentions_json === 'string' ? parseJson(input.actor_intentions_json) : input.actor_intentions_json)
      : null);
  const effectiveCheckOld = branchId !== null ? (options.checkOld === true) : options.checkOld;
  return {
    book_id: bid,
    title,
    summary: text(input.summary),
    chapter_id: chapterId,
    scene_id: sceneId,
    story_time_order: storyTimeOrder,
    story_time_label: storyTimeLabel,
    branch_id: branchId,
    replaces_canonical_event_id: replacesCanonicalId,
    causal_edges: causalEdges,
    witnesses: Array.isArray(input.witnesses) ? input.witnesses : [],
    paragraph_index: input.paragraph_index === undefined || input.paragraph_index === null
      ? null
      : Math.max(0, Number(input.paragraph_index) || 0),
    narrative_sequence: Math.max(0, Number(input.narrative_sequence) || 0),
    importance,
    origin,
    event_agency: eventAgency,
    preconditions_json: rawPreconditions === null || rawPreconditions === undefined ? null : json(rawPreconditions),
    actor_intentions_json: rawActorIntentions === null || rawActorIntentions === undefined ? null : json(rawActorIntentions),
    supersedes_event_id: options.supersedesEventId || null,
    source_revision_hash: text(input.source_revision_hash),
    source_quote: text(input.source_quote),
    changes: rawChanges.map(change => normalizeChange(bid, change, {
      checkOld: effectiveCheckOld,
      branchId,
    })),
  };
}

function applyStateProjection(bookId, eventId, change) {
  const characterId = Number(change.subject_ref);
  if (change.new_value === null) {
    db.run(
      `DELETE FROM character_state_values
       WHERE book_id = ? AND character_id = ? AND field_key = ?`,
      [bookId, characterId, change.field_key]
    );
    return;
  }
  db.run(
    `INSERT INTO character_state_values
     (book_id, character_id, field_key, value_json, source_event_id, last_event_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(book_id, character_id, field_key) DO UPDATE SET
       value_json = excluded.value_json,
       last_event_id = excluded.last_event_id,
       updated_at = excluded.updated_at`,
    [bookId, characterId, change.field_key, json(change.new_value), eventId, eventId, new Date().toISOString()]
  );
}

function applyProjection(bookId, eventId, change, eventContext = {}) {
  if (change.change_kind === 'character_state') {
    return applyStateProjection(bookId, eventId, change);
  }
  if (change.change_kind === 'relation') {
    return require('./relations').applyRelationProjection(bookId, eventId, change);
  }
  if (change.change_kind === 'world_entity_state') {
    return require('./worldEntities').applyEntityStateProjection(bookId, eventId, change);
  }
  if (change.change_kind === 'thread_transition') {
    return require('./threads').applyThreadTransitionProjection(bookId, eventId, change);
  }
  if (change.change_kind === 'plot_event') {
    return null;
  }
  if (change.change_kind === 'belief_update') {
    return require('./epistemic').applyBeliefProjectionInTransaction(bookId, eventId, change, eventContext);
  }
  if (change.change_kind === 'mental_state_update') {
    return require('./mentalState').applyMentalStateProjectionInTransaction(bookId, eventId, change, eventContext);
  }
  throw new DomainError('VALIDATION_ERROR', '未知变化类型', 400);
}

function stateChecksum(bookId) {
  const rows = db.all(
    `SELECT character_id, field_key, value_json, source_event_id, last_event_id
     FROM character_state_values WHERE book_id = ?
     ORDER BY character_id, field_key`,
    [bookId]
  );
  return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

function updateStateWatermark(bookId, lastEventId, rebuiltAt = null) {
  const checksum = stateChecksum(bookId);
  db.run(
    `INSERT INTO projection_watermarks
     (book_id, projection_name, last_event_id, rebuilt_at, checksum)
     VALUES (?, 'character_state', ?, ?, ?)
     ON CONFLICT(book_id, projection_name) DO UPDATE SET
       last_event_id = excluded.last_event_id,
       rebuilt_at = excluded.rebuilt_at,
       checksum = excluded.checksum`,
    [bookId, lastEventId || 0, rebuiltAt, checksum]
  );
  return checksum;
}

function insertEventRows(event, actor, applyProjection) {
  const createdAt = new Date().toISOString();
  const shouldProject = Boolean(applyProjection) && (event.branch_id === null || event.branch_id === undefined);
  const result = db.run(
    `INSERT INTO story_events
     (book_id, title, summary, chapter_id, scene_id, story_time_order, story_time_label,
      branch_id, replaces_canonical_event_id, paragraph_index, narrative_sequence,
      importance, origin, supersedes_event_id, source_revision_hash, source_quote,
      source_stale, created_by, created_at,
      event_agency, preconditions_json, actor_intentions_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    [
      event.book_id,
      event.title,
      event.summary,
      event.chapter_id,
      event.scene_id === undefined ? null : event.scene_id,
      event.story_time_order === undefined ? null : event.story_time_order,
      event.story_time_label || '',
      event.branch_id === undefined ? null : event.branch_id,
      event.replaces_canonical_event_id === undefined ? null : event.replaces_canonical_event_id,
      event.paragraph_index,
      event.narrative_sequence,
      event.importance,
      event.origin,
      event.supersedes_event_id,
      event.source_revision_hash,
      event.source_quote,
      text(actor) || 'author',
      createdAt,
      event.event_agency || 'intentional_action',
      event.preconditions_json ?? null,
      event.actor_intentions_json ?? null,
    ]
  );
  const eventId = result.lastInsertRowid;
  event.changes.forEach((change, index) => {
    db.run(
      `INSERT INTO story_event_changes
       (event_id, book_id, change_kind, subject_ref, field_key,
        old_value_json, new_value_json, metadata_json, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        eventId,
        event.book_id,
        change.change_kind,
        change.subject_ref,
        change.field_key,
        json(change.old_value),
        json(change.new_value),
        json(change.metadata),
        index,
      ]
    );
    if (shouldProject) {
      applyProjectionChange(event.book_id, eventId, change, {
        chapter_id: event.chapter_id,
        story_time_order: event.story_time_order,
        branch_id: null,
      });
    }
  });
  if (Array.isArray(event.causal_edges) && event.causal_edges.length > 0) {
    const causalGraph = require('./causalGraph');
    for (const edge of event.causal_edges) {
      causalGraph.createCausalEdgeInTransaction(event.book_id, {
        source_event_id: edge.source_event_id === 'self' || !edge.source_event_id ? eventId : edge.source_event_id,
        target_event_id: edge.target_event_id === 'self' || !edge.target_event_id ? eventId : edge.target_event_id,
        edge_type: edge.edge_type,
        note: edge.note,
        branch_id: event.branch_id === undefined ? null : event.branch_id,
        trigger_rule_id: edge.trigger_rule_id ?? null,
        consequence_kind: edge.consequence_kind ?? null,
        actor_character_id: edge.actor_character_id ?? null,
        choice_ref: edge.choice_ref ?? null,
        support_group: edge.support_group ?? null,
        precondition_key: edge.precondition_key ?? null,
      });
    }
  }
  if (Array.isArray(event.witnesses) && event.witnesses.length > 0) {
    if (shouldProject) {
      require('./epistemic').recordWitnessesInTransaction(
        event.book_id,
        eventId,
        event.chapter_id,
        event.witnesses,
        { branchId: null }
      );
      require('./epistemic').updateWitnessWatermark(event.book_id, eventId);
    } else if (event.branch_id !== null && event.branch_id !== undefined) {
      require('./epistemic').recordWitnessesInTransaction(
        event.book_id,
        eventId,
        event.chapter_id,
        event.witnesses,
        { branchId: event.branch_id }
      );
    }
  }
  if (shouldProject) {
    if (event.changes.some(change => change.change_kind === 'character_state')) {
      updateStateWatermark(event.book_id, eventId);
    }
    if (event.changes.some(change => change.change_kind === 'relation')) {
      require('./relations').updateRelationWatermark(event.book_id, eventId);
    }
    if (event.changes.some(change => change.change_kind === 'world_entity_state')) {
      require('./worldEntities').updateEntityStateWatermark(event.book_id, eventId);
    }
    if (event.changes.some(change => change.change_kind === 'thread_transition')) {
      require('./threads').updateThreadWatermark(event.book_id, eventId);
    }
    if (event.changes.some(change => change.change_kind === 'belief_update')) {
      require('./epistemic').updateBeliefWatermark(event.book_id, eventId);
    }
    if (event.changes.some(change => change.change_kind === 'mental_state_update')) {
      require('./mentalState').updateMentalStateWatermark(event.book_id, eventId);
    }
  }
  return eventId;
}

function getEvent(bookId, eventId) {
  const bid = ensureBook(bookId);
  const eid = positiveId(eventId, 'event_id');
  const event = db.get(
    `SELECT e.*, c.title AS chapter_title, c.sort_order AS chapter_sort_order,
       c.volume_id AS volume_id, v.title AS volume_title, v.sort_order AS volume_sort_order,
       sc.title AS scene_title, sc.scene_order AS scene_order,
       sc.story_time_order AS scene_story_time_order, sc.story_time_label AS scene_story_time_label,
       COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order,
       (SELECT id FROM story_events s WHERE s.supersedes_event_id = e.id ORDER BY s.id DESC LIMIT 1)
         AS superseded_by_event_id
     FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     WHERE e.id = ? AND e.book_id = ?`,
    [eid, bid]
  );
  if (!event) throw new DomainError('EVENT_NOT_FOUND', '故事事件不存在', 404);
  const changes = db.all(
    'SELECT * FROM story_event_changes WHERE event_id = ? ORDER BY sort_order, id',
    [eid]
  ).map(change => ({
    ...change,
    old_value: parseJson(change.old_value_json),
    new_value: parseJson(change.new_value_json),
    metadata: parseJson(change.metadata_json) || {},
  }));
  return {
    ...event,
    preconditions: event.preconditions_json ? parseJson(event.preconditions_json) : null,
    actor_intentions: event.actor_intentions_json ? parseJson(event.actor_intentions_json) : null,
    changes,
  };
}

// 故事时序最末判定（双时态）：在所有正典（branch_id IS NULL）且未被取代的有效事件里，
// 按故事时序（story_time_order 优先，缺失时回落卷序→章序→场景序→narrative_sequence→id）
// 找出触及某 (角色,字段) / 关系 / 实体 / 线索的最后一个事件 id。
// 若刚提交的回忆/倒叙事件并非故事时序最末，需重建对应投影以保持当前正典状态不被旧时点覆盖。
function latestStateEventId(bookId, characterId, fieldKey) {
  const rows = db.all(
    `SELECT e.id FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
       AND EXISTS (SELECT 1 FROM story_event_changes ec
         WHERE ec.event_id = e.id AND ec.change_kind = 'character_state'
           AND ec.subject_ref = ? AND ec.field_key = ?)
     ORDER BY ${CHRONOLOGICAL_ORDER_SQL}`,
    [bookId, String(characterId), fieldKey]
  );
  return rows.length ? rows[rows.length - 1].id : null;
}

function latestRelationEventId(bookId, publicId) {
  const rows = db.all(
    `SELECT e.id FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
       AND EXISTS (SELECT 1 FROM story_event_changes ec
         WHERE ec.event_id = e.id AND ec.change_kind = 'relation' AND ec.subject_ref = ?)
     ORDER BY ${CHRONOLOGICAL_ORDER_SQL}`,
    [bookId, String(publicId)]
  );
  return rows.length ? rows[rows.length - 1].id : null;
}

function latestEntityStateEventId(bookId, entityId, fieldKey) {
  const rows = db.all(
    `SELECT e.id FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
       AND EXISTS (SELECT 1 FROM story_event_changes ec
         WHERE ec.event_id = e.id AND ec.change_kind = 'world_entity_state'
           AND ec.subject_ref = ? AND ec.field_key = ?)
     ORDER BY ${CHRONOLOGICAL_ORDER_SQL}`,
    [bookId, String(entityId), fieldKey]
  );
  return rows.length ? rows[rows.length - 1].id : null;
}

function latestThreadEventId(bookId, threadId) {
  const rows = db.all(
    `SELECT e.id FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
       AND EXISTS (SELECT 1 FROM story_event_changes ec
         WHERE ec.event_id = e.id AND ec.change_kind = 'thread_transition'
           AND ec.subject_ref = ?)
     ORDER BY ${CHRONOLOGICAL_ORDER_SQL}`,
    [bookId, String(threadId)]
  );
  return rows.length ? rows[rows.length - 1].id : null;
}

function latestBeliefEventId(bookId, characterId, factKey) {
  const epistemic = require('./epistemic');
  const chapterRanks = epistemic.buildChapterRankMap(bookId);
  const rows = db.all(
    `SELECT e.id AS event_id, e.chapter_id, e.narrative_sequence,
            COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order,
            COALESCE(sc.scene_order, 0) AS scene_order
     FROM story_events e
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
       AND EXISTS (SELECT 1 FROM story_event_changes ec
         WHERE ec.event_id = e.id AND ec.change_kind = 'belief_update'
           AND ec.subject_ref = ? AND ec.field_key = ?)`,
    [bookId, String(characterId), String(factKey)]
  );
  if (!rows.length) return null;
  rows.sort((a, b) => epistemic.compareBeliefReplayRows(a, b, chapterRanks));
  return rows[rows.length - 1].event_id;
}

function latestMentalStateEventId(bookId, characterId, fieldKey) {
  const rows = db.all(
    `SELECT e.id FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
       AND EXISTS (SELECT 1 FROM story_event_changes ec
         WHERE ec.event_id = e.id AND ec.change_kind = 'mental_state_update'
           AND ec.subject_ref = ? AND ec.field_key = ?)
     ORDER BY ${CHRONOLOGICAL_ORDER_SQL}`,
    [bookId, String(characterId), String(fieldKey)]
  );
  return rows.length ? rows[rows.length - 1].id : null;
}

function commitEventInTransaction(bookId, input, actor = 'author', options = {}) {
  const checkOld = options.checkOld !== false;
  const allowRetcon = Boolean(options.allow_retcon || options.allowRetcon);
  const event = normalizeEvent(bookId, input, {
    checkOld: options.checkOld,
    branchId: options.branchId,
  });
  const isBranch = event.branch_id !== null && event.branch_id !== undefined;
  const effectiveCheckOld = isBranch ? (options.checkOld === true) : checkOld;
  event.changes = event.changes.map(change => normalizeChange(event.book_id, change, {
    checkOld: effectiveCheckOld,
    branchId: event.branch_id,
    ...(allowRetcon ? { strictEnum: false } : {}),
  }));
  const shouldValidateWorldRules = options.skipWorldRules === false
    || options.validateWorldRules === true
    || (options.skipWorldRules !== true && !isBranch);
  let ruleWarnings = [];
  if (shouldValidateWorldRules) {
    ruleWarnings = require('./worldRules').validateEventRules(event.book_id, event, event.changes, {
      allow_retcon: allowRetcon,
      skipBlocking: Boolean(options.skipBlocking),
      branchId: event.branch_id,
      enforceTravelRules: Boolean(options.enforceTravelRules),
    }) || [];
  }
  const eventId = insertEventRows(event, actor, !isBranch);
  if (!isBranch) {
    // 乱序/回忆保护：若新事件对某 (角色,字段) / 关系 / 实体状态 / 线索不是故事时序最末，重建对应投影。
    let stateRebuilt = false;
    let relationRebuilt = false;
    let entityRebuilt = false;
    let threadRebuilt = false;
    let beliefRebuilt = false;
    let mentalStateRebuilt = false;
    for (const change of event.changes) {
      if (change.change_kind === 'character_state') {
        if (!stateRebuilt && latestStateEventId(event.book_id, Number(change.subject_ref), change.field_key) !== eventId) {
          rebuildStateProjectionInternal(event.book_id);
          stateRebuilt = true;
        }
      } else if (change.change_kind === 'relation') {
        if (!relationRebuilt && latestRelationEventId(event.book_id, change.subject_ref) !== eventId) {
          require('./relations').rebuildRelationProjectionInternal(event.book_id);
          relationRebuilt = true;
        }
      } else if (change.change_kind === 'world_entity_state') {
        if (!entityRebuilt && latestEntityStateEventId(event.book_id, Number(change.subject_ref), change.field_key) !== eventId) {
          require('./worldEntities').rebuildEntityStateProjectionInternal(event.book_id);
          entityRebuilt = true;
        }
      } else if (change.change_kind === 'thread_transition') {
        if (!threadRebuilt && latestThreadEventId(event.book_id, change.subject_ref) !== eventId) {
          require('./threads').rebuildThreadProjectionInternal(event.book_id);
          threadRebuilt = true;
        }
      } else if (change.change_kind === 'belief_update') {
        if (!beliefRebuilt && latestBeliefEventId(event.book_id, Number(change.subject_ref), change.field_key) !== eventId) {
          require('./epistemic').rebuildBeliefProjectionInternal(event.book_id);
          beliefRebuilt = true;
        }
      } else if (change.change_kind === 'mental_state_update') {
        if (!mentalStateRebuilt && latestMentalStateEventId(event.book_id, Number(change.subject_ref), change.field_key) !== eventId) {
          require('./mentalState').rebuildMentalStateProjectionInternal(event.book_id);
          mentalStateRebuilt = true;
        }
      }
    }
  }
  graphIndex.syncStoryEvent(event.book_id, eventId);
  let propagation = null;
  if (options.triggerPropagation !== false && event.origin !== 'cascade') {
    const hasConsequenceRules = db.get(
      "SELECT 1 AS ok FROM world_rules WHERE book_id = ? AND rule_type = 'consequence_rule' AND enabled = 1 LIMIT 1",
      [event.book_id]
    );
    if (hasConsequenceRules) {
      propagation = require('./causalPropagation').propagateFromEvent(db, event.book_id, eventId, {
        branchId: event.branch_id,
      });
    }
  }
  return {
    event: getEvent(event.book_id, eventId),
    projections: isBranch
      ? { character_states: [], world_entity_states: [] }
      : {
        character_states: event.changes
          .filter(change => change.change_kind === 'character_state')
          .map(change => stateProjection(event.book_id, Number(change.subject_ref), change.field_key)),
        world_entity_states: event.changes
          .filter(change => change.change_kind === 'world_entity_state')
          .map(change => require('./worldEntities').entityStateProjection(event.book_id, Number(change.subject_ref), change.field_key)),
      },
    rule_warnings: ruleWarnings,
    ...(propagation ? { propagation } : {}),
  };
}

function commitEvent(bookId, input, actor = 'author', options = {}) {
  return db.transaction(() => commitEventInTransaction(bookId, input, actor, options));
}

function effectiveEvents(bookId, options = {}) {
  const orderSql = options.orderBy === 'narrative' ? NARRATIVE_ORDER_SQL : CHRONOLOGICAL_ORDER_SQL;
  return db.all(
    `SELECT e.id
     FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
     ORDER BY ${orderSql}`,
    [bookId]
  );
}

function rebuildStateProjectionInternal(bookId, outMentalStateRows = null) {
  db.run('DELETE FROM character_state_values WHERE book_id = ?', [bookId]);
  const rows = db.all(
    `SELECT e.id AS event_id, e.chapter_id,
            COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order,
            ec.id AS change_id, ec.change_kind, ec.subject_ref, ec.field_key, ec.new_value_json
     FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     LEFT JOIN story_event_changes ec
       ON ec.event_id = e.id AND ec.change_kind IN ('character_state', 'mental_state_update')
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
    lastEventId = Math.max(lastEventId, row.event_id);
    if (row.change_id !== null && row.change_kind === 'character_state') {
      applyStateProjection(bookId, row.event_id, {
        subject_ref: row.subject_ref,
        field_key: row.field_key,
        new_value: parseJson(row.new_value_json),
      });
    } else if (outMentalStateRows && row.change_id !== null && row.change_kind === 'mental_state_update') {
      outMentalStateRows.push(row);
    }
  }
  const rebuiltAt = new Date().toISOString();
  const checksum = updateStateWatermark(bookId, lastEventId, rebuiltAt);
  return {
    projection: 'character_state',
    last_event_id: lastEventId,
    checksum,
    rebuilt_at: rebuiltAt,
  };
}

const applyProjectionChange = applyProjection;

// 只读重放：按故事时序（与 rebuildStateProjectionInternal 同源同序）重放正典有效事件，
// 计算每个 (角色,字段) 的期望当前值与末事件 id，不写库。供状态体检对比投影一致性（评审 §5）。
function computeExpectedStates(bookId) {
  const bid = ensureBook(bookId);
  const expected = new Map();
  const rows = db.all(
    `SELECT e.id AS event_id, ec.subject_ref, ec.field_key, ec.new_value_json
     FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     JOIN story_event_changes ec
       ON ec.event_id = e.id AND ec.change_kind = 'character_state'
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
    else expected.set(key, { character_id: Number(row.subject_ref), field_key: row.field_key, value, last_event_id: row.event_id });
  }
  return expected;
}

function rebuildProjectionsInTransaction(bookId) {
  const bid = ensureBook(bookId);
  const epistemic = require('./epistemic');
  const mentalStateRows = [];
  const characterState = rebuildStateProjectionInternal(bid, mentalStateRows);
  const relationProjection = require('./relations').rebuildRelationProjectionInternal(bid);
  const worldEntitiesProjection = require('./worldEntities').rebuildEntityStateProjectionInternal(bid);
  const storyThreadsProjection = require('./threads').rebuildThreadProjectionInternal(bid);
  const characterBeliefsProjection = epistemic.rebuildBeliefProjectionInternal(bid);
  const eventWitnessesProjection = epistemic.rebuildWitnessProjectionInternal(bid);
  const characterMentalStatesProjection = require('./mentalState').rebuildMentalStateProjectionInternal(bid, {
    rows: mentalStateRows,
    lastEventId: characterState.last_event_id,
  });
  graphIndex.invalidateBookGraph(bid);
  return {
    ...characterState,
    character_state: characterState,
    relations: relationProjection,
    world_entities: worldEntitiesProjection,
    story_threads: storyThreadsProjection,
    character_beliefs: characterBeliefsProjection,
    event_witnesses: eventWitnessesProjection,
    character_mental_states: characterMentalStatesProjection,
  };
}

function rebuildProjections(bookId) {
  return db.transaction(() => rebuildProjectionsInTransaction(bookId));
}

// 结构性变更后的投影重建（方向报告 1.5）：章节移动/调序/删除、卷调序/删除都会改变
// effectiveEvents 的叙事排序（v.sort_order, c.sort_order 参与排序），但这些路由此前
// 不触发任何重建——重排后「人物当前状态」仍按旧顺序讲故事，且体检无「结构变了没重建」项。
// 结构操作低频、重放开销可控：路由内同步重建 + 观测日志，漂移源头就此关闭。
// 排序口径无需再合并：状态与关系重放同用 effectiveEvents（relations.js 已对齐注释）。
function rebuildProjectionsAfterStructureChange(bookId, reason) {
  const result = rebuildProjections(bookId);
  console.log(`[ledger] 结构变更触发投影重建 book=${bookId} reason=${reason} watermark=${result.last_event_id}`);
  return result;
}

// 修正事务内核（不包 db.transaction）：供 acceptProposal 在已有事务内路由修正提案复用。
// 生成带 supersedes_event_id 的替代事件（不应用增量投影）后全量重建投影，与 correctEvent 一致。
function correctEventInTransaction(bookId, eventId, replacement, actor = 'author', options = {}) {
  const bid = ensureBook(bookId);
  const original = getEvent(bid, eventId);
  if (original.superseded_by_event_id) {
    throw new DomainError('EVENT_ALREADY_SUPERSEDED', '该事件已经被修正', 409, {
      superseded_by_event_id: original.superseded_by_event_id,
    });
  }
  const isBranch = original.branch_id !== null && original.branch_id !== undefined;
  const allowRetcon = Boolean(options.allow_retcon || options.allowRetcon);
  const event = normalizeEvent(bid, {
    scene_id: original.scene_id,
    story_time_order: original.story_time_order,
    story_time_label: original.story_time_label,
    ...replacement,
    branch_id: original.branch_id,
  }, {
    checkOld: false,
    branchId: original.branch_id,
    supersedesEventId: original.id,
    defaultOrigin: 'manual',
  });
  const shouldValidateWorldRules = options.skipWorldRules === false
    || (options.skipWorldRules !== true && !isBranch);
  let ruleWarnings = [];
  if (shouldValidateWorldRules) {
    ruleWarnings = require('./worldRules').validateEventRules(bid, event, event.changes, {
      allow_retcon: allowRetcon,
      skipBlocking: Boolean(options.skipBlocking),
    }) || [];
  }
  const replacementId = insertEventRows(event, actor, false);
  const epistemic = require('./epistemic');
  if (!isBranch && Array.isArray(event.witnesses) && event.witnesses.length > 0) {
    epistemic.recordWitnessesInTransaction(bid, replacementId, event.chapter_id, event.witnesses, { branchId: null });
  } else if (isBranch) {
    db.run('DELETE FROM event_witnesses WHERE book_id = ? AND event_id = ? AND branch_id = ?', [bid, original.id, original.branch_id]);
  }
  const flaggedDownstream = require('./causalGraph').flagDownstreamEvents(
    bid,
    original.id,
    `因果前置事件 #${original.id}「${original.title}」已被修正为事件 #${replacementId}`,
    { branchId: original.branch_id }
  );
  const projection = isBranch
    ? null
    : {
      character_state: rebuildStateProjectionInternal(bid),
      relations: require('./relations').rebuildRelationProjectionInternal(bid),
      world_entities: require('./worldEntities').rebuildEntityStateProjectionInternal(bid),
      story_threads: require('./threads').rebuildThreadProjectionInternal(bid),
      character_beliefs: epistemic.rebuildBeliefProjectionInternal(bid),
      event_witnesses: epistemic.rebuildWitnessProjectionInternal(bid),
    };
  if (isBranch) {
    graphIndex.syncStoryEvent(bid, replacementId);
  } else {
    graphIndex.invalidateBookGraph(bid);
  }
  return {
    event: getEvent(bid, replacementId),
    superseded_event_id: original.id,
    flagged_downstream_event_ids: flaggedDownstream,
    projection,
    rule_warnings: ruleWarnings,
  };
}

function correctEvent(bookId, eventId, replacement, actor = 'author', options = {}) {
  return db.transaction(() => correctEventInTransaction(bookId, eventId, replacement, actor, options));
}

// 追加式撤销（评审 §6）：修正链只能「替换错误事件」，无法「撤销一个本不该存在的事件」。
// retractEvent 追加一个带 supersedes_event_id、零 changes 的 retraction 事件后全量重建投影：
// 原事件记录保留（append-only，可审计回溯），但因被取代而不再参与有效事件重放，其状态变化被撤销。
// 撤销事件继承原事件的叙事位置与故事时点（chapter_id/scene_id/story_time_order/narrative_sequence）。
function retractEventInTransaction(bookId, eventId, options = {}, actor = 'author') {
  const bid = ensureBook(bookId);
  const original = getEvent(bid, eventId);
  if (original.superseded_by_event_id) {
    throw new DomainError('EVENT_ALREADY_SUPERSEDED', '该事件已经被修正或撤销', 409, {
      superseded_by_event_id: original.superseded_by_event_id,
    });
  }
  const importance = text(options.importance);
  const retraction = {
    book_id: bid,
    title: text(options.title) || `撤销：${original.title}`,
    summary: text(options.summary) || text(options.reason)
      || `撤销事件 #${original.id}「${original.title}」，其状态变化不再生效。`,
    chapter_id: original.chapter_id,
    scene_id: original.scene_id,
    story_time_order: original.story_time_order,
    story_time_label: original.story_time_label || '',
    branch_id: original.branch_id,
    paragraph_index: original.paragraph_index,
    narrative_sequence: original.narrative_sequence,
    importance: IMPORTANCE.has(importance) ? importance : original.importance,
    origin: 'manual',
    supersedes_event_id: original.id,
    source_revision_hash: '',
    source_quote: text(options.source_quote),
    changes: [], // 零 changes：撤销不引入任何新状态，只让原事件退出有效重放
  };
  const isBranch = original.branch_id !== null && original.branch_id !== undefined;
  const retractionId = insertEventRows(retraction, actor, false); // 不做增量投影，改由全量重建
  const epistemic = require('./epistemic');
  if (isBranch) {
    db.run('DELETE FROM event_witnesses WHERE book_id = ? AND event_id = ? AND branch_id = ?', [bid, original.id, original.branch_id]);
  }
  const flaggedDownstream = require('./causalGraph').flagDownstreamEvents(
    bid,
    original.id,
    `因果前置事件 #${original.id}「${original.title}」已被撤销`,
    { branchId: original.branch_id }
  );
  const projection = isBranch
    ? null
    : {
      character_state: rebuildStateProjectionInternal(bid),
      relations: require('./relations').rebuildRelationProjectionInternal(bid),
      world_entities: require('./worldEntities').rebuildEntityStateProjectionInternal(bid),
      story_threads: require('./threads').rebuildThreadProjectionInternal(bid),
      character_beliefs: epistemic.rebuildBeliefProjectionInternal(bid),
      event_witnesses: epistemic.rebuildWitnessProjectionInternal(bid),
    };
  if (isBranch) {
    graphIndex.syncStoryEvent(bid, retractionId);
  } else {
    graphIndex.invalidateBookGraph(bid);
  }
  return {
    event: getEvent(bid, retractionId),
    retracted_event_id: original.id,
    flagged_downstream_event_ids: flaggedDownstream,
    projection,
  };
}

function retractEvent(bookId, eventId, options = {}, actor = 'author') {
  return db.transaction(() => retractEventInTransaction(bookId, eventId, options, actor));
}

function timelineClauses(bid, filters) {
  const clauses = ['e.book_id = ?'];
  const params = [bid];
  if (filters.branch_id !== undefined && filters.branch_id !== '') {
    clauses.push('e.branch_id = ?');
    params.push(positiveId(filters.branch_id, 'branch_id'));
  } else {
    clauses.push('e.branch_id IS NULL');
  }
  if (filters.include_superseded !== true && filters.include_superseded !== 'true') {
    clauses.push('NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id)');
  }
  if (filters.chapter_id) {
    clauses.push('e.chapter_id = ?');
    params.push(positiveId(filters.chapter_id, 'chapter_id'));
  }
  if (filters.as_of_chapter !== undefined && filters.as_of_chapter !== null && filters.as_of_chapter !== '') {
    const asOfChapterId = positiveId(filters.as_of_chapter, 'as_of_chapter');
    const chapter = db.get(
      `SELECT c.id,
         COALESCE(v.sort_order, 2147483647) AS volume_sort_order,
         COALESCE(c.sort_order, 2147483647) AS chapter_sort_order
       FROM chapters c
       LEFT JOIN volumes v ON v.id = c.volume_id
       WHERE c.id = ? AND c.book_id = ?`,
      [asOfChapterId, bid]
    );
    if (!chapter) {
      throw new DomainError('CROSS_BOOK_REFERENCE', '快照章节不属于当前书籍', 400, { field: 'as_of_chapter' });
    }
    clauses.push(`e.chapter_id IS NOT NULL AND (
      COALESCE(v.sort_order, 2147483647) < ?
      OR (COALESCE(v.sort_order, 2147483647) = ? AND COALESCE(c.sort_order, 2147483647) <= ?)
    )`);
    params.push(chapter.volume_sort_order, chapter.volume_sort_order, chapter.chapter_sort_order);
  }
  if (filters.scene_id) {
    clauses.push('e.scene_id = ?');
    params.push(positiveId(filters.scene_id, 'scene_id'));
  }
  if (filters.story_time_min !== undefined && filters.story_time_min !== '') {
    clauses.push('COALESCE(e.story_time_order, sc.story_time_order) >= ?');
    params.push(optionalFiniteNumber(filters.story_time_min, 'story_time_min'));
  }
  if (filters.story_time_max !== undefined && filters.story_time_max !== '') {
    clauses.push('COALESCE(e.story_time_order, sc.story_time_order) <= ?');
    params.push(optionalFiniteNumber(filters.story_time_max, 'story_time_max'));
  }
  if (filters.causal_review_needed === true || filters.causal_review_needed === 'true' || filters.causal_review_needed === '1') {
    clauses.push('e.causal_review_needed = 1');
  }
  if (filters.importance) {
    clauses.push('e.importance = ?');
    params.push(text(filters.importance));
  }
  if (filters.origin) {
    clauses.push('e.origin = ?');
    params.push(text(filters.origin));
  }
  if (filters.character_id) {
    clauses.push(`EXISTS (
      SELECT 1 FROM story_event_changes ec
      WHERE ec.event_id = e.id
        AND ec.change_kind = 'character_state'
        AND ec.subject_ref = ?
    )`);
    params.push(String(positiveId(filters.character_id, 'character_id')));
  }
  if (filters.change_kind) {
    clauses.push('EXISTS (SELECT 1 FROM story_event_changes ec WHERE ec.event_id = e.id AND ec.change_kind = ?)');
    params.push(text(filters.change_kind));
  }
  if (filters.field_key) {
    clauses.push('EXISTS (SELECT 1 FROM story_event_changes ec WHERE ec.event_id = e.id AND ec.field_key = ?)');
    params.push(text(filters.field_key));
  }
  return { clauses, params };
}

const TIMELINE_FROM = `FROM story_events e
     LEFT JOIN chapters c ON c.id = e.chapter_id
     LEFT JOIN volumes v ON v.id = c.volume_id
     LEFT JOIN scenes sc ON sc.id = e.scene_id`;
const TIMELINE_ORDER_NARRATIVE = `ORDER BY ${NARRATIVE_ORDER_SQL}`;
const TIMELINE_ORDER_STORY_TIME = `ORDER BY ${CHRONOLOGICAL_ORDER_SQL}`;

function pageWindow(filters) {
  const limit = Math.max(1, Math.min(200, Number(filters.limit) || 50));
  const offset = Math.max(0, Math.floor(Number(filters.offset) || 0));
  return { limit, offset };
}

function attachChangesToEvents(rows) {
  if (!rows.length) return [];
  const eventIds = rows.map(row => row.id);
  const changeRows = queryInChunks(eventIds, (chunk, placeholders) => db.all(
    `SELECT * FROM story_event_changes
     WHERE event_id IN (${placeholders})
     ORDER BY event_id, sort_order, id`,
    chunk
  ));
  const changesByEventId = new Map();
  for (const change of changeRows) {
    let list = changesByEventId.get(change.event_id);
    if (!list) {
      list = [];
      changesByEventId.set(change.event_id, list);
    }
    list.push({
      ...change,
      old_value: parseJson(change.old_value_json),
      new_value: parseJson(change.new_value_json),
      metadata: parseJson(change.metadata_json) || {},
    });
  }
  return rows.map(row => ({
    ...row,
    preconditions: row.preconditions_json ? parseJson(row.preconditions_json) : null,
    actor_intentions: row.actor_intentions_json ? parseJson(row.actor_intentions_json) : null,
    changes: changesByEventId.get(row.id) || [],
  }));
}

function queryTimelineRows(clauses, params, limit, offset, orderBy = 'narrative') {
  const orderSql = text(orderBy) === 'story_time' ? TIMELINE_ORDER_STORY_TIME : TIMELINE_ORDER_NARRATIVE;
  const rows = db.all(
    `SELECT e.*, c.title AS chapter_title, c.sort_order AS chapter_sort_order,
       c.volume_id AS volume_id, v.title AS volume_title, v.sort_order AS volume_sort_order,
       sc.title AS scene_title, sc.scene_order AS scene_order,
       sc.story_time_order AS scene_story_time_order, sc.story_time_label AS scene_story_time_label,
       COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order,
       (SELECT id FROM story_events s WHERE s.supersedes_event_id = e.id ORDER BY s.id DESC LIMIT 1)
         AS superseded_by_event_id
     ${TIMELINE_FROM}
     WHERE ${clauses.join(' AND ')}
     ${orderSql}
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return attachChangesToEvents(rows);
}

function getTimeline(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const { clauses, params } = timelineClauses(bid, filters);
  const { limit, offset } = pageWindow(filters);
  return queryTimelineRows(clauses, params, limit, offset, filters.order_by);
}

// 分页时间线（方向报告 2.2）：集合工具统一 { items, total, next_cursor, truncated }，
// 模型不再面对「读了全量却不知被截断」的静默不完整列表。
function getTimelinePage(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const { clauses, params } = timelineClauses(bid, filters);
  const { limit, offset } = pageWindow(filters);
  const total = db.get(
    `SELECT COUNT(*) AS n ${TIMELINE_FROM} WHERE ${clauses.join(' AND ')}`,
    params
  ).n;
  const items = queryTimelineRows(clauses, params, limit, offset, filters.order_by);
  const consumed = offset + items.length;
  return {
    items,
    total,
    truncated: consumed < total,
    next_cursor: consumed < total ? consumed : null,
  };
}

function getCurrentStates(bookId, characterId) {
  const bid = ensureBook(bookId);
  const cid = positiveId(characterId, 'character_id');
  if (!db.get('SELECT id FROM characters WHERE id = ? AND book_id = ?', [cid, bid])) {
    throw new DomainError('CHARACTER_NOT_FOUND', '人物不存在', 404);
  }
  return db.all(
    `SELECT d.field_key, d.label, d.value_type, d.options_json, d.sort_order,
       v.value_json, v.source_event_id, v.last_event_id
     FROM state_field_definitions d
     LEFT JOIN character_state_values v
       ON v.book_id = d.book_id AND v.character_id = ? AND v.field_key = d.field_key
     WHERE d.book_id = ? AND d.enabled = 1
     ORDER BY d.sort_order, d.id`,
    [cid, bid]
  ).map(row => ({
    field_key: row.field_key,
    label: row.label,
    value_type: row.value_type,
    options: parseJson(row.options_json) || [],
    value: row.value_json === null ? null : parseJson(row.value_json),
    source_event_id: row.source_event_id || null,
    last_event_id: row.last_event_id || null,
  }));
}

function listStateFields(bookId) {
  const bid = ensureBook(bookId);
  return db.all(
    'SELECT * FROM state_field_definitions WHERE book_id = ? ORDER BY sort_order, id',
    [bid]
  ).map(row => ({ ...row, options: parseJson(row.options_json) || [] }));
}

function createStateField(bookId, input = {}) {
  const bid = ensureBook(bookId);
  const fieldKey = text(input.field_key);
  const label = text(input.label);
  const valueType = text(input.value_type) || 'text';
  if (!/^[a-z][a-z0-9_]*$/.test(fieldKey) || fieldKey === 'relation') {
    throw new DomainError('INVALID_STATE_FIELD', 'field_key 无效或被保留', 400, { field: 'field_key' });
  }
  if (!label || !VALUE_TYPES.has(valueType)) {
    throw new DomainError('VALIDATION_ERROR', '状态字段名称或类型无效', 400);
  }
  // 归一 options 为去空字符串数组；enum/level 必须提供非空候选项（评审 §1 强限制，中央校验）。
  // 种子的 enum/level 字段走直接 INSERT（不经此函数），不受此约束影响。
  const rawOptions = input.options === undefined || input.options === null ? [] : input.options;
  if (!Array.isArray(rawOptions)) {
    throw new DomainError('VALIDATION_ERROR', 'options 必须是数组', 400, { field: 'options' });
  }
  const options = rawOptions.map(option => text(option)).filter(Boolean);
  if ((valueType === 'enum' || valueType === 'level') && !options.length) {
    throw new DomainError('VALIDATION_ERROR', `${valueType} 类型字段必须提供非空 options 候选项`, 400, {
      field: 'options', value_type: valueType,
    });
  }
  const time = new Date().toISOString();
  try {
    const result = db.run(
      `INSERT INTO state_field_definitions
       (book_id, field_key, label, value_type, options_json, enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bid,
        fieldKey,
        label,
        valueType,
        json(options),
        input.enabled === false ? 0 : 1,
        Number(input.sort_order) || 0,
        time,
        time,
      ]
    );
    return db.get('SELECT * FROM state_field_definitions WHERE id = ?', [result.lastInsertRowid]);
  } catch (err) {
    if (/UNIQUE/.test(err.message)) {
      throw new DomainError('STATE_FIELD_EXISTS', '状态字段已经存在', 409);
    }
    throw err;
  }
}

function updateStateField(bookId, fieldKey, patch = {}) {
  const bid = ensureBook(bookId);
  const key = text(fieldKey);
  const existing = db.get(
    'SELECT * FROM state_field_definitions WHERE book_id = ? AND field_key = ?',
    [bid, key]
  );
  if (!existing) throw new DomainError('STATE_FIELD_NOT_FOUND', '状态字段不存在', 404);
  const fields = [];
  const params = [];
  if (patch.value_type !== undefined && text(patch.value_type) !== existing.value_type) {
    const used = db.get(
      `SELECT 1 AS used FROM story_event_changes
       WHERE book_id = ? AND change_kind = 'character_state' AND field_key = ? LIMIT 1`,
      [bid, key]
    );
    if (used) throw new DomainError('STATE_FIELD_IN_USE', '已使用字段不能修改底层类型', 409);
    const valueType = text(patch.value_type);
    if (!VALUE_TYPES.has(valueType)) throw new DomainError('VALIDATION_ERROR', 'value_type 无效', 400);
    fields.push('value_type = ?');
    params.push(valueType);
  }
  if (patch.label !== undefined) {
    const label = text(patch.label);
    if (!label) throw new DomainError('VALIDATION_ERROR', '字段名称不能为空', 400);
    fields.push('label = ?');
    params.push(label);
  }
  if (patch.enabled !== undefined) {
    fields.push('enabled = ?');
    params.push(patch.enabled ? 1 : 0);
  }
  if (patch.sort_order !== undefined) {
    fields.push('sort_order = ?');
    params.push(Number(patch.sort_order) || 0);
  }
  if (patch.options !== undefined) {
    if (!Array.isArray(patch.options)) throw new DomainError('VALIDATION_ERROR', 'options 必须是数组', 400);
    fields.push('options_json = ?');
    params.push(json(patch.options));
  }
  if (!fields.length) return existing;
  fields.push('updated_at = ?');
  params.push(new Date().toISOString(), bid, key);
  db.run(
    `UPDATE state_field_definitions SET ${fields.join(', ')}
     WHERE book_id = ? AND field_key = ?`,
    params
  );
  return db.get(
    'SELECT * FROM state_field_definitions WHERE book_id = ? AND field_key = ?',
    [bid, key]
  );
}

module.exports = {
  EVENT_AGENCIES,
  ORIGINS,
  VALUE_TYPES,
  commitEvent,
  commitEventInTransaction,
  correctEvent,
  correctEventInTransaction,
  retractEvent,
  retractEventInTransaction,
  getEvent,
  getTimeline,
  getTimelinePage,
  getCurrentStates,
  rebuildProjections,
  rebuildProjectionsInTransaction,
  rebuildProjectionsAfterStructureChange,
  listStateFields,
  createStateField,
  updateStateField,
  normalizeStateValue,
  computeExpectedStates,
  effectiveEvents,
  CHRONOLOGICAL_ORDER_SQL,
  NARRATIVE_ORDER_SQL,
};
