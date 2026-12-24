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

function resolveChapterStoryTimeOrder(bookId, chapterId) {
  if (chapterId == null) return null;
  try {
    const row = db.get(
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

function narrativeScope(bookId, chapterId, positions, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawViewerId = opts.viewerCharacterId !== undefined ? opts.viewerCharacterId : opts.viewer_character_id;
  const hasViewer = rawViewerId !== undefined && rawViewerId !== null && rawViewerId !== '';
  const requestedMode = opts.epistemicMode || opts.epistemic_mode || (hasViewer ? 'pov' : 'omniscient');
  if (!EPISTEMIC_MODES.has(requestedMode)) {
    throw new DomainError('VALIDATION_ERROR', `epistemicMode 必须是 omniscient 或 pov`, 400, { field: 'epistemicMode' });
  }
  const epistemicMode = requestedMode === 'pov' && hasViewer ? 'pov' : 'omniscient';
  if (chapterId == null && epistemicMode !== 'pov') return null;

  let chapterScope = {
    chapterId: null,
    historical: false,
    allowedIds: null,
    allowedIdSet: null,
    storyTimeOrder: null,
  };
  if (chapterId != null) {
    const chapters = positions || listChapterPositions(bookId);
    const current = chapters.find(chapter => chapter.id === Number(chapterId));
    if (!current) throw new DomainError('CHAPTER_NOT_FOUND', '叙事边界章节不属于本书', 404);
    const allowedIds = chapters.filter(chapter => chapter.global_ordinal <= current.global_ordinal).map(chapter => chapter.id);
    const explicitStoryTime = opts.storyTimeOrder !== undefined ? opts.storyTimeOrder : opts.story_time_order;
    const storyTimeOrder = explicitStoryTime !== undefined && explicitStoryTime !== null && explicitStoryTime !== ''
      ? Number(explicitStoryTime)
      : resolveChapterStoryTimeOrder(bookId, current.id);
    chapterScope = {
      chapterId: current.id,
      historical: current.global_ordinal < chapters.length,
      allowedIds,
      allowedIdSet: new Set(allowedIds),
      storyTimeOrder: Number.isFinite(storyTimeOrder) ? storyTimeOrder : null,
    };
  } else {
    const explicitStoryTime = opts.storyTimeOrder !== undefined ? opts.storyTimeOrder : opts.story_time_order;
    if (explicitStoryTime !== undefined && explicitStoryTime !== null && explicitStoryTime !== '') {
      const parsed = Number(explicitStoryTime);
      chapterScope.storyTimeOrder = Number.isFinite(parsed) ? parsed : null;
    }
  }

  let epistemic = null;
  let viewerCharacterId = null;
  if (epistemicMode === 'pov') {
    epistemic = getViewerEpistemicState(bookId, rawViewerId, {
      allowedIdSet: chapterScope.allowedIdSet,
      allowedIds: chapterScope.allowedIds,
      storyTimeOrder: chapterScope.storyTimeOrder,
    });
    viewerCharacterId = epistemic.viewerCharacterId;
  }

  return {
    ...chapterScope,
    epistemicMode,
    viewerCharacterId,
    epistemic,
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
  if (!Array.isArray(scope.allowedIds)) return true;
  if (hit.location?.chapterId) {
    const chapterId = Number(hit.location.chapterId);
    return scope.allowedIdSet ? scope.allowedIdSet.has(chapterId) : scope.allowedIds.includes(chapterId);
  }
  if (scope.storyTimeOrder !== undefined && scope.storyTimeOrder !== null && hit.location?.storyTimeOrder !== undefined && hit.location?.storyTimeOrder !== null) {
    return Number(hit.location.storyTimeOrder) <= Number(scope.storyTimeOrder);
  }
  if (['chapter_final', 'chapter_draft', 'event'].includes(hit.sourceType)) return false;
  return !scope.historical || !['relation', 'thread'].includes(hit.sourceType);
}

function historicalStateText(bookId, scope) {
  const isPov = scope?.epistemicMode === 'pov' && Boolean(scope.epistemic);
  let events = db.all(
    'SELECT e.*, sc.scene_order, COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order'
    + ' FROM story_events e LEFT JOIN scenes sc ON sc.id = e.scene_id'
    + ' WHERE e.book_id = ? AND e.branch_id IS NULL' + chapterClause(scope, 'e.chapter_id')
    + ' AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL' + chapterClause(scope, 's.chapter_id') + ')',
    [bookId]
  );
  if (isPov) {
    events = events.filter(event => isEventVisibleToViewer(event.id, scope.epistemic));
  }
  const ranks = new Map((scope.allowedIds || []).map((id, index) => [id, index]));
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
  if (isPov) {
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
    return `【视角历史认知】截至chapterId=${scope.chapterId}、仅限视角人物「${scope.epistemic.viewerName}」亲历与已知的记录；未见证事件与保密关系已隔离。\n`
      + (lines.length ? lines.join('\n') : '暂无该视角人物可追溯的历史见证记录。');
  }
  return '【历史正典】截至chapterId=' + scope.chapterId + '的事件状态、关系与线索记录；未注入全书最新投影。\n'
    + (lines.length ? lines.join('\n') : '暂无可追溯的历史状态；不得用全书最新状态补猜。');
}

function getAsOfState(bookId, query) {
  return require('./temporalState').getAsOfState(bookId, query);
}

module.exports = {
  narrativeScope,
  chapterClause,
  allowsHit,
  historicalStateText,
  getAsOfState,
  containsSecretKeyword,
};
