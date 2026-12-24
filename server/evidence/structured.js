const db = require('../db');
const anchors = require('./anchors');
const {
  chapterClause,
  containsSecretKeyword,
  resolveBranchOverlay,
  isCanonicalEventIncludedInBranch,
} = require('../domain/narrativeScope');
const { listChapterPositions } = require('../domain/chapterNavigation');
const { isEventVisibleToViewer, isRelationVisibleToViewer } = require('../domain/epistemic');

function includes(text, query) {
  return String(text || '').toLocaleLowerCase('zh-CN').includes(query);
}

// SQL 预筛（方向报告 2.1）：此前全部行读进 JS 逐字段 includes + 每人物一次
// 别名查询（N+1）。改为 SQL instr(lower(...)) 下推（中文无大小写差异，
// ASCII 小写化两侧一致），再保留 JS includes 终判保证语义不变；
// 事件/线索预筛附 LIMIT 上限防单字宽匹配拖垮大库。
const EVENTS_PREFILTER_LIMIT = 200;

function searchStructured(bookId, queryText, options = {}) {
  const query = String(queryText || '').trim().toLocaleLowerCase('zh-CN');
  if (!query) return [];
  const hits = [];
  const characters = db.all(`
    SELECT c.*, GROUP_CONCAT(ca.alias, ' / ') AS aliases,
           EXISTS(SELECT 1 FROM character_aliases x
                  WHERE x.character_id = c.id AND lower(x.alias) = ?) AS alias_exact
    FROM characters c LEFT JOIN character_aliases ca ON ca.character_id = c.id
    WHERE c.book_id = ?
      AND (instr(lower(c.name) || ' ' || lower(c.role) || ' ' || lower(c.intro) || ' '
                 || lower(c.appearance) || ' ' || lower(c.personality) || ' '
                 || lower(c.background) || ' ' || lower(c.note), ?) > 0
           OR lower(c.name) = ?
           OR EXISTS(SELECT 1 FROM character_aliases x2
                     WHERE x2.character_id = c.id AND lower(x2.alias) = ?))
    GROUP BY c.id
  `, [query, bookId, query, query, query]);
  const scope = options.narrativeScope || null;
  const isPov = scope?.epistemicMode === 'pov' && Boolean(scope?.viewerCharacterId);
  const viewerId = isPov ? Number(scope.viewerCharacterId) : null;
  const viewerState = isPov ? (scope.epistemic || null) : null;
  const hiddenKeywords = isPov && Array.isArray(viewerState?.secretKeywords)
    ? viewerState.secretKeywords.filter(Boolean)
    : [];
  const rawBranchId = scope?.branchId !== undefined
    ? scope.branchId
    : (options.branchId !== undefined ? options.branchId : options.branch_id);
  const branchId = rawBranchId !== undefined && rawBranchId !== null && rawBranchId !== ''
    ? Number(rawBranchId)
    : null;
  const rawStoryTime = scope?.storyTimeOrder !== undefined
    ? scope.storyTimeOrder
    : (options.storyTimeOrder !== undefined ? options.storyTimeOrder : options.story_time_order);
  const storyTimeCutoff = rawStoryTime !== undefined && rawStoryTime !== null && rawStoryTime !== '' && Number.isFinite(Number(rawStoryTime))
    ? Number(rawStoryTime)
    : null;
  const isHistorical = Boolean(scope && scope.historical);
  const isFlashback = Boolean(scope && scope.isFlashback);
  const useTemporalReplay = Boolean(isHistorical || isFlashback || branchId != null);

  let chapterRankById = null;
  let branchOverlay = null;
  if (branchId != null) {
    chapterRankById = new Map(listChapterPositions(bookId).map((ch, idx) => [Number(ch.id), ch.global_ordinal ?? idx + 1]));
    branchOverlay = scope?.branchOverlay || resolveBranchOverlay(bookId, branchId, chapterRankById);
  }

  for (const character of characters) {
    const exactName = character.name.toLocaleLowerCase('zh-CN') === query;
    const exactAlias = Boolean(character.alias_exact);
    const fields = ['name', 'role', 'intro', 'appearance', 'personality', 'background', 'note'];
    for (const field of fields) {
      if (isPov && field === 'note' && Number(character.id) !== viewerId) continue;
      if (!includes(character[field], query) && !(field === 'name' && (exactName || exactAlias))) continue;
      const quoteText = String(character[field] || character.name);
      if (hiddenKeywords.length && containsSecretKeyword(`${character.name} ${quoteText}`, hiddenKeywords)) continue;
      hits.push({
        anchor: anchors.character(character.id, field),
        sourceType: 'character',
        sourceId: String(character.id),
        title: `人物 · ${character.name} · ${field}`,
        quote: quoteText,
        context: character.aliases || '',
        trustClass: 'canon',
        canonicalStatus: 'canonical',
        relevance: exactName || exactAlias ? 1 : 0.76,
        matchReason: exactName ? '人物姓名精确匹配' : exactAlias ? '人物别名精确匹配' : '人物档案文本匹配',
        location: null,
        stale: false,
      });
    }
  }

  if (useTemporalReplay) {
    // Bi-temporal historical/branch/flashback replay: resolve latest non-superseded relation snapshot per public_id within scope
    const relParams = [bookId];
    let relBranchSql = 'AND e.branch_id IS NULL';
    if (branchId != null) {
      relBranchSql = 'AND (e.branch_id IS NULL OR e.branch_id = ?)';
      relParams.push(branchId);
    }
    const rawRelChanges = db.all(
      `SELECT ec.subject_ref, ec.new_value_json, e.id AS event_id, e.chapter_id, e.branch_id,
              e.supersedes_event_id, sc.scene_order,
              COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
       FROM story_event_changes ec
       JOIN story_events e ON e.id = ec.event_id
       LEFT JOIN scenes sc ON sc.id = e.scene_id
       WHERE ec.book_id = ? AND ec.change_kind = 'relation' ${relBranchSql} ${chapterClause(scope, 'e.chapter_id')}
       ORDER BY e.id ASC, ec.id ASC`,
      relParams
    );
    const eligibleRelChanges = rawRelChanges.filter(row => {
      if (branchOverlay && row.branch_id == null) {
        if (!isCanonicalEventIncludedInBranch({
          id: row.event_id,
          chapter_id: row.chapter_id,
          scene_order: row.scene_order,
          effective_story_time_order: row.effective_story_time_order,
        }, branchOverlay, chapterRankById)) {
          return false;
        }
      }
      if (storyTimeCutoff != null && row.effective_story_time_order != null && Number(row.effective_story_time_order) > storyTimeCutoff) {
        return false;
      }
      return true;
    });
    const supersededRelEventIds = new Set();
    for (const row of eligibleRelChanges) {
      if (row.supersedes_event_id != null) supersededRelEventIds.add(Number(row.supersedes_event_id));
    }
    const latestRel = new Map();
    for (const row of eligibleRelChanges) {
      if (supersededRelEventIds.has(Number(row.event_id))) continue;
      let val = null;
      try { val = JSON.parse(row.new_value_json); } catch (_) { val = null; }
      if (!val || typeof val !== 'object') continue;
      latestRel.set(row.subject_ref, {
        val,
        chapterId: row.chapter_id,
        storyTimeOrder: row.effective_story_time_order != null ? Number(row.effective_story_time_order) : null,
        branchId: row.branch_id != null ? Number(row.branch_id) : null,
      });
    }
    if (latestRel.size > 0) {
      const charMap = new Map(db.all('SELECT id, name FROM characters WHERE book_id = ?', [bookId]).map(c => [Number(c.id), c.name]));
      const typeMap = new Map(db.all('SELECT id, forward_label FROM relation_type_definitions WHERE book_id = ?', [bookId]).map(t => [Number(t.id), t.forward_label]));
      for (const [publicId, rec] of latestRel.entries()) {
        const v = rec.val;
        if (v.lifecycle === 'ended') continue;
        const aName = charMap.get(Number(v.endpoint_a)) || '';
        const bName = charMap.get(Number(v.endpoint_b)) || '';
        const label = typeMap.get(Number(v.relation_type_id)) || '';
        const haystack = `${aName} ${bName} ${label} ${v.note || ''}`;
        if (!includes(haystack, query)) continue;
        if (isPov && viewerState && !isRelationVisibleToViewer({ public_id: publicId, secrecy: v.secrecy || 'public' }, viewerState)) {
          continue;
        }
        if (hiddenKeywords.length && containsSecretKeyword(haystack, hiddenKeywords)) continue;
        const loc = rec.chapterId || rec.storyTimeOrder != null
          ? {
            ...(rec.chapterId ? { chapterId: rec.chapterId } : {}),
            ...(rec.storyTimeOrder != null ? { storyTimeOrder: rec.storyTimeOrder } : {}),
          }
          : null;
        hits.push({
          anchor: anchors.relation(publicId),
          sourceType: 'relation',
          sourceId: publicId,
          ...(rec.branchId != null ? { branchId: rec.branchId } : {}),
          secrecy: v.secrecy || 'public',
          title: `${aName} ↔ ${bName} · ${label}`,
          quote: v.note || `${label}，强度 ${v.strength || 3}`,
          context: `${v.polarity || 'neutral'} / ${v.lifecycle || 'active'} / ${v.secrecy || 'public'}`,
          trustClass: 'canon',
          canonicalStatus: 'canonical',
          relevance: 0.84,
          matchReason: '历史人物关系回放匹配',
          location: loc,
          stale: false,
        });
      }
    }
  } else {
    const relRows = db.all(`
      SELECT r.*, a.name AS a_name, b.name AS b_name, t.forward_label
      FROM character_relations r
      JOIN characters a ON a.id = r.endpoint_a
      JOIN characters b ON b.id = r.endpoint_b
      JOIN relation_type_definitions t ON t.id = r.relation_type_id
      WHERE r.book_id = ? AND r.lifecycle != 'ended'
        AND instr(lower(a.name) || ' ' || lower(b.name) || ' ' || lower(t.forward_label) || ' ' || lower(r.note), ?) > 0
    `, [bookId, query]);
    for (const row of relRows) {
      if (isPov && viewerState && !isRelationVisibleToViewer(row, viewerState)) continue;
      const haystack = `${row.a_name} ${row.b_name} ${row.forward_label} ${row.note}`;
      if (!includes(haystack, query)) continue;
      if (hiddenKeywords.length && containsSecretKeyword(haystack, hiddenKeywords)) continue;
      hits.push({
        anchor: anchors.relation(row.public_id),
        sourceType: 'relation',
        sourceId: row.public_id,
        secrecy: row.secrecy,
        title: `${row.a_name} ↔ ${row.b_name} · ${row.forward_label}`,
        quote: row.note || `${row.forward_label}，强度 ${row.strength}`,
        context: `${row.polarity} / ${row.lifecycle} / ${row.secrecy}`,
        trustClass: 'canon',
        canonicalStatus: 'canonical',
        relevance: 0.84,
        matchReason: '人物关系精确查询',
        location: null,
        stale: false,
      });
    }
  }
  // Bi-temporal & branch-aware event query: honor branch_id, branch_event_tombstones, story_time_order, and supersession
  const evParams = [bookId];
  let evBranchSql = 'AND e.branch_id IS NULL';
  let evSupersededBranchSql = 's.branch_id IS NULL';
  if (branchId != null) {
    evBranchSql = `AND (e.branch_id IS NULL OR e.branch_id = ?)
      AND NOT (e.branch_id IS NULL AND EXISTS (
        SELECT 1 FROM branch_event_tombstones t
        WHERE t.book_id = e.book_id AND t.branch_id = ? AND t.canonical_event_id = e.id
      ))`;
    evParams.push(branchId, branchId);
    evSupersededBranchSql = '(s.branch_id IS NULL OR s.branch_id = ?)';
    evParams.push(branchId);
  }
  let evStoryTimeSql = '';
  let evSupersededStoryTimeSql = '';
  if (storyTimeCutoff != null) {
    evSupersededStoryTimeSql = ' AND (COALESCE(s.story_time_order, sc2.story_time_order) IS NULL OR COALESCE(s.story_time_order, sc2.story_time_order) <= ?)';
    evParams.push(storyTimeCutoff);
    evStoryTimeSql = ' AND (COALESCE(e.story_time_order, sc.story_time_order) IS NULL OR COALESCE(e.story_time_order, sc.story_time_order) <= ?)';
    evParams.push(storyTimeCutoff);
  }
  evParams.push(query);

  const eventRows = db.all(
    `SELECT e.*, sc.scene_order, COALESCE(e.story_time_order, sc.story_time_order) AS effective_story_time_order
     FROM story_events e
     LEFT JOIN scenes sc ON sc.id = e.scene_id
     WHERE e.book_id = ? ${chapterClause(scope, 'e.chapter_id')} ${evBranchSql}
       AND NOT (
         EXISTS (SELECT 1 FROM story_event_changes ec_a WHERE ec_a.event_id = e.id)
         AND NOT EXISTS (
           SELECT 1 FROM story_event_changes ec_b
           WHERE ec_b.event_id = e.id
             AND NOT (
               ec_b.change_kind = 'belief_update'
               OR (ec_b.change_kind = 'plot_event' AND ec_b.field_key IN ('witness_upsert', 'witness_delete'))
             )
         )
       )
       AND NOT EXISTS (
         SELECT 1 FROM story_events s
         LEFT JOIN scenes sc2 ON sc2.id = s.scene_id
         WHERE s.supersedes_event_id = e.id AND ${evSupersededBranchSql} ${chapterClause(scope, 's.chapter_id')}${evSupersededStoryTimeSql}
       )${evStoryTimeSql}
       AND instr(lower(e.title) || ' ' || lower(e.summary) || ' ' || lower(e.source_quote), ?) > 0
     ORDER BY e.id DESC LIMIT ${EVENTS_PREFILTER_LIMIT}`,
    evParams
  );
  for (const event of eventRows) {
    if (branchOverlay && event.branch_id == null) {
      if (!isCanonicalEventIncludedInBranch(event, branchOverlay, chapterRankById)) continue;
    }
    if (isPov && viewerState && !isEventVisibleToViewer(event.id, viewerState)) continue;
    if (storyTimeCutoff != null && event.effective_story_time_order != null && Number(event.effective_story_time_order) > storyTimeCutoff) {
      continue;
    }
    const eventHay = `${event.title} ${event.summary} ${event.source_quote}`;
    if (!includes(eventHay, query)) continue;
    if (hiddenKeywords.length && containsSecretKeyword(eventHay, hiddenKeywords)) continue;
    hits.push({
      anchor: anchors.event(event.id),
      sourceType: 'event',
      sourceId: String(event.id),
      ...(event.branch_id != null ? { branchId: Number(event.branch_id) } : {}),
      title: `故事事件 · ${event.title}`,
      quote: event.source_quote || event.summary || event.title,
      context: event.summary,
      trustClass: 'canon',
      canonicalStatus: 'canonical',
      relevance: 0.82,
      matchReason: '正式事件文本匹配',
      location: (event.chapter_id || event.effective_story_time_order != null) ? {
        ...(event.chapter_id ? { chapterId: event.chapter_id } : {}),
        ...(event.paragraph_index != null ? { paragraphIndex: event.paragraph_index } : {}),
        ...(event.source_revision_hash ? { revisionHash: event.source_revision_hash } : {}),
        ...(event.effective_story_time_order != null ? { storyTimeOrder: Number(event.effective_story_time_order) } : {}),
      } : null,
      stale: Boolean(event.source_stale),
    });
  }
  if (isPov && viewerState) {
    const activeBeliefs = (viewerState.allBeliefs || [])
      .filter(b => b.status === 'known' || b.status === 'suspected' || b.status === 'false_belief')
      .slice(-20)
      .reverse();
    for (const belief of activeBeliefs) {
      if (!includes(`${belief.belief_claim} ${belief.fact_key} ${belief.note}`, query)) continue;
      const statusLabel = belief.status === 'false_belief' ? '当前确信' : (belief.status === 'suspected' ? '怀疑' : '已知');
      hits.push({
        anchor: `belief:${belief.id}`,
        sourceType: 'belief',
        sourceId: String(belief.id),
        title: `视角认知 · ${belief.character_name || viewerState.viewerName}（${statusLabel}）`,
        quote: belief.belief_claim || belief.fact_key,
        context: belief.note || belief.status,
        trustClass: 'epistemic_belief',
        canonicalStatus: 'subjective',
        relevance: 0.86,
        matchReason: '视角人物认知匹配',
        location: (belief.effective_chapter_id || belief.updated_chapter_id)
          ? { chapterId: belief.effective_chapter_id || belief.updated_chapter_id }
          : null,
        stale: false,
      });
    }
  }
  let threadChapterMinTime = null;
  if (isFlashback && storyTimeCutoff != null) {
    threadChapterMinTime = new Map();
    try {
      for (const sc of db.all('SELECT chapter_id, story_time_order FROM scenes WHERE book_id = ? AND story_time_order IS NOT NULL', [bookId])) {
        const cid = Number(sc.chapter_id);
        const sto = Number(sc.story_time_order);
        const prev = threadChapterMinTime.get(cid);
        if (prev === undefined || sto < prev) threadChapterMinTime.set(cid, sto);
      }
      for (const ev of db.all('SELECT chapter_id, story_time_order FROM story_events WHERE book_id = ? AND branch_id IS NULL AND story_time_order IS NOT NULL', [bookId])) {
        const cid = Number(ev.chapter_id);
        const sto = Number(ev.story_time_order);
        const prev = threadChapterMinTime.get(cid);
        if (prev === undefined || sto < prev) threadChapterMinTime.set(cid, sto);
      }
    } catch (_) { /* ignore */ }
  }
  for (const thread of db.all(
    `SELECT * FROM story_threads WHERE book_id = ?
       AND instr(lower(title) || ' ' || lower(summary), ?) > 0`,
    [bookId, query]
  )) {
    if (branchId != null) {
      // Canonical latest story_threads projection is not branch-scoped; skip to prevent canonical leakage into branches
      continue;
    }
    if (isHistorical) {
      if (!thread.opened_chapter_id || !scope.allowedIdSet || !scope.allowedIdSet.has(Number(thread.opened_chapter_id))) {
        continue;
      }
    } else if (isPov && scope?.allowedIdSet && thread.opened_chapter_id && !scope.allowedIdSet.has(Number(thread.opened_chapter_id))) {
      continue;
    }
    if (threadChapterMinTime && thread.opened_chapter_id != null) {
      const openTime = threadChapterMinTime.get(Number(thread.opened_chapter_id));
      if (openTime !== undefined && openTime > storyTimeCutoff) continue;
    }
    const threadHay = `${thread.title} ${thread.summary}`;
    if (!includes(threadHay, query)) continue;
    if (hiddenKeywords.length && containsSecretKeyword(threadHay, hiddenKeywords)) continue;
    hits.push({
      anchor: anchors.thread(thread.id),
      sourceType: 'thread',
      sourceId: String(thread.id),
      title: `故事线索 · ${thread.title}`,
      quote: thread.summary || thread.title,
      context: `${thread.type} / ${thread.status}`,
      trustClass: 'canon',
      canonicalStatus: 'canonical',
      relevance: 0.8,
      matchReason: '故事线索文本匹配',
      location: thread.opened_chapter_id ? { chapterId: thread.opened_chapter_id } : null,
      stale: false,
    });
  }
  // 世界观条目（world_entries）检索
  for (const world of db.all(
    `SELECT * FROM world_entries WHERE book_id = ?
       AND instr(lower(title) || ' ' || lower(content), ?) > 0
     ORDER BY id ASC LIMIT 50`,
    [bookId, query]
  )) {
    const hay = `${world.title} ${world.content}`;
    if (!includes(hay, query)) continue;
    if (hiddenKeywords.length && containsSecretKeyword(hay, hiddenKeywords)) continue;
    const exactTitle = String(world.title || '').toLocaleLowerCase('zh-CN') === query;
    hits.push({
      anchor: anchors.world(world.id),
      sourceType: 'world',
      sourceId: String(world.id),
      title: `世界观 · ${world.title}`,
      quote: world.content || world.title,
      context: world.title,
      trustClass: 'canon',
      canonicalStatus: 'canonical',
      relevance: exactTitle ? 0.96 : 0.82,
      matchReason: exactTitle ? '世界观标题精确匹配' : '世界观设定文本匹配',
      location: null,
      stale: false,
    });
  }
  return hits.slice(0, options.limit || 20);
}

module.exports = { searchStructured };
