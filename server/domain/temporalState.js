const db = require('../db');
const { DomainError } = require('./errors');
const { queryInChunks } = require('./batchQuery');
const { listChapterPositions } = require('./chapterNavigation');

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

function parseJson(value) {
  try { return JSON.parse(value); } catch (_) { return null; }
}

function ensureBook(bookId) {
  const id = positiveId(bookId, 'book_id');
  if (!db.get('SELECT id FROM books WHERE id = ?', [id])) {
    throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404);
  }
  return id;
}

function buildChapterRankMap(bookId) {
  const positions = listChapterPositions(bookId);
  const rankById = new Map();
  for (const pos of positions) {
    rankById.set(Number(pos.id), pos.global_ordinal);
  }
  return { positions, rankById };
}

function compareNarrative(left, right, rankById) {
  const leftNull = left.chapter_id == null ? 1 : 0;
  const rightNull = right.chapter_id == null ? 1 : 0;
  if (leftNull !== rightNull) return leftNull - rightNull;
  const leftRank = left.chapter_id != null ? (rankById.get(Number(left.chapter_id)) ?? UNVOLUMED_SORT_ORDER) : UNVOLUMED_SORT_ORDER;
  const rightRank = right.chapter_id != null ? (rankById.get(Number(right.chapter_id)) ?? UNVOLUMED_SORT_ORDER) : UNVOLUMED_SORT_ORDER;
  if (leftRank !== rightRank) return leftRank - rightRank;
  const leftScene = left.scene_order != null ? Number(left.scene_order) : 0;
  const rightScene = right.scene_order != null ? Number(right.scene_order) : 0;
  if (leftScene !== rightScene) return leftScene - rightScene;
  const leftSeq = Number(left.narrative_sequence) || 0;
  const rightSeq = Number(right.narrative_sequence) || 0;
  if (leftSeq !== rightSeq) return leftSeq - rightSeq;
  return Number(left.id) - Number(right.id);
}

function compareChronological(left, right, rankById) {
  const leftTime = left.effective_story_time_order;
  const rightTime = right.effective_story_time_order;
  const leftNull = leftTime === null || leftTime === undefined ? 1 : 0;
  const rightNull = rightTime === null || rightTime === undefined ? 1 : 0;
  if (leftNull !== rightNull) return leftNull - rightNull;
  if (leftNull === 0 && Number(leftTime) !== Number(rightTime)) {
    return Number(leftTime) - Number(rightTime);
  }
  return compareNarrative(left, right, rankById);
}

function resolveBranchOverlay(bookId, branchId, rankById) {
  if (branchId === null) return null;
  const branch = db.get('SELECT * FROM timeline_branches WHERE id = ? AND book_id = ?', [branchId, bookId]);
  if (!branch) throw new DomainError('BRANCH_NOT_FOUND', '时间线分支不存在', 404);
  const tombstones = new Set(
    db.all('SELECT canonical_event_id FROM branch_event_tombstones WHERE branch_id = ?', [branchId])
      .map(r => Number(r.canonical_event_id))
  );
  let forkScene = null;
  if (branch.fork_scene_id != null) {
    forkScene = db.get('SELECT id, chapter_id, scene_order, story_time_order FROM scenes WHERE id = ? AND book_id = ?', [branch.fork_scene_id, bookId]);
  }
  const forkStoryTime = branch.fork_story_time_order !== null && branch.fork_story_time_order !== undefined
    ? Number(branch.fork_story_time_order)
    : (forkScene && forkScene.story_time_order !== null && forkScene.story_time_order !== undefined
      ? Number(forkScene.story_time_order)
      : null);
  const forkChapterId = branch.fork_chapter_id != null
    ? Number(branch.fork_chapter_id)
    : (forkScene ? Number(forkScene.chapter_id) : null);
  const forkChapterRank = forkChapterId != null ? (rankById.get(forkChapterId) ?? null) : null;
  const forkSceneOrder = forkScene ? Number(forkScene.scene_order) : null;
  const forkEventId = branch.fork_event_id != null ? Number(branch.fork_event_id) : null;

  return {
    branch,
    tombstones,
    forkStoryTime,
    forkChapterId,
    forkChapterRank,
    forkSceneOrder,
    forkEventId,
  };
}

function canonicalEventIncludedInBranch(ev, overlay, rankById) {
  if (overlay.tombstones.has(Number(ev.id))) return false;
  if (overlay.forkStoryTime !== null) {
    if (ev.effective_story_time_order !== null && ev.effective_story_time_order !== undefined) {
      return Number(ev.effective_story_time_order) <= overlay.forkStoryTime;
    }
    // If event has no explicit story_time_order, fall back to chapter/event fork boundary if present
    if (overlay.forkChapterRank !== null) {
      if (ev.chapter_id == null) return false;
      const evRank = rankById.get(Number(ev.chapter_id));
      if (evRank === undefined || evRank > overlay.forkChapterRank) return false;
      if (evRank === overlay.forkChapterRank && overlay.forkSceneOrder !== null && ev.scene_order != null) {
        return Number(ev.scene_order) <= overlay.forkSceneOrder;
      }
      return true;
    }
    return false;
  }
  if (overlay.forkChapterRank !== null) {
    if (ev.chapter_id == null) return false;
    const evRank = rankById.get(Number(ev.chapter_id));
    if (evRank === undefined || evRank > overlay.forkChapterRank) return false;
    if (evRank === overlay.forkChapterRank && overlay.forkSceneOrder !== null && ev.scene_order != null) {
      return Number(ev.scene_order) <= overlay.forkSceneOrder;
    }
    return true;
  }
  if (overlay.forkEventId !== null) {
    return Number(ev.id) <= overlay.forkEventId;
  }
  return true;
}

function getAsOfState(bookId, query = {}) {
  const bid = ensureBook(bookId);
  const { rankById } = buildChapterRankMap(bid);

  const rawChapterId = query.as_of_chapter !== undefined ? query.as_of_chapter : query.chapter_id;
  const rawSceneId = query.as_of_scene !== undefined ? query.as_of_scene : query.scene_id;
  const rawStoryTime = query.as_of_story_time !== undefined ? query.as_of_story_time : query.story_time_order;

  const chapterIdParam = positiveId(rawChapterId, 'chapter_id', true);
  const sceneIdParam = positiveId(rawSceneId, 'scene_id', true);
  const storyTimeParam = optionalFiniteNumber(rawStoryTime, 'story_time_order');
  const branchId = positiveId(query.branch_id, 'branch_id', true);

  let sceneRow = null;
  if (sceneIdParam !== null) {
    sceneRow = db.get('SELECT * FROM scenes WHERE id = ? AND book_id = ?', [sceneIdParam, bid]);
    if (!sceneRow) throw new DomainError('SCENE_NOT_FOUND', '快照场景不存在或不属于当前书籍', 404);
  }
  const resolvedChapterId = chapterIdParam !== null ? chapterIdParam : (sceneRow ? Number(sceneRow.chapter_id) : null);
  let cutoffChapterRank = null;
  if (resolvedChapterId !== null) {
    if (!rankById.has(resolvedChapterId)) {
      throw new DomainError('CROSS_BOOK_REFERENCE', '快照章节不属于当前书籍', 400);
    }
    cutoffChapterRank = rankById.get(resolvedChapterId);
  }

  let mode = text(query.mode);
  if (!mode) {
    if (storyTimeParam !== null) mode = 'story_time';
    else if (sceneRow && sceneRow.story_time_order !== null && sceneRow.story_time_order !== undefined) mode = 'story_time';
    else if (resolvedChapterId !== null) mode = 'narrative';
    else mode = 'story_time';
  }
  if (mode !== 'story_time' && mode !== 'narrative') {
    throw new DomainError('VALIDATION_ERROR', 'mode 必须是 story_time 或 narrative', 400, { field: 'mode' });
  }

  const cutoffStoryTime = storyTimeParam !== null
    ? storyTimeParam
    : (sceneRow && sceneRow.story_time_order !== null && sceneRow.story_time_order !== undefined
      ? Number(sceneRow.story_time_order)
      : null);

  const overlay = resolveBranchOverlay(bid, branchId, rankById);

  // Fetch all candidate events in a single query (canonical + optional branch)
  const rawEvents = branchId !== null
    ? db.all(
      `SELECT e.*,
         sc.scene_order AS scene_order,
         sc.story_time_order AS scene_story_time_order,
         sc.story_time_label AS scene_story_time_label,
         COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
       FROM story_events e
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       WHERE e.book_id = ?
         AND (e.branch_id IS NULL OR e.branch_id = ?)
         AND NOT EXISTS (
           SELECT 1 FROM story_events s
           WHERE s.supersedes_event_id = e.id
             AND (s.branch_id IS NULL OR s.branch_id = ?)
         )`,
      [bid, branchId, branchId]
    )
    : db.all(
      `SELECT e.*,
         sc.scene_order AS scene_order,
         sc.story_time_order AS scene_story_time_order,
         sc.story_time_label AS scene_story_time_label,
         COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
       FROM story_events e
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       WHERE e.book_id = ?
         AND e.branch_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM story_events s
           WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL
         )`,
      [bid]
    );

  // Collect canonical events explicitly replaced by branch delta events
  const replacedByBranch = new Set();
  if (overlay) {
    for (const ev of rawEvents) {
      if (ev.branch_id === branchId && ev.replaces_canonical_event_id != null) {
        replacedByBranch.add(Number(ev.replaces_canonical_event_id));
      }
    }
  }

  // Filter events by branch overlay + temporal cutoff
  const filteredEvents = rawEvents.filter(ev => {
    if (overlay) {
      if (ev.branch_id === null) {
        if (replacedByBranch.has(Number(ev.id))) return false;
        if (!canonicalEventIncludedInBranch(ev, overlay, rankById)) return false;
      }
    }
    if (mode === 'story_time' && cutoffStoryTime !== null) {
      if (ev.effective_story_time_order === null || ev.effective_story_time_order === undefined) {
        return false;
      }
      return Number(ev.effective_story_time_order) <= cutoffStoryTime;
    }
    if (cutoffChapterRank !== null) {
      if (ev.chapter_id == null) return false;
      const evRank = rankById.get(Number(ev.chapter_id));
      if (evRank === undefined || evRank > cutoffChapterRank) return false;
      if (evRank === cutoffChapterRank && sceneRow) {
        const evSceneOrder = ev.scene_order != null ? Number(ev.scene_order) : 0;
        if (evSceneOrder > Number(sceneRow.scene_order)) return false;
      }
      return true;
    }
    return true;
  });

  // Sort events in chosen temporal dimension
  filteredEvents.sort((left, right) => (
    mode === 'narrative'
      ? compareNarrative(left, right, rankById)
      : compareChronological(left, right, rankById)
  ));

  // Batch-load all changes for filtered events in O(1) queries
  const changesByEventId = new Map();
  if (filteredEvents.length > 0) {
    const eventIds = filteredEvents.map(ev => ev.id);
    const changeRows = queryInChunks(eventIds, (chunk, placeholders) => db.all(
      `SELECT * FROM story_event_changes
       WHERE event_id IN (${placeholders})
       ORDER BY event_id, sort_order, id`,
      chunk
    ));
    for (const ch of changeRows) {
      let list = changesByEventId.get(ch.event_id);
      if (!list) {
        list = [];
        changesByEventId.set(ch.event_id, list);
      }
      list.push(ch);
    }
  }

  // Replay changes into structured projections
  const charStates = new Map(); // characterId -> Map(fieldKey -> entry)
  const relationStates = new Map(); // publicId -> snapshot
  const entityStates = new Map(); // entityId -> Map(fieldKey -> entry)
  const threadMutations = new Map(); // threadId -> patches applied
  const beliefStates = new Map(); // compositeKey -> latest belief snapshot
  const beliefVersions = new Map(); // compositeKey -> version counter
  const mentalStateMap = new Map(); // characterId:kind:itemId -> snapshot
  const commitmentMap = new Map(); // characterId:commitmentId -> snapshot
  const planRevisions = [];

  let lastEventId = 0;
  for (const ev of filteredEvents) {
    lastEventId = Math.max(lastEventId, Number(ev.id));
    const changes = changesByEventId.get(ev.id) || [];
    for (const ch of changes) {
      const value = parseJson(ch.new_value_json);
      if (ch.change_kind === 'character_state') {
        const cid = Number(ch.subject_ref);
        if (!charStates.has(cid)) charStates.set(cid, new Map());
        const fieldMap = charStates.get(cid);
        if (value === null) {
          fieldMap.delete(ch.field_key);
        } else {
          fieldMap.set(ch.field_key, {
            value,
            event_id: Number(ev.id),
            chapter_id: ev.chapter_id != null ? Number(ev.chapter_id) : null,
            scene_id: ev.scene_id != null ? Number(ev.scene_id) : null,
            story_time_order: ev.effective_story_time_order !== null && ev.effective_story_time_order !== undefined
              ? Number(ev.effective_story_time_order)
              : null,
            story_time_label: ev.story_time_label || ev.scene_story_time_label || '',
            branch_id: ev.branch_id != null ? Number(ev.branch_id) : null,
          });
        }
      } else if (ch.change_kind === 'relation') {
        const pubId = String(ch.subject_ref);
        if (ch.field_key === 'snapshot' && value && typeof value === 'object') {
          relationStates.set(pubId, {
            ...value,
            public_id: pubId,
            last_event_id: Number(ev.id),
            branch_id: ev.branch_id != null ? Number(ev.branch_id) : null,
          });
        } else if (relationStates.has(pubId)) {
          relationStates.set(pubId, {
            ...relationStates.get(pubId),
            [ch.field_key]: value,
            last_event_id: Number(ev.id),
            branch_id: ev.branch_id != null ? Number(ev.branch_id) : null,
          });
        }
      } else if (ch.change_kind === 'world_entity_state') {
        const eid = Number(ch.subject_ref);
        if (!entityStates.has(eid)) entityStates.set(eid, new Map());
        const fieldMap = entityStates.get(eid);
        if (value === null) {
          fieldMap.delete(ch.field_key);
        } else {
          fieldMap.set(ch.field_key, {
            value,
            event_id: Number(ev.id),
            chapter_id: ev.chapter_id != null ? Number(ev.chapter_id) : null,
            scene_id: ev.scene_id != null ? Number(ev.scene_id) : null,
            story_time_order: ev.effective_story_time_order !== null && ev.effective_story_time_order !== undefined
              ? Number(ev.effective_story_time_order)
              : null,
            branch_id: ev.branch_id != null ? Number(ev.branch_id) : null,
          });
        }
      } else if (ch.change_kind === 'thread_transition') {
        const tid = Number(ch.subject_ref);
        if (!threadMutations.has(tid)) threadMutations.set(tid, []);
        threadMutations.get(tid).push({ field_key: ch.field_key, value, event_id: Number(ev.id) });
      } else if (ch.change_kind === 'belief_update' && value && typeof value === 'object') {
        const op = String(value.op || 'upsert').trim();
        const cid = Number(value.character_id ?? ch.subject_ref);
        const beliefOrder = Number(value.belief_order || 1);
        const aboutCharId = beliefOrder === 2 && value.about_character_id != null
          ? Number(value.about_character_id)
          : null;
        const factKey = String(value.fact_key ?? ch.field_key);
        const bKey = `${cid}:${beliefOrder}:${aboutCharId ?? ''}:${factKey}`;
        if (op === 'delete') {
          beliefStates.delete(bKey);
        } else {
          const prev = beliefStates.get(bKey);
          const effCh = value.effective_chapter_id != null
            ? Number(value.effective_chapter_id)
            : (ev.chapter_id != null ? Number(ev.chapter_id) : null);
          const effSto = value.story_time_order != null
            ? Number(value.story_time_order)
            : (ev.effective_story_time_order !== null && ev.effective_story_time_order !== undefined
              ? Number(ev.effective_story_time_order)
              : null);
          const sameAnchor = prev && prev.effective_chapter_id === effCh && prev.story_time_order === effSto;
          const contradictingId = value.contradicting_evidence_id != null
            ? Number(value.contradicting_evidence_id)
            : (value.contradicted_by_event_id != null ? Number(value.contradicted_by_event_id) : null);
          const hasSubstantiveChange = Boolean(
            prev && (
              value.force_new_version === true
              || value.status !== prev.status
              || String(value.belief_claim || '') !== String(prev.belief_claim || '')
              || (beliefOrder === 2 ? (value.attributed_status || null) : null) !== (prev.attributed_status || null)
              || (contradictingId != null && contradictingId !== prev.contradicting_evidence_id)
              || value.revision_reason === 'corrected'
            )
          );
          const advanceVersion = !sameAnchor || hasSubstantiveChange;
          const nextVer = advanceVersion ? (beliefVersions.get(bKey) || 0) + 1 : prev.version;
          beliefVersions.set(bKey, nextVer);
          beliefStates.set(bKey, {
            id: !advanceVersion && prev ? prev.id : Number(ch.id),
            book_id: bid,
            character_id: cid,
            belief_order: beliefOrder,
            about_character_id: aboutCharId,
            attributed_status: beliefOrder === 2 ? (value.attributed_status || null) : null,
            subject_kind: value.subject_kind || 'fact',
            subject_ref: value.subject_ref || '',
            fact_key: factKey,
            status: value.status,
            belief_claim: value.belief_claim || '',
            secret_keywords: Array.isArray(value.secret_keywords) ? value.secret_keywords : [],
            secret_keywords_json: JSON.stringify(Array.isArray(value.secret_keywords) ? value.secret_keywords : []),
            source_event_id: value.source_event_id != null ? Number(value.source_event_id) : Number(ev.id),
            updated_chapter_id: effCh,
            effective_chapter_id: effCh,
            story_time_order: effSto,
            version: nextVer,
            belief_version: nextVer,
            confidence: value.confidence !== undefined && value.confidence !== null ? Number(value.confidence) : 1.0,
            note: value.note || '',
            revision_reason: value.revision_reason || '',
            source_character_id: value.source_character_id != null ? Number(value.source_character_id) : null,
            supersedes_belief_id: advanceVersion && prev ? prev.id : (prev ? prev.supersedes_belief_id : null),
            contradicting_evidence_id: contradictingId,
            contradicted_by_event_id: contradictingId,
            is_current: 1,
            salience: value.salience !== undefined && value.salience !== null ? Number(value.salience) : 1.0,
            decay_rate: value.decay_rate !== undefined && value.decay_rate !== null ? Number(value.decay_rate) : 0.05,
            last_recalled_day: value.last_recalled_day != null ? Number(value.last_recalled_day) : null,
            transmission_id: value.transmission_id != null ? Number(value.transmission_id) : null,
            relation_public_id: value.relation_public_id || null,
            trust_score_at_adoption: value.trust_score_at_adoption != null ? Number(value.trust_score_at_adoption) : null,
            adoption_outcome: value.adoption_outcome || null,
            adoption_rationale: value.adoption_rationale || '',
            last_event_id: Number(ev.id),
            branch_id: ev.branch_id != null ? Number(ev.branch_id) : null,
          });
        }
      } else if (ch.change_kind === 'mental_state_update' && value && typeof value === 'object') {
        const targetType = String(value.target_type || 'mental_state').trim();
        const op = String(value.op || 'upsert').trim();
        const cid = Number(value.character_id ?? ch.subject_ref);
        const effCh = value.effective_chapter_id != null
          ? Number(value.effective_chapter_id)
          : (ev.chapter_id != null ? Number(ev.chapter_id) : null);
        const effSto = value.story_time_order != null
          ? Number(value.story_time_order)
          : (ev.effective_story_time_order !== null && ev.effective_story_time_order !== undefined
            ? Number(ev.effective_story_time_order)
            : null);
        const evBranchId = ev.branch_id != null ? Number(ev.branch_id) : null;
        if (targetType === 'mental_state') {
          const kind = String(value.kind || 'goal');
          const itemId = String(value.item_id || '');
          const mKey = `${cid}:${kind}:${itemId}`;
          if (op === 'delete') {
            mentalStateMap.delete(mKey);
          } else {
            mentalStateMap.set(mKey, {
              book_id: bid,
              branch_id: evBranchId,
              character_id: cid,
              item_id: itemId,
              kind,
              title: value.title || '',
              description: value.description || '',
              priority: Number(value.priority ?? 50),
              status: value.status || 'active',
              progress: Number(value.progress ?? 0),
              target_ref: value.target_ref || '',
              abandon_condition: value.abandon_condition || '',
              emotional_state: value.emotional_state || '',
              source_session_id: value.source_session_id || null,
              source_turn: value.source_turn != null ? Number(value.source_turn) : null,
              source_event_id: Number(ev.id),
              effective_chapter_id: effCh,
              story_time_order: effSto,
              source_branch_id: value.source_branch_id != null ? Number(value.source_branch_id) : evBranchId,
            });
          }
        } else if (targetType === 'commitment') {
          const commitmentId = String(value.commitment_id || '');
          const cKey = `${cid}:${commitmentId}`;
          if (op === 'delete') {
            commitmentMap.delete(cKey);
          } else {
            commitmentMap.set(cKey, {
              book_id: bid,
              branch_id: evBranchId,
              character_id: cid,
              commitment_id: commitmentId,
              counterparty_id: value.counterparty_id != null ? Number(value.counterparty_id) : null,
              summary: value.summary || '',
              status: value.status || 'active',
              progress: Number(value.progress ?? 0),
              due_condition: value.due_condition || '',
              source_session_id: value.source_session_id || null,
              source_turn: value.source_turn != null ? Number(value.source_turn) : null,
              source_event_id: Number(ev.id),
              effective_chapter_id: effCh,
              story_time_order: effSto,
              source_branch_id: value.source_branch_id != null ? Number(value.source_branch_id) : evBranchId,
            });
          }
        } else if (targetType === 'plan_revision') {
          planRevisions.push({
            id: Number(ch.id),
            book_id: bid,
            branch_id: evBranchId,
            character_id: cid,
            plan_id: String(value.plan_id || ''),
            decision: value.decision,
            rationale: value.rationale || '',
            evidence_refs: Array.isArray(value.evidence_refs) ? value.evidence_refs : [],
            resource_snapshot: value.resource_snapshot && typeof value.resource_snapshot === 'object' ? value.resource_snapshot : {},
            source_session_id: value.source_session_id || null,
            source_turn: value.source_turn != null ? Number(value.source_turn) : null,
            source_event_id: Number(ev.id),
            effective_chapter_id: effCh,
            story_time_order: effSto,
          });
        }
      }
    }
  }

  // Hydrate characters, relations, world_entities, threads, and matching scenes in batched queries
  const charRows = db.all('SELECT id, name, role FROM characters WHERE book_id = ? ORDER BY id', [bid]);
  const charNameById = new Map(charRows.map(c => [Number(c.id), c.name]));
  const characters = charRows
    .filter(c => charStates.has(Number(c.id)) && charStates.get(Number(c.id)).size > 0)
    .map(c => {
      const statesObj = {};
      for (const [k, v] of charStates.get(Number(c.id))) {
        statesObj[k] = v;
      }
      return {
        character_id: Number(c.id),
        name: c.name,
        role: c.role || '',
        states: statesObj,
      };
    });

  const relTypes = new Map(
    db.all('SELECT * FROM relation_type_definitions WHERE book_id = ?', [bid]).map(t => [Number(t.id), t])
  );
  const relations = [...relationStates.values()]
    .sort((a, b) => String(a.public_id).localeCompare(String(b.public_id)))
    .map(rel => {
      const type = relTypes.get(Number(rel.relation_type_id));
      return {
        ...rel,
        endpoint_a_name: charNameById.get(Number(rel.endpoint_a)) || '',
        endpoint_b_name: charNameById.get(Number(rel.endpoint_b)) || '',
        type_key: type ? type.type_key : '',
        forward_label: type ? type.forward_label : '',
        reverse_label: type ? type.reverse_label : '',
      };
    });

  const entityRows = db.all('SELECT id, entity_type, name FROM world_entities WHERE book_id = ? ORDER BY id', [bid]);
  const worldEntities = entityRows
    .filter(ent => entityStates.has(Number(ent.id)) && entityStates.get(Number(ent.id)).size > 0)
    .map(ent => {
      const statesObj = {};
      for (const [k, v] of entityStates.get(Number(ent.id))) {
        statesObj[k] = v;
      }
      return {
        entity_id: Number(ent.id),
        entity_type: ent.entity_type,
        name: ent.name,
        states: statesObj,
      };
    });

  // Threads: reconstruct creation state from earliest pre-mutation old_value + replay cutoff-filtered threadMutations
  const rawThreads = db.all('SELECT * FROM story_threads WHERE book_id = ? ORDER BY id', [bid]);
  const includedEventIds = new Set(filteredEvents.map(ev => Number(ev.id)));
  const canonicalThreadChanges = rawThreads.length > 0
    ? db.all(
      `SELECT e.id AS event_id, e.chapter_id, e.narrative_sequence,
              sc.scene_order AS scene_order,
              COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order,
              ec.subject_ref, ec.field_key, ec.old_value_json, ec.sort_order, ec.id AS change_id
       FROM story_events e
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       JOIN story_event_changes ec
         ON ec.event_id = e.id AND ec.change_kind = 'thread_transition'
       WHERE e.book_id = ?
         AND e.branch_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM story_events s
           WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL
         )`,
      [bid]
    ).sort((left, right) => {
      const cmp = compareChronological(left, right, rankById);
      if (cmp !== 0) return cmp;
      if (Number(left.sort_order) !== Number(right.sort_order)) {
        return Number(left.sort_order) - Number(right.sort_order);
      }
      return Number(left.change_id) - Number(right.change_id);
    })
    : [];

  const initialThreadFields = new Map(); // threadId -> Map(fieldKey -> initialValue)
  for (const ch of canonicalThreadChanges) {
    const tid = Number(ch.subject_ref);
    if (!initialThreadFields.has(tid)) initialThreadFields.set(tid, new Map());
    const fields = initialThreadFields.get(tid);
    const oldVal = parseJson(ch.old_value_json);
    if (ch.field_key === 'snapshot' && oldVal && typeof oldVal === 'object') {
      for (const key of ['type', 'title', 'summary', 'status', 'importance', 'opened_chapter_id', 'target_chapter_id', 'resolved_event_id']) {
        if (!fields.has(key) && Object.hasOwn(oldVal, key)) {
          fields.set(key, oldVal[key]);
        }
      }
    } else if (!fields.has(ch.field_key) && ch.old_value_json !== null && ch.old_value_json !== undefined) {
      fields.set(ch.field_key, oldVal);
    }
  }

  let chapterMinStoryTime = null;
  if (mode === 'story_time' && cutoffStoryTime !== null && rawThreads.length > 0) {
    chapterMinStoryTime = new Map();
    const recordChapterTime = (chapterId, storyTime) => {
      if (chapterId == null || storyTime === null || storyTime === undefined) return;
      const cid = Number(chapterId);
      const t = Number(storyTime);
      if (!Number.isFinite(t)) return;
      const prev = chapterMinStoryTime.get(cid);
      if (prev === undefined || t < prev) chapterMinStoryTime.set(cid, t);
    };
    for (const sc of db.all(
      'SELECT chapter_id, story_time_order FROM scenes WHERE book_id = ? AND story_time_order IS NOT NULL',
      [bid]
    )) {
      recordChapterTime(sc.chapter_id, sc.story_time_order);
    }
    for (const ev of rawEvents) {
      if (ev.branch_id === null || ev.branch_id === branchId) {
        recordChapterTime(ev.chapter_id, ev.effective_story_time_order);
      }
    }
  }

  const threads = [];
  for (const th of rawThreads) {
    const tid = Number(th.id);
    const mutations = threadMutations.get(tid) || [];
    const initFields = initialThreadFields.get(tid);
    const initialOpenedChapterId = initFields && initFields.has('opened_chapter_id')
      ? (initFields.get('opened_chapter_id') != null ? Number(initFields.get('opened_chapter_id')) : null)
      : (th.opened_chapter_id != null ? Number(th.opened_chapter_id) : null);

    if (mutations.length === 0 && initialOpenedChapterId !== null) {
      if (cutoffChapterRank !== null) {
        const openRank = rankById.get(initialOpenedChapterId);
        if (openRank !== undefined && openRank > cutoffChapterRank) continue;
      }
      if (mode === 'story_time' && cutoffStoryTime !== null && chapterMinStoryTime) {
        const openStoryTime = chapterMinStoryTime.get(initialOpenedChapterId);
        if (openStoryTime !== undefined && openStoryTime > cutoffStoryTime) continue;
      }
    }

    const pickInit = (key, fallback) => (initFields && initFields.has(key) ? initFields.get(key) : fallback);
    const initResolvedRaw = pickInit('resolved_event_id', th.resolved_event_id != null ? Number(th.resolved_event_id) : null);
    let initResolvedEventId = initResolvedRaw != null ? Number(initResolvedRaw) : null;
    let initStatus = String(pickInit('status', th.status) || 'open');
    if (initResolvedEventId !== null && !includedEventIds.has(initResolvedEventId)) {
      initResolvedEventId = null;
      if (initStatus === 'resolved') initStatus = 'open';
    }

    const state = {
      id: tid,
      type: pickInit('type', th.type),
      title: pickInit('title', th.title),
      summary: pickInit('summary', th.summary || '') || '',
      status: initStatus,
      importance: pickInit('importance', th.importance),
      opened_chapter_id: initialOpenedChapterId,
      target_chapter_id: (() => {
        const v = pickInit('target_chapter_id', th.target_chapter_id != null ? Number(th.target_chapter_id) : null);
        return v != null ? Number(v) : null;
      })(),
      resolved_event_id: initResolvedEventId,
    };
    if (mutations.length > 0) {
      for (const m of mutations) {
        if (m.field_key === 'snapshot' && m.value && typeof m.value === 'object') {
          Object.assign(state, {
            type: m.value.type || state.type,
            title: m.value.title || state.title,
            summary: m.value.summary !== undefined ? String(m.value.summary) : state.summary,
            status: m.value.status || state.status,
            importance: m.value.importance || state.importance,
            opened_chapter_id: m.value.opened_chapter_id !== undefined ? m.value.opened_chapter_id : state.opened_chapter_id,
            target_chapter_id: m.value.target_chapter_id !== undefined ? m.value.target_chapter_id : state.target_chapter_id,
            resolved_event_id: m.value.resolved_event_id !== undefined
              ? m.value.resolved_event_id
              : (m.value.status === 'resolved' ? m.event_id : null),
          });
        } else if (m.field_key === 'status') {
          state.status = String(m.value || state.status);
          state.resolved_event_id = state.status === 'resolved'
            ? (state.resolved_event_id || m.event_id)
            : (state.status === 'open' || state.status === 'progressing' ? null : state.resolved_event_id);
        } else if (Object.hasOwn(state, m.field_key)) {
          state[m.field_key] = m.value;
        }
      }
    }
    threads.push(state);
  }

  // Matching scenes at cutoff (supports simultaneous multi-POV scenes sharing a story_time_order)
  let scenes = [];
  if (mode === 'story_time' && cutoffStoryTime !== null) {
    scenes = db.all(
      `SELECT sc.*, c.title AS chapter_title, ch.name AS pov_character_name, we.name AS location_entity_name
       FROM scenes sc
       JOIN chapters c ON c.id = sc.chapter_id
       LEFT JOIN volumes v ON v.id = c.volume_id
       LEFT JOIN characters ch ON ch.id = sc.pov_character_id
       LEFT JOIN world_entities we ON we.id = sc.location_entity_id
       WHERE sc.book_id = ? AND sc.story_time_order = ?
       ORDER BY COALESCE(v.sort_order, ${UNVOLUMED_SORT_ORDER}), COALESCE(c.sort_order, ${UNVOLUMED_SORT_ORDER}), sc.scene_order, sc.id`,
      [bid, cutoffStoryTime]
    );
  } else if (sceneRow) {
    scenes = [sceneRow];
  } else if (resolvedChapterId !== null) {
    scenes = db.all(
      `SELECT sc.*, c.title AS chapter_title, ch.name AS pov_character_name, we.name AS location_entity_name
       FROM scenes sc
       JOIN chapters c ON c.id = sc.chapter_id
       LEFT JOIN characters ch ON ch.id = sc.pov_character_id
       LEFT JOIN world_entities we ON we.id = sc.location_entity_id
       WHERE sc.book_id = ? AND sc.chapter_id = ?
       ORDER BY sc.scene_order, sc.id`,
      [bid, resolvedChapterId]
    );
  }

  const beliefs = [...beliefStates.values()]
    .sort((a, b) => (
      Number(a.character_id) - Number(b.character_id)
      || Number(a.belief_order) - Number(b.belief_order)
      || Number(a.about_character_id || 0) - Number(b.about_character_id || 0)
      || String(a.fact_key).localeCompare(String(b.fact_key))
    ))
    .map(b => ({
      ...b,
      character_name: charNameById.get(Number(b.character_id)) || '',
      about_character_name: b.about_character_id != null ? (charNameById.get(Number(b.about_character_id)) || '') : null,
    }));

  let witnesses = [];
  if (filteredEvents.length > 0) {
    const eventIds = filteredEvents.map(ev => Number(ev.id));
    const witnessRows = queryInChunks(eventIds, (chunk, placeholders) => (
      branchId !== null
        ? db.all(
          `SELECT ew.*, c.name AS character_name, e.title AS event_title,
                  COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
           FROM event_witnesses ew
           JOIN characters c ON c.id = ew.character_id
           JOIN story_events e ON e.id = ew.event_id
           LEFT JOIN scenes sc ON sc.id = e.scene_id
           WHERE ew.book_id = ? AND ew.event_id IN (${placeholders})
             AND (ew.branch_id IS NULL OR ew.branch_id = ?)
           ORDER BY ew.event_id, ew.id`,
          [bid, ...chunk, branchId]
        )
        : db.all(
          `SELECT ew.*, c.name AS character_name, e.title AS event_title,
                  COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
           FROM event_witnesses ew
           JOIN characters c ON c.id = ew.character_id
           JOIN story_events e ON e.id = ew.event_id
           LEFT JOIN scenes sc ON sc.id = e.scene_id
           WHERE ew.book_id = ? AND ew.event_id IN (${placeholders})
             AND ew.branch_id IS NULL
           ORDER BY ew.event_id, ew.id`,
          [bid, ...chunk]
        )
    ));
    witnesses = witnessRows;
  }

  const mentalStates = [...mentalStateMap.values()]
    .sort((a, b) => (
      Number(a.character_id) - Number(b.character_id)
      || String(a.kind).localeCompare(String(b.kind))
      || String(a.item_id).localeCompare(String(b.item_id))
    ))
    .map(m => ({
      ...m,
      character_name: charNameById.get(Number(m.character_id)) || '',
    }));

  const commitments = [...commitmentMap.values()]
    .sort((a, b) => (
      Number(a.character_id) - Number(b.character_id)
      || String(a.commitment_id).localeCompare(String(b.commitment_id))
    ))
    .map(c => ({
      ...c,
      character_name: charNameById.get(Number(c.character_id)) || '',
      counterparty_name: c.counterparty_id != null ? (charNameById.get(Number(c.counterparty_id)) || '') : null,
    }));

  return {
    book_id: bid,
    mode,
    cutoff: {
      chapter_id: resolvedChapterId,
      scene_id: sceneRow ? Number(sceneRow.id) : null,
      story_time_order: cutoffStoryTime,
      branch_id: branchId,
    },
    scenes,
    characters,
    relations,
    world_entities: worldEntities,
    threads,
    beliefs,
    witnesses,
    mental_states: mentalStates,
    mentalStates,
    commitments,
    plan_revisions: planRevisions,
    included_event_ids: [...includedEventIds],
    event_count: filteredEvents.length,
    last_event_id: lastEventId,
  };
}

module.exports = {
  getAsOfState,
  buildChapterRankMap,
  compareNarrative,
  compareChronological,
  resolveBranchOverlay,
  canonicalEventIncludedInBranch,
};
