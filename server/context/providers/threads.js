// 未结故事线索 Provider：按场景关联人物、目标章匹配、重要度与近期更新排序注入 open/progressing 线索
const TYPE_LABELS = {
  foreshadow: '伏笔',
  mystery: '谜团',
  promise: '约定',
  debt: '因果/债务',
  plan: '计划',
};
const STATUS_LABELS = {
  open: '未回收',
  progressing: '推进中',
};
const IMPORTANCE_WEIGHT = {
  critical: 3,
  high: 2,
  normal: 1,
  low: 0,
};
const IMPORTANCE_TAG = {
  critical: '·关键',
  high: '·重要',
  normal: '',
  low: '',
};

module.exports = {
  name: 'threads',
  title: '未结故事线索',
  priority: 25,
  budget: 1600,
  build({ book, db, query, chapterId, narrativeScope }) {
    if (narrativeScope?.historical || narrativeScope?.branchId != null || narrativeScope?.isFlashback) return null;
    const { containsSecretKeyword } = require('../../domain/narrativeScope');
    const isPov = narrativeScope?.epistemicMode === 'pov' && Boolean(narrativeScope?.viewerCharacterId);
    const viewerId = isPov ? Number(narrativeScope.viewerCharacterId) : null;
    const secretKeywords = isPov && Array.isArray(narrativeScope?.epistemic?.secretKeywords)
      ? narrativeScope.epistemic.secretKeywords
      : [];
    const rows = db.all(
      `SELECT id, type, title, summary, status, importance,
              opened_chapter_id, target_chapter_id, updated_at
       FROM story_threads
       WHERE book_id = ? AND status IN ('open', 'progressing')
       ORDER BY updated_at DESC, id DESC`,
      [book.id]
    );
    if (!rows.length) return null;

    const threadIds = rows.map(r => r.id);
    const placeholders = threadIds.map(() => '?').join(',');
    const linkRows = db.all(
      `SELECT tc.thread_id, c.id AS character_id, c.name
       FROM story_thread_characters tc
       JOIN characters c ON c.id = tc.character_id
       WHERE tc.thread_id IN (${placeholders})
       ORDER BY tc.thread_id, c.id`,
      threadIds
    );
    const aliasRows = db.all(
      'SELECT character_id, alias FROM character_aliases WHERE book_id = ?',
      [book.id]
    );
    const aliasesByChar = new Map();
    for (const a of aliasRows) {
      if (!a.alias) continue;
      if (!aliasesByChar.has(a.character_id)) aliasesByChar.set(a.character_id, []);
      aliasesByChar.get(a.character_id).push(a.alias);
    }

    const charsByThread = new Map();
    for (const link of linkRows) {
      if (!charsByThread.has(link.thread_id)) charsByThread.set(link.thread_id, []);
      charsByThread.get(link.thread_id).push({ id: link.character_id, name: link.name });
    }

    const visibleRows = isPov
      ? rows.filter(row => {
        if (narrativeScope.allowedIdSet && row.opened_chapter_id != null && !narrativeScope.allowedIdSet.has(Number(row.opened_chapter_id))) {
          return false;
        }
        const linked = charsByThread.get(row.id) || [];
        if (linked.length > 0 && !linked.some(c => Number(c.id) === viewerId)) {
          return false;
        }
        if (secretKeywords.length && containsSecretKeyword(`${row.title || ''} ${row.summary || ''}`, secretKeywords)) {
          return false;
        }
        return true;
      })
      : rows;
    if (!visibleRows.length) return null;

    const q = String(query || '');
    const current = chapterId
      ? db.get('SELECT content FROM chapters WHERE id = ? AND book_id = ?', [chapterId, book.id])
      : null;
    const sceneText = current ? String(current.content || '').slice(-4000) : '';
    const activeChapterId = chapterId != null ? Number(chapterId) : null;

    const charMentions = (c) => {
      const aliases = aliasesByChar.get(c.id) || [];
      const inQuery = Boolean(q && (q.includes(c.name) || aliases.some(a => q.includes(a))));
      const inScene = Boolean(sceneText && (sceneText.includes(c.name) || aliases.some(a => sceneText.includes(a))));
      return (inQuery ? 3 : 0) + (inScene ? 2 : 0);
    };

    const scored = visibleRows.map((row, idx) => {
      const linkedChars = charsByThread.get(row.id) || [];
      let score = 0;
      if (q && row.title && q.includes(row.title)) score += 4;
      if (sceneText && row.title && sceneText.includes(row.title)) score += 2;
      if (activeChapterId && Number(row.target_chapter_id) === activeChapterId) score += 4;
      let participantScore = 0;
      for (const c of linkedChars) {
        participantScore += charMentions(c);
      }
      score += Math.min(participantScore, 9);
      score += IMPORTANCE_WEIGHT[row.importance] || 0;
      return { row, linkedChars, score, idx };
    });

    scored.sort((a, b) =>
      (b.score - a.score)
      || String(b.row.updated_at || '').localeCompare(String(a.row.updated_at || ''))
      || (Number(b.row.id) - Number(a.row.id))
      || (a.idx - b.idx)
    );

    const lines = scored.map(({ row, linkedChars }) => {
      const typeLabel = TYPE_LABELS[row.type] || row.type;
      const statusLabel = STATUS_LABELS[row.status] || row.status;
      const impTag = IMPORTANCE_TAG[row.importance] || '';
      const charPart = linkedChars.length ? `（关联人物：${linkedChars.map(c => c.name).join('、')}）` : '';
      const summaryPart = row.summary && row.summary.trim() ? `：${row.summary.trim()}` : '';
      return `◆ [${typeLabel}/${statusLabel}${impTag}] ${row.title}${charPart}${summaryPart}`;
    });

    return '【未结线索】以下为当前尚未回收的剧情线索，写作时注意呼应、推进或回收。\n' + lines.join('\n');
  },
};
