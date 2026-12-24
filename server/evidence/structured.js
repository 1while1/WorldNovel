const db = require('../db');
const anchors = require('./anchors');
const { chapterClause, containsSecretKeyword } = require('../domain/narrativeScope');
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
  const isHistorical = Boolean(scope && scope.historical);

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

  if (isHistorical) {
    // Bi-temporal historical replay: resolve latest non-superseded relation snapshot per public_id within scope
    const changeRows = db.all(
      `SELECT ec.subject_ref, ec.new_value_json, e.id AS event_id, e.chapter_id
       FROM story_event_changes ec
       JOIN story_events e ON e.id = ec.event_id
       WHERE ec.book_id = ? AND ec.change_kind = 'relation' AND e.branch_id IS NULL ${chapterClause(scope, 'e.chapter_id')}
         AND NOT EXISTS (
           SELECT 1 FROM story_events s
           WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL ${chapterClause(scope, 's.chapter_id')}
         )
       ORDER BY e.id ASC, ec.id ASC`,
      [bookId]
    );
    const latestRel = new Map();
    for (const row of changeRows) {
      let val = null;
      try { val = JSON.parse(row.new_value_json); } catch (_) { val = null; }
      if (!val || typeof val !== 'object') continue;
      latestRel.set(row.subject_ref, { val, chapterId: row.chapter_id });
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
        hits.push({
          anchor: anchors.relation(publicId),
          sourceType: 'relation',
          sourceId: publicId,
          secrecy: v.secrecy || 'public',
          title: `${aName} ↔ ${bName} · ${label}`,
          quote: v.note || `${label}，强度 ${v.strength || 3}`,
          context: `${v.polarity || 'neutral'} / ${v.lifecycle || 'active'} / ${v.secrecy || 'public'}`,
          trustClass: 'canon',
          canonicalStatus: 'canonical',
          relevance: 0.84,
          matchReason: '历史人物关系回放匹配',
          location: rec.chapterId ? { chapterId: rec.chapterId } : null,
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
  // Bi-temporal event query: exclude branch-only events and superseded events within scope
  const supersededClause = `AND e.branch_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM story_events s
    WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL ${chapterClause(scope, 's.chapter_id')}
  )`;
  const eventRows = db.all(
    `SELECT e.* FROM story_events e
     WHERE e.book_id = ? ${chapterClause(scope, 'e.chapter_id')} ${supersededClause}
       AND instr(lower(e.title) || ' ' || lower(e.summary) || ' ' || lower(e.source_quote), ?) > 0
     ORDER BY e.id DESC LIMIT ${EVENTS_PREFILTER_LIMIT}`,
    [bookId, query]
  );
  for (const event of eventRows) {
    if (isPov && viewerState && !isEventVisibleToViewer(event.id, viewerState)) continue;
    if (scope?.storyTimeOrder != null && event.story_time_order != null && Number(event.story_time_order) > Number(scope.storyTimeOrder)) {
      continue;
    }
    const eventHay = `${event.title} ${event.summary} ${event.source_quote}`;
    if (!includes(eventHay, query)) continue;
    if (hiddenKeywords.length && containsSecretKeyword(eventHay, hiddenKeywords)) continue;
    hits.push({
      anchor: anchors.event(event.id),
      sourceType: 'event',
      sourceId: String(event.id),
      title: `故事事件 · ${event.title}`,
      quote: event.source_quote || event.summary || event.title,
      context: event.summary,
      trustClass: 'canon',
      canonicalStatus: 'canonical',
      relevance: 0.82,
      matchReason: '正式事件文本匹配',
      location: event.chapter_id ? {
        chapterId: event.chapter_id,
        paragraphIndex: event.paragraph_index,
        revisionHash: event.source_revision_hash,
        ...(event.story_time_order != null ? { storyTimeOrder: event.story_time_order } : {}),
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
  for (const thread of db.all(
    `SELECT * FROM story_threads WHERE book_id = ?
       AND instr(lower(title) || ' ' || lower(summary), ?) > 0`,
    [bookId, query]
  )) {
    if (isHistorical) {
      if (!thread.opened_chapter_id || !scope.allowedIdSet || !scope.allowedIdSet.has(Number(thread.opened_chapter_id))) {
        continue;
      }
    } else if (isPov && scope?.allowedIdSet && thread.opened_chapter_id && !scope.allowedIdSet.has(Number(thread.opened_chapter_id))) {
      continue;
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
