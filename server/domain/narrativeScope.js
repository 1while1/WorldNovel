const db = require('../db');
const { listChapterPositions } = require('./chapterNavigation');
const { DomainError } = require('./errors');
const { queryInChunks } = require('./batchQuery');
const {
  getViewerEpistemicState,
  isEventVisibleToViewer,
  isRelationVisibleToViewer,
} = require('./epistemic');

const EPISTEMIC_MODES = new Set(['omniscient', 'pov']);

function containsSecretKeyword(text, secretKeywords) {
  if (!Array.isArray(secretKeywords) || !secretKeywords.length) return false;
  const hay = String(text || '').toLocaleLowerCase('zh-CN');
  if (!hay) return false;
  return secretKeywords.some(kw => {
    const needle = String(kw || '').trim().toLocaleLowerCase('zh-CN');
    return needle.length > 0 && hay.includes(needle);
  });
}

function parseOptionalPositiveId(value, field) {
  if (value === undefined || value === null || value === '') return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是正整数`, 400, { field });
  }
  return id;
}

function resolveBranchOverlay(bookId, branchId, chapterRankById) {
  if (branchId == null) return null;
  const branch = db.get('SELECT * FROM timeline_branches WHERE id = ? AND book_id = ?', [branchId, bookId]);
  if (!branch) {
    throw new DomainError('BRANCH_NOT_FOUND', '时间线分支不存在或不属于本书', 404, { field: 'branchId' });
  }
  let tombstonedEventIds = new Set();
  try {
    tombstonedEventIds = new Set(
      db.all(
        'SELECT canonical_event_id FROM branch_event_tombstones WHERE book_id = ? AND branch_id = ?',
        [bookId, branchId]
      ).map(r => Number(r.canonical_event_id))
    );
  } catch (_) {
    tombstonedEventIds = new Set();
  }
  let replacedCanonicalEventIds = new Set();
  try {
    replacedCanonicalEventIds = new Set(
      db.all(
        'SELECT replaces_canonical_event_id FROM story_events WHERE book_id = ? AND branch_id = ? AND replaces_canonical_event_id IS NOT NULL',
        [bookId, branchId]
      ).map(r => Number(r.replaces_canonical_event_id))
    );
  } catch (_) {
    replacedCanonicalEventIds = new Set();
  }
  let forkScene = null;
  if (branch.fork_scene_id != null) {
    try {
      forkScene = db.get(
        'SELECT id, chapter_id, scene_order, story_time_order FROM scenes WHERE id = ? AND book_id = ?',
        [branch.fork_scene_id, bookId]
      );
    } catch (_) {
      forkScene = null;
    }
  }
  const forkStoryTime = branch.fork_story_time_order !== null && branch.fork_story_time_order !== undefined
    ? Number(branch.fork_story_time_order)
    : (forkScene && forkScene.story_time_order !== null && forkScene.story_time_order !== undefined
      ? Number(forkScene.story_time_order)
      : null);
  const forkChapterId = branch.fork_chapter_id != null
    ? Number(branch.fork_chapter_id)
    : (forkScene ? Number(forkScene.chapter_id) : null);
  const forkChapterRank = forkChapterId != null && chapterRankById
    ? (chapterRankById.get(forkChapterId) ?? null)
    : null;
  const forkSceneOrder = forkScene ? Number(forkScene.scene_order) : null;
  const forkEventId = branch.fork_event_id != null ? Number(branch.fork_event_id) : null;

  return {
    branch,
    tombstonedEventIds,
    replacedCanonicalEventIds,
    forkStoryTime,
    forkChapterId,
    forkChapterRank,
    forkSceneOrder,
    forkEventId,
  };
}

function isCanonicalEventIncludedInBranch(ev, overlay, chapterRankById) {
  if (!overlay) return true;
  const eid = Number(ev.id);
  if (overlay.tombstonedEventIds && overlay.tombstonedEventIds.has(eid)) return false;
  if (overlay.replacedCanonicalEventIds && overlay.replacedCanonicalEventIds.has(eid)) return false;
  const effectiveStoryTime = ev.effective_story_time_order !== undefined
    ? ev.effective_story_time_order
    : (ev.story_time_order !== undefined ? ev.story_time_order : null);
  if (overlay.forkStoryTime !== null && overlay.forkStoryTime !== undefined) {
    if (effectiveStoryTime !== null && effectiveStoryTime !== undefined) {
      return Number(effectiveStoryTime) <= overlay.forkStoryTime;
    }
    if (overlay.forkChapterRank !== null && overlay.forkChapterRank !== undefined && chapterRankById) {
      if (ev.chapter_id == null) return false;
      const evRank = chapterRankById.get(Number(ev.chapter_id));
      if (evRank === undefined || evRank > overlay.forkChapterRank) return false;
      if (evRank === overlay.forkChapterRank && overlay.forkSceneOrder !== null && ev.scene_order != null) {
        return Number(ev.scene_order) <= overlay.forkSceneOrder;
      }
      return true;
    }
    return false;
  }
  if (overlay.forkChapterRank !== null && overlay.forkChapterRank !== undefined && chapterRankById) {
    if (ev.chapter_id == null) return false;
    const evRank = chapterRankById.get(Number(ev.chapter_id));
    if (evRank === undefined || evRank > overlay.forkChapterRank) return false;
    if (evRank === overlay.forkChapterRank && overlay.forkSceneOrder !== null && ev.scene_order != null) {
      return Number(ev.scene_order) <= overlay.forkSceneOrder;
    }
    return true;
  }
  if (overlay.forkEventId !== null && overlay.forkEventId !== undefined) {
    return eid <= overlay.forkEventId;
  }
  return true;
}

function loadSceneForScope(bookId, sceneId) {
  const row = db.get(
    `SELECT sc.*,
       c.title AS chapter_title,
       ch.name AS pov_character_name,
       we.name AS location_entity_name
     FROM scenes sc
     JOIN chapters c ON c.id = sc.chapter_id
     LEFT JOIN characters ch ON ch.id = sc.pov_character_id
     LEFT JOIN world_entities we ON we.id = sc.location_entity_id
     WHERE sc.id = ? AND sc.book_id = ?`,
    [sceneId, bookId]
  );
  if (!row) {
    throw new DomainError('SCENE_NOT_FOUND', '场景不存在或不属于本书', 404, { field: 'sceneId' });
  }
  return row;
}

function resolvePersistedWorldClockTime(bookId, branchId = null) {
  try {
    const scopeKey = branchId == null ? 0 : Number(branchId);
    const row = db.get(
      'SELECT current_story_time FROM world_clocks WHERE book_id = ? AND COALESCE(branch_id, 0) = ?',
      [bookId, scopeKey]
    );
    if (row && row.current_story_time !== null && row.current_story_time !== undefined) {
      return Number(row.current_story_time);
    }
    return null;
  } catch (_) {
    return null;
  }
}

function resolveChapterStoryTimeOrder(bookId, chapterId, branchId = null) {
  if (chapterId == null) return null;
  try {
    const row = branchId != null
      ? db.get(
        `SELECT MAX(val) AS max_order FROM (
           SELECT story_time_order AS val FROM scenes
           WHERE book_id = ? AND chapter_id = ? AND story_time_order IS NOT NULL
           UNION ALL
           SELECT e.story_time_order AS val FROM story_events e
           WHERE e.book_id = ? AND e.chapter_id = ? AND (e.branch_id IS NULL OR e.branch_id = ?)
             AND e.story_time_order IS NOT NULL
             AND NOT (e.branch_id IS NULL AND EXISTS (
               SELECT 1 FROM branch_event_tombstones t
               WHERE t.book_id = e.book_id AND t.branch_id = ? AND t.canonical_event_id = e.id
             ))
         )`,
        [bookId, Number(chapterId), bookId, Number(chapterId), branchId, branchId]
      )
      : db.get(
        `SELECT MAX(val) AS max_order FROM (
           SELECT story_time_order AS val FROM scenes
           WHERE book_id = ? AND chapter_id = ? AND story_time_order IS NOT NULL
           UNION ALL
           SELECT story_time_order AS val FROM story_events
           WHERE book_id = ? AND chapter_id = ? AND branch_id IS NULL AND story_time_order IS NOT NULL
         )`,
        [bookId, Number(chapterId), bookId, Number(chapterId)]
      );
    return row && row.max_order != null ? Number(row.max_order) : null;
  } catch (_) {
    return null;
  }
}

function resolveTimelineMaxStoryTimeOrder(bookId, allowedIds, branchId = null) {
  const clockTime = (!Array.isArray(allowedIds) || allowedIds.length === 0)
    ? resolvePersistedWorldClockTime(bookId, branchId)
    : null;
  if (clockTime !== null && Number.isFinite(clockTime)) {
    return clockTime;
  }
  try {
    const hasAllowed = Array.isArray(allowedIds) && allowedIds.length > 0;
    const chFilter = hasAllowed ? ` AND chapter_id IN (${allowedIds.map(Number).join(',')})` : '';
    const evChFilter = hasAllowed ? ` AND e.chapter_id IN (${allowedIds.map(Number).join(',')})` : '';
    const row = branchId != null
      ? db.get(
        `SELECT MAX(val) AS max_order FROM (
           SELECT story_time_order AS val FROM scenes
           WHERE book_id = ? AND story_time_order IS NOT NULL${chFilter}
           UNION ALL
           SELECT e.story_time_order AS val FROM story_events e
           WHERE e.book_id = ? AND (e.branch_id IS NULL OR e.branch_id = ?)
             AND e.story_time_order IS NOT NULL${evChFilter}
             AND NOT (e.branch_id IS NULL AND EXISTS (
               SELECT 1 FROM branch_event_tombstones t
               WHERE t.book_id = e.book_id AND t.branch_id = ? AND t.canonical_event_id = e.id
             ))
         )`,
        [bookId, bookId, branchId, branchId]
      )
      : db.get(
        `SELECT MAX(val) AS max_order FROM (
           SELECT story_time_order AS val FROM scenes
           WHERE book_id = ? AND story_time_order IS NOT NULL${chFilter}
           UNION ALL
           SELECT e.story_time_order AS val FROM story_events e
           WHERE e.book_id = ? AND e.branch_id IS NULL AND e.story_time_order IS NOT NULL${evChFilter}
         )`,
        [bookId, bookId]
      );
    return row && row.max_order != null ? Number(row.max_order) : null;
  } catch (_) {
    return null;
  }
}

function narrativeScope(bookId, chapterId, positions, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawBranchId = opts.branchId !== undefined ? opts.branchId : opts.branch_id;
  const rawSceneId = opts.sceneId !== undefined ? opts.sceneId : opts.scene_id;
  const rawExplicitStoryTime = opts.storyTimeOrder !== undefined ? opts.storyTimeOrder : opts.story_time_order;
  const hasExplicitStoryTime = rawExplicitStoryTime !== undefined && rawExplicitStoryTime !== null && rawExplicitStoryTime !== '';

  const pickViewer = () => {
    const candidates = [
      opts.viewerCharacterId,
      opts.viewer_character_id,
      opts.povCharacterId,
      opts.pov_character_id,
    ];
    for (const c of candidates) {
      if (c !== undefined && c !== null && c !== '') return c;
    }
    return undefined;
  };
  const explicitViewerId = pickViewer();
  const hasExplicitViewer = explicitViewerId !== undefined;

  const rawRequestedMode = opts.epistemicMode !== undefined ? opts.epistemicMode : opts.epistemic_mode;
  const requestedMode = rawRequestedMode || (hasExplicitViewer ? 'pov' : 'omniscient');
  if (!EPISTEMIC_MODES.has(requestedMode)) {
    throw new DomainError('VALIDATION_ERROR', 'epistemicMode 必须是 omniscient 或 pov', 400, { field: 'epistemicMode' });
  }

  const branchId = parseOptionalPositiveId(rawBranchId, 'branchId');
  const sceneId = parseOptionalPositiveId(rawSceneId, 'sceneId');

  let scene = null;
  if (sceneId != null) {
    scene = loadSceneForScope(bookId, sceneId);
    if (chapterId != null && Number(scene.chapter_id) !== Number(chapterId)) {
      throw new DomainError('VALIDATION_ERROR', '场景不属于指定的叙事边界章节', 400, { field: 'sceneId' });
    }
  }

  const inheritedViewerId = (!hasExplicitViewer && requestedMode === 'pov' && scene && scene.pov_character_id != null)
    ? scene.pov_character_id
    : undefined;
  const effectiveRawViewerId = hasExplicitViewer ? explicitViewerId : inheritedViewerId;
  const hasViewer = effectiveRawViewerId !== undefined && effectiveRawViewerId !== null && effectiveRawViewerId !== '';
  const epistemicMode = requestedMode === 'pov' && hasViewer ? 'pov' : 'omniscient';

  if (chapterId == null && epistemicMode !== 'pov' && branchId == null && sceneId == null && !hasExplicitStoryTime) {
    return null;
  }

  const chapters = (chapterId != null || branchId != null)
    ? (positions || listChapterPositions(bookId))
    : null;
  const chapterRankById = chapters
    ? new Map(chapters.map((ch, idx) => [Number(ch.id), ch.global_ordinal ?? idx + 1]))
    : null;

  const branchOverlay = branchId != null ? resolveBranchOverlay(bookId, branchId, chapterRankById) : null;

  let chapterScope = {
    chapterId: null,
    historical: false,
    allowedIds: null,
    allowedIdSet: null,
    storyTimeOrder: null,
  };
  if (chapterId != null) {
    const current = chapters.find(chapter => chapter.id === Number(chapterId));
    if (!current) throw new DomainError('CHAPTER_NOT_FOUND', '叙事边界章节不属于本书', 404);
    const allowedIds = chapters.filter(chapter => chapter.global_ordinal <= current.global_ordinal).map(chapter => chapter.id);
    let storyTimeOrder = null;
    if (hasExplicitStoryTime) {
      const parsed = Number(rawExplicitStoryTime);
      storyTimeOrder = Number.isFinite(parsed) ? parsed : null;
    } else if (scene && scene.story_time_order !== null && scene.story_time_order !== undefined) {
      storyTimeOrder = Number(scene.story_time_order);
    } else {
      storyTimeOrder = resolveChapterStoryTimeOrder(bookId, current.id, branchId);
    }
    chapterScope = {
      chapterId: current.id,
      historical: current.global_ordinal < chapters.length,
      allowedIds,
      allowedIdSet: new Set(allowedIds),
      storyTimeOrder: Number.isFinite(storyTimeOrder) ? storyTimeOrder : null,
    };
  } else {
    let storyTimeOrder = null;
    if (hasExplicitStoryTime) {
      const parsed = Number(rawExplicitStoryTime);
      storyTimeOrder = Number.isFinite(parsed) ? parsed : null;
    } else if (scene && scene.story_time_order !== null && scene.story_time_order !== undefined) {
      storyTimeOrder = Number(scene.story_time_order);
    } else {
      storyTimeOrder = resolvePersistedWorldClockTime(bookId, branchId);
    }
    chapterScope.storyTimeOrder = Number.isFinite(storyTimeOrder) ? storyTimeOrder : null;
  }

  const timelineMaxOrder = chapterScope.storyTimeOrder != null
    ? resolveTimelineMaxStoryTimeOrder(bookId, chapterScope.allowedIds, branchId)
    : null;
  const isFlashback = Boolean(
    chapterScope.storyTimeOrder != null
    && timelineMaxOrder != null
    && Number(chapterScope.storyTimeOrder) < Number(timelineMaxOrder)
  );

  let epistemic = null;
  let viewerCharacterId = null;
  if (epistemicMode === 'pov') {
    epistemic = getViewerEpistemicState(bookId, effectiveRawViewerId, {
      allowedIdSet: chapterScope.allowedIdSet,
      allowedIds: chapterScope.allowedIds,
      storyTimeOrder: chapterScope.storyTimeOrder,
      branchId,
    });
    viewerCharacterId = epistemic.viewerCharacterId;
  }

  return {
    ...chapterScope,
    bookId: Number(bookId),
    branchId,
    branch: branchOverlay ? branchOverlay.branch : null,
    branchOverlay,
    tombstonedEventIds: branchOverlay ? branchOverlay.tombstonedEventIds : null,
    replacedCanonicalEventIds: branchOverlay ? branchOverlay.replacedCanonicalEventIds : null,
    sceneId,
    scene,
    isFlashback,
    epistemicMode,
    viewerCharacterId,
    epistemic,
    secondOrderBeliefs: epistemic ? (epistemic.secondOrderBeliefs || []) : [],
  };
}

function chapterClause(scope, column) {
  if (!scope || !Array.isArray(scope.allowedIds)) return '';
  if (!['c.id', 'chapter_id', 'e.chapter_id', 's.chapter_id'].includes(column)) throw new Error('Invalid internal chapter column');
  return ' AND ' + column + ' IN (' + (scope.allowedIds.map(Number).join(',') || 'NULL') + ')';
}

function allowsHit(scope, hit) {
  if (!scope) return true;
  if (scope.epistemicMode === 'pov' && scope.epistemic) {
    if (hit.sourceType === 'event' || hit.sourceType === 'story_event') {
      if (!isEventVisibleToViewer(hit.sourceId, scope.epistemic)) return false;
    } else if (hit.sourceType === 'offscreen_event') {
      if (scope.epistemic.hiddenOffscreenEventIds && scope.epistemic.hiddenOffscreenEventIds.has(Number(hit.sourceId))) {
        return false;
      }
    } else if (hit.sourceType === 'entity_state' || hit.sourceType === 'world_entity_state') {
      const key = hit.fieldKey ? `${hit.sourceId}:${hit.fieldKey}` : String(hit.sourceId);
      if (scope.epistemic.hiddenEntityStateKeys && (
        scope.epistemic.hiddenEntityStateKeys.has(key)
        || scope.epistemic.hiddenEntityStateKeys.has(String(hit.sourceId))
      )) {
        return false;
      }
    } else if (hit.sourceType === 'relation') {
      const isSecret = hit.secrecy === 'secret' || String(hit.context || '').includes('secret');
      if (!isRelationVisibleToViewer({ public_id: hit.sourceId, secrecy: isSecret ? 'secret' : 'public' }, scope.epistemic)) {
        return false;
      }
    }
    if (hit.sourceType !== 'belief' && Array.isArray(scope.epistemic.secretKeywords) && scope.epistemic.secretKeywords.length) {
      const hay = `${hit.title || ''} ${hit.quote || ''} ${hit.context || ''}`;
      if (containsSecretKeyword(hay, scope.epistemic.secretKeywords)) return false;
    }
  }
  const hitBranchId = hit.branchId !== undefined
    ? hit.branchId
    : (hit.location?.branchId !== undefined ? hit.location.branchId : null);
  if (scope.branchId != null) {
    if (hitBranchId != null && Number(hitBranchId) !== Number(scope.branchId)) return false;
    if (hit.sourceType === 'event' || hit.sourceType === 'story_event') {
      const eid = Number(hit.sourceId);
      if (scope.tombstonedEventIds && scope.tombstonedEventIds.has(eid)) return false;
      if (scope.replacedCanonicalEventIds && scope.replacedCanonicalEventIds.has(eid)) return false;
    }
  } else if (hitBranchId != null) {
    return false;
  }
  if (scope.storyTimeOrder !== undefined && scope.storyTimeOrder !== null
    && hit.location?.storyTimeOrder !== undefined && hit.location?.storyTimeOrder !== null) {
    if (Number(hit.location.storyTimeOrder) > Number(scope.storyTimeOrder)) return false;
  }
  if ((scope.historical || scope.isFlashback || scope.branchId != null)
    && ['character_state', 'entity_state'].includes(hit.sourceType)) {
    return false;
  }
  if (!Array.isArray(scope.allowedIds)) {
    if ((scope.isFlashback || scope.branchId != null) && !hit.location && ['relation', 'thread'].includes(hit.sourceType)) {
      return false;
    }
    return true;
  }
  if (hit.location?.chapterId) {
    const chapterId = Number(hit.location.chapterId);
    return scope.allowedIdSet ? scope.allowedIdSet.has(chapterId) : scope.allowedIds.includes(chapterId);
  }
  if (['chapter_final', 'chapter_draft', 'event'].includes(hit.sourceType)) return false;
  return !(scope.historical || scope.isFlashback || scope.branchId != null) || !['relation', 'thread'].includes(hit.sourceType);
}

function historicalStateText(bookId, scope) {
  const isPov = scope?.epistemicMode === 'pov' && Boolean(scope.epistemic);
  const branchId = scope?.branchId != null ? Number(scope.branchId) : null;
  const storyTimeCutoff = scope?.storyTimeOrder !== undefined && scope?.storyTimeOrder !== null
    ? Number(scope.storyTimeOrder)
    : null;
  const positions = listChapterPositions(bookId);
  const chapterRankById = new Map(positions.map((ch, idx) => [Number(ch.id), ch.global_ordinal ?? idx + 1]));
  const branchOverlay = branchId != null
    ? (scope.branchOverlay || resolveBranchOverlay(bookId, branchId, chapterRankById))
    : null;

  const rawEvents = branchId != null
    ? db.all(
      'SELECT e.*, sc.scene_order, COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order'
      + ' FROM story_events e LEFT JOIN scenes sc ON sc.id = e.scene_id'
      + ' WHERE e.book_id = ? AND (e.branch_id IS NULL OR e.branch_id = ?)' + chapterClause(scope, 'e.chapter_id'),
      [bookId, branchId]
    )
    : db.all(
      'SELECT e.*, sc.scene_order, COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order'
      + ' FROM story_events e LEFT JOIN scenes sc ON sc.id = e.scene_id'
      + ' WHERE e.book_id = ? AND e.branch_id IS NULL' + chapterClause(scope, 'e.chapter_id'),
      [bookId]
    );

  // Filter by branch overlay and storyTimeOrder cutoff before computing supersession
  // so future-time or tombstoned events cannot supersede active past events.
  let events = rawEvents.filter(event => {
    if (branchOverlay && event.branch_id == null) {
      if (!isCanonicalEventIncludedInBranch(event, branchOverlay, chapterRankById)) return false;
    }
    if (storyTimeCutoff != null && event.effective_story_time_order != null && Number(event.effective_story_time_order) > storyTimeCutoff) {
      return false;
    }
    return true;
  });

  const supersededIds = new Set();
  for (const event of events) {
    if (event.supersedes_event_id != null) {
      supersededIds.add(Number(event.supersedes_event_id));
    }
  }
  events = events.filter(event => !supersededIds.has(Number(event.id)));

  if (isPov) {
    events = events.filter(event => isEventVisibleToViewer(event.id, scope.epistemic));
  }
  const ranks = new Map((scope.allowedIds || positions.map(p => p.id)).map((id, index) => [id, index]));
  events.sort((left, right) => {
    const lt = left.effective_story_time_order;
    const rt = right.effective_story_time_order;
    const lNull = lt === null || lt === undefined ? 1 : 0;
    const rNull = rt === null || rt === undefined ? 1 : 0;
    if (lNull !== rNull) return lNull - rNull;
    if (lNull === 0 && Number(lt) !== Number(rt)) return Number(lt) - Number(rt);
    return (ranks.get(left.chapter_id) || 0) - (ranks.get(right.chapter_id) || 0)
      || (Number(left.scene_order) || 0) - (Number(right.scene_order) || 0)
      || left.narrative_sequence - right.narrative_sequence
      || left.id - right.id;
  });
  const changesByEventId = new Map();
  if (events.length > 0) {
    const eventIds = events.map(event => event.id);
    const changeRows = queryInChunks(eventIds, (chunk, placeholders) => db.all(
      `SELECT ec.*, c.name
       FROM story_event_changes ec
       LEFT JOIN characters c ON c.id = CAST(ec.subject_ref AS INTEGER) AND c.book_id = ?
       WHERE ec.event_id IN (${placeholders})
       ORDER BY ec.event_id, ec.sort_order, ec.id`,
      [bookId, ...chunk]
    ));
    for (const change of changeRows) {
      let list = changesByEventId.get(change.event_id);
      if (!list) {
        list = [];
        changesByEventId.set(change.event_id, list);
      }
      list.push(change);
    }
  }
  const states = new Map();
  const relations = new Map();
  const threadChanges = new Map();
  for (const event of events) {
    for (const change of (changesByEventId.get(event.id) || [])) {
      let value;
      try { value = JSON.parse(change.new_value_json); } catch { value = change.new_value_json; }
      const label = (change.name || change.subject_ref) + '·' + change.field_key;
      const meta = `[chapterId=${event.chapter_id}, eventId=${event.id}`
        + (event.effective_story_time_order != null ? `, storyTime=${event.effective_story_time_order}` : '')
        + (event.branch_id != null ? `, branchId=${event.branch_id}` : '')
        + ']';
      const text = label + '=' + JSON.stringify(value) + ' ' + meta;
      if (change.change_kind === 'character_state') {
        const key = change.subject_ref + ':' + change.field_key;
        if (isPov && scope.epistemic.hiddenStateKeys.has(key)) continue;
        if (value === null) states.delete(key);
        else states.set(key, text);
      } else if (change.change_kind === 'relation') {
        if (isPov) {
          const secrecy = value && typeof value === 'object' ? value.secrecy : 'public';
          if (!isRelationVisibleToViewer({ public_id: change.subject_ref, secrecy }, scope.epistemic)) {
            continue;
          }
        }
        relations.set(change.subject_ref, text);
      } else if (change.change_kind === 'thread_transition') {
        threadChanges.set(change.subject_ref, text);
      }
    }
  }
  const lines = [...states.values(), ...relations.values(), ...threadChanges.values()];
  const scopeTags = [];
  if (scope?.chapterId != null) scopeTags.push(`chapterId=${scope.chapterId}`);
  if (branchId != null) {
    const bName = branchOverlay?.branch?.name ? `「${branchOverlay.branch.name}」` : '';
    scopeTags.push(`分支${bName}(branchId=${branchId})`);
  }
  if (storyTimeCutoff != null) {
    scopeTags.push(`storyTime<=${storyTimeCutoff}${scope?.isFlashback ? '（倒叙/闪回）' : ''}`);
  }
  const scopeSummary = scopeTags.length ? scopeTags.join('、') : `chapterId=${scope?.chapterId}`;

  if (isPov) {
    const ATTRIBUTED_STATUS_LABELS = {
      known: '已知晓',
      suspected: '怀疑',
      false_belief: '误信',
      unknown: '不知情',
    };
    for (const belief of scope.epistemic.falseBeliefs) {
      if (belief.belief_claim) {
        lines.push(`【${scope.epistemic.viewerName}当前坚信】${belief.belief_claim}`);
      }
    }
    for (const belief of scope.epistemic.suspectedBeliefs) {
      if (belief.belief_claim) {
        lines.push(`【${scope.epistemic.viewerName}怀疑】${belief.belief_claim}`);
      }
    }
    const secondOrder = Array.isArray(scope.epistemic.secondOrderBeliefs)
      ? scope.epistemic.secondOrderBeliefs.slice(0, 12)
      : [];
    for (const belief of secondOrder) {
      const aboutName = belief.about_character_name || `角色#${belief.about_character_id}`;
      const attrLabel = ATTRIBUTED_STATUS_LABELS[belief.attributed_status] || belief.attributed_status || '认知';
      const claim = belief.belief_claim || belief.fact_key;
      if (claim) {
        lines.push(`【${scope.epistemic.viewerName}认为${aboutName}${attrLabel}】${claim}`);
      }
    }
    return `【视角历史认知】截至${scopeSummary}、仅限视角人物「${scope.epistemic.viewerName}」亲历与已知的记录；未见证事件与保密关系已隔离。\n`
      + (lines.length ? lines.join('\n') : '暂无该视角人物可追溯的历史见证记录。');
  }
  return `【历史正典】截至${scopeSummary}的事件状态、关系与线索记录；未注入全书最新投影。\n`
    + (lines.length ? lines.join('\n') : '暂无可追溯的历史状态；不得用全书最新状态补猜。');
}

function getAsOfState(bookId, query) {
  return require('./temporalState').getAsOfState(bookId, query);
}

function pickFirstDefined(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

function extractScopeOptions(input) {
  if (!input || typeof input !== 'object') return {};
  const nestedScope = input.scope && typeof input.scope === 'object' && !Array.isArray(input.scope) ? input.scope : null;
  const nestedNarrative = input.narrativeScope && typeof input.narrativeScope === 'object' && !Array.isArray(input.narrativeScope)
    ? input.narrativeScope
    : (input.narrative_scope && typeof input.narrative_scope === 'object' && !Array.isArray(input.narrative_scope)
      ? input.narrative_scope
      : null);
  const pick = (camel, snake) => pickFirstDefined(
    input[camel],
    input[snake],
    nestedScope && nestedScope[camel],
    nestedScope && nestedScope[snake],
    nestedNarrative && nestedNarrative[camel],
    nestedNarrative && nestedNarrative[snake]
  );

  const out = {};
  const branchId = pick('branchId', 'branch_id');
  if (branchId !== undefined) out.branchId = branchId;
  const sceneId = pick('sceneId', 'scene_id');
  if (sceneId !== undefined) out.sceneId = sceneId;
  const viewerCharacterId = pick('viewerCharacterId', 'viewer_character_id');
  if (viewerCharacterId !== undefined) out.viewerCharacterId = viewerCharacterId;
  const povCharacterId = pick('povCharacterId', 'pov_character_id');
  if (povCharacterId !== undefined) out.povCharacterId = povCharacterId;
  const epistemicMode = pick('epistemicMode', 'epistemic_mode');
  if (epistemicMode !== undefined) out.epistemicMode = epistemicMode;
  const storyTimeOrder = pick('storyTimeOrder', 'story_time_order');
  if (storyTimeOrder !== undefined) out.storyTimeOrder = storyTimeOrder;
  return out;
}

function hasScopeOptions(opts) {
  if (!opts || typeof opts !== 'object') return false;
  return [
    opts.branchId,
    opts.sceneId,
    opts.viewerCharacterId,
    opts.povCharacterId,
    opts.epistemicMode,
    opts.storyTimeOrder,
  ].some(v => v !== undefined && v !== null && v !== '');
}

function parseStrictPositiveInt(value, field) {
  if (typeof value === 'boolean') {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是正整数`, 400, { field });
  }
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是正整数`, 400, { field });
  }
  return id;
}

function parseStrictFiniteNumber(value, field) {
  if (typeof value === 'boolean') {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是有限数字`, 400, { field });
  }
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是有限数字`, 400, { field });
  }
  return n;
}

function parseAndValidateScopeParams(bookId, input, { chapterId = null } = {}) {
  const raw = extractScopeOptions(input);
  if (!hasScopeOptions(raw)) return {};

  const out = {};
  if (raw.branchId !== undefined) {
    out.branchId = parseStrictPositiveInt(raw.branchId, 'branchId');
  }
  if (raw.sceneId !== undefined) {
    out.sceneId = parseStrictPositiveInt(raw.sceneId, 'sceneId');
  }
  if (raw.viewerCharacterId !== undefined) {
    out.viewerCharacterId = parseStrictPositiveInt(raw.viewerCharacterId, 'viewerCharacterId');
  }
  if (raw.povCharacterId !== undefined) {
    out.povCharacterId = parseStrictPositiveInt(raw.povCharacterId, 'povCharacterId');
    if (out.viewerCharacterId === undefined) {
      out.viewerCharacterId = out.povCharacterId;
    }
  }
  if (raw.epistemicMode !== undefined) {
    const mode = typeof raw.epistemicMode === 'string' ? raw.epistemicMode.trim() : '';
    if (!EPISTEMIC_MODES.has(mode)) {
      throw new DomainError('VALIDATION_ERROR', 'epistemicMode 必须是 omniscient 或 pov', 400, { field: 'epistemicMode' });
    }
    out.epistemicMode = mode;
  }
  if (raw.storyTimeOrder !== undefined) {
    out.storyTimeOrder = parseStrictFiniteNumber(raw.storyTimeOrder, 'storyTimeOrder');
  }

  const numericBookId = Number(bookId);
  const hasBook = Number.isInteger(numericBookId) && numericBookId > 0;
  if (!hasBook && (out.branchId !== undefined || out.sceneId !== undefined || out.viewerCharacterId !== undefined)) {
    throw new DomainError('VALIDATION_ERROR', '指定 branchId、sceneId 或 viewerCharacterId 时必须绑定有效书籍', 400);
  }

  if (hasBook) {
    if (out.branchId !== undefined) {
      const branch = db.get('SELECT id FROM timeline_branches WHERE id = ? AND book_id = ?', [out.branchId, numericBookId]);
      if (!branch) {
        throw new DomainError('VALIDATION_ERROR', '时间线分支不存在或不属于当前书籍', 400, { field: 'branchId', branchId: out.branchId });
      }
    }
    if (out.sceneId !== undefined) {
      const scene = db.get('SELECT id, chapter_id FROM scenes WHERE id = ? AND book_id = ?', [out.sceneId, numericBookId]);
      if (!scene) {
        throw new DomainError('VALIDATION_ERROR', '场景不存在或不属于当前书籍', 400, { field: 'sceneId', sceneId: out.sceneId });
      }
      if (chapterId != null && Number(scene.chapter_id) !== Number(chapterId)) {
        throw new DomainError('VALIDATION_ERROR', '场景不属于指定的叙事边界章节', 400, { field: 'sceneId', sceneId: out.sceneId, chapterId: Number(chapterId) });
      }
    }
    if (out.viewerCharacterId !== undefined) {
      const ch = db.get('SELECT id FROM characters WHERE id = ? AND book_id = ?', [out.viewerCharacterId, numericBookId]);
      if (!ch) {
        throw new DomainError('VALIDATION_ERROR', '视角人物不存在或不属于当前书籍', 400, { field: 'viewerCharacterId', viewerCharacterId: out.viewerCharacterId });
      }
    }
  }

  return out;
}

module.exports = {
  narrativeScope,
  chapterClause,
  allowsHit,
  historicalStateText,
  getAsOfState,
  containsSecretKeyword,
  resolveBranchOverlay,
  isCanonicalEventIncludedInBranch,
  extractScopeOptions,
  hasScopeOptions,
  parseAndValidateScopeParams,
  resolveTimelineMaxStoryTimeOrder,
  resolvePersistedWorldClockTime,
};
