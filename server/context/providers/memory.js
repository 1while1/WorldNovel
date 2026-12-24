const { truncateChars } = require('../../utils/truncate');
const { listChapterPositions } = require('../../domain/chapterNavigation');

function bounded(text, length, tail = false) {
  return truncateChars(String(text || '').trim(), length, { suffix: '……（节选）', reserveSuffix: true, from: tail ? 'tail' : 'head' }).content;
}

function recent(items, limit, render) {
  const kept = [];
  let used = 0;
  for (let index = items.length - 1; index >= 0; index--) {
    const line = render(items[index]);
    if (used + line.length > limit) break;
    kept.unshift(line);
    used += line.length;
  }
  return kept.join('\n');
}

module.exports = {
  name: 'memory', title: '前情记忆', priority: 40, budget: 7200,
  build({ book, chapterId, db, chapterPositions, writingTarget, narrativeScope }) {
    const {
      containsSecretKeyword,
      chapterClause,
    } = require('../../domain/narrativeScope');
    const { isEventVisibleToViewer } = require('../../domain/epistemic');
    const isPov = narrativeScope?.epistemicMode === 'pov' && Boolean(narrativeScope?.viewerCharacterId);
    const branchId = narrativeScope?.branchId != null ? Number(narrativeScope.branchId) : null;
    const isFlashback = Boolean(narrativeScope?.isFlashback);
    const storyTimeCutoff = narrativeScope?.storyTimeOrder !== undefined && narrativeScope?.storyTimeOrder !== null
      ? Number(narrativeScope.storyTimeOrder)
      : null;
    const secretKeywords = isPov && Array.isArray(narrativeScope?.epistemic?.secretKeywords)
      ? narrativeScope.epistemic.secretKeywords
      : [];
    const filterText = (raw) => {
      const value = String(raw || '').trim();
      if (!value || !secretKeywords.length) return value;
      return value
        .split('\n')
        .filter(line => !containsSecretKeyword(line, secretKeywords))
        .join('\n')
        .trim();
    };
    const parts = [];
    const positions = chapterPositions || listChapterPositions(book.id);
    const current = positions.find(chapter => chapter.id === Number(chapterId)) || positions.at(-1);
    const volumes = db.all('SELECT id, title, sort_order, summary, summary_stale FROM volumes WHERE book_id = ? ORDER BY sort_order, id', [book.id]);
    const currentVolume = volumes.find(volume => volume.id === current?.volume_id) || volumes.at(-1);
    const bookState = db.get("SELECT content, updated_at, stale FROM story_state WHERE book_id = ? AND kind = 'book_summary'", [book.id]);
    if (!narrativeScope?.historical && !isPov && branchId == null && !isFlashback && bookState?.content?.trim()) {
      parts.push('◇ 全书进展摘要' + (bookState.stale ? '（底料已变化，请以正文为准）' : '（更新于' + bookState.updated_at + '）') + '\n' + bounded(bookState.content, 800));
    }
    if (current) {
      let anchorLine = '◇ 当前进度（任务锚点，不代表全书最新）：第' + (current.volume_ordinal || '?') + '卷' + (current.volume ? '《' + current.volume + '》' : '') + '·第' + current.chapter_ordinal + '章《' + current.title + '》 chapterId=' + current.id;
      if (isFlashback && storyTimeCutoff != null) {
        anchorLine += `（倒叙/闪回模式，仅保留故事时间 <= ${storyTimeCutoff} 的前情）`;
      }
      if (branchId != null) {
        const bName = narrativeScope?.branch?.name ? `「${narrativeScope.branch.name}」` : `#${branchId}`;
        anchorLine += `（时间线分支：${bName}）`;
      }
      parts.push(anchorLine);
    }
    if (currentVolume && !isFlashback) {
      const previousVolumes = volumes
        .slice(0, volumes.findIndex(volume => volume.id === currentVolume.id))
        .map(volume => ({ ...volume, summary: filterText(volume.summary) }))
        .filter(volume => volume.summary);
      const rendered = recent(previousVolumes, 1300, volume =>
        '《' + volume.title + '》' + (volume.summary_stale ? '（底料已变化，分卷概要可能过期，请以正文为准）' : '') + '：' + bounded(volume.summary, 600)
      );
      if (rendered) parts.push('◇ 已完结分卷概要\n' + rendered);
    }

    // Build per-chapter earliest story_time_order map when flashback filtering is active
    let chapterMinStoryTime = null;
    if (isFlashback && storyTimeCutoff != null) {
      chapterMinStoryTime = new Map();
      const recordMin = (cid, sto) => {
        if (cid == null || sto === null || sto === undefined) return;
        const k = Number(cid);
        const v = Number(sto);
        if (!Number.isFinite(v)) return;
        const prev = chapterMinStoryTime.get(k);
        if (prev === undefined || v < prev) chapterMinStoryTime.set(k, v);
      };
      try {
        for (const sc of db.all(
          'SELECT chapter_id, story_time_order FROM scenes WHERE book_id = ? AND story_time_order IS NOT NULL',
          [book.id]
        )) {
          recordMin(sc.chapter_id, sc.story_time_order);
        }
      } catch (_) { /* scenes table optional */ }
      try {
        const evRows = branchId != null
          ? db.all(
            `SELECT e.chapter_id, e.id, e.branch_id, COALESCE(e.story_time_order, sc.story_time_order) AS sto
             FROM story_events e LEFT JOIN scenes sc ON sc.id = e.scene_id
             WHERE e.book_id = ? AND (e.branch_id IS NULL OR e.branch_id = ?)
               AND COALESCE(e.story_time_order, sc.story_time_order) IS NOT NULL`,
            [book.id, branchId]
          )
          : db.all(
            `SELECT e.chapter_id, e.id, e.branch_id, COALESCE(e.story_time_order, sc.story_time_order) AS sto
             FROM story_events e LEFT JOIN scenes sc ON sc.id = e.scene_id
             WHERE e.book_id = ? AND e.branch_id IS NULL
               AND COALESCE(e.story_time_order, sc.story_time_order) IS NOT NULL`,
            [book.id]
          );
        const tombstoned = narrativeScope?.tombstonedEventIds;
        for (const ev of evRows) {
          if (branchId != null && ev.branch_id == null && tombstoned && tombstoned.has(Number(ev.id))) continue;
          recordMin(ev.chapter_id, ev.sto);
        }
      } catch (_) { /* ignore */ }
    }

    const previous = positions.filter(chapter => {
      if (current && chapter.global_ordinal >= current.global_ordinal) return false;
      if (chapterMinStoryTime) {
        const minTime = chapterMinStoryTime.get(Number(chapter.id));
        if (minTime !== undefined && minTime > storyTimeCutoff) return false;
      }
      return true;
    });
    const rows = previous.slice(-8).map(position => ({ ...position, ...db.get('SELECT summary, content FROM chapters WHERE id = ? AND book_id = ?', [position.id, book.id]) }));
    const rendered = recent(rows, 1800, chapter => {
      const safeSummary = filterText(chapter.summary);
      const safeContent = filterText(chapter.content);
      const source = safeSummary ? bounded(safeSummary, 500)
        : safeContent ? '（暂无摘要，正文结尾节选）' + bounded(safeContent, 500, true) : '（空章，无正文和摘要）';
      return '第' + (chapter.volume_ordinal || '?') + '卷·第' + chapter.chapter_ordinal + '章《' + chapter.title + '》 [chapterId=' + chapter.id + ']：' + source;
    });
    if (rendered) parts.push('◇ 最近连续章节（按目录顺序，缺摘要不跳章）\n' + rendered);

    if (branchId != null) {
      const branchEvents = db.all(
        `SELECT e.id, e.title, e.summary, e.chapter_id,
                COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
         FROM story_events e
         LEFT JOIN scenes sc ON sc.id = e.scene_id
         WHERE e.book_id = ? AND e.branch_id = ?${chapterClause(narrativeScope, 'e.chapter_id')}
           AND NOT EXISTS (
             SELECT 1 FROM story_events s
             WHERE s.supersedes_event_id = e.id AND (s.branch_id IS NULL OR s.branch_id = ?)${chapterClause(narrativeScope, 's.chapter_id')}
           )
         ORDER BY e.id ASC`,
        [book.id, branchId, branchId]
      ).filter(ev => {
        if (storyTimeCutoff != null && ev.effective_story_time_order != null && Number(ev.effective_story_time_order) > storyTimeCutoff) {
          return false;
        }
        if (isPov && !isEventVisibleToViewer(ev.id, narrativeScope.epistemic)) return false;
        return true;
      });
      if (branchEvents.length > 0) {
        const bLines = branchEvents
          .map(ev => {
            const text = filterText([ev.title, ev.summary].filter(Boolean).join('：'));
            if (!text) return '';
            const timeTag = ev.effective_story_time_order != null ? ` [storyTime=${ev.effective_story_time_order}]` : '';
            return `◆ ${text}${timeTag}`;
          })
          .filter(Boolean);
        if (bLines.length > 0) {
          const bName = narrativeScope?.branch?.name ? `「${narrativeScope.branch.name}」` : `#${branchId}`;
          parts.push(`◇ 当前分支${bName}专属事件（已屏蔽分支墓碑标记的正典事件）\n${bLines.join('\n')}`);
        }
      }
    }

    const currentRow = current && db.get('SELECT id, title, content FROM chapters WHERE id = ? AND book_id = ?', [current.id, book.id]);
    const previousContent = [...previous].reverse().find(chapter => chapter.has_content);
    const tailRow = currentRow?.content?.trim() ? currentRow : previousContent && db.get('SELECT id, title, content FROM chapters WHERE id = ? AND book_id = ?', [previousContent.id, book.id]);
    if (tailRow) {
      const safeTail = filterText(tailRow.content);
      if (safeTail) {
        parts.push('◇ ' + (tailRow.id === currentRow?.id ? '当前章节' : '上一章（当前章还没有内容）') + '《' + tailRow.title + '》已有内容（保留结尾，从此衔接） [chapterId=' + tailRow.id + ']\n' + bounded(safeTail, 2800, true));
      }
    }
    if (writingTarget?.mode === 'create') parts.push('新章尚未创建。上述正文仅为前文锚点，不是本轮写入目标。');
    return parts.length ? parts.join('\n\n') : null;
  },
};
