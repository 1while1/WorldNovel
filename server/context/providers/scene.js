// 当前场景元信息 Provider（基于 server/domain/scenes.js）：
// 为激活章节注入场景标题、POV 人物、地点实体、故事时间与节拍摘要；
// 若当前无章节或本章未配置任何场景行，则返回 null（对旧书零额外 prompt 开销）。
const { getScene, listScenes } = require('../../domain/scenes');

function formatSceneLine(sc, idx, options = {}) {
  const orderNum = sc.scene_order != null ? Number(sc.scene_order) + 1 : idx + 1;
  const head = `场景${orderNum}${sc.title ? `《${sc.title}》` : ''}`;
  const meta = [];
  const povName = options.povName || sc.pov_character_name;
  if (povName) meta.push(`POV：${povName}`);
  const loc = sc.location_entity_name || sc.location_label;
  if (loc) meta.push(`地点：${loc}`);
  if (sc.story_time_label || (sc.story_time_order !== null && sc.story_time_order !== undefined)) {
    const timeText = sc.story_time_label
      ? (sc.story_time_order !== null && sc.story_time_order !== undefined
        ? `${sc.story_time_label} (#${sc.story_time_order})`
        : sc.story_time_label)
      : `#${sc.story_time_order}`;
    meta.push(`故事时间：${timeText}`);
  }
  if (options.isFlashback) meta.push('倒叙/闪回（严禁剧透后续时间线事件）');
  if (options.branchLabel) meta.push(`分支：${options.branchLabel}`);
  if (sc.abstract_act) meta.push(`节拍：${sc.abstract_act}`);
  const prefix = options.active ? '★ 当前激活场景：' : '◆ ';
  return `${prefix}${head}${meta.length ? `（${meta.join('；')}）` : ''}`;
}

module.exports = {
  name: 'scene',
  title: '当前场景元信息',
  priority: 12,
  budget: 1200,
  build({ book, db, chapterId, sceneId, scene_id, narrativeScope }) {
    if (!book) return null;
    const rawSceneId = narrativeScope?.sceneId ?? (sceneId !== undefined ? sceneId : scene_id);
    const activeSceneId = rawSceneId !== undefined && rawSceneId !== null && rawSceneId !== ''
      ? Number(rawSceneId)
      : null;
    const effectiveChapterId = chapterId || narrativeScope?.scene?.chapter_id || null;
    if (!effectiveChapterId && !activeSceneId) return null;

    const hasTable = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scenes'");
    if (!hasTable) return null;

    const branchLabel = narrativeScope?.branchId != null
      ? (narrativeScope.branch?.name ? `${narrativeScope.branch.name} (#${narrativeScope.branchId})` : `#${narrativeScope.branchId}`)
      : '';
    const storyTimeCutoff = narrativeScope?.storyTimeOrder !== undefined && narrativeScope?.storyTimeOrder !== null
      ? Number(narrativeScope.storyTimeOrder)
      : null;

    if (activeSceneId != null) {
      let activeScene = narrativeScope?.scene && Number(narrativeScope.scene.id) === activeSceneId
        ? narrativeScope.scene
        : null;
      if (!activeScene) {
        try {
          activeScene = getScene(book.id, activeSceneId);
        } catch (_) {
          return null;
        }
      }
      const povName = activeScene.pov_character_name || narrativeScope?.epistemic?.viewerName || '';
      const lines = [
        formatSceneLine(activeScene, 0, {
          active: true,
          povName,
          isFlashback: Boolean(narrativeScope?.isFlashback),
          branchLabel,
        }),
      ];
      let siblings = [];
      try {
        siblings = listScenes(book.id, { chapter_id: activeScene.chapter_id });
      } catch (_) {
        siblings = [];
      }
      const visibleSiblings = siblings.filter(sc => {
        if (Number(sc.id) === activeSceneId) return false;
        if (storyTimeCutoff != null && sc.story_time_order !== null && sc.story_time_order !== undefined
          && Number(sc.story_time_order) > storyTimeCutoff) {
          return false;
        }
        return true;
      });
      if (visibleSiblings.length > 0) {
        lines.push('同章其他已发生场景：');
        visibleSiblings.forEach((sc, idx) => {
          lines.push(formatSceneLine(sc, idx));
        });
      }
      return lines.join('\n');
    }

    let rows;
    try {
      rows = listScenes(book.id, { chapter_id: effectiveChapterId });
    } catch (_) {
      return null;
    }
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const filteredRows = (narrativeScope?.isFlashback && storyTimeCutoff != null)
      ? rows.filter(sc => sc.story_time_order == null || Number(sc.story_time_order) <= storyTimeCutoff)
      : rows;
    if (!filteredRows.length) return null;

    return filteredRows.map((sc, idx) => formatSceneLine(sc, idx)).join('\n');
  },
};
