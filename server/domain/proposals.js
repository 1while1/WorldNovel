const crypto = require('crypto');
const db = require('../db');
const ledger = require('./storyLedger');
const relations = require('./relations');
const { DomainError } = require('./errors');
const { queryInChunks } = require('./batchQuery');
const { makeDedupeKey } = require('../migrations/001-character-hub');
// 正文修订哈希与抽取端（server/domain/chapterSummaryProposals.js）**同源同函数**：
// 两处若各写一份 SHA-256，采纳侧的比对就变成「两个实现是否恰好一致」的赌注。
const { revision } = require('../evidence/draftLexical');

const STATUSES = new Set(['pending', 'accepted', 'rejected', 'merged', 'stale']);
const SOURCES = new Set(['chapter_summary', 'advisor', 'history_backfill', 'manual']);
const IMPORTANCE = new Set(['low', 'normal', 'high', 'critical']);
const CHANGE_KINDS = new Set(['character_state', 'relation', 'world_entity_state', 'thread_transition', 'plot_event', 'belief_update', 'mental_state_update']);
// 创建者身份（评审 §3）：区分作者/Agent/抽取器/顾问。003 迁移因 ALTER 不支持 CHECK，枚举在此校验。
const CREATED_BY = new Set(['author', 'agent', 'extractor', 'advisor']);
const PROPOSAL_REF_RE = /^proposal:(\d+)$/;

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

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, key) => {
      out[key] = stable(value[key]);
      return out;
    }, {});
  }
  return value;
}

function json(value) {
  return JSON.stringify(value === undefined ? null : value);
}

function parseJson(value) {
  try { return JSON.parse(value); } catch (_) { return null; }
}

function parseKeywords(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map(item => text(item)).filter(Boolean))];
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return [...new Set(parsed.map(item => text(item)).filter(Boolean))];
    } catch (_) {
      return [...new Set(raw.split(/[,，、;\n]+/).map(item => item.trim()).filter(Boolean))];
    }
  }
  return [];
}

function normalizeWitnesses(bookId, raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new DomainError('VALIDATION_ERROR', 'witnesses 必须是数组', 400, { field: 'witnesses' });
  }
  const epistemic = require('./epistemic');
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new DomainError('VALIDATION_ERROR', 'witness 项必须是对象', 400, { field: 'witnesses' });
    }
    const charId = positiveId(item.character_id, 'character_id');
    const charRow = db.get('SELECT id FROM characters WHERE id = ? AND book_id = ?', [charId, bookId]);
    if (!charRow) {
      throw new DomainError('CHARACTER_NOT_FOUND', `见证人物 #${charId} 不存在或不属于当前书籍`, 404, {
        field: 'witnesses',
        character_id: charId,
      });
    }
    const role = text(item.witness_role) || 'direct';
    if (!epistemic.WITNESS_ROLES.has(role)) {
      throw new DomainError('VALIDATION_ERROR', `witness_role 无效：${role}`, 400, {
        field: 'witness_role',
        witness_role: role,
      });
    }
    const visibility = text(item.visibility) || 'public';
    if (!epistemic.WITNESS_VISIBILITIES.has(visibility)) {
      throw new DomainError('VALIDATION_ERROR', `visibility 无效：${visibility}`, 400, {
        field: 'visibility',
        visibility,
      });
    }
    let chapterId = null;
    if (item.chapter_id !== undefined && item.chapter_id !== null && item.chapter_id !== '') {
      chapterId = positiveId(item.chapter_id, 'chapter_id');
      if (!db.get('SELECT id FROM chapters WHERE id = ? AND book_id = ?', [chapterId, bookId])) {
        throw new DomainError('CHAPTER_NOT_FOUND', '见证记录的章节不存在或不属于当前书籍', 404, {
          field: 'witnesses',
          chapter_id: chapterId,
        });
      }
    }
    if (seen.has(charId)) continue;
    seen.add(charId);
    out.push({
      character_id: charId,
      witness_role: role,
      ...(visibility !== 'public' ? { visibility } : {}),
      ...(chapterId !== null ? { chapter_id: chapterId } : {}),
      ...(text(item.note) ? { note: text(item.note) } : {}),
    });
  }
  return out;
}

function normalizeSuggestedScene(bookId, raw, defaultChapterId = null) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainError('VALIDATION_ERROR', 'suggested_scene 必须是对象', 400, { field: 'suggested_scene' });
  }
  const rawChapterId = raw.chapter_id !== undefined && raw.chapter_id !== null && raw.chapter_id !== ''
    ? raw.chapter_id
    : defaultChapterId;
  const chapterId = positiveId(rawChapterId, 'chapter_id');
  if (!db.get('SELECT id FROM chapters WHERE id = ? AND book_id = ?', [chapterId, bookId])) {
    throw new DomainError('CROSS_BOOK_REFERENCE', '建议场景所属章节不存在或不属于当前书籍', 400, {
      field: 'suggested_scene.chapter_id',
    });
  }
  let povCharacterId = null;
  if (raw.pov_character_id !== undefined && raw.pov_character_id !== null && raw.pov_character_id !== '') {
    povCharacterId = positiveId(raw.pov_character_id, 'pov_character_id');
    if (!db.get('SELECT id FROM characters WHERE id = ? AND book_id = ?', [povCharacterId, bookId])) {
      throw new DomainError('CROSS_BOOK_REFERENCE', '建议场景的 POV 人物不属于当前书籍', 400, {
        field: 'suggested_scene.pov_character_id',
      });
    }
  }
  let locationEntityId = null;
  if (raw.location_entity_id !== undefined && raw.location_entity_id !== null && raw.location_entity_id !== '') {
    locationEntityId = positiveId(raw.location_entity_id, 'location_entity_id');
    if (!db.get('SELECT id FROM world_entities WHERE id = ? AND book_id = ?', [locationEntityId, bookId])) {
      throw new DomainError('CROSS_BOOK_REFERENCE', '建议场景的地点实体不属于当前书籍', 400, {
        field: 'suggested_scene.location_entity_id',
      });
    }
  }
  const storyTimeOrder = optionalFiniteNumber(raw.story_time_order, 'story_time_order');
  const sceneOrder = raw.scene_order !== undefined && raw.scene_order !== null && raw.scene_order !== ''
    ? Math.max(0, Math.floor(Number(raw.scene_order) || 0))
    : null;
  return {
    chapter_id: chapterId,
    title: text(raw.title),
    pov_character_id: povCharacterId,
    location_entity_id: locationEntityId,
    location_label: text(raw.location_label),
    abstract_act: text(raw.abstract_act),
    story_time_order: storyTimeOrder,
    story_time_label: text(raw.story_time_label),
    ...(sceneOrder !== null ? { scene_order: sceneOrder } : {}),
  };
}

function normalizeBeliefChanges(bookId, raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new DomainError('VALIDATION_ERROR', 'belief_changes 必须是数组', 400, { field: 'belief_changes' });
  }
  const epistemic = require('./epistemic');
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new DomainError('VALIDATION_ERROR', 'belief_changes 项必须是对象', 400, { field: 'belief_changes' });
    }
    const charId = positiveId(item.character_id, 'character_id');
    if (!db.get('SELECT id FROM characters WHERE id = ? AND book_id = ?', [charId, bookId])) {
      throw new DomainError('CHARACTER_NOT_FOUND', `认知更新人物 #${charId} 不存在或不属于当前书籍`, 404, {
        field: 'belief_changes',
        character_id: charId,
      });
    }
    const status = text(item.status);
    if (!epistemic.BELIEF_STATUSES.has(status)) {
      throw new DomainError('VALIDATION_ERROR', `belief status 必须是 ${[...epistemic.BELIEF_STATUSES].join('/')}`, 400, {
        field: 'belief_changes.status',
      });
    }
    const subjectKind = text(item.subject_kind) || 'fact';
    if (!epistemic.SUBJECT_KINDS.has(subjectKind)) {
      throw new DomainError('VALIDATION_ERROR', `subject_kind 必须是 ${[...epistemic.SUBJECT_KINDS].join('/')}`, 400, {
        field: 'belief_changes.subject_kind',
      });
    }
    const subjectRef = text(item.subject_ref);
    const factKey = text(item.fact_key) || (subjectRef ? `${subjectKind}:${subjectRef}` : '');
    if (!factKey) {
      throw new DomainError('VALIDATION_ERROR', 'belief_changes 每项至少需要 fact_key 或 subject_ref', 400, {
        field: 'belief_changes.fact_key',
      });
    }
    const confidence = item.confidence === undefined || item.confidence === null || item.confidence === ''
      ? 1.0
      : Number(item.confidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new DomainError('VALIDATION_ERROR', 'belief confidence 必须在 0 到 1 之间', 400, {
        field: 'belief_changes.confidence',
      });
    }
    const rawChapterId = item.effective_chapter_id !== undefined && item.effective_chapter_id !== null && item.effective_chapter_id !== ''
      ? item.effective_chapter_id
      : item.updated_chapter_id;
    let effectiveChapterId = null;
    if (rawChapterId !== undefined && rawChapterId !== null && rawChapterId !== '') {
      effectiveChapterId = positiveId(rawChapterId, 'effective_chapter_id');
      if (!db.get('SELECT id FROM chapters WHERE id = ? AND book_id = ?', [effectiveChapterId, bookId])) {
        throw new DomainError('CHAPTER_NOT_FOUND', '认知更新章节不存在或不属于当前书籍', 404, {
          field: 'belief_changes.effective_chapter_id',
        });
      }
    }
    const storyTimeOrder = optionalFiniteNumber(item.story_time_order, 'story_time_order');
    const secretKeywords = parseKeywords(
      item.secret_keywords !== undefined ? item.secret_keywords : item.secret_keywords_json
    );
    out.push({
      character_id: charId,
      subject_kind: subjectKind,
      subject_ref: subjectRef,
      fact_key: factKey,
      status,
      belief_claim: text(item.belief_claim),
      secret_keywords: secretKeywords,
      confidence,
      ...(effectiveChapterId !== null ? { effective_chapter_id: effectiveChapterId } : {}),
      ...(storyTimeOrder !== null ? { story_time_order: storyTimeOrder } : {}),
      ...(text(item.note) ? { note: text(item.note) } : {}),
    });
  }
  return out;
}

function normalizeCausalEndpoint(bookId, value, field, allowSelf = false) {
  if (value === undefined || value === null || value === '') {
    return allowSelf ? 'self' : null;
  }
  const str = text(value);
  if (str === 'self') {
    if (!allowSelf) {
      throw new DomainError('VALIDATION_ERROR', `${field} 不能为空`, 400, { field });
    }
    return 'self';
  }
  const propMatch = PROPOSAL_REF_RE.exec(str);
  if (propMatch) {
    const refProposalId = Number(propMatch[1]);
    if (!Number.isInteger(refProposalId) || refProposalId <= 0) {
      throw new DomainError('VALIDATION_ERROR', `${field} 的提案引用无效`, 400, { field });
    }
    const refRow = db.get('SELECT id FROM event_proposals WHERE id = ? AND book_id = ?', [refProposalId, bookId]);
    if (!refRow) {
      throw new DomainError('PROPOSAL_NOT_FOUND', `${field} 引用的提案 #${refProposalId} 不存在或不属于当前书籍`, 404, {
        field,
        proposal_id: refProposalId,
      });
    }
    return `proposal:${refProposalId}`;
  }
  const eventId = positiveId(value, field);
  if (!db.get('SELECT id FROM story_events WHERE id = ? AND book_id = ?', [eventId, bookId])) {
    throw new DomainError('EVENT_NOT_FOUND', `${field} 对应的故事事件不存在或不属于当前书籍`, 404, {
      field,
      event_id: eventId,
    });
  }
  return eventId;
}

function normalizeCausalEdges(bookId, raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new DomainError('VALIDATION_ERROR', 'causal_edges 必须是数组', 400, { field: 'causal_edges' });
  }
  const causalGraph = require('./causalGraph');
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new DomainError('VALIDATION_ERROR', 'causal_edges 项必须是对象', 400, { field: 'causal_edges' });
    }
    const edgeType = text(item.edge_type);
    if (!causalGraph.EDGE_TYPES.has(edgeType)) {
      throw new DomainError('VALIDATION_ERROR', 'edge_type 无效（仅支持 caused_by, enables, prevents, resolves）', 400, {
        field: 'causal_edges.edge_type',
      });
    }
    const hasSource = item.source_event_id !== undefined && item.source_event_id !== null && item.source_event_id !== '';
    const hasTarget = item.target_event_id !== undefined && item.target_event_id !== null && item.target_event_id !== '';
    if (!hasSource && !hasTarget) {
      throw new DomainError('VALIDATION_ERROR', 'causal_edges 至少需要 source_event_id 或 target_event_id', 400, {
        field: 'causal_edges',
      });
    }
    const sourceEventId = normalizeCausalEndpoint(bookId, item.source_event_id, 'source_event_id', true);
    const targetEventId = normalizeCausalEndpoint(bookId, item.target_event_id, 'target_event_id', true);
    if (sourceEventId === targetEventId) {
      throw new DomainError('VALIDATION_ERROR', '因果边的源事件与目标事件不能相同', 400, {
        field: 'causal_edges',
      });
    }
    out.push({
      source_event_id: sourceEventId,
      target_event_id: targetEventId,
      edge_type: edgeType,
      ...(text(item.note) ? { note: text(item.note) } : {}),
      ...(item.trigger_rule_id != null ? { trigger_rule_id: Number(item.trigger_rule_id) } : {}),
      ...(item.consequence_kind ? { consequence_kind: text(item.consequence_kind) } : {}),
      ...(item.actor_character_id != null ? { actor_character_id: Number(item.actor_character_id) } : {}),
      ...(item.choice_ref ? { choice_ref: text(item.choice_ref) } : {}),
      ...(item.support_group ? { support_group: text(item.support_group) } : {}),
      ...(item.precondition_key ? { precondition_key: text(item.precondition_key) } : {}),
    });
  }
  return out;
}

function normalizeChange(bookId, raw) {
  if (!raw || typeof raw !== 'object') {
    throw new DomainError('VALIDATION_ERROR', '提案变化必须是对象', 400, { field: 'changes' });
  }
  const kind = text(raw.change_kind);
  if (!CHANGE_KINDS.has(kind)) {
    throw new DomainError('VALIDATION_ERROR', 'change_kind 无效', 400, { field: 'change_kind' });
  }
  const subjectRef = text(raw.subject_ref);
  const fieldKey = text(raw.field_key);
  if (kind === 'belief_update') {
    return require('./epistemic').normalizeBeliefChange(bookId, {
      ...raw,
      subject_ref: subjectRef,
      field_key: fieldKey,
    }, { checkOld: false });
  }
  if (kind === 'mental_state_update') {
    return require('./mentalState').normalizeMentalStateChange(bookId, {
      ...raw,
      subject_ref: subjectRef,
      field_key: fieldKey,
    }, { checkOld: false });
  }
  if (kind === 'relation') {
    if (!fieldKey) {
      throw new DomainError('VALIDATION_ERROR', '提案变化的对象或字段无效', 400);
    }
    return relations.normalizeRelationChange(bookId, {
      ...raw,
      subject_ref: subjectRef,
      field_key: fieldKey,
    }, { checkOld: false });
  }
  if (kind === 'world_entity_state') {
    return require('./worldEntities').normalizeEntityStateChange(bookId, {
      ...raw,
      subject_ref: subjectRef,
      field_key: fieldKey,
    }, { checkOld: false });
  }
  if (kind === 'thread_transition') {
    return require('./threads').normalizeThreadTransitionChange(bookId, {
      ...raw,
      subject_ref: subjectRef,
      field_key: fieldKey,
    }, { checkOld: false });
  }
  if (kind === 'plot_event') {
    return {
      change_kind: 'plot_event',
      subject_ref: subjectRef || String(bookId),
      field_key: fieldKey || 'plot',
      old_value: Object.hasOwn(raw, 'old_value') ? raw.old_value : null,
      new_value: Object.hasOwn(raw, 'new_value') ? raw.new_value : null,
      metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
    };
  }
  if (!subjectRef || !fieldKey || fieldKey === 'relation') {
    throw new DomainError('VALIDATION_ERROR', '提案变化的对象或字段无效', 400);
  }
  // subject_ref 必须是本书人物表里的数字 id（2026-09-10 十章实测）。
  if (!/^\d+$/.test(subjectRef) || !db.get('SELECT id FROM characters WHERE id = ? AND book_id = ?', [Number(subjectRef), bookId])) {
    const hint = /^\d+$/.test(subjectRef)
      ? `subject_ref ${subjectRef} 不是本书的人物 id`
      : `subject_ref 必须是人物数字 id，收到的是「${subjectRef}」`;
    throw new DomainError('VALIDATION_ERROR',
      `${hint}。请先用 list_characters / find_characters 查到人物 id 再提交提案。`,
      400, { field: 'subject_ref', received: subjectRef });
  }
  const definition = db.get('SELECT field_key, label, value_type, options_json FROM state_field_definitions WHERE book_id = ? AND field_key = ?', [bookId, fieldKey]);
  const strictEnum = require('./worldRules').isRuleBlocking(bookId, 'enum_membership');
  const normalizeOld = value => (definition ? ledger.normalizeStateValue(definition, value, { strictEnum: false }) : value);
  const normalizeNew = value => (definition ? ledger.normalizeStateValue(definition, value, { strictEnum }) : value);
  return {
    change_kind: kind,
    subject_ref: subjectRef,
    field_key: fieldKey,
    old_value: Object.hasOwn(raw, 'old_value') ? normalizeOld(raw.old_value) : null,
    new_value: Object.hasOwn(raw, 'new_value') ? normalizeNew(raw.new_value) : null,
    metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
  };
}

function validateChapter(bookId, chapterId) {
  if (chapterId === undefined || chapterId === null || chapterId === '') return null;
  const id = positiveId(chapterId, 'chapter_id');
  if (!db.get('SELECT id FROM chapters WHERE id = ? AND book_id = ?', [id, bookId])) {
    throw new DomainError('CROSS_BOOK_REFERENCE', '提案章节不属于当前书籍', 400);
  }
  return id;
}

function validateScene(bookId, sceneId) {
  if (sceneId === undefined || sceneId === null || sceneId === '') return null;
  const id = positiveId(sceneId, 'scene_id');
  const row = db.get('SELECT id, chapter_id FROM scenes WHERE id = ? AND book_id = ?', [id, bookId]);
  if (!row) {
    throw new DomainError('SCENE_NOT_FOUND', '提案场景不属于当前书籍', 404, { field: 'scene_id' });
  }
  return row;
}

function optionalFiniteNumber(value, field) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是有限数字`, 400, { field });
  }
  return n;
}

// 修正提案：supersedes_event_id 必须指向本书一个真实事件；采纳时据此走修正事务而非普通提交。
function validateSupersedes(bookId, eventId) {
  if (eventId === undefined || eventId === null || eventId === '') return null;
  const id = positiveId(eventId, 'supersedes_event_id');
  if (!db.get('SELECT id FROM story_events WHERE id = ? AND book_id = ?', [id, bookId])) {
    throw new DomainError('EVENT_NOT_FOUND', '被修正的事件不存在或不属于当前书籍', 404, { field: 'supersedes_event_id' });
  }
  return id;
}

function normalizeProposal(bookId, input = {}) {
  const bid = ensureBook(bookId);
  const title = text(input.title);
  if (!title) throw new DomainError('VALIDATION_ERROR', '提案标题不能为空', 400, { field: 'title' });
  const sourceType = text(input.source_type) || 'manual';
  if (!SOURCES.has(sourceType)) {
    throw new DomainError('VALIDATION_ERROR', 'source_type 无效', 400);
  }
  const importance = text(input.importance) || 'normal';
  if (!IMPORTANCE.has(importance)) {
    throw new DomainError('VALIDATION_ERROR', 'importance 无效', 400);
  }
  const sceneRow = validateScene(bid, input.scene_id);
  const sceneId = sceneRow ? sceneRow.id : null;
  if (sceneId !== null && input.suggested_scene !== undefined && input.suggested_scene !== null) {
    throw new DomainError('VALIDATION_ERROR', 'scene_id 与 suggested_scene 不能同时提供', 400, {
      field: 'suggested_scene',
    });
  }
  const initialChapterId = validateChapter(
    bid,
    input.chapter_id !== undefined && input.chapter_id !== null && input.chapter_id !== ''
      ? input.chapter_id
      : (sceneRow ? sceneRow.chapter_id : null)
  );
  if (sceneRow && initialChapterId !== null && Number(sceneRow.chapter_id) !== Number(initialChapterId)) {
    throw new DomainError('VALIDATION_ERROR', '提案场景不属于指定的章节', 400, { field: 'scene_id' });
  }
  const suggestedScene = normalizeSuggestedScene(bid, input.suggested_scene, initialChapterId);
  const chapterId = initialChapterId !== null
    ? initialChapterId
    : (suggestedScene ? suggestedScene.chapter_id : null);
  if (suggestedScene && chapterId !== null && Number(suggestedScene.chapter_id) !== Number(chapterId)) {
    throw new DomainError('VALIDATION_ERROR', '建议场景所属章节与提案章节不一致', 400, {
      field: 'suggested_scene.chapter_id',
    });
  }
  const storyTimeOrder = optionalFiniteNumber(input.story_time_order, 'story_time_order');
  const storyTimeLabel = text(input.story_time_label);
  const sourceBranchId = input.source_branch_id === undefined || input.source_branch_id === null || input.source_branch_id === ''
    ? null
    : positiveId(input.source_branch_id, 'source_branch_id');
  const sourceBranchEventId = input.source_branch_event_id === undefined || input.source_branch_event_id === null || input.source_branch_event_id === ''
    ? null
    : positiveId(input.source_branch_event_id, 'source_branch_event_id');
  const witnesses = normalizeWitnesses(bid, input.witnesses);
  const beliefChanges = normalizeBeliefChanges(bid, input.belief_changes);
  const causalEdges = normalizeCausalEdges(bid, input.causal_edges);
  const rawChanges = input.changes === undefined ? [] : input.changes;
  const allowsEmptyChanges = text(input.event_kind) === 'plot_event'
    || text(input.change_kind) === 'plot_event'
    || sceneId !== null
    || suggestedScene !== null
    || witnesses.length > 0
    || beliefChanges.length > 0
    || causalEdges.length > 0;
  if (!Array.isArray(rawChanges) || (!rawChanges.length && !allowsEmptyChanges)) {
    throw new DomainError('VALIDATION_ERROR', '事件提案至少需要一项变化', 400, { field: 'changes' });
  }
  const changes = rawChanges.map(change => normalizeChange(bid, change));
  const supersedesEventId = validateSupersedes(bid, input.supersedes_event_id);
  const createdBy = text(input.created_by) || 'author';
  if (!CREATED_BY.has(createdBy)) {
    throw new DomainError('VALIDATION_ERROR', 'created_by 无效', 400, { field: 'created_by' });
  }
  const confidence = input.confidence === undefined || input.confidence === null
    ? null
    : Number(input.confidence);
  if (confidence !== null && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
    throw new DomainError('VALIDATION_ERROR', 'confidence 必须在 0 到 1 之间', 400);
  }
  const sourceRevisionHash = text(input.source_revision_hash);
  const evidenceAnchor = text(input.evidence_anchor || input.source_anchor);
  const hasStructuredPayload = changes.length > 0
    || witnesses.length > 0
    || suggestedScene !== null
    || beliefChanges.length > 0
    || causalEdges.length > 0;
  const isAutomatedExtraction = chapterId !== null && sourceType !== 'manual' && !supersedesEventId;
  // 语义去重键：自动抽取且含结构化本体变化时排除易变的 title 与 source_type，确保 chapter_summary 与 history_backfill
  // 对同一语义事实命中同键；手工/修正提案或纯 plot_event 纳入 sourceType/title/summary 以免误合并。
  const dedupeKey = text(input.dedupe_key) || makeDedupeKey([
    String(chapterId || ''),
    sourceRevisionHash,
    String(supersedesEventId || ''),
    JSON.stringify(stable(changes)),
    JSON.stringify(stable(witnesses)),
    JSON.stringify(stable(suggestedScene)),
    JSON.stringify(stable(beliefChanges)),
    JSON.stringify(stable(causalEdges)),
    ...((isAutomatedExtraction && hasStructuredPayload) ? [] : [sourceType, title, text(input.summary)]),
  ]);
  const eventAgency = text(input.event_agency) || 'intentional_action';
  if (!ledger.EVENT_AGENCIES.has(eventAgency)) {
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
  return {
    book_id: bid,
    title,
    summary: text(input.summary),
    chapter_id: chapterId,
    scene_id: sceneId,
    story_time_order: storyTimeOrder,
    story_time_label: storyTimeLabel,
    source_branch_id: sourceBranchId,
    source_branch_event_id: sourceBranchEventId,
    paragraph_index: input.paragraph_index === undefined || input.paragraph_index === null
      ? null
      : Math.max(0, Number(input.paragraph_index) || 0),
    narrative_sequence: Math.max(0, Number(input.narrative_sequence) || 0),
    importance,
    source_type: sourceType,
    event_agency: eventAgency,
    preconditions_json: rawPreconditions === null || rawPreconditions === undefined ? null : json(rawPreconditions),
    actor_intentions_json: rawActorIntentions === null || rawActorIntentions === undefined ? null : json(rawActorIntentions),
    source_revision_hash: sourceRevisionHash,
    source_quote: text(input.source_quote),
    evidence_anchor: evidenceAnchor,
    confidence,
    extraction_model: text(input.extraction_model),
    dedupe_key: dedupeKey,
    supersedes_event_id: supersedesEventId,
    created_by: createdBy,
    created_via: text(input.created_via),
    created_session_id: text(input.created_session_id),
    created_model: text(input.created_model),
    job_id: text(input.job_id),
    witnesses,
    suggested_scene: suggestedScene,
    belief_changes: beliefChanges,
    causal_edges: causalEdges,
    changes,
  };
}

function changesFor(proposalId) {
  return db.all(
    'SELECT * FROM event_proposal_changes WHERE proposal_id = ? ORDER BY sort_order, id',
    [proposalId]
  ).map(row => ({
    ...row,
    old_value: parseJson(row.old_value_json),
    new_value: parseJson(row.new_value_json),
    metadata: parseJson(row.metadata_json) || {},
  }));
}

function hydrateProposalRow(row, changes) {
  const witnesses = parseJson(row.witnesses_json);
  const suggestedScene = row.suggested_scene_json ? parseJson(row.suggested_scene_json) : null;
  const beliefChanges = parseJson(row.belief_changes_json);
  const causalEdges = parseJson(row.causal_edges_json);
  return {
    ...row,
    evidence_anchor: row.evidence_anchor || '',
    witnesses: Array.isArray(witnesses) ? witnesses : [],
    suggested_scene: suggestedScene && typeof suggestedScene === 'object' ? suggestedScene : null,
    belief_changes: Array.isArray(beliefChanges) ? beliefChanges : [],
    causal_edges: Array.isArray(causalEdges) ? causalEdges : [],
    preconditions: row.preconditions_json ? parseJson(row.preconditions_json) : null,
    actor_intentions: row.actor_intentions_json ? parseJson(row.actor_intentions_json) : null,
    changes,
  };
}

function getProposal(bookId, proposalId) {
  const bid = ensureBook(bookId);
  const id = positiveId(proposalId, 'proposal_id');
  const proposal = db.get(
    `SELECT p.*, c.title AS chapter_title
     FROM event_proposals p LEFT JOIN chapters c ON c.id = p.chapter_id
     WHERE p.id = ? AND p.book_id = ?`,
    [id, bid]
  );
  if (!proposal) throw new DomainError('PROPOSAL_NOT_FOUND', '事件提案不存在', 404);
  return hydrateProposalRow(proposal, changesFor(id));
}

// 提案修订历史（评审 §6）：按 revision 升序返回快照，用于回溯编辑前的 changes。
function listProposalRevisions(bookId, proposalId) {
  const bid = ensureBook(bookId);
  const id = positiveId(proposalId, 'proposal_id');
  return db.all(
    `SELECT proposal_id, revision, title, summary, content_hash, edited_by, edit_note, created_at, changes_json
     FROM proposal_revisions WHERE proposal_id = ? AND book_id = ? ORDER BY revision`,
    [id, bid]
  ).map(row => ({ ...row, changes: parseJson(row.changes_json) || [], changes_json: undefined }));
}

function insertChanges(bookId, proposalId, changes) {
  changes.forEach((change, index) => {
    db.run(
      `INSERT INTO event_proposal_changes
       (proposal_id, book_id, change_kind, subject_ref, field_key,
        old_value_json, new_value_json, metadata_json, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        proposalId,
        bookId,
        change.change_kind,
        change.subject_ref,
        change.field_key,
        json(change.old_value),
        json(change.new_value),
        json(change.metadata),
        index,
      ]
    );
  });
}

// 内容哈希（评审 §3）：对提案实质内容做稳定哈希，用于确认期间检测提案是否被编辑。
// 不含 revision/status/时间戳等易变字段，只覆盖作者真正核对的正文与变化。
function computeContentHash(proposal) {
  return crypto.createHash('sha256').update(JSON.stringify(stable({
    title: proposal.title,
    summary: proposal.summary,
    chapter_id: proposal.chapter_id || null,
    scene_id: proposal.scene_id || null,
    story_time_order: proposal.story_time_order == null ? null : proposal.story_time_order,
    story_time_label: proposal.story_time_label || '',
    paragraph_index: proposal.paragraph_index == null ? null : proposal.paragraph_index,
    narrative_sequence: proposal.narrative_sequence == null ? null : proposal.narrative_sequence,
    importance: proposal.importance,
    supersedes_event_id: proposal.supersedes_event_id || null,
    source_quote: proposal.source_quote || '',
    evidence_anchor: proposal.evidence_anchor || '',
    witnesses: Array.isArray(proposal.witnesses) ? proposal.witnesses : [],
    suggested_scene: proposal.suggested_scene || null,
    belief_changes: Array.isArray(proposal.belief_changes) ? proposal.belief_changes : [],
    causal_edges: Array.isArray(proposal.causal_edges) ? proposal.causal_edges : [],
    changes: (proposal.changes || []).map(change => ({
      change_kind: change.change_kind,
      subject_ref: change.subject_ref,
      field_key: change.field_key,
      old_value: change.old_value === undefined ? null : change.old_value,
      new_value: change.new_value === undefined ? null : change.new_value,
      metadata: change.metadata || {},
    })),
  }))).digest('hex');
}

// 提案编辑留痕（评审 §6）：每个 revision 保存一份快照，updateProposal 删除原 changes 后仍可回溯历史。
function snapshotRevision(proposal, editedBy, editNote) {
  db.run(
    `INSERT OR REPLACE INTO proposal_revisions
     (proposal_id, book_id, revision, title, summary, changes_json, content_hash, edited_by, edit_note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      proposal.id, proposal.book_id, Number(proposal.revision || 1),
      proposal.title || '', proposal.summary || '', json(proposal.changes || []),
      proposal.content_hash || '', text(editedBy), text(editNote), new Date().toISOString(),
    ]
  );
}

// 乐观锁（评审 §3）：确认/编辑期间提案可能被他人改动，expected_revision 不符则拒绝，
// 避免“用户确认的是旧内容、实际采纳/覆盖的是新内容”。
function ensureRevisionMatch(proposal, expectedRevision) {
  if (expectedRevision === undefined || expectedRevision === null || expectedRevision === '') return;
  if (Number(expectedRevision) !== Number(proposal.revision)) {
    throw new DomainError('PROPOSAL_VERSION_CONFLICT', '提案已被修改，请基于最新版本重试', 409, {
      proposal_id: proposal.id,
      expected_revision: Number(expectedRevision),
      actual_revision: Number(proposal.revision),
    });
  }
}

// 采纳时的来源验票（A-1 / G5 审计 P1-1 兜底）：带章节来源的提案，采纳前重算**当前正文**
// 哈希与落库时的 source_revision_hash 比对；不一致说明提案依据的正文已经变化——放行等于
// 把改稿前的旧事实按「当前事实」写进正典，因此一律 409（SOURCE_CHANGED 家族）、不写
// story_event、不改正典。此层覆盖修复前已存在的旧待审提案与任何未来旁路，allow_stale 不能绕过。
// 手工/Agent 提案没有来源哈希可核（source_revision_hash 为空）时不改变既有语义。
function assertSourceCurrent(proposal) {
  if (!proposal.chapter_id) return;
  const expected = text(proposal.source_revision_hash);
  if (!expected) return;
  const row = db.get(
    'SELECT content FROM chapters WHERE id = ? AND book_id = ?',
    [Number(proposal.chapter_id), Number(proposal.book_id)]
  );
  const currentHash = row ? revision(row.content) : null;
  if (!row || currentHash !== expected) {
    throw new DomainError(
      'SOURCE_CHANGED',
      row
        ? '提案依据的正文已在生成后发生变化，请按当前正文重新抽取后再采纳'
        : '提案依据的章节已不存在，来源无法核验；请驳回该提案',
      409,
      { chapter_id: proposal.chapter_id, expected_hash: expected, current_hash: currentHash }
    );
  }
}

function createProposal(bookId, input = {}) {
  return db.transaction(() => createProposalInTransaction(bookId, input));
}

function semanticChangeSignature(changes) {
  return JSON.stringify(stable((changes || []).map(change => ({
    change_kind: change.change_kind,
    subject_ref: String(change.subject_ref),
    field_key: String(change.field_key),
    new_value: change.new_value === undefined ? null : change.new_value,
  })).sort((a, b) => (
    a.change_kind.localeCompare(b.change_kind)
    || a.subject_ref.localeCompare(b.subject_ref)
    || a.field_key.localeCompare(b.field_key)
  ))));
}

function findSemanticDuplicateProposal(proposal) {
  if (!proposal.chapter_id || !proposal.source_revision_hash) return null;
  if (proposal.source_type === 'manual' || proposal.supersedes_event_id) return null;
  if (!proposal.changes || !proposal.changes.length) return null;
  const targetSig = semanticChangeSignature(proposal.changes);
  const candidates = db.all(
    `SELECT id FROM event_proposals
     WHERE book_id = ? AND chapter_id = ? AND source_revision_hash = ?
       AND status IN ('pending', 'accepted')
     ORDER BY id`,
    [proposal.book_id, proposal.chapter_id, proposal.source_revision_hash]
  );
  for (const row of candidates) {
    const existing = getProposal(proposal.book_id, row.id);
    if (semanticChangeSignature(existing.changes) === targetSig) {
      return existing;
    }
  }
  return null;
}

// 暂存期前置校验（Zero-Auto-Canon：不阻断落库、不改正典，仅返回可操作告警，例如未配对的唯一物品转移）
function evaluatePreCommitWarnings(bookId, proposal) {
  if (!proposal || !Array.isArray(proposal.changes) || !proposal.changes.length) return [];
  const warnings = [];
  try {
    const { checkProposalInvariants } = require('./consistencyInvariants');
    const tier1 = checkProposalInvariants(bookId, proposal);
    for (const finding of (tier1.findings || [])) {
      warnings.push({
        rule: finding.rule,
        severity: finding.severity || 'high',
        blocking_at_accept: Boolean(finding.blocking),
        message: finding.message,
        source_anchor: finding.source_anchor || '',
        ledger_ref: finding.ledger_ref || null,
      });
    }
  } catch (_) {
    // 预检异常不影响暂存主流程
  }
  return warnings;
}

// 单条创建内核（**不自行开事务**）：供 createProposal（自开事务）与抽取端
// 「核验与整批写入同一同步事务」共用——db 不支持嵌套事务，抽取端必须在自己的事务里
// 逐条创建（A-1：来源核验与写入之间不得有 await，否则守卫形同虚设）。
function createProposalInTransaction(bookId, input = {}) {
  const proposal = normalizeProposal(bookId, input);
  const existing = db.get(
    'SELECT id FROM event_proposals WHERE book_id = ? AND dedupe_key = ?',
    [proposal.book_id, proposal.dedupe_key]
  );
  if (existing) {
    const found = getProposal(proposal.book_id, existing.id);
    found.pre_commit_warnings = evaluatePreCommitWarnings(proposal.book_id, found);
    return found;
  }
  const semanticDup = findSemanticDuplicateProposal(proposal);
  if (semanticDup) {
    semanticDup.pre_commit_warnings = evaluatePreCommitWarnings(proposal.book_id, semanticDup);
    return semanticDup;
  }

  const createdAt = new Date().toISOString();
  const result = db.run(
    `INSERT INTO event_proposals
     (book_id, title, summary, chapter_id, scene_id, story_time_order, story_time_label,
      source_branch_id, source_branch_event_id, paragraph_index, narrative_sequence,
      importance, source_type, source_revision_hash, source_quote, evidence_anchor, confidence,
      extraction_model, status, dedupe_key, supersedes_event_id,
      created_by, created_via, created_session_id, created_model, job_id,
      witnesses_json, suggested_scene_json, belief_changes_json, causal_edges_json,
      event_agency, preconditions_json, actor_intentions_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      proposal.book_id,
      proposal.title,
      proposal.summary,
      proposal.chapter_id,
      proposal.scene_id,
      proposal.story_time_order,
      proposal.story_time_label,
      proposal.source_branch_id,
      proposal.source_branch_event_id,
      proposal.paragraph_index,
      proposal.narrative_sequence,
      proposal.importance,
      proposal.source_type,
      proposal.source_revision_hash,
      proposal.source_quote,
      proposal.evidence_anchor,
      proposal.confidence,
      proposal.extraction_model,
      proposal.dedupe_key,
      proposal.supersedes_event_id,
      proposal.created_by,
      proposal.created_via,
      proposal.created_session_id,
      proposal.created_model,
      proposal.job_id,
      JSON.stringify(proposal.witnesses || []),
      proposal.suggested_scene ? JSON.stringify(proposal.suggested_scene) : null,
      JSON.stringify(proposal.belief_changes || []),
      JSON.stringify(proposal.causal_edges || []),
      proposal.event_agency || 'intentional_action',
      proposal.preconditions_json ?? null,
      proposal.actor_intentions_json ?? null,
      createdAt,
    ]
  );
  insertChanges(proposal.book_id, result.lastInsertRowid, proposal.changes);
  const created = getProposal(proposal.book_id, result.lastInsertRowid);
  // revision 默认 1；计算内容哈希并留痕首版快照
  const contentHash = computeContentHash(created);
  db.run('UPDATE event_proposals SET content_hash = ? WHERE id = ? AND book_id = ?',
    [contentHash, created.id, created.book_id]);
  created.content_hash = contentHash;
  snapshotRevision(created, created.created_by || 'author', '');
  created.pre_commit_warnings = evaluatePreCommitWarnings(proposal.book_id, created);
  return created;
}

function proposalClauses(bid, filters) {
  const clauses = ['p.book_id = ?'];
  const params = [bid];
  if (filters.status) {
    const statuses = String(filters.status).split(',').map(text).filter(value => STATUSES.has(value));
    if (statuses.length) {
      clauses.push(`p.status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
  }
  if (filters.chapter_id) {
    clauses.push('p.chapter_id = ?');
    params.push(positiveId(filters.chapter_id, 'chapter_id'));
  }
  if (filters.source_type) {
    clauses.push('p.source_type = ?');
    params.push(text(filters.source_type));
  }
  if (filters.change_kind) {
    const kinds = String(filters.change_kind).split(',').map(text).filter(value => CHANGE_KINDS.has(value));
    if (kinds.length) {
      clauses.push(
        `EXISTS (SELECT 1 FROM event_proposal_changes epc WHERE epc.proposal_id = p.id AND epc.change_kind IN (${kinds.map(() => '?').join(',')}))`
      );
      params.push(...kinds);
    }
  }
  return { clauses, params };
}

function attachChangesToProposals(rows) {
  if (!rows.length) return [];
  const proposalIds = rows.map(row => row.id);
  const changeRows = queryInChunks(proposalIds, (chunk, placeholders) => db.all(
    `SELECT * FROM event_proposal_changes
     WHERE proposal_id IN (${placeholders})
     ORDER BY proposal_id, sort_order, id`,
    chunk
  ));
  const changesByProposalId = new Map();
  for (const row of changeRows) {
    let list = changesByProposalId.get(row.proposal_id);
    if (!list) {
      list = [];
      changesByProposalId.set(row.proposal_id, list);
    }
    list.push({
      ...row,
      old_value: parseJson(row.old_value_json),
      new_value: parseJson(row.new_value_json),
      metadata: parseJson(row.metadata_json) || {},
    });
  }
  return rows.map(row => hydrateProposalRow(row, changesByProposalId.get(row.id) || []));
}

function queryProposalRows(clauses, params, limit, offset) {
  const rows = db.all(
    `SELECT p.*, c.title AS chapter_title
     FROM event_proposals p LEFT JOIN chapters c ON c.id = p.chapter_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY CASE p.status WHEN 'stale' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
       p.chapter_id, p.id
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return attachChangesToProposals(rows);
}

function listProposals(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const { clauses, params } = proposalClauses(bid, filters);
  const limit = Math.max(1, Math.min(200, Number(filters.limit) || 50));
  const offset = Math.max(0, Math.floor(Number(filters.offset) || 0));
  return queryProposalRows(clauses, params, limit, offset);
}

// 分页提案列表（方向报告 2.2）：统一 { items, total, next_cursor, truncated }，
// 与 getTimelinePage 同构——集合工具截断必须显式告知剩余量。
function listProposalPage(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const { clauses, params } = proposalClauses(bid, filters);
  const limit = Math.max(1, Math.min(200, Number(filters.limit) || 50));
  const offset = Math.max(0, Math.floor(Number(filters.offset) || 0));
  const total = db.get(
    `SELECT COUNT(*) AS n FROM event_proposals p WHERE ${clauses.join(' AND ')}`,
    params
  ).n;
  const items = queryProposalRows(clauses, params, limit, offset);
  const consumed = offset + items.length;
  return {
    items,
    total,
    truncated: consumed < total,
    next_cursor: consumed < total ? consumed : null,
  };
}

function ensureEditable(proposal) {
  if (!['pending', 'stale'].includes(proposal.status)) {
    throw new DomainError('PROPOSAL_NOT_EDITABLE', '只有待确认或失效提案可以编辑', 409);
  }
}

function updateProposal(bookId, proposalId, patch = {}, options = {}) {
  const proposal = getProposal(bookId, proposalId);
  ensureEditable(proposal);
  ensureRevisionMatch(proposal, options.expected_revision !== undefined ? options.expected_revision : patch.expected_revision);
  const fields = [];
  const params = [];
  for (const field of ['title', 'summary', 'source_quote', 'review_note']) {
    if (patch[field] === undefined) continue;
    const value = text(patch[field]);
    if (field === 'title' && !value) throw new DomainError('VALIDATION_ERROR', '提案标题不能为空', 400);
    fields.push(`${field} = ?`);
    params.push(value);
  }
  for (const field of ['paragraph_index', 'narrative_sequence']) {
    if (patch[field] === undefined) continue;
    fields.push(`${field} = ?`);
    params.push(Math.max(0, Number(patch[field]) || 0));
  }
  if (patch.importance !== undefined) {
    const value = text(patch.importance);
    if (!IMPORTANCE.has(value)) throw new DomainError('VALIDATION_ERROR', 'importance 无效', 400);
    fields.push('importance = ?');
    params.push(value);
  }
  if (patch.evidence_anchor !== undefined || patch.source_anchor !== undefined) {
    fields.push('evidence_anchor = ?');
    params.push(text(patch.evidence_anchor !== undefined ? patch.evidence_anchor : patch.source_anchor));
  }
  let nextChapterId = proposal.chapter_id;
  if (patch.chapter_id !== undefined) {
    nextChapterId = validateChapter(proposal.book_id, patch.chapter_id);
    fields.push('chapter_id = ?');
    params.push(nextChapterId);
  }
  let nextSceneId = proposal.scene_id;
  let nextSceneRow = null;
  if (patch.scene_id !== undefined) {
    nextSceneRow = validateScene(proposal.book_id, patch.scene_id);
    nextSceneId = nextSceneRow ? nextSceneRow.id : null;
    fields.push('scene_id = ?');
    params.push(nextSceneId);
  } else if (nextSceneId !== null) {
    nextSceneRow = db.get('SELECT id, chapter_id FROM scenes WHERE id = ? AND book_id = ?', [nextSceneId, proposal.book_id]);
  }
  let nextSuggestedScene = proposal.suggested_scene;
  if (patch.suggested_scene !== undefined) {
    nextSuggestedScene = normalizeSuggestedScene(proposal.book_id, patch.suggested_scene, nextChapterId);
    fields.push('suggested_scene_json = ?');
    params.push(nextSuggestedScene ? JSON.stringify(nextSuggestedScene) : null);
  }
  if (nextSceneId !== null && nextSuggestedScene !== null) {
    throw new DomainError('VALIDATION_ERROR', 'scene_id 与 suggested_scene 不能同时提供', 400, {
      field: 'suggested_scene',
    });
  }
  if (nextSceneRow && nextChapterId !== null && Number(nextSceneRow.chapter_id) !== Number(nextChapterId)) {
    throw new DomainError('VALIDATION_ERROR', '提案场景不属于指定的章节', 400, { field: 'scene_id' });
  }
  if (nextSceneRow && nextChapterId === null && patch.chapter_id === undefined) {
    nextChapterId = nextSceneRow.chapter_id;
    fields.push('chapter_id = ?');
    params.push(nextChapterId);
  }
  if (nextSuggestedScene && nextChapterId !== null && Number(nextSuggestedScene.chapter_id) !== Number(nextChapterId)) {
    throw new DomainError('VALIDATION_ERROR', '建议场景所属章节与提案章节不一致', 400, {
      field: 'suggested_scene.chapter_id',
    });
  }
  if (nextSuggestedScene && nextChapterId === null && patch.chapter_id === undefined) {
    nextChapterId = nextSuggestedScene.chapter_id;
    fields.push('chapter_id = ?');
    params.push(nextChapterId);
  }
  if (patch.story_time_order !== undefined) {
    fields.push('story_time_order = ?');
    params.push(optionalFiniteNumber(patch.story_time_order, 'story_time_order'));
  }
  if (patch.story_time_label !== undefined) {
    fields.push('story_time_label = ?');
    params.push(text(patch.story_time_label));
  }
  const nextWitnesses = patch.witnesses !== undefined
    ? normalizeWitnesses(proposal.book_id, patch.witnesses)
    : proposal.witnesses;
  if (patch.witnesses !== undefined) {
    fields.push('witnesses_json = ?');
    params.push(JSON.stringify(nextWitnesses));
  }
  let nextBeliefChanges = proposal.belief_changes;
  if (patch.belief_changes !== undefined) {
    nextBeliefChanges = normalizeBeliefChanges(proposal.book_id, patch.belief_changes);
    fields.push('belief_changes_json = ?');
    params.push(JSON.stringify(nextBeliefChanges));
  }
  let nextCausalEdges = proposal.causal_edges;
  if (patch.causal_edges !== undefined) {
    nextCausalEdges = normalizeCausalEdges(proposal.book_id, patch.causal_edges);
    fields.push('causal_edges_json = ?');
    params.push(JSON.stringify(nextCausalEdges));
  }
  const changes = patch.changes === undefined ? null : patch.changes.map(change => normalizeChange(proposal.book_id, change));
  const allowsEmptyChanges = nextSceneId !== null
    || nextSuggestedScene !== null
    || (Array.isArray(nextWitnesses) && nextWitnesses.length > 0)
    || nextBeliefChanges.length > 0
    || nextCausalEdges.length > 0;
  if (changes && !changes.length && !allowsEmptyChanges) {
    throw new DomainError('VALIDATION_ERROR', '提案至少需要一项变化', 400);
  }

  return db.transaction(() => {
    if (fields.length) {
      params.push(proposal.id, proposal.book_id);
      db.run(
        `UPDATE event_proposals SET ${fields.join(', ')} WHERE id = ? AND book_id = ?`,
        params
      );
    }
    if (changes) {
      db.run('DELETE FROM event_proposal_changes WHERE proposal_id = ?', [proposal.id]);
      insertChanges(proposal.book_id, proposal.id, changes);
    }
    const merged = getProposal(proposal.book_id, proposal.id);
    const newHash = computeContentHash(merged);
    // 内容未变则不递增 revision，避免无谓地让待确认凭证失效
    if (newHash === proposal.content_hash) return merged;
    const nextRevision = Number(proposal.revision || 1) + 1;
    db.run('UPDATE event_proposals SET revision = ?, content_hash = ? WHERE id = ? AND book_id = ?',
      [nextRevision, newHash, proposal.id, proposal.book_id]);
    merged.revision = nextRevision;
    merged.content_hash = newHash;
    snapshotRevision(merged, options.edited_by || options.actor || 'author', text(patch.review_note) || text(options.edit_note));
    return merged;
  });
}

function acceptProposal(bookId, proposalId, options = {}) {
  const bid = ensureBook(bookId);
  return db.transaction(() => {
    const proposal = getProposal(bid, proposalId);
    if (proposal.status === 'accepted') {
      return { proposal, event_id: proposal.accepted_event_id, idempotent: true, rule_warnings: [] };
    }
    ensureEditable(proposal);
    ensureRevisionMatch(proposal, options.expected_revision);
    // A-1 兜底（P1-1）：采纳这一刻来源必须仍然一致——旧来源提案（含修复前遗留的 pending 行）
    // 一律 409 SOURCE_CHANGED 拒绝，不写 story_event；allow_stale 也不能绕过这一层。
    assertSourceCurrent(proposal);
    if (proposal.status === 'stale' && options.allow_stale !== true) {
      throw new DomainError('PROPOSAL_STALE', '来源正文已经变化，请先核对提案', 409);
    }
    // Tier 1 确定性不变量校验：拦截已死亡角色行动、位置冲突、唯一物品归属冲突；支持 allow_retcon 显式覆写
    const { checkProposalInvariants } = require('./consistencyInvariants');
    const tier1 = checkProposalInvariants(bid, proposal);
    const allowRetcon = options.allow_retcon === true;
    if (tier1.blocked && !allowRetcon) {
      const firstBlocking = tier1.findings.find(f => f.blocking) || tier1.findings[0];
      throw new DomainError(
        'CONSISTENCY_VIOLATION',
        firstBlocking ? firstBlocking.message : '事件提案未通过正典一致性校验',
        409,
        {
          findings: tier1.findings,
          tier1,
          can_override: true,
          override_hint: '传入 allow_retcon: true 可显式覆写（刻意吃书/改写设定）',
        }
      );
    }
    // 采纳即写正典：修正提案（带 supersedes_event_id）走修正事务生成替代事件并重建投影；
    // 普通提案走增量提交。历史回填按章节顺序重放，LLM 填的 old_value 与当前投影不一致是常态，不阻断采纳。
    let resolvedSceneId = proposal.scene_id;
    let createdScene = null;
    if (resolvedSceneId === null && proposal.suggested_scene) {
      const scenes = require('./scenes');
      createdScene = scenes.createScene(bid, {
        ...proposal.suggested_scene,
        chapter_id: proposal.suggested_scene.chapter_id || proposal.chapter_id,
      });
      resolvedSceneId = createdScene.id;
    }

    const resolvedCausalEdges = [];
    for (const edge of (Array.isArray(proposal.causal_edges) ? proposal.causal_edges : [])) {
      const resolveEndpoint = (val, field) => {
        if (val === 'self' || val === null || val === undefined || val === '') return 'self';
        const match = PROPOSAL_REF_RE.exec(String(val));
        if (!match) return Number(val);
        const refId = Number(match[1]);
        const refRow = db.get(
          'SELECT id, status, accepted_event_id FROM event_proposals WHERE id = ? AND book_id = ?',
          [refId, bid]
        );
        if (!refRow) {
          throw new DomainError('PROPOSAL_NOT_FOUND', `因果边 ${field} 引用的提案 #${refId} 不存在`, 404, {
            field,
            proposal_id: refId,
          });
        }
        if (refRow.status !== 'accepted' || !refRow.accepted_event_id) {
          throw new DomainError(
            'UNRESOLVED_CAUSAL_DEPENDENCY',
            `因果边依赖的前置提案 #${refId} 尚未采纳，请先采纳前置提案或使用批量采纳`,
            409,
            { field, dependency_proposal_id: refId }
          );
        }
        return Number(refRow.accepted_event_id);
      };
      resolvedCausalEdges.push({
        source_event_id: resolveEndpoint(edge.source_event_id, 'source_event_id'),
        target_event_id: resolveEndpoint(edge.target_event_id, 'target_event_id'),
        edge_type: edge.edge_type,
        note: edge.note || '',
        trigger_rule_id: edge.trigger_rule_id ?? null,
        consequence_kind: edge.consequence_kind ?? null,
        actor_character_id: edge.actor_character_id ?? null,
        choice_ref: edge.choice_ref ?? null,
        support_group: edge.support_group ?? null,
        precondition_key: edge.precondition_key ?? null,
      });
    }

    const witnesses = Array.isArray(options.witnesses) && options.witnesses.length
      ? normalizeWitnesses(bid, options.witnesses)
      : (Array.isArray(proposal.witnesses) ? proposal.witnesses : []);
    const epistemic = require('./epistemic');
    const resolvedChapterId = proposal.chapter_id || (createdScene ? createdScene.chapter_id : null);
    const mergedChanges = [...(proposal.changes || [])];
    if (Array.isArray(proposal.belief_changes) && proposal.belief_changes.length > 0) {
      const existingBeliefKeys = new Set(
        mergedChanges
          .filter(c => c.change_kind === 'belief_update')
          .map(c => {
            const nv = c.new_value && typeof c.new_value === 'object' ? c.new_value : {};
            return `${Number(nv.character_id ?? c.subject_ref)}:${Number(nv.belief_order || 1)}:${nv.about_character_id ?? ''}:${String(nv.fact_key ?? c.field_key)}`;
          })
      );
      for (const bc of proposal.belief_changes) {
        const normalized = epistemic.normalizeBeliefChange(bid, {
          change_kind: 'belief_update',
          ...bc,
          link_source_event: bc.source_event_id === undefined || bc.source_event_id === null || bc.source_event_id === '',
          effective_chapter_id: bc.effective_chapter_id !== undefined && bc.effective_chapter_id !== null
            ? bc.effective_chapter_id
            : resolvedChapterId,
          story_time_order: bc.story_time_order !== undefined && bc.story_time_order !== null
            ? bc.story_time_order
            : proposal.story_time_order,
        });
        const nv = normalized.new_value;
        const bKey = `${Number(nv.character_id)}:${Number(nv.belief_order || 1)}:${nv.about_character_id ?? ''}:${String(nv.fact_key)}`;
        if (!existingBeliefKeys.has(bKey)) {
          existingBeliefKeys.add(bKey);
          mergedChanges.push(normalized);
        }
      }
    }
    const payload = {
      title: proposal.title,
      summary: proposal.summary,
      chapter_id: resolvedChapterId,
      scene_id: resolvedSceneId,
      story_time_order: proposal.story_time_order,
      story_time_label: proposal.story_time_label,
      paragraph_index: proposal.paragraph_index,
      narrative_sequence: proposal.narrative_sequence,
      importance: proposal.importance,
      origin: 'proposal',
      event_agency: proposal.event_agency || 'intentional_action',
      preconditions: proposal.preconditions ?? null,
      actor_intentions: proposal.actor_intentions ?? null,
      source_revision_hash: proposal.source_revision_hash,
      source_quote: proposal.source_quote,
      changes: mergedChanges,
      witnesses,
      causal_edges: resolvedCausalEdges,
    };
    const commitOptions = {
      ...((proposal.source_type === 'history_backfill' || proposal.source_branch_id != null) ? { checkOld: false } : {}),
      ...(allowRetcon ? { allow_retcon: true } : {}),
    };
    const result = proposal.supersedes_event_id
      ? ledger.correctEventInTransaction(bid, proposal.supersedes_event_id, payload, options.actor || 'author', commitOptions)
      : ledger.commitEventInTransaction(bid, payload, options.actor || 'author', commitOptions);

    const materializedBeliefs = mergedChanges.some(c => c.change_kind === 'belief_update')
      ? db.all(
        `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
         FROM character_beliefs cb
         JOIN characters c ON c.id = cb.character_id
         LEFT JOIN characters ac ON ac.id = cb.about_character_id
         WHERE cb.book_id = ? AND cb.last_event_id = ? AND cb.branch_id IS NULL
         ORDER BY cb.id`,
        [bid, result.event.id]
      ).map(epistemic.decorateBelief)
      : [];

    db.run(
      `UPDATE event_proposals
       SET status = 'accepted', accepted_event_id = ?, scene_id = ?, review_note = ?, reviewed_by = ?, reviewed_at = ?
       WHERE id = ? AND book_id = ?`,
      [
        result.event.id,
        resolvedSceneId,
        text(options.review_note),
        text(options.actor) || 'author',
        new Date().toISOString(),
        proposal.id,
        bid,
      ]
    );
    return {
      proposal: getProposal(bid, proposal.id),
      event: result.event,
      event_id: result.event.id,
      ...(createdScene ? { scene: createdScene } : {}),
      ...(materializedBeliefs.length ? { beliefs: materializedBeliefs } : {}),
      rule_warnings: Array.isArray(result.rule_warnings) ? result.rule_warnings : [],
      idempotent: false,
      verification: {
        tier1,
        overridden: Boolean(tier1.blocked && allowRetcon),
        ...(allowRetcon && options.retcon_reason ? { retcon_reason: text(options.retcon_reason) } : {}),
      },
    };
  });
}

function rejectProposal(bookId, proposalId, options = {}) {
  const proposal = getProposal(bookId, proposalId);
  if (proposal.status === 'rejected') return { proposal, idempotent: true };
  ensureEditable(proposal);
  ensureRevisionMatch(proposal, options.expected_revision);
  db.run(
    `UPDATE event_proposals
     SET status = 'rejected', review_note = ?, reviewed_by = ?, reviewed_at = ?
     WHERE id = ? AND book_id = ?`,
    [text(options.review_note), text(options.actor) || 'author', new Date().toISOString(), proposal.id, proposal.book_id]
  );
  return { proposal: getProposal(proposal.book_id, proposal.id), idempotent: false };
}

function markStale(bookId, proposalId, note = '') {
  const proposal = getProposal(bookId, proposalId);
  if (!['pending', 'stale'].includes(proposal.status)) return proposal;
  db.run(
    `UPDATE event_proposals SET status = 'stale', review_note = ?
     WHERE id = ? AND book_id = ?`,
    [text(note), proposal.id, proposal.book_id]
  );
  return getProposal(proposal.book_id, proposal.id);
}

function mergeProposal(bookId, proposalId, targetProposalId, mergedInput = {}, options = {}) {
  const bid = ensureBook(bookId);
  const source = getProposal(bid, proposalId);
  const target = getProposal(bid, targetProposalId);
  if (source.id === target.id) throw new DomainError('VALIDATION_ERROR', '不能合并到自身', 400);
  ensureEditable(source);
  ensureEditable(target);
  // 乐观锁（D1-04）：合并会用 mergedInput 覆盖 target 的内容，必须校验「确认所见即所纳」。
  // target 是内容被覆盖方（强制，语义同 accept/update）；source 可选校验，防其在合并前被并发改动。
  // 兼容两种传法：options.expected_revision（路由透传 body）或 mergedInput.expected_revision。
  ensureRevisionMatch(target, options.expected_revision !== undefined ? options.expected_revision : mergedInput.expected_revision);
  ensureRevisionMatch(source, options.expected_source_revision);
  const merged = {
    title: mergedInput.title === undefined ? target.title : mergedInput.title,
    summary: mergedInput.summary === undefined ? target.summary : mergedInput.summary,
    changes: mergedInput.changes === undefined ? target.changes : mergedInput.changes,
  };
  const normalizedTitle = text(merged.title);
  if (!normalizedTitle || !Array.isArray(merged.changes) || !merged.changes.length) {
    throw new DomainError('VALIDATION_ERROR', '合并后的标题和变化不能为空', 400);
  }
  const changes = merged.changes.map(change => normalizeChange(bid, change));

  return db.transaction(() => {
    db.run(
      'UPDATE event_proposals SET title = ?, summary = ? WHERE id = ? AND book_id = ?',
      [normalizedTitle, text(merged.summary), target.id, bid]
    );
    db.run('DELETE FROM event_proposal_changes WHERE proposal_id = ?', [target.id]);
    insertChanges(bid, target.id, changes);
    db.run(
      `UPDATE event_proposals
       SET status = 'merged', merged_into_id = ?, reviewed_at = ?
       WHERE id = ? AND book_id = ?`,
      [target.id, new Date().toISOString(), source.id, bid]
    );
    // 合并后重算 target 的 content_hash 与 revision（D1-04）：否则 target 内容已变而 hash 仍是旧的，
    // 后续 accept 的乐观锁会基于过期 hash 失效，且修订历史缺失这次合并。逻辑对齐 updateProposal。
    const mergedTarget = getProposal(bid, target.id);
    const newHash = computeContentHash(mergedTarget);
    if (newHash !== target.content_hash) {
      const nextRevision = Number(target.revision || 1) + 1;
      db.run('UPDATE event_proposals SET revision = ?, content_hash = ? WHERE id = ? AND book_id = ?',
        [nextRevision, newHash, target.id, bid]);
      mergedTarget.revision = nextRevision;
      mergedTarget.content_hash = newHash;
      snapshotRevision(mergedTarget, options.actor || 'author', text(mergedInput.review_note) || `合并提案 #${source.id}`);
    }
    return {
      source: getProposal(bid, source.id),
      target: getProposal(bid, target.id),
    };
  });
}

function sortBatchForAccept(bookId, ids) {
  const bid = ensureBook(bookId);
  const idSet = new Set(ids);
  const inputOrder = new Map(ids.map((id, idx) => [id, idx]));
  const proposalsById = new Map();
  for (const id of ids) {
    try {
      proposalsById.set(id, getProposal(bid, id));
    } catch (_) {
      // 不存在的提案保留原位，交由 acceptProposal 统一返回 404 错误项
    }
  }
  // 章节阅读序，用于无显式依赖时的时间线排序
  const chapterRank = new Map();
  const chapterRows = db.all(
    `SELECT c.id FROM chapters c LEFT JOIN volumes v ON v.id = c.volume_id
     WHERE c.book_id = ?
     ORDER BY COALESCE(v.sort_order, 2147483647), c.sort_order, c.id`,
    [bid]
  );
  chapterRows.forEach((row, idx) => chapterRank.set(Number(row.id), idx));

  const adj = new Map();
  const inDegree = new Map();
  for (const id of ids) {
    adj.set(id, new Set());
    inDegree.set(id, 0);
  }
  const addEdge = (from, to) => {
    if (from === to || !idSet.has(from) || !idSet.has(to)) return;
    if (!adj.get(from).has(to)) {
      adj.get(from).add(to);
      inDegree.set(to, inDegree.get(to) + 1);
    }
  };

  // 1) 显式 proposal:<id> 因果依赖边
  for (const [id, p] of proposalsById) {
    for (const edge of (p.causal_edges || [])) {
      for (const endpoint of [edge.source_event_id, edge.target_event_id]) {
        const match = PROPOSAL_REF_RE.exec(String(endpoint || ''));
        if (match) {
          const depId = Number(match[1]);
          if (depId === id) {
            throw new DomainError('CAUSAL_CYCLE_DETECTED', '提案不能将自身作为因果依赖', 409, {
              cycle_proposal_ids: [id],
            });
          }
          if (idSet.has(depId)) addEdge(depId, id);
        }
      }
    }
  }

  // 2) 唯一物品转移依赖：若 A 移除某唯一物品（possession 移出 / holder 置空）而 B 将其赋予新持有者，则 A -> B
  const uniqueItems = db.all(
    "SELECT id, name FROM world_entities WHERE book_id = ? AND entity_type = 'item' AND is_unique = 1 AND archived_at IS NULL",
    [bid]
  );
  if (uniqueItems.length) {
    const matchesItem = (item, entry) => {
      if (entry == null) return false;
      const s = String(entry).trim();
      return s === item.name || s === `world_entity:${item.id}` || s === `item:${item.id}` || s === String(item.id);
    };
    for (const item of uniqueItems) {
      const removers = [];
      const assigners = [];
      for (const [id, p] of proposalsById) {
        let removes = false;
        let assigns = false;
        for (const c of (p.changes || [])) {
          if (c.change_kind === 'character_state' && c.field_key === 'possession') {
            const oldHas = Array.isArray(c.old_value) && c.old_value.some(e => matchesItem(item, e));
            const newHas = Array.isArray(c.new_value) && c.new_value.some(e => matchesItem(item, e));
            if (oldHas && !newHas) removes = true;
            if (!oldHas && newHas) assigns = true;
          } else if (c.change_kind === 'world_entity_state' && Number(c.subject_ref) === Number(item.id) && c.field_key === 'holder') {
            if (c.old_value != null && c.new_value == null) removes = true;
            if (c.new_value != null) assigns = true;
          }
        }
        if (removes && !assigns) removers.push(id);
        if (assigns && !removes) assigners.push(id);
      }
      for (const rem of removers) {
        for (const asg of assigners) addEdge(rem, asg);
      }
    }
  }

  // Kahn 拓扑排序：同层就绪节点按 章节序 → 故事时序 → 叙事序 → 原输入序 确定性排布
  const compareReady = (a, b) => {
    const pa = proposalsById.get(a);
    const pb = proposalsById.get(b);
    if (!pa || !pb) return inputOrder.get(a) - inputOrder.get(b);
    const ca = pa.chapter_id != null && chapterRank.has(Number(pa.chapter_id))
      ? chapterRank.get(Number(pa.chapter_id)) : Number.MAX_SAFE_INTEGER;
    const cb = pb.chapter_id != null && chapterRank.has(Number(pb.chapter_id))
      ? chapterRank.get(Number(pb.chapter_id)) : Number.MAX_SAFE_INTEGER;
    if (ca !== cb) return ca - cb;
    const ta = pa.story_time_order != null ? Number(pa.story_time_order) : Number.MAX_SAFE_INTEGER;
    const tb = pb.story_time_order != null ? Number(pb.story_time_order) : Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    const na = Number(pa.narrative_sequence || 0);
    const nb = Number(pb.narrative_sequence || 0);
    if (na !== nb) return na - nb;
    return inputOrder.get(a) - inputOrder.get(b);
  };

  const ready = ids.filter(id => inDegree.get(id) === 0).sort(compareReady);
  const sorted = [];
  while (ready.length > 0) {
    const cur = ready.shift();
    sorted.push(cur);
    for (const next of adj.get(cur)) {
      const deg = inDegree.get(next) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        ready.push(next);
        ready.sort(compareReady);
      }
    }
  }

  if (sorted.length < ids.length) {
    const sortedSet = new Set(sorted);
    const cycleIds = ids.filter(id => !sortedSet.has(id));
    throw new DomainError('CAUSAL_CYCLE_DETECTED', '批量采纳的提案之间存在循环依赖，无法按拓扑序提交', 409, {
      cycle_proposal_ids: cycleIds,
    });
  }
  return sorted;
}

function batchReview(bookId, input = {}) {
  const action = text(input.action);
  if (!['accept', 'reject'].includes(action)) {
    throw new DomainError('VALIDATION_ERROR', '批量动作必须是 accept 或 reject', 400);
  }
  if (action === 'reject' && !text(input.review_note)) {
    throw new DomainError('VALIDATION_ERROR', '拒绝提案必须填写理由（review_note），留档后才能追溯', 400, {
      field: 'review_note',
    });
  }
  const ids = Array.isArray(input.proposal_ids)
    ? [...new Set(input.proposal_ids.map(value => positiveId(value, 'proposal_id')))]
    : [];
  if (!ids.length) throw new DomainError('VALIDATION_ERROR', '请选择至少一个提案', 400);
  const orderedIds = action === 'accept' ? sortBatchForAccept(bookId, ids) : ids;
  // 乐观锁透传（D1-04）：批量评审此前完全绕过 expected_revision，「确认所见即所纳」在这条路径失效。
  // 支持可选的 expected_revisions 映射 { proposalId: revision }，逐项透传给 accept/reject；
  // 未提供某项则该提案不校验（向后兼容 ensureRevisionMatch 的空值跳过语义）。
  const revisions = (input.expected_revisions && typeof input.expected_revisions === 'object')
    ? input.expected_revisions : {};
  return orderedIds.map(id => {
    try {
      const expected_revision = revisions[id];
      const result = action === 'accept'
        ? acceptProposal(bookId, id, {
          allow_stale: input.allow_stale === true,
          allow_retcon: input.allow_retcon === true,
          retcon_reason: input.retcon_reason,
          review_note: input.review_note,
          actor: input.actor,
          expected_revision,
        })
        : rejectProposal(bookId, id, { review_note: input.review_note, actor: input.actor, expected_revision });
      return { id, ok: true, event_id: result.event_id || null };
    } catch (err) {
      if (err instanceof DomainError) {
        return {
          id,
          ok: false,
          error: { code: err.code, message: err.message, details: err.details },
        };
      }
      throw err;
    }
  });
}

// 一次性驳回某次任务（job_id）产生的全部待审提案（评审 §6）：回填出错时整批撤销，
// 仅影响 pending/stale，不动已 accepted/rejected/merged。返回被驳回的提案 id 列表，供审计与前端提示。
function rejectProposalsByJob(bookId, jobId, options = {}) {
  const bid = ensureBook(bookId);
  const job = text(jobId);
  if (!job) throw new DomainError('VALIDATION_ERROR', 'job_id 不能为空', 400, { field: 'job_id' });
  const note = text(options.review_note) || `批量驳回任务 ${job} 产生的提案`;
  const rows = db.all(
    `SELECT id FROM event_proposals
     WHERE book_id = ? AND job_id = ? AND status IN ('pending', 'stale') ORDER BY id`,
    [bid, job]
  );
  return db.transaction(() => {
    const rejected = [];
    for (const row of rows) {
      rejectProposal(bid, row.id, { review_note: note, actor: options.actor });
      rejected.push(row.id);
    }
    return { job_id: job, rejected_proposal_ids: rejected, count: rejected.length };
  });
}

module.exports = {
  createProposal,
  createProposalInTransaction,
  getProposal,
  listProposalRevisions,
  listProposals,
  listProposalPage,
  updateProposal,
  acceptProposal,
  rejectProposal,
  markStale,
  mergeProposal,
  batchReview,
  rejectProposalsByJob,
  evaluatePreCommitWarnings,
};
