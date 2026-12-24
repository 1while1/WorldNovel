const crypto = require('crypto');
const db = require('../db');
const { DomainError } = require('./errors');
const { listChapterPositions } = require('./chapterNavigation');

const WITNESS_ROLES = new Set(['direct', 'overheard', 'reported', 'inferred']);
const WITNESS_VISIBILITIES = new Set(['public', 'covert', 'private']);
const BELIEF_STATUSES = new Set(['known', 'suspected', 'false_belief', 'unknown']);
const SUBJECT_KINDS = new Set(['event', 'relation', 'character_state', 'world_entity_state', 'fact']);
const BELIEF_OPS = new Set(['upsert', 'delete', 'reveal']);
const TRANSMISSION_SOURCE_TYPES = new Set(['direct_witness', 'hearsay', 'inference', 'document']);
const DISTORTION_TYPES = new Set(['truthful', 'lie', 'exaggeration', 'omission']);
const ADOPTION_OUTCOMES = new Set(['accepted', 'suspected', 'rejected', 'false_belief']);

const CHRONOLOGICAL_ORDER_SQL = `CASE WHEN COALESCE(e.story_time_order, sc.story_time_order) IS NULL THEN 1 ELSE 0 END,
       COALESCE(e.story_time_order, sc.story_time_order),
       CASE WHEN e.chapter_id IS NULL THEN 1 ELSE 0 END,
       COALESCE(v.sort_order, 2147483647),
       COALESCE(c.sort_order, 2147483647),
       COALESCE(sc.scene_order, 0),
       e.narrative_sequence,
       e.id`;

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

function ensureCharacter(bookId, characterId, field = 'character_id') {
  const id = positiveId(characterId, field);
  const row = db.get('SELECT id, name, role FROM characters WHERE id = ? AND book_id = ?', [id, bookId]);
  if (!row) {
    throw new DomainError('CHARACTER_NOT_FOUND', '人物不存在或不属于当前书籍', 404, { field });
  }
  return row;
}

function ensureEvent(bookId, eventId, field = 'event_id') {
  const id = positiveId(eventId, field);
  const row = db.get(
    'SELECT id, title, summary, chapter_id, story_time_order, branch_id FROM story_events WHERE id = ? AND book_id = ?',
    [id, bookId]
  );
  if (!row) {
    throw new DomainError('EVENT_NOT_FOUND', '故事事件不存在或不属于当前书籍', 404, { field });
  }
  return row;
}

function ensureBranch(bookId, branchId, field = 'branch_id') {
  if (branchId === undefined || branchId === null || branchId === '') return null;
  const id = positiveId(branchId, field);
  const row = db.get('SELECT id, name FROM timeline_branches WHERE id = ? AND book_id = ?', [id, bookId]);
  if (!row) {
    throw new DomainError('BRANCH_NOT_FOUND', '时间线分支不存在或不属于当前书籍', 404, { field });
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

function ensureChapter(bookId, chapterId, field = 'chapter_id') {
  if (chapterId === undefined || chapterId === null || chapterId === '') return null;
  const id = positiveId(chapterId, field);
  const row = db.get('SELECT id, title FROM chapters WHERE id = ? AND book_id = ?', [id, bookId]);
  if (!row) {
    throw new DomainError('CHAPTER_NOT_FOUND', '章节不存在或不属于当前书籍', 404, { field });
  }
  return row;
}

function parseJson(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value;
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

function beliefCompositeKey(row) {
  const order = Number(row.belief_order || 1);
  const about = row.about_character_id != null ? String(row.about_character_id) : '';
  return `${Number(row.character_id)}:${order}:${about}:${row.fact_key}`;
}

function beliefEffectiveChapterId(row) {
  if (!row) return null;
  if (row.effective_chapter_id != null) return Number(row.effective_chapter_id);
  if (row.updated_chapter_id != null) return Number(row.updated_chapter_id);
  return null;
}

function compareBeliefOrder(left, right, chapterRanks) {
  const lt = left.story_time_order;
  const rt = right.story_time_order;
  if (lt != null && rt != null && Number(lt) !== Number(rt)) {
    return Number(lt) - Number(rt);
  }
  const lCh = beliefEffectiveChapterId(left);
  const rCh = beliefEffectiveChapterId(right);
  if (lCh != null && rCh != null && lCh !== rCh) {
    const lRank = chapterRanks.has(lCh) ? chapterRanks.get(lCh) : Number.MAX_SAFE_INTEGER;
    const rRank = chapterRanks.has(rCh) ? chapterRanks.get(rCh) : Number.MAX_SAFE_INTEGER;
    if (lRank !== rRank) return lRank - rRank;
  }
  const lv = Number(left.version || 1);
  const rv = Number(right.version || 1);
  if (lv !== rv) return lv - rv;
  return Number(left.id || 0) - Number(right.id || 0);
}

function buildChapterRankMap(bookId) {
  return new Map(
    listChapterPositions(bookId).map((ch, idx) => [Number(ch.id), ch.global_ordinal ?? idx + 1])
  );
}

function compareBeliefReplayRows(left, right, chapterRanks) {
  const lt = left.effective_story_time_order;
  const rt = right.effective_story_time_order;
  if (lt != null && rt != null && Number(lt) !== Number(rt)) {
    return Number(lt) - Number(rt);
  }
  const lCh = left.chapter_id != null ? Number(left.chapter_id) : null;
  const rCh = right.chapter_id != null ? Number(right.chapter_id) : null;
  if (lCh != null && rCh != null && lCh !== rCh) {
    const lRank = chapterRanks.has(lCh) ? chapterRanks.get(lCh) : Number.MAX_SAFE_INTEGER;
    const rRank = chapterRanks.has(rCh) ? chapterRanks.get(rCh) : Number.MAX_SAFE_INTEGER;
    if (lRank !== rRank) return lRank - rRank;
  } else if ((lCh == null) !== (rCh == null)) {
    return lCh == null ? 1 : -1;
  }
  const lScene = Number(left.scene_order || 0);
  const rScene = Number(right.scene_order || 0);
  if (lScene !== rScene) return lScene - rScene;
  const lSeq = Number(left.narrative_sequence || 0);
  const rSeq = Number(right.narrative_sequence || 0);
  if (lSeq !== rSeq) return lSeq - rSeq;
  const lEvent = Number(left.event_id || left.id || 0);
  const rEvent = Number(right.event_id || right.id || 0);
  if (lEvent !== rEvent) return lEvent - rEvent;
  const lSort = Number(left.sort_order || 0);
  const rSort = Number(right.sort_order || 0);
  if (lSort !== rSort) return lSort - rSort;
  return Number(left.change_id || 0) - Number(right.change_id || 0);
}

function resolveActiveBeliefs(rows, chapterRanks, { allowedSet = null, storyTimeOrder = null } = {}) {
  const eligible = rows.filter(row => {
    const effCh = beliefEffectiveChapterId(row);
    if (allowedSet && effCh != null && !allowedSet.has(effCh)) return false;
    if (storyTimeOrder != null && row.story_time_order != null && Number(row.story_time_order) > Number(storyTimeOrder)) {
      return false;
    }
    return true;
  });
  const latestByKey = new Map();
  for (const row of eligible) {
    const key = beliefCompositeKey(row);
    const prev = latestByKey.get(key);
    if (!prev || compareBeliefOrder(prev, row, chapterRanks) <= 0) {
      latestByKey.set(key, row);
    }
  }
  return [...latestByKey.values()].sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
}

function decorateBelief(row) {
  if (!row) return null;
  const ver = Number(row.version || row.belief_version || 1);
  const contradictingId = row.contradicting_evidence_id != null
    ? Number(row.contradicting_evidence_id)
    : (row.contradicted_by_event_id != null ? Number(row.contradicted_by_event_id) : null);
  return {
    ...row,
    belief_order: Number(row.belief_order || 1),
    about_character_id: row.about_character_id != null ? Number(row.about_character_id) : null,
    attributed_status: row.attributed_status || null,
    revision_reason: row.revision_reason || '',
    source_character_id: row.source_character_id != null ? Number(row.source_character_id) : null,
    supersedes_belief_id: row.supersedes_belief_id != null ? Number(row.supersedes_belief_id) : null,
    superseded_by: row.superseded_by != null ? Number(row.superseded_by) : null,
    contradicting_evidence_id: contradictingId,
    contradicted_by_event_id: contradictingId,
    is_current: row.is_current !== undefined && row.is_current !== null ? Number(row.is_current) : 1,
    salience: row.salience !== undefined && row.salience !== null ? Number(row.salience) : 1.0,
    last_recalled_day: row.last_recalled_day != null ? Number(row.last_recalled_day) : null,
    last_recalled_at: row.last_recalled_at || null,
    decay_rate: row.decay_rate !== undefined && row.decay_rate !== null ? Number(row.decay_rate) : 0.05,
    transmission_id: row.transmission_id != null ? Number(row.transmission_id) : null,
    relation_public_id: row.relation_public_id || null,
    trust_score_at_adoption: row.trust_score_at_adoption != null ? Number(row.trust_score_at_adoption) : null,
    adoption_outcome: row.adoption_outcome || null,
    adoption_rationale: row.adoption_rationale || '',
    last_event_id: row.last_event_id != null ? Number(row.last_event_id) : null,
    branch_id: row.branch_id != null ? Number(row.branch_id) : null,
    effective_chapter_id: beliefEffectiveChapterId(row),
    version: ver,
    belief_version: ver,
    secret_keywords: parseKeywords(row.secret_keywords_json !== undefined ? row.secret_keywords_json : row.secret_keywords),
  };
}

function buildAllowedChapterSet(bookId, chapterId) {
  if (chapterId === undefined || chapterId === null || chapterId === '') return null;
  const ch = ensureChapter(bookId, chapterId, 'chapter_id');
  const positions = listChapterPositions(bookId);
  const target = positions.find(p => Number(p.id) === Number(ch.id));
  if (!target) return new Set([Number(ch.id)]);
  const maxOrd = target.global_ordinal;
  return new Set(
    positions
      .filter(p => p.global_ordinal <= maxOrd)
      .map(p => Number(p.id))
  );
}

// ---------- Ledger Change Normalization & Projection Pipeline ----------

function normalizeBeliefChange(bookId, raw, _options = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new DomainError('VALIDATION_ERROR', 'belief_update 变化必须是对象', 400, { field: 'changes' });
  }
  const inner = raw.new_value && typeof raw.new_value === 'object' && !Array.isArray(raw.new_value)
    ? raw.new_value
    : {};
  const merged = { ...raw, ...inner };
  const op = text(merged.op) || 'upsert';
  if (!BELIEF_OPS.has(op)) {
    throw new DomainError('VALIDATION_ERROR', `belief_update op 无效：${op}`, 400, { field: 'op' });
  }
  const rawCharId = merged.character_id !== undefined && merged.character_id !== null && merged.character_id !== ''
    ? merged.character_id
    : raw.subject_ref;
  const char = ensureCharacter(bookId, rawCharId, 'character_id');

  const beliefOrder = merged.belief_order !== undefined && merged.belief_order !== null && merged.belief_order !== ''
    ? Number(merged.belief_order)
    : (merged.about_character_id !== undefined && merged.about_character_id !== null && merged.about_character_id !== '' ? 2 : 1);
  if (beliefOrder !== 1 && beliefOrder !== 2) {
    throw new DomainError('VALIDATION_ERROR', 'belief_order 必须是 1 或 2', 400, { field: 'belief_order' });
  }

  let aboutCharId = null;
  let attributedStatus = null;
  if (beliefOrder === 2) {
    const aboutChar = ensureCharacter(bookId, merged.about_character_id, 'about_character_id');
    if (aboutChar.id === char.id) {
      throw new DomainError('VALIDATION_ERROR', '二阶认知不能自指（about_character_id 不能等于 character_id）', 400, {
        field: 'about_character_id',
        character_id: char.id,
      });
    }
    aboutCharId = aboutChar.id;
    if (op !== 'delete') {
      attributedStatus = text(merged.attributed_status);
      if (!BELIEF_STATUSES.has(attributedStatus)) {
        throw new DomainError('VALIDATION_ERROR', `attributed_status 必须是 ${[...BELIEF_STATUSES].join('/')}`, 400, { field: 'attributed_status' });
      }
    }
  } else if (merged.about_character_id !== undefined && merged.about_character_id !== null && merged.about_character_id !== '') {
    throw new DomainError('VALIDATION_ERROR', '一阶认知不能设置 about_character_id', 400, { field: 'about_character_id' });
  }

  const subjectKind = text(merged.subject_kind) || 'fact';
  if (!SUBJECT_KINDS.has(subjectKind)) {
    throw new DomainError('VALIDATION_ERROR', `subject_kind 必须是 ${[...SUBJECT_KINDS].join('/')}`, 400, { field: 'subject_kind' });
  }
  const subjectRef = text(merged.subject_ref);
  const rawFactKey = text(merged.fact_key) || text(raw.field_key);
  const factKey = rawFactKey || (subjectRef ? `${subjectKind}:${subjectRef}` : '');
  if (!factKey) {
    throw new DomainError('VALIDATION_ERROR', 'belief_update 必须提供 fact_key 或 subject_ref', 400, { field: 'fact_key' });
  }

  if (op === 'delete') {
    const beliefId = merged.belief_id !== undefined && merged.belief_id !== null && merged.belief_id !== ''
      ? positiveId(merged.belief_id, 'belief_id')
      : null;
    return {
      change_kind: 'belief_update',
      subject_ref: String(char.id),
      field_key: factKey,
      old_value: Object.hasOwn(raw, 'old_value') ? raw.old_value : null,
      new_value: {
        op: 'delete',
        character_id: char.id,
        fact_key: factKey,
        belief_order: beliefOrder,
        about_character_id: aboutCharId,
        ...(beliefId != null ? { belief_id: beliefId } : {}),
      },
      metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
    };
  }

  // Write guard: validate subject_ref target existence for event / relation / character_state when provided
  if (subjectRef && (subjectKind === 'event' || subjectKind === 'relation' || subjectKind === 'character_state')) {
    if (subjectKind === 'event') {
      const m = /^(?:event:)?(\d+)$/.exec(subjectRef);
      const refEventId = m ? Number(m[1]) : null;
      if (!refEventId || !db.get('SELECT id FROM story_events WHERE id = ? AND book_id = ?', [refEventId, bookId])) {
        throw new DomainError('VALIDATION_ERROR', `subject_ref 引用的事件不存在：${subjectRef}`, 400, {
          field: 'subject_ref',
          subject_kind: subjectKind,
          subject_ref: subjectRef,
        });
      }
    } else if (subjectKind === 'relation') {
      const refPublicId = subjectRef.startsWith('relation:') ? subjectRef.slice('relation:'.length) : subjectRef;
      if (!refPublicId || !db.get('SELECT public_id FROM character_relations WHERE public_id = ? AND book_id = ?', [refPublicId, bookId])) {
        throw new DomainError('VALIDATION_ERROR', `subject_ref 引用的关系不存在：${subjectRef}`, 400, {
          field: 'subject_ref',
          subject_kind: subjectKind,
          subject_ref: subjectRef,
        });
      }
    } else if (subjectKind === 'character_state') {
      const m = /^(?:character:)?(\d+)(?::.+)?$/.exec(subjectRef);
      const refCharId = m ? Number(m[1]) : null;
      if (!refCharId || !db.get('SELECT id FROM characters WHERE id = ? AND book_id = ?', [refCharId, bookId])) {
        throw new DomainError('VALIDATION_ERROR', `subject_ref 引用的角色不存在：${subjectRef}`, 400, {
          field: 'subject_ref',
          subject_kind: subjectKind,
          subject_ref: subjectRef,
        });
      }
    }
  }

  const status = text(merged.status) || (op === 'reveal' ? 'known' : (beliefOrder === 2 ? 'known' : ''));
  if (!BELIEF_STATUSES.has(status)) {
    throw new DomainError('VALIDATION_ERROR', `status 必须是 ${[...BELIEF_STATUSES].join('/')}`, 400, { field: 'status' });
  }

  let sourceEventId = null;
  if (merged.source_event_id !== undefined && merged.source_event_id !== null && merged.source_event_id !== '') {
    sourceEventId = ensureEvent(bookId, merged.source_event_id, 'source_event_id').id;
  }

  let sourceCharacterId = null;
  if (merged.source_character_id !== undefined && merged.source_character_id !== null && merged.source_character_id !== '') {
    sourceCharacterId = ensureCharacter(bookId, merged.source_character_id, 'source_character_id').id;
  }

  const rawChapterId = merged.effective_chapter_id !== undefined && merged.effective_chapter_id !== null && merged.effective_chapter_id !== ''
    ? merged.effective_chapter_id
    : merged.updated_chapter_id;
  const effectiveChapter = rawChapterId !== undefined && rawChapterId !== null && rawChapterId !== ''
    ? ensureChapter(bookId, rawChapterId, 'effective_chapter_id')
    : null;

  const storyTimeOrder = optionalFiniteNumber(merged.story_time_order, 'story_time_order');

  const confidence = merged.confidence === undefined || merged.confidence === null || merged.confidence === ''
    ? 1.0
    : Number(merged.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new DomainError('VALIDATION_ERROR', 'confidence 必须在 0 到 1 之间', 400, { field: 'confidence' });
  }

  const secretKeywords = parseKeywords(
    merged.secret_keywords !== undefined ? merged.secret_keywords : merged.secret_keywords_json
  );
  const revisionReason = text(merged.revision_reason) || (op === 'reveal' ? 'revealed' : '');
  const rawContradicting = merged.contradicting_evidence_id !== undefined && merged.contradicting_evidence_id !== null && merged.contradicting_evidence_id !== ''
    ? merged.contradicting_evidence_id
    : merged.contradicted_by_event_id;
  const contradictingEvidenceId = rawContradicting !== undefined && rawContradicting !== null && rawContradicting !== ''
    ? positiveId(rawContradicting, 'contradicting_evidence_id')
    : null;
  const salience = merged.salience !== undefined && merged.salience !== null && merged.salience !== ''
    ? Math.max(0, Math.min(1, Number(merged.salience)))
    : 1.0;
  const decayRate = merged.decay_rate !== undefined && merged.decay_rate !== null && merged.decay_rate !== ''
    ? Math.max(0, Number(merged.decay_rate))
    : 0.05;
  const lastRecalledDay = merged.last_recalled_day !== undefined && merged.last_recalled_day !== null && merged.last_recalled_day !== ''
    ? Number(merged.last_recalled_day)
    : null;

  return {
    change_kind: 'belief_update',
    subject_ref: String(char.id),
    field_key: factKey,
    old_value: Object.hasOwn(raw, 'old_value') ? raw.old_value : null,
    new_value: {
      op,
      character_id: char.id,
      subject_kind: subjectKind,
      subject_ref: subjectRef,
      fact_key: factKey,
      status,
      belief_order: beliefOrder,
      about_character_id: aboutCharId,
      attributed_status: attributedStatus,
      belief_claim: text(merged.belief_claim),
      secret_keywords: secretKeywords,
      source_event_id: sourceEventId,
      effective_chapter_id: effectiveChapter ? effectiveChapter.id : null,
      story_time_order: storyTimeOrder,
      confidence,
      note: text(merged.note),
      revision_reason: revisionReason,
      source_character_id: sourceCharacterId,
      ...(contradictingEvidenceId != null ? { contradicting_evidence_id: contradictingEvidenceId, contradicted_by_event_id: contradictingEvidenceId } : {}),
      salience,
      decay_rate: decayRate,
      ...(lastRecalledDay != null ? { last_recalled_day: lastRecalledDay } : {}),
      ...(merged.transmission_id != null ? { transmission_id: Number(merged.transmission_id) } : {}),
      ...(merged.relation_public_id ? { relation_public_id: String(merged.relation_public_id) } : {}),
      ...(merged.trust_score_at_adoption != null ? { trust_score_at_adoption: Number(merged.trust_score_at_adoption) } : {}),
      ...(merged.adoption_outcome ? { adoption_outcome: String(merged.adoption_outcome) } : {}),
      ...(merged.adoption_rationale ? { adoption_rationale: String(merged.adoption_rationale) } : {}),
      ...(merged.force_new_version ? { force_new_version: true } : {}),
      ...(merged.link_source_event ? { link_source_event: true } : {}),
    },
    metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
  };
}

function upsertBeliefRowInProjection(bookId, payload, eventId = null, eventContext = {}) {
  const charId = Number(payload.character_id);
  const beliefOrder = Number(payload.belief_order || 1);
  const aboutCharId = beliefOrder === 2 && payload.about_character_id != null
    ? Number(payload.about_character_id)
    : null;
  const attributedStatus = beliefOrder === 2 ? (payload.attributed_status || null) : null;
  const factKey = String(payload.fact_key);
  const branchId = eventContext.branch_id != null ? Number(eventContext.branch_id) : null;

  const sourceEventId = payload.source_event_id != null
    ? Number(payload.source_event_id)
    : (payload.link_source_event && eventId != null ? Number(eventId) : null);

  let effectiveChapterId = payload.effective_chapter_id != null
    ? Number(payload.effective_chapter_id)
    : (eventContext.chapter_id != null ? Number(eventContext.chapter_id) : null);

  let storyTimeOrder = payload.story_time_order != null
    ? Number(payload.story_time_order)
    : (eventContext.story_time_order != null ? Number(eventContext.story_time_order) : null);

  if ((effectiveChapterId == null || storyTimeOrder == null) && sourceEventId != null) {
    const src = db.get(
      'SELECT chapter_id, story_time_order FROM story_events WHERE id = ? AND book_id = ?',
      [sourceEventId, bookId]
    );
    if (src) {
      if (effectiveChapterId == null && src.chapter_id != null) effectiveChapterId = Number(src.chapter_id);
      if (storyTimeOrder == null && src.story_time_order != null) storyTimeOrder = Number(src.story_time_order);
    }
  }

  const keywords = parseKeywords(payload.secret_keywords !== undefined ? payload.secret_keywords : payload.secret_keywords_json);
  const confidence = payload.confidence === undefined || payload.confidence === null ? 1.0 : Number(payload.confidence);
  const now = new Date().toISOString();

  const hasV048Cols = db.all('PRAGMA table_info(character_beliefs)').some(c => c.name === 'contradicting_evidence_id');

  const existingSameAnchor = db.get(
    hasV048Cols
      ? `SELECT id, version, supersedes_belief_id, status, attributed_status, belief_claim,
                contradicting_evidence_id, contradicted_by_event_id
         FROM character_beliefs
         WHERE book_id = ? AND character_id = ? AND belief_order = ?
           AND about_character_id IS ? AND fact_key = ? AND branch_id IS ?
           AND effective_chapter_id IS ? AND story_time_order IS ?
         ORDER BY version DESC, id DESC LIMIT 1`
      : `SELECT id, version, supersedes_belief_id, status, attributed_status, belief_claim
         FROM character_beliefs
         WHERE book_id = ? AND character_id = ? AND belief_order = ?
           AND about_character_id IS ? AND fact_key = ? AND branch_id IS ?
           AND effective_chapter_id IS ? AND story_time_order IS ?
         ORDER BY version DESC, id DESC LIMIT 1`,
    [bookId, charId, beliefOrder, aboutCharId, factKey, branchId, effectiveChapterId, storyTimeOrder]
  );

  const contradictingEvidenceId = payload.contradicting_evidence_id != null
    ? Number(payload.contradicting_evidence_id)
    : (payload.contradicted_by_event_id != null ? Number(payload.contradicted_by_event_id) : null);
  const salience = payload.salience !== undefined && payload.salience !== null ? Number(payload.salience) : 1.0;
  const decayRate = payload.decay_rate !== undefined && payload.decay_rate !== null ? Number(payload.decay_rate) : 0.05;
  const lastRecalledDay = payload.last_recalled_day !== undefined && payload.last_recalled_day !== null
    ? Number(payload.last_recalled_day)
    : null;
  const transmissionId = payload.transmission_id != null ? Number(payload.transmission_id) : null;
  const relationPublicId = payload.relation_public_id ? String(payload.relation_public_id) : null;
  const trustScoreAtAdoption = payload.trust_score_at_adoption != null ? Number(payload.trust_score_at_adoption) : null;
  const adoptionOutcome = payload.adoption_outcome ? String(payload.adoption_outcome) : null;
  const adoptionRationale = payload.adoption_rationale ? String(payload.adoption_rationale) : '';

  const hasSubstantiveSameAnchorChange = Boolean(
    hasV048Cols && existingSameAnchor && (
      payload.force_new_version === true
      || payload.status !== existingSameAnchor.status
      || String(payload.belief_claim || '') !== String(existingSameAnchor.belief_claim || '')
      || attributedStatus !== (existingSameAnchor.attributed_status || null)
      || (contradictingEvidenceId != null && contradictingEvidenceId !== existingSameAnchor.contradicting_evidence_id)
      || payload.revision_reason === 'corrected'
    )
  );

  let targetId;
  if (existingSameAnchor && !hasSubstantiveSameAnchorChange) {
    if (hasV048Cols) {
      db.run(
        `UPDATE character_beliefs
         SET subject_kind = ?,
             subject_ref = ?,
             status = ?,
             attributed_status = ?,
             belief_claim = ?,
             secret_keywords_json = ?,
             source_event_id = ?,
             updated_chapter_id = ?,
             effective_chapter_id = ?,
             story_time_order = ?,
             confidence = ?,
             note = ?,
             revision_reason = ?,
             source_character_id = ?,
             salience = ?,
             decay_rate = ?,
             last_recalled_day = COALESCE(?, last_recalled_day),
             transmission_id = COALESCE(?, transmission_id),
             relation_public_id = COALESCE(?, relation_public_id),
             trust_score_at_adoption = COALESCE(?, trust_score_at_adoption),
             adoption_outcome = COALESCE(?, adoption_outcome),
             adoption_rationale = CASE WHEN ? != '' THEN ? ELSE adoption_rationale END,
             last_event_id = ?,
             updated_at = ?
         WHERE id = ? AND book_id = ?`,
        [
          payload.subject_kind || 'fact',
          payload.subject_ref || '',
          payload.status,
          attributedStatus,
          payload.belief_claim || '',
          JSON.stringify(keywords),
          sourceEventId,
          effectiveChapterId,
          effectiveChapterId,
          storyTimeOrder,
          confidence,
          payload.note || '',
          payload.revision_reason || '',
          payload.source_character_id != null ? Number(payload.source_character_id) : null,
          salience,
          decayRate,
          lastRecalledDay,
          transmissionId,
          relationPublicId,
          trustScoreAtAdoption,
          adoptionOutcome,
          adoptionRationale,
          adoptionRationale,
          eventId != null ? Number(eventId) : null,
          now,
          existingSameAnchor.id,
          bookId,
        ]
      );
    } else {
      db.run(
        `UPDATE character_beliefs
         SET subject_kind = ?,
             subject_ref = ?,
             status = ?,
             attributed_status = ?,
             belief_claim = ?,
             secret_keywords_json = ?,
             source_event_id = ?,
             updated_chapter_id = ?,
             effective_chapter_id = ?,
             story_time_order = ?,
             confidence = ?,
             note = ?,
             revision_reason = ?,
             source_character_id = ?,
             last_event_id = ?,
             updated_at = ?
         WHERE id = ? AND book_id = ?`,
        [
          payload.subject_kind || 'fact',
          payload.subject_ref || '',
          payload.status,
          attributedStatus,
          payload.belief_claim || '',
          JSON.stringify(keywords),
          sourceEventId,
          effectiveChapterId,
          effectiveChapterId,
          storyTimeOrder,
          confidence,
          payload.note || '',
          payload.revision_reason || '',
          payload.source_character_id != null ? Number(payload.source_character_id) : null,
          eventId != null ? Number(eventId) : null,
          now,
          existingSameAnchor.id,
          bookId,
        ]
      );
    }
    targetId = existingSameAnchor.id;
  } else {
    const prevLatest = db.get(
      `SELECT id, version FROM character_beliefs
       WHERE book_id = ? AND character_id = ? AND belief_order = ?
         AND about_character_id IS ? AND fact_key = ? AND branch_id IS ?
       ORDER BY version DESC, id DESC LIMIT 1`,
      [bookId, charId, beliefOrder, aboutCharId, factKey, branchId]
    );
    const nextVersion = (prevLatest && prevLatest.version != null ? Number(prevLatest.version) : 0) + 1;
    const supersedesBeliefId = prevLatest ? Number(prevLatest.id) : null;

    if (hasV048Cols && prevLatest) {
      db.run(
        `UPDATE character_beliefs
         SET is_current = 0, updated_at = ?
         WHERE book_id = ? AND character_id = ? AND belief_order = ?
           AND about_character_id IS ? AND fact_key = ? AND branch_id IS ? AND is_current = 1`,
        [now, bookId, charId, beliefOrder, aboutCharId, factKey, branchId]
      );
    }

    const inserted = hasV048Cols
      ? db.run(
        `INSERT INTO character_beliefs
         (book_id, character_id, subject_kind, subject_ref, fact_key, status,
          belief_claim, secret_keywords_json, source_event_id, updated_chapter_id,
          effective_chapter_id, story_time_order, version, belief_version,
          confidence, note, belief_order, about_character_id, attributed_status,
          revision_reason, source_character_id, supersedes_belief_id,
          contradicting_evidence_id, contradicted_by_event_id, is_current,
          salience, last_recalled_day, last_recalled_at, decay_rate,
          transmission_id, relation_public_id, trust_score_at_adoption,
          adoption_outcome, adoption_rationale, last_event_id, branch_id,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          bookId,
          charId,
          payload.subject_kind || 'fact',
          payload.subject_ref || '',
          factKey,
          payload.status,
          payload.belief_claim || '',
          JSON.stringify(keywords),
          sourceEventId,
          effectiveChapterId,
          effectiveChapterId,
          storyTimeOrder,
          nextVersion,
          nextVersion,
          confidence,
          payload.note || '',
          beliefOrder,
          aboutCharId,
          attributedStatus,
          payload.revision_reason || '',
          payload.source_character_id != null ? Number(payload.source_character_id) : null,
          supersedesBeliefId,
          contradictingEvidenceId,
          contradictingEvidenceId,
          salience,
          lastRecalledDay,
          lastRecalledDay != null ? now : null,
          decayRate,
          transmissionId,
          relationPublicId,
          trustScoreAtAdoption,
          adoptionOutcome,
          adoptionRationale,
          eventId != null ? Number(eventId) : null,
          branchId,
          now,
          now,
        ]
      )
      : db.run(
        `INSERT INTO character_beliefs
         (book_id, character_id, subject_kind, subject_ref, fact_key, status,
          belief_claim, secret_keywords_json, source_event_id, updated_chapter_id,
          effective_chapter_id, story_time_order, version,
          confidence, note, belief_order, about_character_id, attributed_status,
          revision_reason, source_character_id, supersedes_belief_id,
          last_event_id, branch_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          bookId,
          charId,
          payload.subject_kind || 'fact',
          payload.subject_ref || '',
          factKey,
          payload.status,
          payload.belief_claim || '',
          JSON.stringify(keywords),
          sourceEventId,
          effectiveChapterId,
          effectiveChapterId,
          storyTimeOrder,
          nextVersion,
          confidence,
          payload.note || '',
          beliefOrder,
          aboutCharId,
          attributedStatus,
          payload.revision_reason || '',
          payload.source_character_id != null ? Number(payload.source_character_id) : null,
          supersedesBeliefId,
          eventId != null ? Number(eventId) : null,
          branchId,
          now,
          now,
        ]
      );
    targetId = inserted.lastInsertRowid;
    if (hasV048Cols && prevLatest) {
      db.run(
        'UPDATE character_beliefs SET superseded_by = ?, is_current = 0, updated_at = ? WHERE id = ? AND book_id = ?',
        [targetId, now, prevLatest.id, bookId]
      );
    }
  }

  const row = db.get(
    `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
     FROM character_beliefs cb
     JOIN characters c ON c.id = cb.character_id
     LEFT JOIN characters ac ON ac.id = cb.about_character_id
     WHERE cb.id = ? AND cb.book_id = ?`,
    [targetId, bookId]
  );
  return decorateBelief(row);
}

function applyBeliefProjectionInTransaction(bookId, eventId, change, eventContext = {}) {
  const payload = change && change.new_value && typeof change.new_value === 'object'
    ? change.new_value
    : parseJson(change && change.new_value_json);
  if (!payload || typeof payload !== 'object') return null;
  const op = text(payload.op) || 'upsert';
  const branchId = eventContext.branch_id != null ? Number(eventContext.branch_id) : null;

  if (op === 'delete') {
    const charId = Number(payload.character_id ?? change.subject_ref);
    const factKey = String(payload.fact_key ?? change.field_key);
    const beliefOrder = Number(payload.belief_order || 1);
    const aboutCharId = beliefOrder === 2 && payload.about_character_id != null
      ? Number(payload.about_character_id)
      : null;
    if (payload.belief_id != null) {
      db.run(
        'DELETE FROM character_beliefs WHERE id = ? AND book_id = ? AND branch_id IS ?',
        [Number(payload.belief_id), bookId, branchId]
      );
    } else {
      db.run(
        `DELETE FROM character_beliefs
         WHERE book_id = ? AND character_id = ? AND belief_order = ?
           AND about_character_id IS ? AND fact_key = ? AND branch_id IS ?`,
        [bookId, charId, beliefOrder, aboutCharId, factKey, branchId]
      );
    }
    return null;
  }

  return upsertBeliefRowInProjection(bookId, {
    ...payload,
    character_id: Number(payload.character_id ?? change.subject_ref),
    fact_key: String(payload.fact_key ?? change.field_key),
  }, eventId, eventContext);
}

function beliefChecksum(bookId) {
  const rows = db.all(
    `SELECT character_id, belief_order, about_character_id, fact_key, status, attributed_status,
            belief_claim, secret_keywords_json, effective_chapter_id, story_time_order,
            version, confidence, note, revision_reason, source_character_id, last_event_id
     FROM character_beliefs
     WHERE book_id = ? AND branch_id IS NULL
     ORDER BY character_id, belief_order, COALESCE(about_character_id, 0), fact_key, version, id`,
    [bookId]
  );
  return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

function updateBeliefWatermark(bookId, lastEventId, rebuiltAt = null) {
  const checksum = beliefChecksum(bookId);
  db.run(
    `INSERT INTO projection_watermarks
     (book_id, projection_name, last_event_id, rebuilt_at, checksum)
     VALUES (?, 'character_beliefs', ?, ?, ?)
     ON CONFLICT(book_id, projection_name) DO UPDATE SET
       last_event_id = excluded.last_event_id,
       rebuilt_at = COALESCE(excluded.rebuilt_at, projection_watermarks.rebuilt_at),
       checksum = excluded.checksum`,
    [bookId, lastEventId || 0, rebuiltAt, checksum]
  );
  return checksum;
}

function witnessChecksum(bookId) {
  const rows = db.all(
    `SELECT event_id, character_id, witness_role, visibility, chapter_id, note
     FROM event_witnesses
     WHERE book_id = ? AND branch_id IS NULL
     ORDER BY event_id, character_id`,
    [bookId]
  );
  return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

function updateWitnessWatermark(bookId, lastEventId, rebuiltAt = null) {
  const checksum = witnessChecksum(bookId);
  db.run(
    `INSERT INTO projection_watermarks
     (book_id, projection_name, last_event_id, rebuilt_at, checksum)
     VALUES (?, 'event_witnesses', ?, ?, ?)
     ON CONFLICT(book_id, projection_name) DO UPDATE SET
       last_event_id = excluded.last_event_id,
       rebuilt_at = COALESCE(excluded.rebuilt_at, projection_watermarks.rebuilt_at),
       checksum = excluded.checksum`,
    [bookId, lastEventId || 0, rebuiltAt, checksum]
  );
  return checksum;
}

const EMPTY_ARRAY_CHECKSUM = crypto.createHash('sha256').update('[]').digest('hex');

function rebuildBeliefProjectionInternal(bookId) {
  db.run('DELETE FROM character_beliefs WHERE book_id = ? AND branch_id IS NULL', [bookId]);
  const rows = db.all(
    `SELECT e.id AS event_id, e.chapter_id, e.narrative_sequence,
            COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order,
            COALESCE(sc.scene_order, 0) AS scene_order,
            ec.id AS change_id, ec.sort_order, ec.subject_ref, ec.field_key, ec.new_value_json
     FROM story_events e
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     JOIN story_event_changes ec
       ON ec.event_id = e.id AND ec.change_kind = 'belief_update'
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)`,
    [bookId]
  );
  if (rows.length > 1) {
    const chapterRanks = buildChapterRankMap(bookId);
    rows.sort((a, b) => compareBeliefReplayRows(a, b, chapterRanks));
  }
  let lastEventId = 0;
  for (const row of rows) {
    lastEventId = Math.max(lastEventId, Number(row.event_id));
    applyBeliefProjectionInTransaction(bookId, row.event_id, {
      subject_ref: row.subject_ref,
      field_key: row.field_key,
      new_value: parseJson(row.new_value_json),
    }, {
      chapter_id: row.chapter_id,
      story_time_order: row.effective_story_time_order,
      branch_id: null,
    });
  }
  const rebuiltAt = new Date().toISOString();
  let checksum;
  if (rows.length === 0) {
    checksum = EMPTY_ARRAY_CHECKSUM;
    db.run(
      `INSERT INTO projection_watermarks
       (book_id, projection_name, last_event_id, rebuilt_at, checksum)
       VALUES (?, 'character_beliefs', 0, ?, ?)
       ON CONFLICT(book_id, projection_name) DO UPDATE SET
         last_event_id = excluded.last_event_id,
         rebuilt_at = COALESCE(excluded.rebuilt_at, projection_watermarks.rebuilt_at),
         checksum = excluded.checksum`,
      [bookId, rebuiltAt, checksum]
    );
  } else {
    checksum = updateBeliefWatermark(bookId, lastEventId, rebuiltAt);
  }
  return {
    projection: 'character_beliefs',
    last_event_id: lastEventId,
    checksum,
    rebuilt_at: rebuiltAt,
  };
}

function rebuildWitnessProjectionInternal(bookId) {
  const existing = db.all(
    `SELECT ew.id, ew.event_id, ew.character_id, ew.witness_role, ew.visibility, ew.chapter_id, ew.note,
            CASE
              WHEN e.branch_id IS NOT NULL
                OR EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
              THEN 1 ELSE 0
            END AS is_stale
     FROM event_witnesses ew
     JOIN story_events e ON e.id = ew.event_id
     WHERE ew.book_id = ? AND ew.branch_id IS NULL
     ORDER BY ew.event_id, ew.character_id`,
    [bookId]
  );
  const hasStale = existing.some(r => r.is_stale === 1);
  if (hasStale) {
    db.run(
      `DELETE FROM event_witnesses
       WHERE book_id = ? AND branch_id IS NULL
         AND event_id IN (
           SELECT e.id FROM story_events e
           WHERE e.book_id = ?
             AND (
               e.branch_id IS NOT NULL
               OR EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
             )
         )`,
      [bookId, bookId]
    );
  }
  const active = hasStale ? existing.filter(r => r.is_stale !== 1) : existing;
  let lastEventId = 0;
  const checksumRows = active.map(r => {
    lastEventId = Math.max(lastEventId, Number(r.event_id));
    return {
      event_id: r.event_id,
      character_id: r.character_id,
      witness_role: r.witness_role,
      visibility: r.visibility,
      chapter_id: r.chapter_id,
      note: r.note,
    };
  });
  const checksum = checksumRows.length === 0
    ? EMPTY_ARRAY_CHECKSUM
    : crypto.createHash('sha256').update(JSON.stringify(checksumRows)).digest('hex');
  const rebuiltAt = new Date().toISOString();
  db.run(
    `INSERT INTO projection_watermarks
     (book_id, projection_name, last_event_id, rebuilt_at, checksum)
     VALUES (?, 'event_witnesses', ?, ?, ?)
     ON CONFLICT(book_id, projection_name) DO UPDATE SET
       last_event_id = excluded.last_event_id,
       rebuilt_at = COALESCE(excluded.rebuilt_at, projection_watermarks.rebuilt_at),
       checksum = excluded.checksum`,
    [bookId, lastEventId, rebuiltAt, checksum]
  );
  return {
    projection: 'event_witnesses',
    last_event_id: lastEventId,
    checksum,
    rebuilt_at: rebuiltAt,
  };
}

function computeExpectedBeliefs(bookId) {
  const bid = ensureBook(bookId);
  const chapterRanks = buildChapterRankMap(bid);
  const rows = db.all(
    `SELECT e.id AS event_id, e.chapter_id, e.narrative_sequence,
            COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order,
            COALESCE(sc.scene_order, 0) AS scene_order,
            ec.id AS change_id, ec.sort_order, ec.subject_ref, ec.field_key, ec.new_value_json
     FROM story_events e
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     JOIN story_event_changes ec
       ON ec.event_id = e.id AND ec.change_kind = 'belief_update'
     WHERE e.book_id = ?
       AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)`,
    [bid]
  );
  rows.sort((a, b) => compareBeliefReplayRows(a, b, chapterRanks));
  const expected = new Map();
  for (const row of rows) {
    const payload = parseJson(row.new_value_json);
    if (!payload || typeof payload !== 'object') continue;
    const op = text(payload.op) || 'upsert';
    const charId = Number(payload.character_id ?? row.subject_ref);
    const beliefOrder = Number(payload.belief_order || 1);
    const aboutCharId = beliefOrder === 2 && payload.about_character_id != null
      ? Number(payload.about_character_id)
      : null;
    const factKey = String(payload.fact_key ?? row.field_key);
    const key = `${charId}:${beliefOrder}:${aboutCharId ?? ''}:${factKey}`;
    if (op === 'delete') {
      expected.delete(key);
    } else {
      expected.set(key, {
        character_id: charId,
        belief_order: beliefOrder,
        about_character_id: aboutCharId,
        attributed_status: beliefOrder === 2 ? (payload.attributed_status || null) : null,
        fact_key: factKey,
        status: payload.status,
        belief_claim: payload.belief_claim || '',
        last_event_id: Number(row.event_id),
      });
    }
  }
  return expected;
}

// ---------- Witness Operations ----------

function recordWitnessesInTransaction(bookId, eventId, defaultChapterId, witnesses, options = {}) {
  if (!Array.isArray(witnesses) || !witnesses.length) return [];
  const branchId = options.branchId !== undefined && options.branchId !== null
    ? Number(options.branchId)
    : null;
  const now = new Date().toISOString();
  const recorded = [];
  for (const item of witnesses) {
    if (!item || typeof item !== 'object') continue;
    const char = ensureCharacter(bookId, item.character_id, 'character_id');
    const role = text(item.witness_role) || 'direct';
    if (!WITNESS_ROLES.has(role)) {
      throw new DomainError('VALIDATION_ERROR', `witness_role 无效：${role}`, 400, { field: 'witness_role' });
    }
    const visibility = text(item.visibility) || 'public';
    if (!WITNESS_VISIBILITIES.has(visibility)) {
      throw new DomainError('VALIDATION_ERROR', `visibility 无效：${visibility}`, 400, { field: 'visibility' });
    }
    const chapter = item.chapter_id !== undefined && item.chapter_id !== null && item.chapter_id !== ''
      ? ensureChapter(bookId, item.chapter_id, 'chapter_id')
      : (defaultChapterId ? { id: Number(defaultChapterId) } : null);
    const note = text(item.note);
    db.run(
      `INSERT INTO event_witnesses
       (book_id, event_id, character_id, witness_role, visibility, chapter_id, note, branch_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(book_id, event_id, character_id) DO UPDATE SET
         witness_role = excluded.witness_role,
         visibility = excluded.visibility,
         chapter_id = COALESCE(excluded.chapter_id, event_witnesses.chapter_id),
         note = CASE WHEN excluded.note != '' THEN excluded.note ELSE event_witnesses.note END,
         branch_id = excluded.branch_id,
         updated_at = excluded.updated_at`,
      [bookId, eventId, char.id, role, visibility, chapter ? chapter.id : null, note, branchId, now, now]
    );
    const row = db.get(
      `SELECT ew.*, c.name AS character_name, e.title AS event_title
       FROM event_witnesses ew
       JOIN characters c ON c.id = ew.character_id
       JOIN story_events e ON e.id = ew.event_id
       WHERE ew.book_id = ? AND ew.event_id = ? AND ew.character_id = ?`,
      [bookId, eventId, char.id]
    );
    require('../evidence/graphIndex').syncEventWitness(bookId, eventId, char.id, branchId);
    if (row) recorded.push(row);
  }
  return recorded;
}

function recordWitnessViaLedger(bookId, input = {}, actor = 'author') {
  const bid = ensureBook(bookId);
  const event = ensureEvent(bid, input.event_id, 'event_id');
  const char = ensureCharacter(bid, input.character_id, 'character_id');
  const role = text(input.witness_role) || 'direct';
  if (!WITNESS_ROLES.has(role)) {
    throw new DomainError('VALIDATION_ERROR', `witness_role 必须是 ${[...WITNESS_ROLES].join('/')}`, 400, { field: 'witness_role' });
  }
  const visibility = text(input.visibility) || 'public';
  if (!WITNESS_VISIBILITIES.has(visibility)) {
    throw new DomainError('VALIDATION_ERROR', `visibility 必须是 ${[...WITNESS_VISIBILITIES].join('/')}`, 400, { field: 'visibility' });
  }
  const chapter = input.chapter_id !== undefined && input.chapter_id !== null && input.chapter_id !== ''
    ? ensureChapter(bid, input.chapter_id, 'chapter_id')
    : (event.chapter_id ? { id: Number(event.chapter_id) } : null);
  const note = text(input.note);
  const branchId = event.branch_id != null ? Number(event.branch_id) : null;

  return db.transaction(() => {
    const ledger = require('./storyLedger');
    const commitRes = ledger.commitEventInTransaction(bid, {
      title: `记录事件见证 #${event.id}`,
      summary: note || `${char.name} 以 ${role} (${visibility}) 方式见证事件 #${event.id}`,
      chapter_id: chapter ? chapter.id : null,
      story_time_order: event.story_time_order,
      branch_id: branchId,
      origin: 'manual',
      changes: [{
        change_kind: 'plot_event',
        subject_ref: String(event.id),
        field_key: 'witness_upsert',
        old_value: null,
        new_value: {
          target_event_id: event.id,
          character_id: char.id,
          witness_role: role,
          visibility,
          chapter_id: chapter ? chapter.id : null,
          note,
        },
        metadata: { witness_audit: true },
      }],
    }, actor, { checkOld: false, skipWorldRules: true, branchId });

    const [witness] = recordWitnessesInTransaction(
      bid,
      event.id,
      chapter ? chapter.id : null,
      [{ character_id: char.id, witness_role: role, visibility, chapter_id: chapter ? chapter.id : null, note }],
      { branchId }
    );
    if (branchId === null) {
      updateWitnessWatermark(bid, Math.max(event.id, commitRes.event.id));
    }
    return { witness, event: commitRes.event, event_id: commitRes.event.id };
  });
}

function recordWitness(bookId, input = {}) {
  return recordWitnessViaLedger(bookId, input, 'author').witness;
}

function listWitnesses(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const rawBranchId = filters.branch_id !== undefined ? filters.branch_id : filters.branchId;
  const branch = rawBranchId !== undefined && rawBranchId !== null && rawBranchId !== ''
    ? ensureBranch(bid, rawBranchId, 'branch_id')
    : null;
  const clauses = ['ew.book_id = ?'];
  const params = [bid];
  if (branch) {
    clauses.push('(ew.branch_id IS NULL OR ew.branch_id = ?)');
    clauses.push('(e.branch_id IS NULL OR e.branch_id = ?)');
    clauses.push('NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND (s.branch_id IS NULL OR s.branch_id = ?))');
    params.push(branch.id, branch.id, branch.id);
  } else {
    clauses.push('ew.branch_id IS NULL');
    clauses.push('e.branch_id IS NULL');
    clauses.push('NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)');
  }
  if (filters.event_id !== undefined && filters.event_id !== '') {
    clauses.push('ew.event_id = ?');
    params.push(positiveId(filters.event_id, 'event_id'));
  }
  if (filters.character_id !== undefined && filters.character_id !== '') {
    clauses.push('ew.character_id = ?');
    params.push(positiveId(filters.character_id, 'character_id'));
  }
  if (filters.chapter_id !== undefined && filters.chapter_id !== '') {
    clauses.push('ew.chapter_id = ?');
    params.push(positiveId(filters.chapter_id, 'chapter_id'));
  }
  if (filters.witness_role) {
    const role = text(filters.witness_role);
    if (!WITNESS_ROLES.has(role)) {
      throw new DomainError('VALIDATION_ERROR', 'witness_role 无效', 400, { field: 'witness_role' });
    }
    clauses.push('ew.witness_role = ?');
    params.push(role);
  }
  if (filters.visibility) {
    const vis = text(filters.visibility);
    if (!WITNESS_VISIBILITIES.has(vis)) {
      throw new DomainError('VALIDATION_ERROR', 'visibility 无效', 400, { field: 'visibility' });
    }
    clauses.push('ew.visibility = ?');
    params.push(vis);
  }
  return db.all(
    `SELECT ew.*, c.name AS character_name, e.title AS event_title
     FROM event_witnesses ew
     JOIN characters c ON c.id = ew.character_id
     JOIN story_events e ON e.id = ew.event_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY ew.event_id, ew.id`,
    params
  );
}

function deleteWitnessViaLedger(bookId, witnessId, actor = 'author') {
  const bid = ensureBook(bookId);
  const wid = positiveId(witnessId, 'witness_id');
  const existing = db.get(
    'SELECT * FROM event_witnesses WHERE id = ? AND book_id = ?',
    [wid, bid]
  );
  if (!existing) throw new DomainError('WITNESS_NOT_FOUND', '事件见证记录不存在', 404);
  return db.transaction(() => {
    const ledger = require('./storyLedger');
    const commitRes = ledger.commitEventInTransaction(bid, {
      title: `移除事件见证 #${wid}`,
      summary: `移除角色 #${existing.character_id} 对事件 #${existing.event_id} 的见证记录`,
      chapter_id: existing.chapter_id,
      branch_id: existing.branch_id,
      origin: 'manual',
      changes: [{
        change_kind: 'plot_event',
        subject_ref: String(existing.event_id),
        field_key: 'witness_delete',
        old_value: {
          witness_id: wid,
          event_id: existing.event_id,
          character_id: existing.character_id,
          witness_role: existing.witness_role,
          visibility: existing.visibility,
        },
        new_value: null,
        metadata: { witness_audit: true },
      }],
    }, actor, { checkOld: false, skipWorldRules: true, branchId: existing.branch_id });
    db.run('DELETE FROM event_witnesses WHERE id = ? AND book_id = ?', [wid, bid]);
    require('../evidence/graphIndex').deleteEventWitness(bid, existing.event_id, existing.character_id);
    if (existing.branch_id == null) {
      updateWitnessWatermark(bid, commitRes.event.id);
    }
    return { deleted: true, id: wid, event_id: commitRes.event.id };
  });
}

function deleteWitness(bookId, witnessId) {
  return deleteWitnessViaLedger(bookId, witnessId, 'author');
}

// ---------- Belief Operations (Ledger-Backed) ----------

function commitBeliefViaLedger(bookId, input = {}, actor = 'author') {
  const bid = ensureBook(bookId);
  const change = normalizeBeliefChange(bid, {
    change_kind: 'belief_update',
    ...input,
  });
  const payload = change.new_value;
  const branchId = input.branch_id !== undefined && input.branch_id !== null && input.branch_id !== ''
    ? ensureBranch(bid, input.branch_id, 'branch_id').id
    : null;
  const charRow = ensureCharacter(bid, payload.character_id, 'character_id');

  return db.transaction(() => {
    const ledger = require('./storyLedger');
    const commitRes = ledger.commitEventInTransaction(bid, {
      title: text(input.event_title) || `更新角色认知：${charRow.name} · ${payload.fact_key}`,
      summary: payload.belief_claim || payload.note || `${charRow.name} 对 ${payload.fact_key} 的认知更新为 ${payload.status}`,
      chapter_id: payload.effective_chapter_id,
      story_time_order: payload.story_time_order,
      branch_id: branchId,
      origin: text(input.origin) || 'manual',
      changes: [change],
    }, actor, { checkOld: false, skipWorldRules: true, branchId });

    let belief = null;
    if (branchId === null) {
      belief = db.get(
        `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
         FROM character_beliefs cb
         JOIN characters c ON c.id = cb.character_id
         LEFT JOIN characters ac ON ac.id = cb.about_character_id
         WHERE cb.book_id = ? AND cb.character_id = ? AND cb.belief_order = ?
           AND cb.about_character_id IS ? AND cb.fact_key = ? AND cb.branch_id IS NULL
         ORDER BY cb.last_event_id = ? DESC, cb.version DESC, cb.id DESC LIMIT 1`,
        [bid, payload.character_id, payload.belief_order, payload.about_character_id, payload.fact_key, commitRes.event.id]
      );
    } else {
      // Branch-scoped belief is stored with branch_id for isolated branch lookups while never touching canon
      belief = upsertBeliefRowInProjection(bid, payload, commitRes.event.id, {
        chapter_id: payload.effective_chapter_id,
        story_time_order: payload.story_time_order,
        branch_id: branchId,
      });
    }
    return {
      belief: belief && !belief.secret_keywords ? decorateBelief(belief) : belief,
      event: commitRes.event,
      event_id: commitRes.event.id,
    };
  });
}

function upsertBelief(bookId, input = {}) {
  return commitBeliefViaLedger(bookId, input, 'author').belief;
}

function upsertSecondOrderBelief(bookId, input = {}) {
  const bid = ensureBook(bookId);
  const aboutCharId = input.about_character_id !== undefined ? input.about_character_id : input.target_character_id;
  if (aboutCharId === undefined || aboutCharId === null || aboutCharId === '') {
    throw new DomainError('VALIDATION_ERROR', '二阶认知必须提供 about_character_id', 400, { field: 'about_character_id' });
  }
  const attributedStatus = text(input.attributed_status);
  if (!BELIEF_STATUSES.has(attributedStatus)) {
    throw new DomainError('VALIDATION_ERROR', `attributed_status 必须是 ${[...BELIEF_STATUSES].join('/')}`, 400, { field: 'attributed_status' });
  }
  return commitBeliefViaLedger(bid, {
    ...input,
    belief_order: 2,
    about_character_id: aboutCharId,
    attributed_status: attributedStatus,
    status: text(input.status) || 'known',
  }, 'author');
}

function getSecondOrderBeliefs(bookId, filters = {}) {
  return listBeliefs(bookId, {
    ...filters,
    belief_order: 2,
    latest_only: filters.latest_only !== undefined ? filters.latest_only : true,
  });
}

function listBeliefHistory(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const clauses = ['cb.book_id = ?'];
  const params = [bid];
  const rawBranchId = filters.branch_id !== undefined ? filters.branch_id : filters.branchId;
  const branch = rawBranchId !== undefined && rawBranchId !== null && rawBranchId !== ''
    ? ensureBranch(bid, rawBranchId, 'branch_id')
    : null;
  if (branch) {
    clauses.push('(cb.branch_id IS NULL OR cb.branch_id = ?)');
    params.push(branch.id);
  } else {
    clauses.push('cb.branch_id IS NULL');
  }
  if (filters.character_id !== undefined && filters.character_id !== '') {
    clauses.push('cb.character_id = ?');
    params.push(positiveId(filters.character_id, 'character_id'));
  }
  if (filters.fact_key) {
    clauses.push('cb.fact_key = ?');
    params.push(text(filters.fact_key));
  }
  if (filters.belief_order !== undefined && filters.belief_order !== '') {
    const order = Number(filters.belief_order);
    if (order !== 1 && order !== 2) {
      throw new DomainError('VALIDATION_ERROR', 'belief_order 必须是 1 或 2', 400, { field: 'belief_order' });
    }
    clauses.push('cb.belief_order = ?');
    params.push(order);
  }
  if (filters.about_character_id !== undefined && filters.about_character_id !== '') {
    clauses.push('cb.about_character_id = ?');
    params.push(positiveId(filters.about_character_id, 'about_character_id'));
  }
  return db.all(
    `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
     FROM character_beliefs cb
     JOIN characters c ON c.id = cb.character_id
     LEFT JOIN characters ac ON ac.id = cb.about_character_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY cb.character_id, cb.belief_order, COALESCE(cb.about_character_id, 0), cb.fact_key, cb.version ASC, cb.id ASC`,
    params
  ).map(decorateBelief);
}

function listBeliefs(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const rawBranchId = filters.branch_id !== undefined ? filters.branch_id : filters.branchId;
  const branch = rawBranchId !== undefined && rawBranchId !== null && rawBranchId !== ''
    ? ensureBranch(bid, rawBranchId, 'branch_id')
    : null;
  const clauses = ['cb.book_id = ?'];
  const params = [bid];
  if (branch) {
    clauses.push('(cb.branch_id IS NULL OR cb.branch_id = ?)');
    params.push(branch.id);
  } else {
    clauses.push('cb.branch_id IS NULL');
  }
  if (filters.character_id !== undefined && filters.character_id !== '') {
    clauses.push('cb.character_id = ?');
    params.push(positiveId(filters.character_id, 'character_id'));
  }
  if (filters.belief_order !== undefined && filters.belief_order !== '') {
    const order = Number(filters.belief_order);
    if (order !== 1 && order !== 2) {
      throw new DomainError('VALIDATION_ERROR', 'belief_order 必须是 1 或 2', 400, { field: 'belief_order' });
    }
    clauses.push('cb.belief_order = ?');
    params.push(order);
  }
  if (filters.about_character_id !== undefined && filters.about_character_id !== '') {
    clauses.push('cb.about_character_id = ?');
    params.push(positiveId(filters.about_character_id, 'about_character_id'));
  }
  if (filters.status) {
    const status = text(filters.status);
    if (!BELIEF_STATUSES.has(status)) {
      throw new DomainError('VALIDATION_ERROR', 'status 无效', 400, { field: 'status' });
    }
    clauses.push('cb.status = ?');
    params.push(status);
  }
  if (filters.subject_kind) {
    const kind = text(filters.subject_kind);
    if (!SUBJECT_KINDS.has(kind)) {
      throw new DomainError('VALIDATION_ERROR', 'subject_kind 无效', 400, { field: 'subject_kind' });
    }
    clauses.push('cb.subject_kind = ?');
    params.push(kind);
  }
  if (filters.subject_ref) {
    clauses.push('cb.subject_ref = ?');
    params.push(text(filters.subject_ref));
  }
  if (filters.fact_key) {
    clauses.push('cb.fact_key = ?');
    params.push(text(filters.fact_key));
  }
  if (filters.source_event_id !== undefined && filters.source_event_id !== '') {
    clauses.push('cb.source_event_id = ?');
    params.push(positiveId(filters.source_event_id, 'source_event_id'));
  }

  let rows = db.all(
    `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
     FROM character_beliefs cb
     JOIN characters c ON c.id = cb.character_id
     LEFT JOIN characters ac ON ac.id = cb.about_character_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY cb.character_id, cb.id`,
    params
  );

  const asOfChapter = filters.as_of_chapter_id !== undefined && filters.as_of_chapter_id !== ''
    ? filters.as_of_chapter_id
    : (filters.chapter_id !== undefined && filters.chapter_id !== '' ? filters.chapter_id : null);
  const storyTimeOrder = optionalFiniteNumber(
    filters.story_time_order !== undefined ? filters.story_time_order : filters.storyTimeOrder,
    'story_time_order'
  );
  const latestOnly = filters.latest_only === true || filters.latest_only === 'true' || filters.latest_only === '1'
    || asOfChapter != null || storyTimeOrder != null;

  if (latestOnly) {
    const allowedSet = asOfChapter != null ? buildAllowedChapterSet(bid, asOfChapter) : null;
    const chapterRanks = new Map(
      listChapterPositions(bid).map((ch, idx) => [Number(ch.id), ch.global_ordinal ?? idx + 1])
    );
    rows = resolveActiveBeliefs(rows, chapterRanks, { allowedSet, storyTimeOrder });
  }

  return rows.map(decorateBelief);
}

function getBelief(bookId, beliefId) {
  const bid = ensureBook(bookId);
  const id = positiveId(beliefId, 'belief_id');
  const row = db.get(
    `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
     FROM character_beliefs cb
     JOIN characters c ON c.id = cb.character_id
     LEFT JOIN characters ac ON ac.id = cb.about_character_id
     WHERE cb.id = ? AND cb.book_id = ?`,
    [id, bid]
  );
  if (!row) throw new DomainError('BELIEF_NOT_FOUND', '角色认知记录不存在', 404);
  return decorateBelief(row);
}

function deleteBeliefViaLedger(bookId, beliefId, actor = 'author') {
  const bid = ensureBook(bookId);
  const id = positiveId(beliefId, 'belief_id');
  const existing = db.get('SELECT * FROM character_beliefs WHERE id = ? AND book_id = ?', [id, bid]);
  if (!existing) throw new DomainError('BELIEF_NOT_FOUND', '角色认知记录不存在', 404);

  return db.transaction(() => {
    const ledger = require('./storyLedger');
    const commitRes = ledger.commitEventInTransaction(bid, {
      title: `删除角色认知：${existing.fact_key}`,
      summary: `移除角色 #${existing.character_id} 对 ${existing.fact_key} 的认知记录 #${id}`,
      chapter_id: existing.effective_chapter_id || existing.updated_chapter_id || null,
      story_time_order: existing.story_time_order,
      branch_id: existing.branch_id,
      origin: 'manual',
      changes: [{
        change_kind: 'belief_update',
        subject_ref: String(existing.character_id),
        field_key: existing.fact_key,
        old_value: decorateBelief(existing),
        new_value: {
          op: 'delete',
          belief_id: id,
          character_id: existing.character_id,
          fact_key: existing.fact_key,
          belief_order: existing.belief_order || 1,
          about_character_id: existing.about_character_id,
        },
      }],
    }, actor, { checkOld: false, skipWorldRules: true, branchId: existing.branch_id });

    if (existing.branch_id != null) {
      db.run('DELETE FROM character_beliefs WHERE id = ? AND book_id = ?', [id, bid]);
    }
    return { deleted: true, id, event_id: commitRes.event.id };
  });
}

function deleteBelief(bookId, beliefId) {
  return deleteBeliefViaLedger(bookId, beliefId, 'author');
}

function revealFactToCharacter(bookId, input = {}, actor = 'author') {
  const bid = ensureBook(bookId);
  const char = ensureCharacter(bid, input.character_id, 'character_id');
  const revealer = input.revealer_character_id !== undefined && input.revealer_character_id !== null && input.revealer_character_id !== ''
    ? ensureCharacter(bid, input.revealer_character_id, 'revealer_character_id')
    : null;
  const event = input.event_id !== undefined && input.event_id !== null && input.event_id !== ''
    ? ensureEvent(bid, input.event_id, 'event_id')
    : null;
  const chapter = input.chapter_id !== undefined && input.chapter_id !== null && input.chapter_id !== ''
    ? ensureChapter(bid, input.chapter_id, 'chapter_id')
    : (event && event.chapter_id ? { id: Number(event.chapter_id) } : null);
  const branch = input.branch_id !== undefined && input.branch_id !== null && input.branch_id !== ''
    ? ensureBranch(bid, input.branch_id, 'branch_id')
    : (event && event.branch_id != null ? { id: Number(event.branch_id) } : null);
  const branchId = branch ? branch.id : null;
  const storyTimeOrder = input.story_time_order !== undefined && input.story_time_order !== null && input.story_time_order !== ''
    ? optionalFiniteNumber(input.story_time_order, 'story_time_order')
    : (event && event.story_time_order != null ? Number(event.story_time_order) : null);

  const subjectKind = text(input.subject_kind) || (event ? 'event' : 'fact');
  const subjectRef = text(input.subject_ref) || (event ? String(event.id) : '');
  const factKey = text(input.fact_key) || (subjectRef ? `${subjectKind}:${subjectRef}` : '');
  if (!factKey) {
    throw new DomainError('VALIDATION_ERROR', '揭示操作必须提供 event_id、fact_key 或 subject_ref', 400);
  }
  const beliefClaim = text(input.belief_claim) || (event ? [event.title, event.summary].filter(Boolean).join('：') : '');
  const witnessRole = text(input.witness_role) || 'reported';
  const visibility = text(input.visibility) || 'public';
  const mutualKnowledge = input.mutual_knowledge !== false;
  const confidence = input.confidence !== undefined ? input.confidence : 1.0;
  const note = text(input.note);

  return db.transaction(() => {
    const ledger = require('./storyLedger');
    const changes = [
      normalizeBeliefChange(bid, {
        change_kind: 'belief_update',
        op: 'reveal',
        character_id: char.id,
        subject_kind: subjectKind,
        subject_ref: subjectRef,
        fact_key: factKey,
        status: 'known',
        belief_order: 1,
        belief_claim: beliefClaim,
        secret_keywords: input.secret_keywords,
        source_event_id: input.source_event_id || (event ? event.id : null),
        effective_chapter_id: chapter ? chapter.id : null,
        story_time_order: storyTimeOrder,
        confidence,
        note,
        revision_reason: 'revealed',
        source_character_id: revealer ? revealer.id : null,
      }),
    ];

    if (revealer && revealer.id !== char.id && mutualKnowledge) {
      // Revealer now knows that recipient knows the fact
      changes.push(normalizeBeliefChange(bid, {
        change_kind: 'belief_update',
        op: 'upsert',
        character_id: revealer.id,
        about_character_id: char.id,
        attributed_status: 'known',
        belief_order: 2,
        subject_kind: subjectKind,
        subject_ref: subjectRef,
        fact_key: factKey,
        status: 'known',
        belief_claim: `${revealer.name}知道${char.name}已知晓「${factKey}」`,
        source_event_id: input.source_event_id || (event ? event.id : null),
        effective_chapter_id: chapter ? chapter.id : null,
        story_time_order: storyTimeOrder,
        confidence: 1.0,
        note,
        revision_reason: 'revealed',
        source_character_id: revealer.id,
      }));
      // Recipient now knows that revealer knows the fact
      changes.push(normalizeBeliefChange(bid, {
        change_kind: 'belief_update',
        op: 'upsert',
        character_id: char.id,
        about_character_id: revealer.id,
        attributed_status: 'known',
        belief_order: 2,
        subject_kind: subjectKind,
        subject_ref: subjectRef,
        fact_key: factKey,
        status: 'known',
        belief_claim: `${char.name}知道${revealer.name}已知晓「${factKey}」`,
        source_event_id: input.source_event_id || (event ? event.id : null),
        effective_chapter_id: chapter ? chapter.id : null,
        story_time_order: storyTimeOrder,
        confidence: 1.0,
        note,
        revision_reason: 'revealed',
        source_character_id: revealer.id,
      }));
    }

    const commitRes = ledger.commitEventInTransaction(bid, {
      title: revealer
        ? `揭示事实：${revealer.name} 告知 ${char.name}（${factKey}）`
        : `揭示事实：${char.name} 获知 ${factKey}`,
      summary: beliefClaim || note || `${char.name} 获知 ${factKey}`,
      chapter_id: chapter ? chapter.id : null,
      story_time_order: storyTimeOrder,
      branch_id: branchId,
      origin: 'manual',
      changes,
    }, actor, { checkOld: false, skipWorldRules: true, branchId });

    let witness = null;
    if (event) {
      const recorded = recordWitnessesInTransaction(
        bid,
        event.id,
        chapter ? chapter.id : null,
        [{
          character_id: char.id,
          witness_role: witnessRole,
          visibility,
          chapter_id: chapter ? chapter.id : null,
          note,
        }],
        { branchId }
      );
      witness = recorded[0] || null;
      if (branchId === null) {
        updateWitnessWatermark(bid, Math.max(event.id, commitRes.event.id));
      }
    }

    if (branchId !== null) {
      for (const ch of changes) {
        applyBeliefProjectionInTransaction(bid, commitRes.event.id, ch, {
          chapter_id: chapter ? chapter.id : null,
          story_time_order: storyTimeOrder,
          branch_id: branchId,
        });
      }
    }

    const belief = decorateBelief(db.get(
      `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
       FROM character_beliefs cb
       JOIN characters c ON c.id = cb.character_id
       LEFT JOIN characters ac ON ac.id = cb.about_character_id
       WHERE cb.book_id = ? AND cb.character_id = ? AND cb.belief_order = 1
         AND cb.about_character_id IS NULL AND cb.fact_key = ? AND cb.branch_id IS ?
       ORDER BY cb.last_event_id = ? DESC, cb.version DESC, cb.id DESC LIMIT 1`,
      [bid, char.id, factKey, branchId, commitRes.event.id]
    ));

    const secondOrderBeliefs = revealer && revealer.id !== char.id && mutualKnowledge
      ? db.all(
        `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
         FROM character_beliefs cb
         JOIN characters c ON c.id = cb.character_id
         LEFT JOIN characters ac ON ac.id = cb.about_character_id
         WHERE cb.book_id = ? AND cb.belief_order = 2 AND cb.fact_key = ?
           AND cb.last_event_id = ? AND cb.branch_id IS ?
         ORDER BY cb.id`,
        [bid, factKey, commitRes.event.id, branchId]
      ).map(decorateBelief)
      : [];

    return {
      witness,
      belief,
      second_order_beliefs: secondOrderBeliefs,
      event: commitRes.event,
      event_id: commitRes.event.id,
    };
  });
}

// ---------- Viewer Epistemic State (Branch-Isolated & 1st/2nd-Order Partitioned) ----------

function getViewerEpistemicState(bookId, viewerCharacterId, options = {}) {
  const bid = ensureBook(bookId);
  const viewer = ensureCharacter(bid, viewerCharacterId, 'viewerCharacterId');
  const allowedSet = options.allowedIdSet instanceof Set
    ? options.allowedIdSet
    : (Array.isArray(options.allowedIds)
      ? new Set(options.allowedIds.map(Number))
      : (options.chapterId != null || options.chapter_id != null
        ? buildAllowedChapterSet(bid, options.chapterId != null ? options.chapterId : options.chapter_id)
        : null));
  const rawSto = options.storyTimeOrder !== undefined ? options.storyTimeOrder : options.story_time_order;
  const storyTimeOrder = rawSto !== undefined && rawSto !== null && rawSto !== ''
    ? Number(rawSto)
    : null;
  const rawBranchId = options.branchId !== undefined ? options.branchId : options.branch_id;
  const branchId = rawBranchId !== undefined && rawBranchId !== null && rawBranchId !== ''
    ? Number(rawBranchId)
    : null;
  const chapterPositions = listChapterPositions(bid);
  const chapterRanks = new Map(chapterPositions.map((ch, idx) => [Number(ch.id), ch.global_ordinal ?? idx + 1]));

  let tombstonedEventIds = null;
  let replacedCanonicalEventIds = null;
  if (branchId != null && Number.isInteger(branchId) && branchId > 0) {
    try {
      tombstonedEventIds = new Set(
        db.all(
          'SELECT canonical_event_id FROM branch_event_tombstones WHERE book_id = ? AND branch_id = ?',
          [bid, branchId]
        ).map(r => Number(r.canonical_event_id))
      );
      replacedCanonicalEventIds = new Set(
        db.all(
          'SELECT replaces_canonical_event_id FROM story_events WHERE book_id = ? AND branch_id = ? AND replaces_canonical_event_id IS NOT NULL',
          [bid, branchId]
        ).map(r => Number(r.replaces_canonical_event_id))
      );
    } catch (_) {
      tombstonedEventIds = new Set();
      replacedCanonicalEventIds = new Set();
    }
  }

  const witnessRows = (branchId != null
    ? db.all(
      `SELECT ew.event_id, ew.witness_role, ew.visibility, ew.chapter_id, ew.branch_id AS witness_branch_id,
              e.chapter_id AS event_chapter_id, e.branch_id AS event_branch_id,
              COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
       FROM event_witnesses ew
       JOIN story_events e ON e.id = ew.event_id
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       WHERE ew.book_id = ? AND ew.character_id = ?
         AND (ew.branch_id IS NULL OR ew.branch_id = ?)
         AND (e.branch_id IS NULL OR e.branch_id = ?)
         AND NOT EXISTS (
           SELECT 1 FROM story_events s
           WHERE s.supersedes_event_id = e.id AND (s.branch_id IS NULL OR s.branch_id = ?)
         )`,
      [bid, viewer.id, branchId, branchId, branchId]
    )
    : db.all(
      `SELECT ew.event_id, ew.witness_role, ew.visibility, ew.chapter_id, ew.branch_id AS witness_branch_id,
              e.chapter_id AS event_chapter_id, e.branch_id AS event_branch_id,
              COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
       FROM event_witnesses ew
       JOIN story_events e ON e.id = ew.event_id
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       WHERE ew.book_id = ? AND ew.character_id = ?
         AND ew.branch_id IS NULL
         AND e.branch_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM story_events s
           WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL
         )`,
      [bid, viewer.id]
    )
  ).filter(row => {
    if (branchId != null && row.event_branch_id == null) {
      const eid = Number(row.event_id);
      if (tombstonedEventIds && tombstonedEventIds.has(eid)) return false;
      if (replacedCanonicalEventIds && replacedCanonicalEventIds.has(eid)) return false;
    }
    if (storyTimeOrder != null && row.effective_story_time_order != null && Number(row.effective_story_time_order) > storyTimeOrder) {
      return false;
    }
    if (!allowedSet) return true;
    const ch = row.chapter_id != null ? Number(row.chapter_id) : (row.event_chapter_id != null ? Number(row.event_chapter_id) : null);
    return ch == null || allowedSet.has(ch);
  });

  let beliefRows;
  if (branchId != null) {
    // Replay canonical + branch overlay via temporalState so tombstones & branch replacements apply cleanly
    const temporalState = require('./temporalState');
    const snapshot = temporalState.getAsOfState(bid, {
      branch_id: branchId,
      ...(storyTimeOrder != null ? { story_time_order: storyTimeOrder } : {}),
    });
    const replayed = (snapshot.beliefs || [])
      .filter(b => Number(b.character_id) === Number(viewer.id))
      .map(decorateBelief);
    const replayedKeys = new Set(replayed.map(beliefCompositeKey));
    // Preserve untimed/global canonical beliefs (e.g. secret_keywords ignorance guards with no chapter/story_time cutoff)
    // unless explicitly overridden in the branch or tied to a tombstoned/replaced event
    const globalCanonBeliefs = db.all(
      `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
       FROM character_beliefs cb
       JOIN characters c ON c.id = cb.character_id
       LEFT JOIN characters ac ON ac.id = cb.about_character_id
       WHERE cb.book_id = ? AND cb.character_id = ? AND cb.branch_id IS NULL
         AND cb.effective_chapter_id IS NULL AND cb.updated_chapter_id IS NULL AND cb.story_time_order IS NULL
       ORDER BY cb.id`,
      [bid, viewer.id]
    )
      .map(decorateBelief)
      .filter(b => {
        if (replayedKeys.has(beliefCompositeKey(b))) return false;
        if (b.source_event_id != null) {
          const sid = Number(b.source_event_id);
          if (tombstonedEventIds && tombstonedEventIds.has(sid)) return false;
          if (replacedCanonicalEventIds && replacedCanonicalEventIds.has(sid)) return false;
        }
        return true;
      });
    beliefRows = resolveActiveBeliefs([...globalCanonBeliefs, ...replayed], chapterRanks, {
      allowedSet,
      storyTimeOrder,
    }).map(decorateBelief);
  } else {
    const rawBeliefRows = db.all(
      `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
       FROM character_beliefs cb
       JOIN characters c ON c.id = cb.character_id
       LEFT JOIN characters ac ON ac.id = cb.about_character_id
       WHERE cb.book_id = ? AND cb.character_id = ? AND cb.branch_id IS NULL
       ORDER BY cb.id`,
      [bid, viewer.id]
    );
    beliefRows = resolveActiveBeliefs(rawBeliefRows, chapterRanks, {
      allowedSet,
      storyTimeOrder,
    }).map(decorateBelief);
  }

  const witnessedEventIds = new Set(witnessRows.map(r => Number(r.event_id)));
  const hiddenEventIds = new Set();
  const knownRelationIds = new Set();
  const hiddenRelationIds = new Set();
  const hiddenStateKeys = new Set();
  const hiddenEntityStateKeys = new Set();
  const hiddenOffscreenEventIds = new Set();
  const discoveredOffscreenEventIds = new Set();
  const secretKeywordSet = new Set();
  const falseBeliefs = [];
  const suspectedBeliefs = [];
  const knownBeliefs = [];
  const unknownBeliefs = [];
  const secondOrderBeliefs = [];

  const minSalience = options.minSalience !== undefined && options.minSalience !== null
    ? Number(options.minSalience)
    : null;
  const currentDay = options.currentDay !== undefined && options.currentDay !== null
    ? Number(options.currentDay)
    : null;

  for (const b of beliefRows) {
    // Strictly partition 2nd-order beliefs so they NEVER leak into 1st-order arrays or secretKeywords
    if (Number(b.belief_order || 1) === 2) {
      secondOrderBeliefs.push(b);
      continue;
    }

    const effectiveSalience = currentDay != null
      ? computeMemorySalience({
        salience: b.salience,
        decayRate: b.decay_rate,
        lastRecalledDay: b.last_recalled_day,
        currentDay,
      })
      : (b.salience !== undefined && b.salience !== null ? Number(b.salience) : 1.0);
    const enrichedBelief = { ...b, effective_salience: effectiveSalience };

    if (minSalience != null && b.status === 'known' && effectiveSalience < minSalience) {
      // Low-salience faded memory drops from active recall without modifying objective facts or becoming a secret leak
      continue;
    }

    if (b.status === 'false_belief') falseBeliefs.push(enrichedBelief);
    else if (b.status === 'suspected') suspectedBeliefs.push(enrichedBelief);
    else if (b.status === 'known') knownBeliefs.push(enrichedBelief);
    else if (b.status === 'unknown') unknownBeliefs.push(enrichedBelief);

    if (b.status === 'unknown' || b.status === 'false_belief') {
      for (const kw of (b.secret_keywords || [])) {
        if (kw) secretKeywordSet.add(kw);
      }
    }

    if (b.subject_kind === 'event' && b.subject_ref) {
      const eid = Number(b.subject_ref);
      if (Number.isInteger(eid) && eid > 0) {
        if (b.status === 'known' || b.status === 'suspected') witnessedEventIds.add(eid);
        else hiddenEventIds.add(eid);
      }
    } else if (b.subject_kind === 'relation' && b.subject_ref) {
      if (b.status === 'known' || b.status === 'suspected') knownRelationIds.add(b.subject_ref);
      else hiddenRelationIds.add(b.subject_ref);
    } else if (b.subject_kind === 'character_state' && b.subject_ref) {
      if (b.status === 'unknown' || b.status === 'false_belief') hiddenStateKeys.add(b.subject_ref);
    } else if (b.subject_kind === 'world_entity_state' && b.subject_ref) {
      if (b.status === 'unknown' || b.status === 'false_belief') hiddenEntityStateKeys.add(b.subject_ref);
    }

    if (String(b.fact_key || '').startsWith('offscreen_event:') && (b.status === 'known' || b.status === 'suspected')) {
      const oid = Number(String(b.fact_key).slice('offscreen_event:'.length));
      if (Number.isInteger(oid) && oid > 0) discoveredOffscreenEventIds.add(oid);
    }
  }

  // Isolate undiscovered offscreen_events and their entity/state deltas in POV mode
  try {
    const offscreenRows = branchId != null
      ? db.all(
        `SELECT id, actor_type, actor_id, location_id, participants_json, state_deltas_json, resource_deltas_json, visibility
         FROM offscreen_events
         WHERE book_id = ? AND (branch_id IS NULL OR branch_id = ?) AND origin = 'offscreen'`,
        [bid, branchId]
      )
      : db.all(
        `SELECT id, actor_type, actor_id, location_id, participants_json, state_deltas_json, resource_deltas_json, visibility
         FROM offscreen_events
         WHERE book_id = ? AND branch_id IS NULL AND origin = 'offscreen'`,
        [bid]
      );
    if (offscreenRows.length) {
      const clueRows = db.all(
        'SELECT offscreen_event_id, discovered_by_json FROM offscreen_clues WHERE book_id = ?',
        [bid]
      );
      for (const c of clueRows) {
        const list = parseJson(c.discovered_by_json) || [];
        if (Array.isArray(list) && list.map(Number).includes(Number(viewer.id))) {
          discoveredOffscreenEventIds.add(Number(c.offscreen_event_id));
        }
      }
      for (const oe of offscreenRows) {
        const oeId = Number(oe.id);
        const participants = parseJson(oe.participants_json) || [];
        const isParticipant = Array.isArray(participants) && participants.some(p => {
          if (typeof p === 'number' || typeof p === 'string') return Number(p) === Number(viewer.id);
          return p && p.actor_type === 'character' && Number(p.actor_id) === Number(viewer.id);
        });
        const isSelf = oe.actor_type === 'character' && Number(oe.actor_id) === Number(viewer.id);
        if (isSelf || isParticipant || discoveredOffscreenEventIds.has(oeId)) continue;
        hiddenOffscreenEventIds.add(oeId);
        const stateDeltas = parseJson(oe.state_deltas_json) || {};
        const resourceDeltas = parseJson(oe.resource_deltas_json) || {};
        const entityId = oe.actor_type === 'faction' ? oe.actor_id : oe.location_id;
        if (entityId != null) {
          for (const fk of Object.keys(stateDeltas)) {
            hiddenEntityStateKeys.add(`${entityId}:${fk}`);
          }
          for (const fk of Object.keys(resourceDeltas)) {
            hiddenEntityStateKeys.add(`${entityId}:${fk}`);
          }
        }
      }
    }
  } catch (_) {
    // Table may not exist in legacy test fixtures before migration 048
  }

  for (const hid of hiddenEventIds) witnessedEventIds.delete(hid);

  return {
    bookId: bid,
    viewerCharacterId: viewer.id,
    viewerName: viewer.name,
    branchId,
    witnessedEventIds,
    hiddenEventIds,
    knownRelationIds,
    hiddenRelationIds,
    hiddenStateKeys,
    hiddenEntityStateKeys,
    hiddenOffscreenEventIds,
    discoveredOffscreenEventIds,
    secretKeywords: [...secretKeywordSet],
    falseBeliefs,
    suspectedBeliefs,
    knownBeliefs,
    unknownBeliefs,
    secondOrderBeliefs,
    allBeliefs: beliefRows.filter(b => Number(b.belief_order || 1) === 1),
  };
}

function isRelationVisibleToViewer(relationRow, viewerState) {
  if (!viewerState) return true;
  const publicId = relationRow.public_id || relationRow.sourceId;
  if (publicId && viewerState.hiddenRelationIds.has(publicId)) return false;
  if (relationRow.secrecy === 'secret') {
    return Boolean(publicId && viewerState.knownRelationIds.has(publicId));
  }
  return true;
}

function isEventVisibleToViewer(eventId, viewerState) {
  if (!viewerState) return true;
  const eid = Number(eventId);
  if (!Number.isInteger(eid) || eid <= 0) return false;
  if (viewerState.hiddenEventIds.has(eid)) return false;
  return viewerState.witnessedEventIds.has(eid);
}

// ---------- Epistemic Gap & Dramatic Irony Analysis ----------

function loadEpistemicSnapshot(bookId, options = {}) {
  const bid = ensureBook(bookId);
  const rawBranchId = options.branch_id !== undefined ? options.branch_id : options.branchId;
  const branch = rawBranchId !== undefined && rawBranchId !== null && rawBranchId !== ''
    ? ensureBranch(bid, rawBranchId, 'branch_id')
    : null;
  const branchId = branch ? branch.id : null;
  const rawChapterId = options.chapter_id !== undefined ? options.chapter_id : options.chapterId;
  const allowedSet = rawChapterId !== undefined && rawChapterId !== null && rawChapterId !== ''
    ? buildAllowedChapterSet(bid, rawChapterId)
    : null;
  const storyTimeOrder = optionalFiniteNumber(
    options.story_time_order !== undefined ? options.story_time_order : options.storyTimeOrder,
    'story_time_order'
  );
  const chapterRanks = new Map(
    listChapterPositions(bid).map((ch, idx) => [Number(ch.id), ch.global_ordinal ?? idx + 1])
  );
  const characters = db.all('SELECT id, name, role FROM characters WHERE book_id = ? ORDER BY id', [bid]);
  const charById = new Map(characters.map(c => [Number(c.id), c]));

  let activeBeliefs;
  let activeWitnesses;
  if (branchId != null) {
    const temporalState = require('./temporalState');
    const snap = temporalState.getAsOfState(bid, {
      branch_id: branchId,
      ...(rawChapterId != null && rawChapterId !== '' ? { chapter_id: rawChapterId } : {}),
      ...(storyTimeOrder != null ? { story_time_order: storyTimeOrder } : {}),
    });
    activeBeliefs = resolveActiveBeliefs((snap.beliefs || []).map(decorateBelief), chapterRanks, {
      allowedSet,
      storyTimeOrder,
    }).map(decorateBelief);
    activeWitnesses = snap.witnesses || [];
  } else {
    const rawBeliefs = db.all(
      `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
       FROM character_beliefs cb
       JOIN characters c ON c.id = cb.character_id
       LEFT JOIN characters ac ON ac.id = cb.about_character_id
       WHERE cb.book_id = ? AND cb.branch_id IS NULL
       ORDER BY cb.id`,
      [bid]
    );
    activeBeliefs = resolveActiveBeliefs(rawBeliefs, chapterRanks, {
      allowedSet,
      storyTimeOrder,
    }).map(decorateBelief);

    activeWitnesses = db.all(
      `SELECT ew.*, c.name AS character_name, e.chapter_id AS event_chapter_id,
              COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
       FROM event_witnesses ew
       JOIN characters c ON c.id = ew.character_id
       JOIN story_events e ON e.id = ew.event_id
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       WHERE ew.book_id = ? AND ew.branch_id IS NULL AND e.branch_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
       ORDER BY ew.id`,
      [bid]
    ).filter(w => {
      if (storyTimeOrder != null && w.effective_story_time_order != null && Number(w.effective_story_time_order) > storyTimeOrder) {
        return false;
      }
      if (!allowedSet) return true;
      const ch = w.chapter_id != null ? Number(w.chapter_id) : (w.event_chapter_id != null ? Number(w.event_chapter_id) : null);
      return ch == null || allowedSet.has(ch);
    });
  }

  return {
    bid,
    branchId,
    allowedSet,
    storyTimeOrder,
    characters,
    charById,
    activeBeliefs,
    activeWitnesses,
  };
}

function buildActualKnowledgeIndex(activeBeliefs, activeWitnesses) {
  // fact_key -> Map(characterId -> { status, source, belief, witness })
  const byFact = new Map();
  const ensureFact = fk => {
    if (!byFact.has(fk)) byFact.set(fk, new Map());
    return byFact.get(fk);
  };

  for (const w of activeWitnesses) {
    const fk = `event:${w.event_id}`;
    const map = ensureFact(fk);
    const cid = Number(w.character_id);
    if (!map.has(cid)) {
      map.set(cid, { status: 'known', source: 'witness', belief: null, witness: w });
    }
  }
  for (const b of activeBeliefs) {
    if (Number(b.belief_order || 1) !== 1) continue;
    const map = ensureFact(b.fact_key);
    const cid = Number(b.character_id);
    const prev = map.get(cid);
    map.set(cid, {
      status: b.status,
      source: 'belief',
      belief: b,
      witness: prev ? prev.witness : null,
    });
  }
  return byFact;
}

function computeEpistemicGap(bookId, options = {}) {
  const snap = loadEpistemicSnapshot(bookId, options);
  const filterCharIds = options.character_ids
    ? new Set(
      (Array.isArray(options.character_ids) ? options.character_ids : String(options.character_ids).split(','))
        .map(v => Number(v))
        .filter(n => Number.isInteger(n) && n > 0)
    )
    : null;
  const filterFactKey = options.fact_key ? text(options.fact_key) : null;

  const actualByFact = buildActualKnowledgeIndex(snap.activeBeliefs, snap.activeWitnesses);
  const secondOrderBeliefs = snap.activeBeliefs.filter(b => Number(b.belief_order || 1) === 2);

  const gaps = [];

  // 1. False second-order attributions: A attributes status S to B on fact F, but B's actual status != S
  for (const b2 of secondOrderBeliefs) {
    if (filterFactKey && b2.fact_key !== filterFactKey) continue;
    if (filterCharIds && !filterCharIds.has(Number(b2.character_id)) && !filterCharIds.has(Number(b2.about_character_id))) {
      continue;
    }
    const factMap = actualByFact.get(b2.fact_key);
    const actualEntry = factMap ? factMap.get(Number(b2.about_character_id)) : null;
    const actualStatus = actualEntry ? actualEntry.status : 'unknown';
    if (actualStatus !== b2.attributed_status) {
      const holder = snap.charById.get(Number(b2.character_id));
      const target = snap.charById.get(Number(b2.about_character_id));
      gaps.push({
        gap_type: 'false_second_order_attribution',
        fact_key: b2.fact_key,
        holder_character_id: Number(b2.character_id),
        holder_name: holder ? holder.name : b2.character_name || '',
        about_character_id: Number(b2.about_character_id),
        about_character_name: target ? target.name : b2.about_character_name || '',
        attributed_status: b2.attributed_status,
        actual_status: actualStatus,
        belief_id: b2.id,
        belief_claim: b2.belief_claim || '',
      });
    }
  }

  // 2. Asymmetric secrets & mutual ignorance across characters on tracked facts
  const targetChars = filterCharIds
    ? snap.characters.filter(c => filterCharIds.has(Number(c.id)))
    : snap.characters;

  for (const [factKey, charMap] of actualByFact) {
    if (filterFactKey && factKey !== filterFactKey) continue;
    const knowers = [];
    const ignorant = [];
    for (const ch of targetChars) {
      const entry = charMap.get(Number(ch.id));
      const st = entry ? entry.status : 'unknown';
      if (st === 'known') {
        knowers.push({ character_id: ch.id, name: ch.name, status: st });
      } else if (st === 'unknown' || st === 'false_belief') {
        ignorant.push({ character_id: ch.id, name: ch.name, status: st });
      }
    }
    if (knowers.length > 0 && ignorant.length > 0) {
      gaps.push({
        gap_type: 'asymmetric_secret',
        fact_key: factKey,
        knowers,
        ignorant,
      });
    } else if (knowers.length === 0 && targetChars.length >= 2 && charMap.size >= 2) {
      const allIgnorant = [...charMap.values()].every(e => e.status === 'unknown' || e.status === 'false_belief');
      if (allIgnorant) {
        gaps.push({
          gap_type: 'mutual_ignorance',
          fact_key: factKey,
          characters: [...charMap.entries()].map(([cid, e]) => ({
            character_id: cid,
            name: snap.charById.get(cid)?.name || '',
            status: e.status,
          })),
        });
      }
    }
  }

  return {
    book_id: snap.bid,
    branch_id: snap.branchId,
    story_time_order: snap.storyTimeOrder,
    gaps,
    summary: {
      total: gaps.length,
      false_second_order_attribution: gaps.filter(g => g.gap_type === 'false_second_order_attribution').length,
      asymmetric_secret: gaps.filter(g => g.gap_type === 'asymmetric_secret').length,
      mutual_ignorance: gaps.filter(g => g.gap_type === 'mutual_ignorance').length,
    },
  };
}

function computeDramaticIrony(bookId, options = {}) {
  const gapReport = computeEpistemicGap(bookId, options);
  const snap = loadEpistemicSnapshot(bookId, options);
  const ironyItems = [];

  // 1. First-order false beliefs (audience knows canon differs from what character firmly believes)
  for (const b of snap.activeBeliefs) {
    if (Number(b.belief_order || 1) !== 1 || b.status !== 'false_belief') continue;
    ironyItems.push({
      irony_type: 'first_order_false_belief',
      fact_key: b.fact_key,
      character_id: Number(b.character_id),
      character_name: b.character_name || snap.charById.get(Number(b.character_id))?.name || '',
      belief_id: b.id,
      belief_claim: b.belief_claim || '',
      severity: 'high',
    });
  }

  // 2. False 2nd-order attributions (deception / covert witness irony)
  for (const g of gapReport.gaps) {
    if (g.gap_type === 'false_second_order_attribution') {
      ironyItems.push({
        irony_type: 'false_second_order_attribution',
        fact_key: g.fact_key,
        holder_character_id: g.holder_character_id,
        holder_name: g.holder_name,
        about_character_id: g.about_character_id,
        about_character_name: g.about_character_name,
        attributed_status: g.attributed_status,
        actual_status: g.actual_status,
        belief_id: g.belief_id,
        severity: 'high',
      });
    } else if (g.gap_type === 'asymmetric_secret') {
      ironyItems.push({
        irony_type: 'asymmetric_secret',
        fact_key: g.fact_key,
        knowers: g.knowers,
        ignorant: g.ignorant,
        severity: 'medium',
      });
    } else if (g.gap_type === 'mutual_ignorance') {
      ironyItems.push({
        irony_type: 'mutual_ignorance',
        fact_key: g.fact_key,
        characters: g.characters,
        severity: 'low',
      });
    }
  }

  return {
    book_id: snap.bid,
    branch_id: snap.branchId,
    story_time_order: snap.storyTimeOrder,
    items: ironyItems,
    summary: {
      total: ironyItems.length,
      first_order_false_belief: ironyItems.filter(i => i.irony_type === 'first_order_false_belief').length,
      false_second_order_attribution: ironyItems.filter(i => i.irony_type === 'false_second_order_attribution').length,
      asymmetric_secret: ironyItems.filter(i => i.irony_type === 'asymmetric_secret').length,
      mutual_ignorance: ironyItems.filter(i => i.irony_type === 'mutual_ignorance').length,
    },
  };
}

// ---------- Knowledge Matrix (Temporal, Branch-Aware, Provenance-Rich) ----------

function getKnowledgeMatrix(bookId, options = {}) {
  const snap = loadEpistemicSnapshot(bookId, options);
  const bid = snap.bid;
  const filterCharId = options.character_id !== undefined && options.character_id !== ''
    ? positiveId(options.character_id, 'character_id')
    : null;
  const targetCharacters = filterCharId
    ? snap.characters.filter(c => c.id === filterCharId)
    : snap.characters;

  const secretRelations = db.all(
    `SELECT r.public_id, r.secrecy, r.lifecycle, r.note, r.strength, r.polarity,
            a.name AS a_name, b.name AS b_name, t.forward_label
     FROM character_relations r
     JOIN characters a ON a.id = r.endpoint_a
     JOIN characters b ON b.id = r.endpoint_b
     JOIN relation_type_definitions t ON t.id = r.relation_type_id
     WHERE r.book_id = ? AND r.secrecy = 'secret'
     ORDER BY r.public_id`,
    [bid]
  );

  const eventLimit = Math.max(1, Math.min(200, Number(options.event_limit) || 50));
  const rawEvents = (snap.branchId != null
    ? db.all(
      `SELECT e.id, e.title, e.summary, e.chapter_id, e.importance, e.branch_id,
              COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
       FROM story_events e
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       WHERE e.book_id = ? AND (e.branch_id IS NULL OR e.branch_id = ?)
         AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND (s.branch_id IS NULL OR s.branch_id = ?))
         AND NOT (
           EXISTS (SELECT 1 FROM story_event_changes ec WHERE ec.event_id = e.id AND ec.change_kind = 'belief_update')
           AND NOT EXISTS (SELECT 1 FROM story_event_changes ec WHERE ec.event_id = e.id AND ec.change_kind != 'belief_update')
         )
         AND NOT EXISTS (
           SELECT 1 FROM story_event_changes ec
           WHERE ec.event_id = e.id AND ec.change_kind = 'plot_event' AND ec.field_key IN ('witness_upsert', 'witness_delete')
         )
       ORDER BY e.id DESC LIMIT ?`,
      [bid, snap.branchId, snap.branchId, eventLimit]
    )
    : db.all(
      `SELECT e.id, e.title, e.summary, e.chapter_id, e.importance, e.branch_id,
              COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
       FROM story_events e
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       WHERE e.book_id = ? AND e.branch_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
         AND NOT (
           EXISTS (SELECT 1 FROM story_event_changes ec WHERE ec.event_id = e.id AND ec.change_kind = 'belief_update')
           AND NOT EXISTS (SELECT 1 FROM story_event_changes ec WHERE ec.event_id = e.id AND ec.change_kind != 'belief_update')
         )
         AND NOT EXISTS (
           SELECT 1 FROM story_event_changes ec
           WHERE ec.event_id = e.id AND ec.change_kind = 'plot_event' AND ec.field_key IN ('witness_upsert', 'witness_delete')
         )
       ORDER BY e.id DESC LIMIT ?`,
      [bid, eventLimit]
    )
  ).filter(e => {
    if (snap.storyTimeOrder != null && e.effective_story_time_order != null && Number(e.effective_story_time_order) > snap.storyTimeOrder) {
      return false;
    }
    if (snap.allowedSet && e.chapter_id != null && !snap.allowedSet.has(Number(e.chapter_id))) {
      return false;
    }
    return true;
  }).reverse();

  const firstOrderBeliefs = snap.activeBeliefs.filter(b => Number(b.belief_order || 1) === 1);
  const secondOrderBeliefs = snap.activeBeliefs.filter(b => Number(b.belief_order || 1) === 2);

  const beliefMap = new Map();
  for (const b of firstOrderBeliefs) {
    beliefMap.set(`${b.character_id}:${b.fact_key}`, b);
  }
  const witnessMap = new Map();
  for (const w of snap.activeWitnesses) {
    witnessMap.set(`${w.character_id}:${w.event_id}`, w);
  }

  const facts = [];
  const seenFactKeys = new Set();

  for (const r of secretRelations) {
    const factKey = `relation:${r.public_id}`;
    seenFactKeys.add(factKey);
    facts.push({
      fact_key: factKey,
      subject_kind: 'relation',
      subject_ref: r.public_id,
      title: `${r.a_name} ↔ ${r.b_name}（${r.forward_label}）`,
      summary: r.note || `${r.forward_label}（保密关系）`,
      secrecy: r.secrecy,
    });
  }

  for (const e of rawEvents) {
    const factKey = `event:${e.id}`;
    seenFactKeys.add(factKey);
    facts.push({
      fact_key: factKey,
      subject_kind: 'event',
      subject_ref: String(e.id),
      title: e.title,
      summary: e.summary || e.title,
      chapter_id: e.chapter_id,
      importance: e.importance,
    });
  }

  for (const b of firstOrderBeliefs) {
    if (seenFactKeys.has(b.fact_key)) continue;
    seenFactKeys.add(b.fact_key);
    facts.push({
      fact_key: b.fact_key,
      subject_kind: b.subject_kind,
      subject_ref: b.subject_ref,
      title: b.fact_key,
      summary: b.belief_claim || b.note || b.fact_key,
      source_event_id: b.source_event_id,
    });
  }

  const matrix = facts.map(fact => {
    const states = {};
    for (const char of targetCharacters) {
      const belief = beliefMap.get(`${char.id}:${fact.fact_key}`);
      const witness = fact.subject_kind === 'event'
        ? witnessMap.get(`${char.id}:${fact.subject_ref}`)
        : null;
      if (belief) {
        states[char.id] = {
          character_id: char.id,
          character_name: char.name,
          status: belief.status,
          belief_id: belief.id,
          belief_claim: belief.belief_claim,
          witness_role: witness ? witness.witness_role : null,
          visibility: witness ? (witness.visibility || 'public') : null,
          source_event_id: belief.source_event_id,
          updated_chapter_id: belief.updated_chapter_id,
          effective_chapter_id: belief.effective_chapter_id,
          story_time_order: belief.story_time_order,
          version: belief.version,
          confidence: belief.confidence,
          note: belief.note,
          secret_keywords: belief.secret_keywords,
          revision_reason: belief.revision_reason,
          source_character_id: belief.source_character_id,
          supersedes_belief_id: belief.supersedes_belief_id,
          last_event_id: belief.last_event_id,
          derived_from: 'belief',
        };
      } else if (witness) {
        states[char.id] = {
          character_id: char.id,
          character_name: char.name,
          status: 'known',
          belief_id: null,
          belief_claim: '',
          witness_role: witness.witness_role,
          visibility: witness.visibility || 'public',
          source_event_id: Number(fact.subject_ref),
          updated_chapter_id: witness.chapter_id,
          effective_chapter_id: witness.chapter_id,
          story_time_order: witness.effective_story_time_order ?? null,
          version: 1,
          confidence: 1.0,
          note: witness.note || '',
          secret_keywords: [],
          revision_reason: '',
          source_character_id: null,
          supersedes_belief_id: null,
          last_event_id: Number(fact.subject_ref),
          derived_from: 'witness',
        };
      } else {
        states[char.id] = {
          character_id: char.id,
          character_name: char.name,
          status: 'unknown',
          belief_id: null,
          belief_claim: '',
          witness_role: null,
          visibility: null,
          source_event_id: null,
          updated_chapter_id: null,
          effective_chapter_id: null,
          story_time_order: null,
          version: 0,
          confidence: 1.0,
          note: '',
          secret_keywords: [],
          revision_reason: '',
          source_character_id: null,
          supersedes_belief_id: null,
          last_event_id: null,
          derived_from: 'default',
        };
      }
    }
    return { ...fact, states };
  });

  const includeSecondOrder = options.include_second_order === true
    || options.include_second_order === 'true'
    || options.include_second_order === '1';
  const includeGaps = options.include_gaps === true
    || options.include_gaps === 'true'
    || options.include_gaps === '1';

  const result = {
    book_id: bid,
    branch_id: snap.branchId,
    story_time_order: snap.storyTimeOrder,
    characters: targetCharacters,
    facts: matrix,
  };
  if (includeSecondOrder) {
    result.second_order_beliefs = filterCharId
      ? secondOrderBeliefs.filter(b => Number(b.character_id) === filterCharId || Number(b.about_character_id) === filterCharId)
      : secondOrderBeliefs;
  }
  if (includeGaps) {
    result.epistemic_gaps = computeEpistemicGap(bid, options);
    result.dramatic_irony = computeDramaticIrony(bid, options);
  }
  return result;
}

// ---------- Issue #74: Transmissions, Trust Adoption, Correction & Salience Decay ----------

function isDbLike(candidate) {
  return Boolean(candidate && typeof candidate === 'object' && typeof candidate.get === 'function' && typeof candidate.run === 'function');
}

function evaluateTrustAdoption({
  trustScore = 0.5,
  distortionType = 'truthful',
  adoptThreshold = 0.6,
  suspectThreshold = 0.35,
} = {}) {
  const trust = Math.max(0, Math.min(1, Number(trustScore ?? 0.5)));
  const distortion = DISTORTION_TYPES.has(distortionType) ? distortionType : 'truthful';
  if (trust >= adoptThreshold) {
    const isTruthful = distortion === 'truthful';
    const outcome = isTruthful ? 'accepted' : 'false_belief';
    const beliefStatus = isTruthful ? 'known' : 'false_belief';
    const confidence = Math.round(Math.min(1, 0.5 + trust * 0.5) * 10000) / 10000;
    return {
      adopted: 1,
      adoption_outcome: outcome,
      belief_status: beliefStatus,
      adoption_confidence: confidence,
      adoption_reason: `听者对说话者的定向信任度 ${trust.toFixed(2)} >= ${adoptThreshold.toFixed(2)}，采信转述内容（${isTruthful ? '真实转述' : `失真类型=${distortion}，形成误信`}）`,
    };
  }
  if (trust >= suspectThreshold) {
    const confidence = Math.round(trust * 10000) / 10000;
    return {
      adopted: 0,
      adoption_outcome: 'suspected',
      belief_status: 'suspected',
      adoption_confidence: confidence,
      adoption_reason: `听者对说话者的定向信任度 ${trust.toFixed(2)} 处于存疑区间 [${suspectThreshold.toFixed(2)}, ${adoptThreshold.toFixed(2)})，仅记录怀疑`,
    };
  }
  const confidence = Math.round(trust * 10000) / 10000;
  return {
    adopted: 0,
    adoption_outcome: 'rejected',
    belief_status: null,
    adoption_confidence: confidence,
    adoption_reason: `听者对说话者的定向信任度 ${trust.toFixed(2)} < ${suspectThreshold.toFixed(2)}，拒绝采信该转述`,
  };
}

function decorateTransmission(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    book_id: Number(row.book_id),
    branch_id: row.branch_id != null ? Number(row.branch_id) : null,
    speaker_id: Number(row.speaker_id),
    listener_id: Number(row.listener_id),
    source_transmission_id: row.source_transmission_id != null ? Number(row.source_transmission_id) : null,
    world_day: row.world_day != null ? Number(row.world_day) : null,
    world_minute: row.world_minute != null ? Number(row.world_minute) : null,
    chapter_id: row.chapter_id != null ? Number(row.chapter_id) : null,
    story_time_order: row.story_time_order != null ? Number(row.story_time_order) : null,
    source_event_id: row.source_event_id != null ? Number(row.source_event_id) : null,
    speaker_belief_id: row.speaker_belief_id != null ? Number(row.speaker_belief_id) : null,
    trust_score_used: Number(row.trust_score_used ?? 0.5),
    adopted: Number(row.adopted || 0),
    adoption_confidence: Number(row.adoption_confidence ?? 0.5),
  };
}

function recordTransmission(dbOrBookId, bookIdOrInput, maybeInput, maybeActor = 'author') {
  const usingDb = isDbLike(dbOrBookId);
  let bookId;
  let input;
  let actor;
  if (usingDb) {
    if (bookIdOrInput && typeof bookIdOrInput === 'object') {
      input = bookIdOrInput;
      bookId = input.book_id ?? input.bookId;
      actor = typeof maybeInput === 'string' ? maybeInput : 'author';
    } else {
      bookId = bookIdOrInput;
      input = maybeInput || {};
      actor = maybeActor || 'author';
    }
  } else {
    bookId = dbOrBookId;
    input = bookIdOrInput || {};
    actor = typeof maybeInput === 'string' ? maybeInput : 'author';
  }

  const bid = ensureBook(bookId);
  const speaker = ensureCharacter(
    bid,
    input.speaker_id ?? input.speakerId ?? input.speaker_character_id ?? input.speakerCharacterId,
    'speaker_id'
  );
  const listener = ensureCharacter(
    bid,
    input.listener_id ?? input.listenerId ?? input.listener_character_id ?? input.listenerCharacterId,
    'listener_id'
  );
  if (speaker.id === listener.id) {
    throw new DomainError('VALIDATION_ERROR', '说话者与听者不能为同一角色', 400);
  }
  const factKey = text(input.fact_key ?? input.factKey);
  if (!factKey) {
    throw new DomainError('VALIDATION_ERROR', 'fact_key 不能为空', 400, { field: 'fact_key' });
  }
  const sourceType = text(input.source_type ?? input.sourceType) || 'hearsay';
  if (!TRANSMISSION_SOURCE_TYPES.has(sourceType)) {
    throw new DomainError('VALIDATION_ERROR', `source_type 无效：${sourceType}`, 400, { field: 'source_type' });
  }
  const rawDistortion = text(input.distortion_type ?? input.distortionType) || 'truthful';
  const distortionType = rawDistortion === 'none' ? 'truthful' : rawDistortion;
  if (!DISTORTION_TYPES.has(distortionType)) {
    throw new DomainError('VALIDATION_ERROR', `distortion_type 无效：${distortionType}`, 400, { field: 'distortion_type' });
  }
  const rawBranchId = input.branch_id ?? input.branchId;
  const branch = rawBranchId !== undefined && rawBranchId !== null && rawBranchId !== ''
    ? ensureBranch(bid, rawBranchId, 'branch_id')
    : null;
  const branchId = branch ? branch.id : null;

  const rawChapterId = input.chapter_id ?? input.chapterId;
  const chapter = rawChapterId !== undefined && rawChapterId !== null && rawChapterId !== ''
    ? ensureChapter(bid, rawChapterId, 'chapter_id')
    : null;
  const chapterId = chapter ? chapter.id : null;

  const rawSourceEventId = input.source_event_id ?? input.sourceEventId;
  const sourceEvent = rawSourceEventId !== undefined && rawSourceEventId !== null && rawSourceEventId !== ''
    ? ensureEvent(bid, rawSourceEventId, 'source_event_id')
    : null;
  const sourceEventId = sourceEvent ? sourceEvent.id : null;

  const rawSourceTransId = input.source_transmission_id ?? input.sourceTransmissionId ?? input.parent_transmission_id;
  let sourceTransmissionId = null;
  if (rawSourceTransId !== undefined && rawSourceTransId !== null && rawSourceTransId !== '') {
    const sid = positiveId(rawSourceTransId, 'source_transmission_id');
    const parentRow = db.get('SELECT id, book_id FROM epistemic_transmissions WHERE id = ? AND book_id = ?', [sid, bid]);
    if (!parentRow) {
      throw new DomainError('TRANSMISSION_NOT_FOUND', '上游转述记录不存在或不属于当前书籍', 404, { field: 'source_transmission_id' });
    }
    sourceTransmissionId = sid;
  }

  const worldDay = input.world_day !== undefined && input.world_day !== null && input.world_day !== ''
    ? Number(input.world_day)
    : (input.worldDay !== undefined && input.worldDay !== null ? Number(input.worldDay) : null);
  const worldMinute = input.world_minute !== undefined && input.world_minute !== null && input.world_minute !== ''
    ? Number(input.world_minute)
    : (input.worldMinute !== undefined && input.worldMinute !== null ? Number(input.worldMinute) : null);
  const storyTimeOrder = optionalFiniteNumber(
    input.story_time_order !== undefined ? input.story_time_order : input.storyTimeOrder,
    'story_time_order'
  );

  const speakerBelievedContent = text(input.speaker_believed_content ?? input.speakerBelievedContent ?? input.speaker_believed_claim);
  const statedContent = text(input.stated_content ?? input.statedContent ?? input.stated_claim);
  const deceptionMotive = text(input.deception_motive ?? input.deceptionMotive ?? input.motive);
  const factId = input.fact_id !== undefined && input.fact_id !== null ? String(input.fact_id) : (input.factId != null ? String(input.factId) : null);
  const speakerBeliefId = input.speaker_belief_id != null ? positiveId(input.speaker_belief_id, 'speaker_belief_id') : null;

  const relationsDomain = require('./relations');
  const trustInfo = relationsDomain.getDirectionalTrust(bid, listener.id, speaker.id);
  const trustScoreUsed = input.trust_score_override !== undefined && input.trust_score_override !== null
    ? Math.max(0, Math.min(1, Number(input.trust_score_override)))
    : trustInfo.trust_score;

  const adoption = evaluateTrustAdoption({
    trustScore: trustScoreUsed,
    distortionType,
    adoptThreshold: input.adopt_threshold ?? input.adoptThreshold ?? 0.6,
    suspectThreshold: input.suspect_threshold ?? input.suspectThreshold ?? 0.35,
  });

  const now = new Date().toISOString();
  return db.transaction(() => {
    const inserted = db.run(
      `INSERT INTO epistemic_transmissions
       (book_id, branch_id, speaker_id, listener_id, fact_id, fact_key,
        source_transmission_id, source_type, world_day, world_minute, chapter_id,
        story_time_order, source_event_id, speaker_belief_id,
        speaker_believed_content, stated_content, distortion_type, deception_motive,
        trust_score_used, relation_public_id, adopted, adoption_outcome,
        adoption_confidence, adoption_reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bid,
        branchId,
        speaker.id,
        listener.id,
        factId,
        factKey,
        sourceTransmissionId,
        sourceType,
        worldDay,
        worldMinute,
        chapterId,
        storyTimeOrder,
        sourceEventId,
        speakerBeliefId,
        speakerBelievedContent,
        statedContent,
        distortionType,
        deceptionMotive,
        trustScoreUsed,
        trustInfo.relation_public_id || null,
        adoption.adopted,
        adoption.adoption_outcome,
        adoption.adoption_confidence,
        adoption.adoption_reason,
        now,
      ]
    );
    const transmissionId = Number(inserted.lastInsertRowid);
    const transmission = decorateTransmission(
      db.get('SELECT * FROM epistemic_transmissions WHERE id = ?', [transmissionId])
    );

    let belief = null;
    const shouldWriteBelief = adoption.adopted === 1
      || (adoption.adoption_outcome === 'suspected' && input.record_suspected !== false);
    if (shouldWriteBelief && adoption.belief_status) {
      const ledger = require('./storyLedger');
      const change = normalizeBeliefChange(bid, {
        change_kind: 'belief_update',
        op: 'upsert',
        character_id: listener.id,
        subject_kind: text(input.subject_kind) || (sourceEventId ? 'event' : 'fact'),
        subject_ref: text(input.subject_ref) || (sourceEventId ? String(sourceEventId) : ''),
        fact_key: factKey,
        status: adoption.belief_status,
        belief_order: 1,
        belief_claim: statedContent || speakerBelievedContent,
        source_event_id: sourceEventId,
        effective_chapter_id: chapterId,
        story_time_order: storyTimeOrder,
        confidence: adoption.adoption_confidence,
        note: adoption.adoption_reason,
        revision_reason: distortionType === 'truthful' ? 'hearsay_adopted' : `hearsay_${distortionType}`,
        source_character_id: speaker.id,
        transmission_id: transmissionId,
        relation_public_id: trustInfo.relation_public_id || null,
        trust_score_at_adoption: trustScoreUsed,
        adoption_outcome: adoption.adoption_outcome,
        adoption_rationale: adoption.adoption_reason,
        last_recalled_day: worldDay,
        salience: input.salience !== undefined ? Number(input.salience) : 1.0,
        decay_rate: input.decay_rate !== undefined ? Number(input.decay_rate) : 0.05,
        force_new_version: true,
      });

      const commitRes = ledger.commitEventInTransaction(bid, {
        title: `信息转述：${speaker.name} → ${listener.name}（${factKey}）`,
        summary: statedContent || `${speaker.name} 向 ${listener.name} 转述 ${factKey}`,
        chapter_id: chapterId,
        story_time_order: storyTimeOrder,
        branch_id: branchId,
        origin: 'manual',
        changes: [change],
      }, actor, { checkOld: false, skipWorldRules: true, branchId });

      if (branchId !== null) {
        applyBeliefProjectionInTransaction(bid, commitRes.event.id, change, {
          chapter_id: chapterId,
          story_time_order: storyTimeOrder,
          branch_id: branchId,
        });
      }

      belief = decorateBelief(db.get(
        `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
         FROM character_beliefs cb
         JOIN characters c ON c.id = cb.character_id
         LEFT JOIN characters ac ON ac.id = cb.about_character_id
         WHERE cb.book_id = ? AND cb.character_id = ? AND cb.fact_key = ?
           AND cb.transmission_id = ?
         ORDER BY cb.id DESC LIMIT 1`,
        [bid, listener.id, factKey, transmissionId]
      ));
    }

    return {
      transmission,
      belief,
      adoption,
      trust_used: trustScoreUsed,
      relation_public_id: trustInfo.relation_public_id || null,
    };
  });
}

function listTransmissions(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const clauses = ['t.book_id = ?'];
  const params = [bid];
  const rawBranchId = filters.branch_id ?? filters.branchId;
  if (rawBranchId !== undefined && rawBranchId !== null && rawBranchId !== '') {
    const branch = ensureBranch(bid, rawBranchId, 'branch_id');
    clauses.push('(t.branch_id IS NULL OR t.branch_id = ?)');
    params.push(branch.id);
  } else {
    clauses.push('t.branch_id IS NULL');
  }
  if (filters.fact_key) {
    clauses.push('t.fact_key = ?');
    params.push(text(filters.fact_key));
  }
  if (filters.speaker_id !== undefined && filters.speaker_id !== '') {
    clauses.push('t.speaker_id = ?');
    params.push(positiveId(filters.speaker_id, 'speaker_id'));
  }
  if (filters.listener_id !== undefined && filters.listener_id !== '') {
    clauses.push('t.listener_id = ?');
    params.push(positiveId(filters.listener_id, 'listener_id'));
  }
  if (filters.source_event_id !== undefined && filters.source_event_id !== '') {
    clauses.push('t.source_event_id = ?');
    params.push(positiveId(filters.source_event_id, 'source_event_id'));
  }
  return db.all(
    `SELECT t.*, sp.name AS speaker_name, li.name AS listener_name
     FROM epistemic_transmissions t
     JOIN characters sp ON sp.id = t.speaker_id
     JOIN characters li ON li.id = t.listener_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY t.id ASC`,
    params
  ).map(decorateTransmission);
}

function getTransmissionChain(bookId, transmissionId) {
  const bid = ensureBook(bookId);
  const tid = positiveId(transmissionId, 'transmission_id');
  const chain = [];
  const seen = new Set();
  let cursor = tid;
  while (cursor != null && !seen.has(cursor)) {
    seen.add(cursor);
    const row = db.get(
      `SELECT t.*, sp.name AS speaker_name, li.name AS listener_name
       FROM epistemic_transmissions t
       JOIN characters sp ON sp.id = t.speaker_id
       JOIN characters li ON li.id = t.listener_id
       WHERE t.id = ? AND t.book_id = ?`,
      [cursor, bid]
    );
    if (!row) break;
    chain.push(decorateTransmission(row));
    cursor = row.source_transmission_id != null ? Number(row.source_transmission_id) : null;
  }
  if (!chain.length) {
    throw new DomainError('TRANSMISSION_NOT_FOUND', '转述记录不存在', 404);
  }
  chain.reverse();
  return {
    book_id: bid,
    target_transmission_id: tid,
    origin_transmission_id: chain[0].id,
    hop_count: chain.length,
    has_distortion: chain.some(t => t.distortion_type !== 'truthful'),
    chain,
  };
}

function correctBelief(dbOrBookId, bookIdOrInput, maybeInput, maybeActor = 'author') {
  const usingDb = isDbLike(dbOrBookId);
  let bookId;
  let input;
  let actor;
  if (usingDb) {
    if (bookIdOrInput && typeof bookIdOrInput === 'object') {
      input = bookIdOrInput;
      bookId = input.book_id ?? input.bookId;
      actor = typeof maybeInput === 'string' ? maybeInput : 'author';
    } else {
      bookId = bookIdOrInput;
      input = maybeInput || {};
      actor = maybeActor || 'author';
    }
  } else {
    bookId = dbOrBookId;
    input = bookIdOrInput || {};
    actor = typeof maybeInput === 'string' ? maybeInput : 'author';
  }

  const bid = ensureBook(bookId);
  const char = ensureCharacter(bid, input.character_id ?? input.characterId, 'character_id');
  const factKey = text(input.fact_key ?? input.factKey);
  if (!factKey) {
    throw new DomainError('VALIDATION_ERROR', 'fact_key 不能为空', 400, { field: 'fact_key' });
  }
  const rawBranchId = input.branch_id ?? input.branchId;
  const branch = rawBranchId !== undefined && rawBranchId !== null && rawBranchId !== ''
    ? ensureBranch(bid, rawBranchId, 'branch_id')
    : null;
  const branchId = branch ? branch.id : null;

  const previousRow = db.get(
    `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
     FROM character_beliefs cb
     JOIN characters c ON c.id = cb.character_id
     LEFT JOIN characters ac ON ac.id = cb.about_character_id
     WHERE cb.book_id = ? AND cb.character_id = ? AND cb.fact_key = ?
       AND cb.belief_order = 1 AND cb.branch_id IS ?
     ORDER BY cb.version DESC, cb.id DESC LIMIT 1`,
    [bid, char.id, factKey, branchId]
  );

  const contradictingEvidenceId = input.contradicting_evidence_id ?? input.contradicted_by_event_id ?? input.evidence_event_id ?? null;
  const effectiveChapterId = input.effective_chapter_id ?? input.chapter_id ?? (previousRow ? previousRow.effective_chapter_id : null);
  const storyTimeOrder = input.story_time_order !== undefined
    ? input.story_time_order
    : (previousRow ? previousRow.story_time_order : null);

  const commitResult = commitBeliefViaLedger(bid, {
    character_id: char.id,
    subject_kind: text(input.subject_kind) || (previousRow ? previousRow.subject_kind : 'fact'),
    subject_ref: text(input.subject_ref) || (previousRow ? previousRow.subject_ref : ''),
    fact_key: factKey,
    status: text(input.new_status ?? input.status) || 'known',
    belief_claim: text(input.new_claim ?? input.belief_claim),
    source_event_id: input.source_event_id ?? contradictingEvidenceId ?? (previousRow ? previousRow.source_event_id : null),
    effective_chapter_id: effectiveChapterId,
    story_time_order: storyTimeOrder,
    branch_id: branchId,
    confidence: input.confidence !== undefined ? Number(input.confidence) : 1.0,
    note: text(input.note) || '新证据纠错更新',
    revision_reason: text(input.revision_reason) || 'corrected',
    contradicting_evidence_id: contradictingEvidenceId,
    last_recalled_day: input.world_day ?? input.last_recalled_day ?? null,
    salience: input.salience !== undefined ? Number(input.salience) : 1.0,
    decay_rate: input.decay_rate !== undefined ? Number(input.decay_rate) : (previousRow ? Number(previousRow.decay_rate ?? 0.05) : 0.05),
    force_new_version: true,
  }, actor);

  const refreshedPrev = previousRow
    ? decorateBelief(db.get(
      `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
       FROM character_beliefs cb
       JOIN characters c ON c.id = cb.character_id
       LEFT JOIN characters ac ON ac.id = cb.about_character_id
       WHERE cb.id = ?`,
      [previousRow.id]
    ))
    : null;

  const history = listBeliefHistory(bid, {
    character_id: char.id,
    fact_key: factKey,
    branch_id: branchId,
  });

  return {
    previous_belief: refreshedPrev,
    current_belief: commitResult.belief,
    belief: commitResult.belief,
    history,
    event_id: commitResult.event_id,
  };
}

function getBeliefHistory(bookId, filters = {}) {
  return listBeliefHistory(bookId, filters);
}

function computeMemorySalience({
  salience = 1.0,
  decayRate = 0.05,
  elapsedDays = 0,
  importance = 1.0,
  lastRecalledDay = null,
  currentDay = null,
} = {}) {
  const base = Math.max(0, Math.min(1, Number(salience ?? 1.0)));
  const rate = Math.max(0, Number(decayRate ?? 0.05));
  const imp = Math.max(0.25, Number(importance ?? 1.0));
  const days = currentDay !== null && currentDay !== undefined && lastRecalledDay !== null && lastRecalledDay !== undefined
    ? Math.max(0, Number(currentDay) - Number(lastRecalledDay))
    : Math.max(0, Number(elapsedDays || 0));
  if (days <= 0 || rate <= 0) return Math.round(base * 10000) / 10000;
  const decayed = base * Math.exp(-(rate / imp) * days);
  return Math.round(Math.max(0, Math.min(1, decayed)) * 10000) / 10000;
}

function decayBeliefSalience(dbOrBookId, bookIdOrOptions, maybeOptions = {}) {
  const usingDb = isDbLike(dbOrBookId);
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

  const bid = ensureBook(bookId);
  const clauses = ['cb.book_id = ?', 'cb.is_current = 1'];
  const params = [bid];
  const rawBranchId = options.branch_id ?? options.branchId;
  let targetBranchId = null;
  if (rawBranchId !== undefined && rawBranchId !== null && rawBranchId !== '') {
    const branch = ensureBranch(bid, rawBranchId, 'branch_id');
    targetBranchId = Number(branch.id);
    clauses.push('(cb.branch_id IS NULL OR cb.branch_id = ?)');
    params.push(targetBranchId);
  } else {
    clauses.push('cb.branch_id IS NULL');
  }
  const rawCharId = options.character_id ?? options.characterId;
  if (rawCharId !== undefined && rawCharId !== null && rawCharId !== '') {
    clauses.push('cb.character_id = ?');
    params.push(positiveId(rawCharId, 'character_id'));
  }

  const rows = db.all(
    `SELECT cb.*, c.name AS character_name, ac.name AS about_character_name
     FROM character_beliefs cb
     JOIN characters c ON c.id = cb.character_id
     LEFT JOIN characters ac ON ac.id = cb.about_character_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY cb.id ASC`,
    params
  );

  const currentDay = options.current_day ?? options.currentDay ?? null;
  const elapsedDays = options.elapsed_days ?? options.elapsedDays ?? 0;
  const minSalience = options.min_salience ?? options.minSalience ?? 0.25;
  const persist = options.persist !== false;
  const importanceByFactKey = options.importance_by_fact_key || options.importanceByFactKey || {};
  const defaultImportance = options.importance ?? 1.0;
  const now = new Date().toISOString();

  const updatedBeliefs = [];
  let updatedCount = 0;

  for (const row of rows) {
    const imp = importanceByFactKey[row.fact_key] ?? defaultImportance;
    const nextSalience = computeMemorySalience({
      salience: row.salience !== undefined && row.salience !== null ? Number(row.salience) : 1.0,
      decayRate: row.decay_rate !== undefined && row.decay_rate !== null ? Number(row.decay_rate) : 0.05,
      elapsedDays,
      importance: imp,
      lastRecalledDay: row.last_recalled_day != null ? Number(row.last_recalled_day) : null,
      currentDay: currentDay != null ? Number(currentDay) : null,
    });
    const canPersistRow = targetBranchId === null || (row.branch_id != null && Number(row.branch_id) === targetBranchId);
    if (persist && canPersistRow && nextSalience !== Number(row.salience ?? 1.0)) {
      // Strictly updates subjective character_beliefs.salience only — never touches story_events or world_entity_state,
      // and never mutates canonical (branch_id IS NULL) rows during a child-branch decay tick.
      db.run(
        'UPDATE character_beliefs SET salience = ?, updated_at = ? WHERE id = ? AND book_id = ?',
        [nextSalience, now, row.id, bid]
      );
      updatedCount += 1;
    }
    const decorated = decorateBelief({ ...row, salience: nextSalience });
    updatedBeliefs.push({
      ...decorated,
      effective_salience: nextSalience,
      faded: nextSalience < minSalience,
    });
  }

  updatedBeliefs.sort((a, b) => b.effective_salience - a.effective_salience || a.id - b.id);
  return {
    book_id: bid,
    current_day: currentDay != null ? Number(currentDay) : null,
    elapsed_days: Number(elapsedDays || 0),
    min_salience: Number(minSalience),
    updated_count: updatedCount,
    beliefs: updatedBeliefs,
    active_recall: updatedBeliefs.filter(b => !b.faded),
    faded_beliefs: updatedBeliefs.filter(b => b.faded),
  };
}

function compareTransmissionAblation(dbOrBookId, bookIdOrOptions, maybeOptions = {}) {
  const usingDb = isDbLike(dbOrBookId);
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

  const bid = ensureBook(bookId);
  const factKey = text(options.fact_key ?? options.factKey);
  const rawBranchId = options.branch_id ?? options.branchId;
  const branchId = rawBranchId !== undefined && rawBranchId !== null && rawBranchId !== ''
    ? ensureBranch(bid, rawBranchId, 'branch_id').id
    : null;

  const allTransmissions = listTransmissions(bid, {
    ...(factKey ? { fact_key: factKey } : {}),
    ...(branchId != null ? { branch_id: branchId } : {}),
  });

  const explicitRemoveIds = Array.isArray(options.remove_transmission_ids ?? options.removeTransmissionIds)
    ? new Set((options.remove_transmission_ids ?? options.removeTransmissionIds).map(Number))
    : null;
  const removeSpeakerId = options.remove_speaker_id ?? options.removeSpeakerId;

  // Compute transitive set of ablated transmissions (removing a hop also removes downstream hops)
  const removedIds = new Set();
  if (explicitRemoveIds) {
    for (const id of explicitRemoveIds) removedIds.add(id);
  } else if (removeSpeakerId != null) {
    for (const t of allTransmissions) {
      if (Number(t.speaker_id) === Number(removeSpeakerId)) removedIds.add(t.id);
    }
  } else {
    for (const t of allTransmissions) removedIds.add(t.id);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const t of allTransmissions) {
      if (!removedIds.has(t.id) && t.source_transmission_id != null && removedIds.has(Number(t.source_transmission_id))) {
        removedIds.add(t.id);
        changed = true;
      }
    }
  }

  const allBeliefs = listBeliefHistory(bid, {
    ...(factKey ? { fact_key: factKey } : {}),
    ...(branchId != null ? { branch_id: branchId } : {}),
  }).filter(b => b.belief_order === 1);

  const byChar = new Map();
  for (const b of allBeliefs) {
    if (!byChar.has(b.character_id)) byChar.set(b.character_id, []);
    byChar.get(b.character_id).push(b);
  }

  const diffs = [];
  for (const [charId, history] of byChar.entries()) {
    const withTrans = history[history.length - 1] || null;
    const withoutHistory = history.filter(b => b.transmission_id == null || !removedIds.has(Number(b.transmission_id)));
    const withoutTrans = withoutHistory[withoutHistory.length - 1] || null;
    const withStatus = withTrans ? withTrans.status : 'unknown';
    const withoutStatus = withoutTrans ? withoutTrans.status : 'unknown';
    const withClaim = withTrans ? withTrans.belief_claim : '';
    const withoutClaim = withoutTrans ? withoutTrans.belief_claim : '';
    if (withStatus !== withoutStatus || withClaim !== withoutClaim) {
      diffs.push({
        character_id: charId,
        character_name: withTrans?.character_name || withoutTrans?.character_name || '',
        fact_key: withTrans?.fact_key || withoutTrans?.fact_key || factKey,
        with_transmission: { status: withStatus, belief_claim: withClaim, belief_id: withTrans?.id || null },
        without_transmission: { status: withoutStatus, belief_claim: withoutClaim, belief_id: withoutTrans?.id || null },
      });
    }
  }

  return {
    book_id: bid,
    branch_id: branchId,
    fact_key: factKey || null,
    total_transmissions: allTransmissions.length,
    ablated_transmission_ids: [...removedIds],
    affected_character_count: diffs.length,
    diffs,
  };
}

module.exports = {
  WITNESS_ROLES,
  WITNESS_VISIBILITIES,
  BELIEF_STATUSES,
  SUBJECT_KINDS,
  BELIEF_OPS,
  TRANSMISSION_SOURCE_TYPES,
  DISTORTION_TYPES,
  ADOPTION_OUTCOMES,
  beliefCompositeKey,
  compareBeliefReplayRows,
  buildChapterRankMap,
  resolveActiveBeliefs,
  decorateBelief,
  normalizeBeliefChange,
  applyBeliefProjectionInTransaction,
  rebuildBeliefProjectionInternal,
  rebuildWitnessProjectionInternal,
  updateBeliefWatermark,
  updateWitnessWatermark,
  computeExpectedBeliefs,
  recordWitness,
  recordWitnessViaLedger,
  recordWitnessesInTransaction,
  listWitnesses,
  deleteWitness,
  deleteWitnessViaLedger,
  commitBeliefViaLedger,
  upsertBelief,
  upsertSecondOrderBelief,
  getSecondOrderBeliefs,
  listBeliefHistory,
  getBeliefHistory,
  listBeliefs,
  getBelief,
  deleteBelief,
  deleteBeliefViaLedger,
  revealFactToCharacter,
  evaluateTrustAdoption,
  recordTransmission,
  listTransmissions,
  getTransmissionChain,
  correctBelief,
  computeMemorySalience,
  decayBeliefSalience,
  compareTransmissionAblation,
  getViewerEpistemicState,
  isRelationVisibleToViewer,
  isEventVisibleToViewer,
  computeEpistemicGap,
  computeDramaticIrony,
  getKnowledgeMatrix,
};
