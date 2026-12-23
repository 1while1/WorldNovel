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
    if (mode === 'narrative' && cutoffChapterRank !== null) {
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

  // Threads: include threads opened up to cutoff (or mutated by an event up to cutoff)
  const rawThreads = db.all('SELECT * FROM story_threads WHERE book_id = ? ORDER BY id', [bid]);
  const threads = [];
  for (const th of rawThreads) {
    const tid = Number(th.id);
    const mutations = threadMutations.get(tid) || [];
    if (mode === 'narrative' && cutoffChapterRank !== null && th.opened_chapter_id != null && mutations.length === 0) {
      const openRank = rankById.get(Number(th.opened_chapter_id));
      if (openRank !== undefined && openRank > cutoffChapterRank) continue;
    }
    const state = {
      id: tid,
      type: th.type,
      title: th.title,
      summary: th.summary || '',
      status: th.status,
      importance: th.importance,
      opened_chapter_id: th.opened_chapter_id != null ? Number(th.opened_chapter_id) : null,
      target_chapter_id: th.target_chapter_id != null ? Number(th.target_chapter_id) : null,
      resolved_event_id: th.resolved_event_id != null ? Number(th.resolved_event_id) : null,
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
    event_count: filteredEvents.length,
    last_event_id: lastEventId,
  };
}

module.exports = {
  getAsOfState,
  buildChapterRankMap,
  compareNarrative,
  compareChronological,
};
