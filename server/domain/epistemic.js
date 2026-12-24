const db = require('../db');
const { DomainError } = require('./errors');
const { listChapterPositions } = require('./chapterNavigation');

const WITNESS_ROLES = new Set(['direct', 'overheard', 'reported', 'inferred']);
const BELIEF_STATUSES = new Set(['known', 'suspected', 'false_belief', 'unknown']);
const SUBJECT_KINDS = new Set(['event', 'relation', 'character_state', 'fact']);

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
  const row = db.get('SELECT id, title, summary, chapter_id, story_time_order FROM story_events WHERE id = ? AND book_id = ?', [id, bookId]);
  if (!row) {
    throw new DomainError('EVENT_NOT_FOUND', '故事事件不存在或不属于当前书籍', 404, { field });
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

function beliefEffectiveChapterId(row) {
  if (!row) return null;
  if (row.effective_chapter_id != null) return Number(row.effective_chapter_id);
  if (row.updated_chapter_id != null) return Number(row.updated_chapter_id);
  return null;
}

function compareBeliefOrder(left, right, chapterRanks) {
  const lCh = beliefEffectiveChapterId(left);
  const rCh = beliefEffectiveChapterId(right);
  if (lCh != null && rCh != null && lCh !== rCh) {
    const lRank = chapterRanks.has(lCh) ? chapterRanks.get(lCh) : Number.MAX_SAFE_INTEGER;
    const rRank = chapterRanks.has(rCh) ? chapterRanks.get(rCh) : Number.MAX_SAFE_INTEGER;
    if (lRank !== rRank) return lRank - rRank;
  }
  const lt = left.story_time_order;
  const rt = right.story_time_order;
  if (lt != null && rt != null && Number(lt) !== Number(rt)) {
    return Number(lt) - Number(rt);
  }
  const lv = Number(left.version || 1);
  const rv = Number(right.version || 1);
  if (lv !== rv) return lv - rv;
  return Number(left.id || 0) - Number(right.id || 0);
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
    const key = `${row.character_id}:${row.fact_key}`;
    const prev = latestByKey.get(key);
    if (!prev || compareBeliefOrder(prev, row, chapterRanks) <= 0) {
      latestByKey.set(key, row);
    }
  }
  return [...latestByKey.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

function decorateBelief(row) {
  if (!row) return null;
  return {
    ...row,
    effective_chapter_id: beliefEffectiveChapterId(row),
    version: Number(row.version || 1),
    secret_keywords: parseKeywords(row.secret_keywords_json),
  };
}

function recordWitnessesInTransaction(bookId, eventId, defaultChapterId, witnesses) {
  if (!Array.isArray(witnesses) || !witnesses.length) return [];
  const now = new Date().toISOString();
  const recorded = [];
  for (const item of witnesses) {
    if (!item || typeof item !== 'object') continue;
    const char = ensureCharacter(bookId, item.character_id, 'character_id');
    const role = text(item.witness_role) || 'direct';
    if (!WITNESS_ROLES.has(role)) {
      throw new DomainError('VALIDATION_ERROR', `witness_role 无效：${role}`, 400, { field: 'witness_role' });
    }
    const chapter = item.chapter_id !== undefined && item.chapter_id !== null && item.chapter_id !== ''
      ? ensureChapter(bookId, item.chapter_id, 'chapter_id')
      : (defaultChapterId ? { id: Number(defaultChapterId) } : null);
    const note = text(item.note);
    db.run(
      `INSERT INTO event_witnesses
       (book_id, event_id, character_id, witness_role, chapter_id, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(book_id, event_id, character_id) DO UPDATE SET
         witness_role = excluded.witness_role,
         chapter_id = COALESCE(excluded.chapter_id, event_witnesses.chapter_id),
         note = CASE WHEN excluded.note != '' THEN excluded.note ELSE event_witnesses.note END,
         updated_at = excluded.updated_at`,
      [bookId, eventId, char.id, role, chapter ? chapter.id : null, note, now, now]
    );
    const row = db.get(
      `SELECT ew.*, c.name AS character_name, e.title AS event_title
       FROM event_witnesses ew
       JOIN characters c ON c.id = ew.character_id
       JOIN story_events e ON e.id = ew.event_id
       WHERE ew.book_id = ? AND ew.event_id = ? AND ew.character_id = ?`,
      [bookId, eventId, char.id]
    );
    if (row) recorded.push(row);
  }
  return recorded;
}

function recordWitness(bookId, input = {}) {
  const bid = ensureBook(bookId);
  const event = ensureEvent(bid, input.event_id, 'event_id');
  const char = ensureCharacter(bid, input.character_id, 'character_id');
  const role = text(input.witness_role) || 'direct';
  if (!WITNESS_ROLES.has(role)) {
    throw new DomainError('VALIDATION_ERROR', `witness_role 必须是 ${[...WITNESS_ROLES].join('/')}`, 400, { field: 'witness_role' });
  }
  const chapter = input.chapter_id !== undefined && input.chapter_id !== null && input.chapter_id !== ''
    ? ensureChapter(bid, input.chapter_id, 'chapter_id')
    : (event.chapter_id ? { id: Number(event.chapter_id) } : null);
  const note = text(input.note);
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO event_witnesses
     (book_id, event_id, character_id, witness_role, chapter_id, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(book_id, event_id, character_id) DO UPDATE SET
       witness_role = excluded.witness_role,
       chapter_id = excluded.chapter_id,
       note = excluded.note,
       updated_at = excluded.updated_at`,
    [bid, event.id, char.id, role, chapter ? chapter.id : null, note, now, now]
  );
  return db.get(
    `SELECT ew.*, c.name AS character_name, e.title AS event_title
     FROM event_witnesses ew
     JOIN characters c ON c.id = ew.character_id
     JOIN story_events e ON e.id = ew.event_id
     WHERE ew.book_id = ? AND ew.event_id = ? AND ew.character_id = ?`,
    [bid, event.id, char.id]
  );
}

function listWitnesses(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const clauses = ['ew.book_id = ?'];
  const params = [bid];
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

function deleteWitness(bookId, witnessId) {
  const bid = ensureBook(bookId);
  const wid = positiveId(witnessId, 'witness_id');
  const existing = db.get('SELECT id FROM event_witnesses WHERE id = ? AND book_id = ?', [wid, bid]);
  if (!existing) throw new DomainError('WITNESS_NOT_FOUND', '事件见证记录不存在', 404);
  db.run('DELETE FROM event_witnesses WHERE id = ? AND book_id = ?', [wid, bid]);
  return { deleted: true, id: wid };
}

function upsertBelief(bookId, input = {}) {
  const bid = ensureBook(bookId);
  const char = ensureCharacter(bid, input.character_id, 'character_id');
  const status = text(input.status);
  if (!BELIEF_STATUSES.has(status)) {
    throw new DomainError('VALIDATION_ERROR', `status 必须是 ${[...BELIEF_STATUSES].join('/')}`, 400, { field: 'status' });
  }
  const subjectKind = text(input.subject_kind) || 'fact';
  if (!SUBJECT_KINDS.has(subjectKind)) {
    throw new DomainError('VALIDATION_ERROR', `subject_kind 必须是 ${[...SUBJECT_KINDS].join('/')}`, 400, { field: 'subject_kind' });
  }
  const subjectRef = text(input.subject_ref);
  const factKey = text(input.fact_key) || (subjectRef ? `${subjectKind}:${subjectRef}` : '');
  if (!factKey) {
    throw new DomainError('VALIDATION_ERROR', 'fact_key 或 subject_ref 至少提供一项', 400, { field: 'fact_key' });
  }
  const sourceEvent = input.source_event_id !== undefined && input.source_event_id !== null && input.source_event_id !== ''
    ? ensureEvent(bid, input.source_event_id, 'source_event_id')
    : null;
  const rawChapterId = input.effective_chapter_id !== undefined && input.effective_chapter_id !== null && input.effective_chapter_id !== ''
    ? input.effective_chapter_id
    : input.updated_chapter_id;
  const updatedChapter = rawChapterId !== undefined && rawChapterId !== null && rawChapterId !== ''
    ? ensureChapter(bid, rawChapterId, 'updated_chapter_id')
    : (sourceEvent && sourceEvent.chapter_id ? { id: Number(sourceEvent.chapter_id) } : null);
  const effectiveChapterId = updatedChapter ? updatedChapter.id : null;
  const storyTimeOrder = input.story_time_order !== undefined && input.story_time_order !== null && input.story_time_order !== ''
    ? optionalFiniteNumber(input.story_time_order, 'story_time_order')
    : (sourceEvent && sourceEvent.story_time_order != null ? Number(sourceEvent.story_time_order) : null);
  const beliefClaim = text(input.belief_claim);
  const keywords = parseKeywords(input.secret_keywords !== undefined ? input.secret_keywords : input.secret_keywords_json);
  const confidence = input.confidence === undefined || input.confidence === null || input.confidence === ''
    ? 1.0
    : Number(input.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new DomainError('VALIDATION_ERROR', 'confidence 必须在 0 到 1 之间', 400, { field: 'confidence' });
  }
  const note = text(input.note);
  const now = new Date().toISOString();

  // 严格隔离：仅写入主观认知表 character_beliefs，绝不修改客观正典表。
  // 同一时间锚点（effective_chapter_id + story_time_order）原位更新；新章节/新故事时点追加新版本，保留历史快照。
  const existingSameAnchor = db.get(
    `SELECT id, version FROM character_beliefs
     WHERE book_id = ? AND character_id = ? AND fact_key = ?
       AND effective_chapter_id IS ? AND story_time_order IS ?
     ORDER BY id DESC LIMIT 1`,
    [bid, char.id, factKey, effectiveChapterId, storyTimeOrder]
  );

  let targetId;
  if (existingSameAnchor) {
    db.run(
      `UPDATE character_beliefs
       SET subject_kind = ?,
           subject_ref = ?,
           status = ?,
           belief_claim = ?,
           secret_keywords_json = ?,
           source_event_id = ?,
           updated_chapter_id = ?,
           effective_chapter_id = ?,
           story_time_order = ?,
           confidence = ?,
           note = ?,
           updated_at = ?
       WHERE id = ? AND book_id = ?`,
      [
        subjectKind,
        subjectRef,
        status,
        beliefClaim,
        JSON.stringify(keywords),
        sourceEvent ? sourceEvent.id : null,
        effectiveChapterId,
        effectiveChapterId,
        storyTimeOrder,
        confidence,
        note,
        now,
        existingSameAnchor.id,
        bid,
      ]
    );
    targetId = existingSameAnchor.id;
  } else {
    const prevMax = db.get(
      `SELECT MAX(version) AS max_ver FROM character_beliefs
       WHERE book_id = ? AND character_id = ? AND fact_key = ?`,
      [bid, char.id, factKey]
    );
    const nextVersion = (prevMax && prevMax.max_ver != null ? Number(prevMax.max_ver) : 0) + 1;
    const inserted = db.run(
      `INSERT INTO character_beliefs
       (book_id, character_id, subject_kind, subject_ref, fact_key, status,
        belief_claim, secret_keywords_json, source_event_id, updated_chapter_id,
        effective_chapter_id, story_time_order, version,
        confidence, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bid,
        char.id,
        subjectKind,
        subjectRef,
        factKey,
        status,
        beliefClaim,
        JSON.stringify(keywords),
        sourceEvent ? sourceEvent.id : null,
        effectiveChapterId,
        effectiveChapterId,
        storyTimeOrder,
        nextVersion,
        confidence,
        note,
        now,
        now,
      ]
    );
    targetId = inserted.lastInsertRowid;
  }
  const row = db.get(
    `SELECT cb.*, c.name AS character_name
     FROM character_beliefs cb
     JOIN characters c ON c.id = cb.character_id
     WHERE cb.id = ? AND cb.book_id = ?`,
    [targetId, bid]
  );
  return decorateBelief(row);
}

function listBeliefs(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const clauses = ['cb.book_id = ?'];
  const params = [bid];
  if (filters.character_id !== undefined && filters.character_id !== '') {
    clauses.push('cb.character_id = ?');
    params.push(positiveId(filters.character_id, 'character_id'));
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
  if (filters.source_event_id !== undefined && filters.source_event_id !== '') {
    clauses.push('cb.source_event_id = ?');
    params.push(positiveId(filters.source_event_id, 'source_event_id'));
  }
  return db.all(
    `SELECT cb.*, c.name AS character_name
     FROM character_beliefs cb
     JOIN characters c ON c.id = cb.character_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY cb.character_id, cb.id`,
    params
  ).map(decorateBelief);
}

function getBelief(bookId, beliefId) {
  const bid = ensureBook(bookId);
  const id = positiveId(beliefId, 'belief_id');
  const row = db.get(
    `SELECT cb.*, c.name AS character_name
     FROM character_beliefs cb
     JOIN characters c ON c.id = cb.character_id
     WHERE cb.id = ? AND cb.book_id = ?`,
    [id, bid]
  );
  if (!row) throw new DomainError('BELIEF_NOT_FOUND', '角色认知记录不存在', 404);
  return decorateBelief(row);
}

function deleteBelief(bookId, beliefId) {
  const bid = ensureBook(bookId);
  const id = positiveId(beliefId, 'belief_id');
  const existing = db.get('SELECT id FROM character_beliefs WHERE id = ? AND book_id = ?', [id, bid]);
  if (!existing) throw new DomainError('BELIEF_NOT_FOUND', '角色认知记录不存在', 404);
  db.run('DELETE FROM character_beliefs WHERE id = ? AND book_id = ?', [id, bid]);
  return { deleted: true, id };
}

function revealFactToCharacter(bookId, input = {}) {
  const bid = ensureBook(bookId);
  const char = ensureCharacter(bid, input.character_id, 'character_id');
  const event = input.event_id !== undefined && input.event_id !== null && input.event_id !== ''
    ? ensureEvent(bid, input.event_id, 'event_id')
    : null;
  const chapter = input.chapter_id !== undefined && input.chapter_id !== null && input.chapter_id !== ''
    ? ensureChapter(bid, input.chapter_id, 'chapter_id')
    : (event && event.chapter_id ? { id: Number(event.chapter_id) } : null);

  return db.transaction(() => {
    let witness = null;
    if (event) {
      witness = recordWitness(bid, {
        event_id: event.id,
        character_id: char.id,
        witness_role: text(input.witness_role) || 'reported',
        chapter_id: chapter ? chapter.id : null,
        note: text(input.note),
      });
    }
    const subjectKind = text(input.subject_kind) || (event ? 'event' : 'fact');
    const subjectRef = text(input.subject_ref) || (event ? String(event.id) : '');
    const factKey = text(input.fact_key) || (subjectRef ? `${subjectKind}:${subjectRef}` : '');
    if (!factKey) {
      throw new DomainError('VALIDATION_ERROR', '揭示操作必须提供 event_id、fact_key 或 subject_ref', 400);
    }
    const beliefClaim = text(input.belief_claim) || (event ? [event.title, event.summary].filter(Boolean).join('：') : '');
    const belief = upsertBelief(bid, {
      character_id: char.id,
      subject_kind: subjectKind,
      subject_ref: subjectRef,
      fact_key: factKey,
      status: 'known',
      belief_claim: beliefClaim,
      secret_keywords: input.secret_keywords,
      source_event_id: input.source_event_id || (event ? event.id : null),
      updated_chapter_id: chapter ? chapter.id : null,
      confidence: input.confidence !== undefined ? input.confidence : 1.0,
      note: text(input.note),
    });
    return { witness, belief };
  });
}

function getViewerEpistemicState(bookId, viewerCharacterId, options = {}) {
  const bid = ensureBook(bookId);
  const viewer = ensureCharacter(bid, viewerCharacterId, 'viewerCharacterId');
  const allowedSet = options.allowedIdSet instanceof Set
    ? options.allowedIdSet
    : (Array.isArray(options.allowedIds) ? new Set(options.allowedIds.map(Number)) : null);
  const storyTimeOrder = options.storyTimeOrder !== undefined && options.storyTimeOrder !== null && options.storyTimeOrder !== ''
    ? Number(options.storyTimeOrder)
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
      `SELECT ew.event_id, ew.witness_role, ew.chapter_id,
              e.chapter_id AS event_chapter_id, e.branch_id AS event_branch_id,
              COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
       FROM event_witnesses ew
       JOIN story_events e ON e.id = ew.event_id
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       WHERE ew.book_id = ? AND ew.character_id = ? AND (e.branch_id IS NULL OR e.branch_id = ?)`,
      [bid, viewer.id, branchId]
    )
    : db.all(
      `SELECT ew.event_id, ew.witness_role, ew.chapter_id,
              e.chapter_id AS event_chapter_id, e.branch_id AS event_branch_id,
              COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
       FROM event_witnesses ew
       JOIN story_events e ON e.id = ew.event_id
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       WHERE ew.book_id = ? AND ew.character_id = ? AND e.branch_id IS NULL`,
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

  const rawBeliefRows = db.all(
    `SELECT cb.*, c.name AS character_name
     FROM character_beliefs cb
     JOIN characters c ON c.id = cb.character_id
     WHERE cb.book_id = ? AND cb.character_id = ?
     ORDER BY cb.id`,
    [bid, viewer.id]
  );
  const beliefRows = resolveActiveBeliefs(rawBeliefRows, chapterRanks, {
    allowedSet,
    storyTimeOrder,
  }).map(decorateBelief);

  const witnessedEventIds = new Set(witnessRows.map(r => Number(r.event_id)));
  const hiddenEventIds = new Set();
  const knownRelationIds = new Set();
  const hiddenRelationIds = new Set();
  const hiddenStateKeys = new Set();
  const secretKeywordSet = new Set();
  const falseBeliefs = [];
  const suspectedBeliefs = [];
  const knownBeliefs = [];
  const unknownBeliefs = [];

  for (const b of beliefRows) {
    if (b.status === 'false_belief') falseBeliefs.push(b);
    else if (b.status === 'suspected') suspectedBeliefs.push(b);
    else if (b.status === 'known') knownBeliefs.push(b);
    else if (b.status === 'unknown') unknownBeliefs.push(b);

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
    }
  }

  for (const hid of hiddenEventIds) witnessedEventIds.delete(hid);

  return {
    bookId: bid,
    viewerCharacterId: viewer.id,
    viewerName: viewer.name,
    witnessedEventIds,
    hiddenEventIds,
    knownRelationIds,
    hiddenRelationIds,
    hiddenStateKeys,
    secretKeywords: [...secretKeywordSet],
    falseBeliefs,
    suspectedBeliefs,
    knownBeliefs,
    unknownBeliefs,
    allBeliefs: beliefRows,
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

function getKnowledgeMatrix(bookId, options = {}) {
  const bid = ensureBook(bookId);
  const characters = db.all(
    'SELECT id, name, role FROM characters WHERE book_id = ? ORDER BY id',
    [bid]
  );
  const filterCharId = options.character_id !== undefined && options.character_id !== ''
    ? positiveId(options.character_id, 'character_id')
    : null;
  const targetCharacters = filterCharId
    ? characters.filter(c => c.id === filterCharId)
    : characters;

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
  const events = db.all(
    `SELECT e.id, e.title, e.summary, e.chapter_id, e.importance
     FROM story_events e
     WHERE e.book_id = ? AND e.branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
     ORDER BY e.id DESC LIMIT ?`,
    [bid, eventLimit]
  ).reverse();

  const chapterRanks = new Map(
    listChapterPositions(bid).map((ch, idx) => [Number(ch.id), ch.global_ordinal ?? idx + 1])
  );
  const rawAllBeliefs = db.all(
    'SELECT * FROM character_beliefs WHERE book_id = ? ORDER BY id',
    [bid]
  );
  const allBeliefs = resolveActiveBeliefs(rawAllBeliefs, chapterRanks).map(decorateBelief);
  const allWitnesses = db.all(
    'SELECT * FROM event_witnesses WHERE book_id = ? ORDER BY id',
    [bid]
  );

  const beliefMap = new Map();
  for (const b of allBeliefs) {
    beliefMap.set(`${b.character_id}:${b.fact_key}`, b);
  }
  const witnessMap = new Map();
  for (const w of allWitnesses) {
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

  for (const e of events) {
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

  for (const b of allBeliefs) {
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
          source_event_id: belief.source_event_id,
          updated_chapter_id: belief.updated_chapter_id,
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
          source_event_id: Number(fact.subject_ref),
          updated_chapter_id: witness.chapter_id,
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
          source_event_id: null,
          updated_chapter_id: null,
          derived_from: 'default',
        };
      }
    }
    return { ...fact, states };
  });

  return {
    book_id: bid,
    characters: targetCharacters,
    facts: matrix,
  };
}

module.exports = {
  WITNESS_ROLES,
  BELIEF_STATUSES,
  SUBJECT_KINDS,
  recordWitness,
  recordWitnessesInTransaction,
  listWitnesses,
  deleteWitness,
  upsertBelief,
  listBeliefs,
  getBelief,
  deleteBelief,
  revealFactToCharacter,
  getViewerEpistemicState,
  isRelationVisibleToViewer,
  isEventVisibleToViewer,
  getKnowledgeMatrix,
};
