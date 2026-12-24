// 世界观设定（两信号相关性排序：问题点名 > 当前场景提及，稳定排序创建序兜底）
// 「登场章节关联」（方向报告 2.3）：标题出现在当前章正文保尾段 = 正在写的场景
// 用到的设定，裁剪预算时排在纯背景条目之前。
module.exports = {
  name: 'worldview',
  title: '世界观设定',
  priority: 10,
  budget: 2000,
  build({ book, db, query, chapterId, narrativeScope }) {
    const { listMergedWorldview } = require('../../domain/worldEntities');
    const { containsSecretKeyword } = require('../../domain/narrativeScope');
    const isPov = narrativeScope?.epistemicMode === 'pov' && Boolean(narrativeScope?.viewerCharacterId);
    const secretKeywords = isPov && Array.isArray(narrativeScope?.epistemic?.secretKeywords)
      ? narrativeScope.epistemic.secretKeywords
      : [];
    const hiddenEntityStateKeys = isPov && narrativeScope?.epistemic?.hiddenEntityStateKeys instanceof Set
      ? narrativeScope.epistemic.hiddenEntityStateKeys
      : null;
    const hiddenOffscreenEntityIds = new Set();
    if (isPov && hiddenEntityStateKeys && hiddenEntityStateKeys.size > 0) {
      for (const key of hiddenEntityStateKeys) {
        const prefix = String(key).split(':')[0];
        const eid = Number(prefix);
        if (Number.isInteger(eid) && eid > 0) hiddenOffscreenEntityIds.add(eid);
      }
    }
    let world = listMergedWorldview(book.id);
    if (isPov && hiddenOffscreenEntityIds.size > 0) {
      // Hide entity entries whose offscreen state changes have not yet been discovered by the POV character
      world = world.filter(w => {
        if (w.entity_id != null && hiddenOffscreenEntityIds.has(Number(w.entity_id))) {
          return false;
        }
        return true;
      });
    }
    if (secretKeywords.length) {
      world = world.filter(w => !containsSecretKeyword(`${w.title || ''} ${w.content || ''}`, secretKeywords));
    }
    if (!world.length) return null;
    const q = String(query || '');
    const current = chapterId
      ? db.get('SELECT content FROM chapters WHERE id = ? AND book_id = ?', [chapterId, book.id])
      : null;
    const sceneText = current ? String(current.content || '').slice(-4000) : '';
    const score = (w) => (q && q.includes(w.title) ? 2 : 0) + (sceneText && sceneText.includes(w.title) ? 1 : 0);
    world.sort((a, b) => score(b) - score(a));
    return world.map(w => `◆ ${w.title}\n${w.content}`).join('\n\n');
  },
};
