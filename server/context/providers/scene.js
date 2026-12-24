// 当前场景元信息 Provider（基于 server/domain/scenes.js）：
// 为激活章节注入场景标题、POV 人物、地点实体、故事时间与节拍摘要；
// 若当前无章节或本章未配置任何场景行，则返回 null（对旧书零额外 prompt 开销）。
const { listScenes } = require('../../domain/scenes');

module.exports = {
  name: 'scene',
  title: '当前场景元信息',
  priority: 12,
  budget: 1200,
  build({ book, db, chapterId }) {
    if (!book || !chapterId) return null;
    const hasTable = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scenes'");
    if (!hasTable) return null;
    let rows;
    try {
      rows = listScenes(book.id, { chapter_id: chapterId });
    } catch (_) {
      return null;
    }
    if (!Array.isArray(rows) || rows.length === 0) return null;

    return rows.map((sc, idx) => {
      const orderNum = sc.scene_order != null ? Number(sc.scene_order) + 1 : idx + 1;
      const head = `场景${orderNum}${sc.title ? `《${sc.title}》` : ''}`;
      const meta = [];
      if (sc.pov_character_name) meta.push(`POV：${sc.pov_character_name}`);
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
      if (sc.abstract_act) meta.push(`节拍：${sc.abstract_act}`);
      return `◆ ${head}${meta.length ? `（${meta.join('；')}）` : ''}`;
    }).join('\n');
  },
};
