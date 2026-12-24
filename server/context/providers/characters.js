// 人物卡片（多信号相关性排序：问题点名 > 当前场景登场 > 台账近期活跃）
// 信号说明（方向报告 2.3）：
//  - 问题点名（名字或别名出现在本轮指令里）最强；
//  - 当前章正文（保尾 4000 字）出现名字 = 正在写的场景里登场；
//  - 最近 60 条事件变更涉及 = 台账意义上的近期活跃人物。
// 稳定排序，同分保持创建序兜底；人物多而预算有限时裁掉的是三者皆无的人物。
module.exports = {
  name: 'characters',
  title: '人物卡片',
  priority: 20,
  budget: 2500,
  build({ book, db, query, chapterId, narrativeScope }) {
    const { chapterClause, containsSecretKeyword } = require('../../domain/narrativeScope');
    const { isEventVisibleToViewer } = require('../../domain/epistemic');
    const isPov = narrativeScope?.epistemicMode === 'pov' && Boolean(narrativeScope?.viewerCharacterId);
    const viewerId = isPov ? Number(narrativeScope.viewerCharacterId) : null;
    const secretKeywords = isPov && Array.isArray(narrativeScope?.epistemic?.secretKeywords)
      ? narrativeScope.epistemic.secretKeywords
      : [];

    const chars = db.all(`
      SELECT c.*, GROUP_CONCAT(ca.alias, '\n') AS aliases
      FROM characters c LEFT JOIN character_aliases ca ON ca.character_id = c.id
      WHERE c.book_id = ?
      GROUP BY c.id
      ORDER BY c.id`, [book.id]);
    if (!chars.length) return null;
    const q = String(query || '');
    const current = chapterId
      ? db.get('SELECT content FROM chapters WHERE id = ? AND book_id = ?', [chapterId, book.id])
      : null;
    // 场景信号取正文保尾：正在写的位置在结尾，前文已由上下文其他节覆盖
    const sceneText = current ? String(current.content || '').slice(-4000) : '';
    const branchId = narrativeScope?.branchId != null ? Number(narrativeScope.branchId) : null;
    const storyTimeCutoff = narrativeScope?.storyTimeOrder !== undefined && narrativeScope?.storyTimeOrder !== null
      ? Number(narrativeScope.storyTimeOrder)
      : null;
    const useChapterFilter = Boolean(narrativeScope?.historical || narrativeScope?.isFlashback || branchId != null);
    const recentParams = [book.id];
    let branchSql = ' AND e.branch_id IS NULL';
    if (branchId != null) {
      branchSql = ' AND (e.branch_id IS NULL OR e.branch_id = ?)';
      recentParams.push(branchId);
    }
    let storyTimeSql = '';
    if (storyTimeCutoff != null && (narrativeScope?.isFlashback || narrativeScope?.historical || narrativeScope?.sceneId != null)) {
      storyTimeSql = ' AND (COALESCE(e.story_time_order, sc.story_time_order) IS NULL OR COALESCE(e.story_time_order, sc.story_time_order) <= ?)';
      recentParams.push(storyTimeCutoff);
    }
    const recentRows = db.all(`
      SELECT ec.subject_ref, e.id AS event_id, e.branch_id AS event_branch_id
      FROM story_event_changes ec
      JOIN story_events e ON e.id = ec.event_id
      LEFT JOIN scenes sc ON sc.id = e.scene_id
      WHERE e.book_id = ? AND ec.change_kind = 'character_state'${branchSql}${useChapterFilter ? chapterClause(narrativeScope, 'e.chapter_id') : ''}${storyTimeSql}
      ORDER BY e.id DESC LIMIT 60`, recentParams);
    const tombstoned = narrativeScope?.tombstonedEventIds;
    const replaced = narrativeScope?.replacedCanonicalEventIds;
    const recentIds = new Set(
      recentRows
        .filter(r => {
          if (branchId != null && r.event_branch_id == null) {
            const eid = Number(r.event_id);
            if (tombstoned && tombstoned.has(eid)) return false;
            if (replaced && replaced.has(eid)) return false;
          }
          if (isPov && !isEventVisibleToViewer(r.event_id, narrativeScope.epistemic)) return false;
          return true;
        })
        .map(r => Number(r.subject_ref))
    );
    const score = (c) => {
      const aliases = String(c.aliases || '').split('\n').filter(Boolean);
      const named = q && (q.includes(c.name) || aliases.some(a => q.includes(a)));
      const onStage = sceneText && sceneText.includes(c.name);
      return (named ? 4 : 0) + (onStage ? 2 : 0) + (recentIds.has(c.id) ? 1 : 0);
    };
    chars.sort((a, b) => score(b) - score(a));
    const safeField = (label, value) => {
      if (!value) return '';
      if (secretKeywords.length && containsSecretKeyword(value, secretKeywords)) return '';
      return `${label}：${value}`;
    };
    return chars.map(c => {
      const fields = [
        safeField('定位', c.role),
        safeField('外貌', c.appearance),
        safeField('性格', c.personality),
        safeField('背景', c.background),
        (!isPov || Number(c.id) === viewerId) ? safeField('备注', c.note) : '',
      ].filter(Boolean).join('；');
      return `◆ ${c.name}${fields ? '（' + fields + '）' : ''}`;
    }).join('\n');
  },
};
