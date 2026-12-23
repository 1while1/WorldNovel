const db = require('../db');
const { listChapterPositions } = require('./chapterNavigation');
const { DomainError } = require('./errors');
const { queryInChunks } = require('./batchQuery');

function narrativeScope(bookId, chapterId, positions) {
  if (chapterId == null) return null;
  const chapters = positions || listChapterPositions(bookId);
  const current = chapters.find(chapter => chapter.id === Number(chapterId));
  if (!current) throw new DomainError('CHAPTER_NOT_FOUND', '叙事边界章节不属于本书', 404);
  const allowedIds = chapters.filter(chapter => chapter.global_ordinal <= current.global_ordinal).map(chapter => chapter.id);
  return {
    chapterId: current.id,
    historical: current.global_ordinal < chapters.length,
    allowedIds,
    allowedIdSet: new Set(allowedIds),
  };
}

function chapterClause(scope, column) {
  if (!scope) return '';
  if (!['c.id', 'chapter_id', 'e.chapter_id', 's.chapter_id'].includes(column)) throw new Error('Invalid internal chapter column');
  return ' AND ' + column + ' IN (' + (scope.allowedIds.map(Number).join(',') || 'NULL') + ')';
}

function allowsHit(scope, hit) {
  if (!scope) return true;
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
  const events = db.all(
    'SELECT e.*, sc.scene_order, COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order'
    + ' FROM story_events e LEFT JOIN scenes sc ON sc.id = e.scene_id'
    + ' WHERE e.book_id = ? AND e.branch_id IS NULL' + chapterClause(scope, 'e.chapter_id')
    + ' AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL' + chapterClause(scope, 's.chapter_id') + ')',
    [bookId]
  );
  const ranks = new Map(scope.allowedIds.map((id, index) => [id, index]));
  events.sort((left, right) => {
    const lt = left.effective_story_time_order;
    const rt = right.effective_story_time_order;
    const lNull = lt === null || lt === undefined ? 1 : 0;
    const rNull = rt === null || rt === undefined ? 1 : 0;
    if (lNull !== rNull) return lNull - rNull;
    if (lNull === 0 && Number(lt) !== Number(rt)) return Number(lt) - Number(rt);
    return ranks.get(left.chapter_id) - ranks.get(right.chapter_id)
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
        if (value === null) states.delete(key);
        else states.set(key, text);
      } else if (change.change_kind === 'relation') {
        relations.set(change.subject_ref, text);
      } else if (change.change_kind === 'thread_transition') {
        threadChanges.set(change.subject_ref, text);
      }
    }
  }
  const lines = [...states.values(), ...relations.values(), ...threadChanges.values()];
  return '【历史正典】截至chapterId=' + scope.chapterId + '的事件状态、关系与线索记录；未注入全书最新投影。\n'
    + (lines.length ? lines.join('\n') : '暂无可追溯的历史状态；不得用全书最新状态补猜。');
}

function getAsOfState(bookId, query) {
  return require('./temporalState').getAsOfState(bookId, query);
}

module.exports = { narrativeScope, chapterClause, allowsHit, historicalStateText, getAsOfState };
