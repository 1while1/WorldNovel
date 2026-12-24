const { callLLMFull, llmConfig, resolveContextWindow, DEFAULT_CONTEXT_WINDOW } = require('../llm');
const { estimateTokens } = require('../contextBudget');
const proposals = require('./proposals');
const relations = require('./relations');
const { revision, paragraphs } = require('../evidence/draftLexical');
const { chapterAnchor } = require('../evidence/anchors');

const VALID_IMPORTANCE = new Set(['low', 'normal', 'high', 'critical']);
const PROPOSAL_INDEX_REF_RE = /^(?:proposal_index|event_index):(\d+)$/;
// 推理模型（开启思考时）的 reasoning_tokens 计入 max_tokens：长章（如 30 章评测第 30 章）
// 思考本身可占用近 8000 token，因此一阶段初始预算提升至 8000、重试提升至 16000（网关安全上限），
// 若仍因空输出或截断 JSON 失败则追加一次精简 JSON 兜底重试。
const STAGE1_INITIAL_MAX_TOKENS = 8000;
const STAGE1_RETRY_MAX_TOKENS = 16000;
const STAGE1_FALLBACK_MAX_TOKENS = 16000;

function isEmptyOrTruncatedJsonError(err) {
  if (!err) return false;
  if (err.code === 'LLM_EMPTY_OUTPUT' || err.code === 'LLM_TRUNCATED_OUTPUT') return true;
  if (err.truncated === true || err.finishReason === 'length') return true;
  if (err instanceof SyntaxError || err.name === 'SyntaxError') return true;
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('unexpected end of json')
    || msg.includes('unterminated string')
    || (msg.includes('expected') && msg.includes('json'))
    || msg.includes('llm_empty_output')
    || msg.includes('llm_truncated_output');
}

function buildCompactStage1Messages(stage1Messages) {
  return stage1Messages.map((msg, idx) => (
    idx === 0 && msg.role === 'system'
      ? {
          ...msg,
          content: `${msg.content}\n补充约束：上一次输出因长度受限未能完成，请直接输出精简且完整的合法 JSON（保留最核心的 1-6 条事实提案，summary 与 source_quote 控制在 25 字以内，禁止输出任何解释性文字或多余字段）。`,
        }
      : msg
  ));
}

function text(value) { return value == null ? '' : String(value).trim(); }

function parseJsonObject(content) {
  const raw = text(content).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(raw);
}

function parse(content) {
  const value = parseJsonObject(content);
  if (!value || !Array.isArray(value.proposals)) throw new Error('缺少 proposals 数组');
  return value.proposals.slice(0, 12);
}

function parseStage2(content) {
  const value = parseJsonObject(content);
  if (!value || typeof value !== 'object') throw new Error('二阶段输出不是 JSON 对象');
  if (Array.isArray(value.enrichments)) {
    return { kind: 'enrichments', items: value.enrichments };
  }
  // 兼容单轮 mock modelClient（重复返回 Stage 1 的 { proposals: [...] } 结构）
  if (Array.isArray(value.proposals)) {
    return { kind: 'passthrough', items: [] };
  }
  throw new Error('缺少 enrichments 数组');
}

function parseJsonSafe(raw, fallback) {
  try {
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch (_) {
    return fallback;
  }
}

function normalizeForMatch(value) {
  return String(value || '')
    .toLocaleLowerCase('zh-CN')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigrams(str) {
  const set = new Set();
  if (str.length < 2) {
    if (str.length === 1) set.add(str);
    return set;
  }
  for (let i = 0; i < str.length - 1; i++) {
    set.add(str.slice(i, i + 2));
  }
  return set;
}

// 确定性引用吸附：将模型给出的 source_quote 吸附到 draftLexical.paragraphs(content) 的真实 0-based 段落索引
function snapQuoteToParagraph(content, sourceQuote, candidateIndex) {
  const paras = paragraphs(content);
  if (!paras.length) return { paragraphIndex: 0, matched: false };
  const rawIdx = candidateIndex === undefined || candidateIndex === null || candidateIndex === ''
    ? null
    : Math.floor(Number(candidateIndex));
  const validCandidate = rawIdx !== null && Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < paras.length
    ? rawIdx
    : null;
  const quote = text(sourceQuote);
  if (quote) {
    // 1) 精确子串命中（优先候选段）
    if (validCandidate !== null && paras[validCandidate].text.includes(quote)) {
      return { paragraphIndex: validCandidate, matched: true };
    }
    const exact = paras.find(p => p.text.includes(quote));
    if (exact) return { paragraphIndex: exact.index, matched: true };

    // 2) 去标点空白归一化子串命中
    const normQuote = normalizeForMatch(quote);
    if (normQuote.length >= 3) {
      if (validCandidate !== null && normalizeForMatch(paras[validCandidate].text).includes(normQuote)) {
        return { paragraphIndex: validCandidate, matched: true };
      }
      const normMatch = paras.find(p => normalizeForMatch(p.text).includes(normQuote));
      if (normMatch) return { paragraphIndex: normMatch.index, matched: true };

      // 3) 二元组重叠度最佳匹配
      const qBigrams = bigrams(normQuote);
      let bestIdx = -1;
      let bestScore = 0;
      for (const p of paras) {
        const pNorm = normalizeForMatch(p.text);
        if (!pNorm) continue;
        const pBigrams = bigrams(pNorm);
        let hits = 0;
        for (const bg of qBigrams) {
          if (pBigrams.has(bg)) hits++;
        }
        const score = qBigrams.size ? hits / qBigrams.size : 0;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = p.index;
        }
      }
      if (bestIdx >= 0 && bestScore >= 0.4) {
        return { paragraphIndex: bestIdx, matched: true };
      }
    }
  }
  if (validCandidate !== null) return { paragraphIndex: validCandidate, matched: false };
  if (rawIdx !== null && Number.isFinite(rawIdx)) {
    return { paragraphIndex: Math.max(0, Math.min(paras.length - 1, rawIdx)), matched: false };
  }
  return { paragraphIndex: 0, matched: false };
}

function formatNumberedChapterContent(content, maxChars = 12000) {
  const paras = paragraphs(content);
  if (!paras.length) return text(content).slice(0, maxChars);
  const lines = [];
  let total = 0;
  for (const p of paras) {
    const line = `[p${p.index}] ${p.text}`;
    if (total + line.length + 1 > maxChars) {
      const remaining = maxChars - total;
      if (remaining > 16) lines.push(line.slice(0, remaining));
      break;
    }
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join('\n');
}

function resolveSafeContextWindow(model) {
  try {
    const win = resolveContextWindow(model);
    if (Number.isFinite(win) && win > 0) return Math.floor(win);
  } catch (_) {
    // fallback when DB is unavailable
  }
  return DEFAULT_CONTEXT_WINDOW || 64000;
}

function resolveChapterChunkTokenBudget(model, explicitMaxTokens = null) {
  if (Number(explicitMaxTokens) > 0) {
    return Math.max(256, Math.floor(Number(explicitMaxTokens)));
  }
  const win = resolveSafeContextWindow(model);
  // Keep each extraction chunk comfortably bounded so Stage 1 prompt (chunk + ontology catalogs) stays well inside context window
  return Math.max(1200, Math.min(6000, Math.floor(win * 0.22)));
}

function splitLongParagraphLine(paragraphIndex, paraText, tokenLimit) {
  const prefix = `[p${paragraphIndex}] `;
  const fullLine = `${prefix}${paraText}`;
  if (estimateTokens(fullLine) <= tokenLimit) return [fullLine];
  const prefixTokens = estimateTokens(prefix);
  const segBudget = Math.max(64, tokenLimit - prefixTokens - 4);
  const chars = Array.from(paraText);
  const parts = [];
  let start = 0;
  while (start < chars.length) {
    let lo = 1;
    let hi = chars.length - start;
    let best = 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const slice = chars.slice(start, start + mid).join('');
      if (estimateTokens(slice) <= segBudget) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    parts.push(`${prefix}${chars.slice(start, start + best).join('')}`);
    start += best;
  }
  return parts;
}

function chunkNumberedChapterContent(content, opts = {}) {
  const { maxTokens = null, overlapParagraphs = 1, model = null } = opts || {};
  const tokenLimit = resolveChapterChunkTokenBudget(model, maxTokens);
  const paras = paragraphs(content);
  if (!paras.length) {
    const raw = text(content);
    if (!raw) return [{ index: 0, startParagraph: 0, endParagraph: 0, paragraphIndices: [0], text: '' }];
    const segs = splitLongParagraphLine(0, raw, tokenLimit);
    return segs.map((seg, idx) => ({
      index: idx,
      startParagraph: 0,
      endParagraph: 0,
      paragraphIndices: [0],
      text: seg,
    }));
  }

  const units = [];
  for (const p of paras) {
    const segs = splitLongParagraphLine(p.index, p.text, tokenLimit);
    for (const seg of segs) {
      units.push({
        paragraphIndex: p.index,
        line: seg,
        tokens: estimateTokens(seg) + 1,
      });
    }
  }

  const chunks = [];
  let cursor = 0;
  const overlapCount = Math.max(0, Math.min(3, Math.floor(Number(overlapParagraphs) || 0)));

  while (cursor < units.length) {
    const selected = [];
    let usedTokens = 0;
    let i = cursor;
    while (i < units.length) {
      const u = units[i];
      if (selected.length > 0 && usedTokens + u.tokens > tokenLimit) break;
      selected.push(u);
      usedTokens += u.tokens;
      i += 1;
    }

    const paraSet = [...new Set(selected.map(u => u.paragraphIndex))];
    chunks.push({
      index: chunks.length,
      startParagraph: paraSet[0],
      endParagraph: paraSet[paraSet.length - 1],
      paragraphIndices: paraSet,
      text: selected.map(u => u.line).join('\n'),
    });

    if (i >= units.length) break;

    if (overlapCount > 0 && selected.length > 1) {
      const maxOverlapTokens = Math.floor(tokenLimit * 0.3);
      let backSteps = 0;
      let overlapTok = 0;
      while (backSteps < overlapCount && backSteps < selected.length - 1) {
        const cand = selected[selected.length - 1 - backSteps];
        if (overlapTok + cand.tokens > maxOverlapTokens) break;
        overlapTok += cand.tokens;
        backSteps += 1;
      }
      cursor = i - backSteps;
    } else {
      cursor = i;
    }
  }

  return chunks;
}

function buildChapterSearchHaystack(chapterContent) {
  return String(chapterContent || '').toLocaleLowerCase('zh-CN');
}

function countTermMentionScore(haystack, terms) {
  if (!haystack) return 0;
  let score = 0;
  const seen = new Set();
  for (const raw of (Array.isArray(terms) ? terms : [terms])) {
    const term = text(raw).toLocaleLowerCase('zh-CN');
    if (!term || seen.has(term)) continue;
    // Skip single ASCII letters/digits to avoid noisy matches
    if (/^[a-z0-9]$/i.test(term)) continue;
    seen.add(term);
    if (haystack.includes(term)) {
      score += term.length >= 2 ? 100 : 40;
    }
  }
  return score;
}

function selectWithinTokenBudget(items, tokenBudget, { minItems = 1 } = {}) {
  const limit = Math.max(128, Math.floor(Number(tokenBudget) || 1000));
  const selected = [];
  let used = 0;
  for (const item of items) {
    const cost = estimateTokens(JSON.stringify(item)) + 2;
    if (selected.length >= minItems && used + cost > limit) continue;
    selected.push(item);
    used += cost;
    if (used >= limit && selected.length >= minItems) break;
  }
  return selected;
}

function loadBookExtractionContext(database, bookId, chapterId, chapterContent = '', opts = {}) {
  const haystack = buildChapterSearchHaystack(chapterContent);
  const model = opts.model || llmConfig().model;
  const win = resolveSafeContextWindow(model);
  const scale = Math.max(0.5, Math.min(2, win / 64000));
  const budgets = {
    roster: Math.floor(1800 * scale),
    worldEntities: Math.floor(1600 * scale),
    relations: Math.floor(1200 * scale),
    openThreads: Math.floor(1200 * scale),
    recentEvents: Math.floor(800 * scale),
    activeBeliefs: Math.floor(800 * scale),
    ...(opts.catalogBudgets || {}),
  };

  const stateFields = database.all(
    `SELECT field_key, label, value_type, options_json, ref_target_type
     FROM state_field_definitions
     WHERE book_id = ? AND enabled = 1
     ORDER BY sort_order`,
    [bookId]
  ).map(row => ({
    field_key: row.field_key,
    label: row.label,
    value_type: row.value_type,
    options: parseJsonSafe(row.options_json, []),
    ref_target_type: row.ref_target_type || '',
  }));

  const aliasRows = database.all(
    `SELECT ca.character_id, ca.alias
     FROM character_aliases ca
     JOIN characters c ON c.id = ca.character_id
     WHERE c.book_id = ? AND c.archived_at IS NULL
     ORDER BY ca.is_primary DESC, ca.id ASC`,
    [bookId]
  );
  const aliasesByCharId = new Map();
  for (const row of aliasRows) {
    let list = aliasesByCharId.get(row.character_id);
    if (!list) {
      list = [];
      aliasesByCharId.set(row.character_id, list);
    }
    if (text(row.alias) && !list.includes(text(row.alias))) list.push(text(row.alias));
  }

  const allRoster = database.all(
    'SELECT id, name, role FROM characters WHERE book_id = ? AND archived_at IS NULL ORDER BY id DESC',
    [bookId]
  ).map(row => ({
    id: row.id,
    name: row.name,
    role: row.role || '',
    aliases: aliasesByCharId.get(row.id) || [],
  }));
  const charById = new Map(allRoster.map(c => [c.id, c]));
  const mentionedCharIds = new Set();
  const scoredRoster = allRoster
    .map(c => {
      const score = countTermMentionScore(haystack, [c.name, ...c.aliases]);
      if (score > 0) mentionedCharIds.add(c.id);
      return { item: c, score };
    })
    .sort((a, b) => (b.score - a.score) || (b.item.id - a.item.id));
  const roster = selectWithinTokenBudget(scoredRoster.map(x => x.item), budgets.roster, { minItems: Math.min(5, allRoster.length) });

  const relationTypes = database.all(
    `SELECT id, type_key, forward_label, reverse_label, default_direction, default_polarity
     FROM relation_type_definitions WHERE book_id = ? ORDER BY sort_order, id`,
    [bookId]
  );
  const allRelationRows = database.all(
    `SELECT public_id, endpoint_a, endpoint_b, relation_type_id, direction, strength, polarity, lifecycle, secrecy
     FROM character_relations WHERE book_id = ? ORDER BY updated_at DESC, public_id DESC`,
    [bookId]
  );
  const scoredRelations = allRelationRows
    .map((r, idx) => {
      let score = 0;
      if (mentionedCharIds.has(r.endpoint_a)) score += 100;
      if (mentionedCharIds.has(r.endpoint_b)) score += 100;
      if (r.lifecycle === 'active') score += 10;
      score += Math.min(10, Number(r.strength) || 0) * 0.5;
      return { item: r, score, idx };
    })
    .sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  const existingRelationRows = selectWithinTokenBudget(
    scoredRelations.map(x => x.item),
    budgets.relations,
    { minItems: Math.min(5, allRelationRows.length) }
  );

  const allWorldEntities = database.all(
    `SELECT id, entity_type, name, summary, parent_entity_id, is_unique
     FROM world_entities WHERE book_id = ? AND archived_at IS NULL ORDER BY id DESC`,
    [bookId]
  ).map(row => ({
    id: row.id,
    entity_type: row.entity_type,
    name: row.name,
    summary: text(row.summary).slice(0, 120),
    parent_entity_id: row.parent_entity_id,
    is_unique: Boolean(row.is_unique),
  }));
  const scoredEntities = allWorldEntities
    .map(e => ({
      item: e,
      score: countTermMentionScore(haystack, [e.name]) + (e.is_unique ? 5 : 0),
    }))
    .sort((a, b) => (b.score - a.score) || (b.item.id - a.item.id));
  const worldEntities = selectWithinTokenBudget(
    scoredEntities.map(x => x.item),
    budgets.worldEntities,
    { minItems: Math.min(5, allWorldEntities.length) }
  );

  const entityFields = database.all(
    `SELECT entity_type, field_key, label, value_type, options_json, ref_target_type
     FROM entity_field_definitions WHERE book_id = ? AND enabled = 1
     ORDER BY entity_type, sort_order, id`,
    [bookId]
  ).map(row => ({
    entity_type: row.entity_type,
    field_key: row.field_key,
    label: row.label,
    value_type: row.value_type,
    options: parseJsonSafe(row.options_json, []),
    ref_target_type: row.ref_target_type || '',
  }));

  const IMPORTANCE_BONUS = { critical: 20, high: 12, normal: 5, low: 1 };
  const allOpenThreads = database.all(
    `SELECT id, type, title, summary, status, importance
     FROM story_threads
     WHERE book_id = ? AND status IN ('open', 'progressing')
     ORDER BY id DESC`,
    [bookId]
  ).map(row => ({
    id: row.id,
    type: row.type,
    title: row.title,
    summary: text(row.summary).slice(0, 120),
    status: row.status,
    importance: row.importance,
  }));
  const scoredThreads = allOpenThreads
    .map(th => {
      let score = countTermMentionScore(haystack, [th.title]);
      if (score === 0 && haystack && th.title) {
        const titleNorm = normalizeForMatch(th.title);
        if (titleNorm.length >= 2) {
          const bgs = bigrams(titleNorm);
          let hits = 0;
          for (const bg of bgs) {
            if (haystack.includes(bg)) hits += 1;
          }
          if (bgs.size > 0 && hits / bgs.size >= 0.4) score += 60;
        }
      }
      score += IMPORTANCE_BONUS[String(th.importance || '').toLowerCase()] || 0;
      return { item: th, score };
    })
    .sort((a, b) => (b.score - a.score) || (b.item.id - a.item.id));
  const openThreads = selectWithinTokenBudget(
    scoredThreads.map(x => x.item),
    budgets.openThreads,
    { minItems: Math.min(5, allOpenThreads.length) }
  );

  const chapterScenes = database.all(
    `SELECT id, scene_order, title, pov_character_id, location_entity_id, location_label,
       story_time_order, story_time_label
     FROM scenes WHERE book_id = ? AND chapter_id = ? ORDER BY scene_order, id`,
    [bookId, Number(chapterId)]
  );

  const allRecentEvents = database.all(
    `SELECT id, title, summary, chapter_id, scene_id, story_time_order, story_time_label
     FROM story_events
     WHERE book_id = ? AND branch_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = story_events.id)
     ORDER BY id DESC LIMIT 120`,
    [bookId]
  ).map(row => ({
    id: row.id,
    title: row.title,
    summary: text(row.summary).slice(0, 100),
    chapter_id: row.chapter_id,
    scene_id: row.scene_id,
    story_time_order: row.story_time_order,
    story_time_label: row.story_time_label || '',
  }));
  const scoredEvents = allRecentEvents
    .map(ev => ({
      item: ev,
      score: countTermMentionScore(haystack, [ev.title]),
    }))
    .sort((a, b) => (b.score - a.score) || (b.item.id - a.item.id));
  const recentEvents = selectWithinTokenBudget(
    scoredEvents.map(x => x.item),
    budgets.recentEvents,
    { minItems: Math.min(5, allRecentEvents.length) }
  );

  const allActiveBeliefs = database.all(
    `SELECT id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
       effective_chapter_id, story_time_order
     FROM character_beliefs WHERE book_id = ? ORDER BY id DESC LIMIT 200`,
    [bookId]
  ).map(row => ({
    id: row.id,
    character_id: row.character_id,
    subject_kind: row.subject_kind,
    subject_ref: row.subject_ref,
    fact_key: row.fact_key,
    status: row.status,
    belief_claim: text(row.belief_claim).slice(0, 100),
    effective_chapter_id: row.effective_chapter_id,
    story_time_order: row.story_time_order,
  }));
  const scoredBeliefs = allActiveBeliefs
    .map(b => {
      let score = mentionedCharIds.has(b.character_id) ? 80 : 0;
      const charInfo = charById.get(b.character_id);
      if (charInfo) score += countTermMentionScore(haystack, [charInfo.name, ...charInfo.aliases]) > 0 ? 20 : 0;
      score += countTermMentionScore(haystack, [b.fact_key]);
      return { item: b, score };
    })
    .sort((a, b) => (b.score - a.score) || (b.item.id - a.item.id));
  const activeBeliefs = selectWithinTokenBudget(
    scoredBeliefs.map(x => x.item),
    budgets.activeBeliefs,
    { minItems: Math.min(5, allActiveBeliefs.length) }
  );

  return {
    stateFields,
    roster,
    relationTypes,
    existingRelationRows,
    worldEntities,
    entityFields,
    openThreads,
    chapterScenes,
    recentEvents,
    activeBeliefs,
    // Full lookup collections for validation so valid IDs are never rejected even when prompt catalogs are budgeted
    allRoster,
    allRelationRows,
    allWorldEntities,
    allOpenThreads,
    allRecentEvents,
  };
}

function queryDiscardHistory(database, bookId, chapterId, expectedHash) {
  return database.all(
    `SELECT id, source_path, reason, expected_hash, current_hash, candidate_count, job_id, created_at
     FROM proposal_discards
     WHERE book_id = ? AND chapter_id = ? AND expected_hash = ?
     ORDER BY id DESC LIMIT 5`,
    [Number(bookId), Number(chapterId), text(expectedHash)]
  );
}

function filterWitnesses(raw, rosterIds, chapterId) {
  if (!Array.isArray(raw)) return [];
  const { WITNESS_ROLES } = require('./epistemic');
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const charId = Number(item.character_id);
    if (!Number.isInteger(charId) || !rosterIds.has(charId) || seen.has(charId)) continue;
    const role = text(item.witness_role) || 'direct';
    if (!WITNESS_ROLES.has(role)) continue;
    seen.add(charId);
    out.push({
      character_id: charId,
      witness_role: role,
      ...(chapterId ? { chapter_id: Number(chapterId) } : {}),
      ...(text(item.note) ? { note: text(item.note) } : {}),
    });
  }
  return out;
}

function filterBeliefChanges(raw, rosterIds, chapterId) {
  if (!Array.isArray(raw)) return [];
  const { BELIEF_STATUSES, SUBJECT_KINDS } = require('./epistemic');
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const charId = Number(item.character_id);
    if (!Number.isInteger(charId) || !rosterIds.has(charId)) continue;
    const status = text(item.status);
    if (!BELIEF_STATUSES.has(status)) continue;
    const subjectKind = text(item.subject_kind) || 'fact';
    if (!SUBJECT_KINDS.has(subjectKind)) continue;
    const subjectRef = text(item.subject_ref);
    const factKey = text(item.fact_key) || (subjectRef ? `${subjectKind}:${subjectRef}` : '');
    if (!factKey) continue;
    const rawConf = item.confidence === undefined || item.confidence === null || item.confidence === ''
      ? 1.0 : Number(item.confidence);
    const confidence = Number.isFinite(rawConf) ? Math.max(0, Math.min(1, rawConf)) : 1.0;
    const sto = item.story_time_order !== undefined && item.story_time_order !== null && item.story_time_order !== ''
      ? Number(item.story_time_order) : null;
    out.push({
      character_id: charId,
      subject_kind: subjectKind,
      subject_ref: subjectRef,
      fact_key: factKey,
      status,
      belief_claim: text(item.belief_claim),
      secret_keywords: Array.isArray(item.secret_keywords) ? item.secret_keywords.map(text).filter(Boolean) : [],
      confidence,
      effective_chapter_id: Number(chapterId),
      ...(sto !== null && Number.isFinite(sto) ? { story_time_order: sto } : {}),
      ...(text(item.note) ? { note: text(item.note) } : {}),
    });
  }
  return out;
}

function filterCausalEdges(raw, validEventIds, candidateCount, selfIndex) {
  if (!Array.isArray(raw)) return [];
  const { EDGE_TYPES } = require('./causalGraph');
  const out = [];
  const validateEndpoint = value => {
    if (value === undefined || value === null || value === '' || value === 'self') return 'self';
    const str = text(value);
    const idxMatch = PROPOSAL_INDEX_REF_RE.exec(str);
    if (idxMatch) {
      const idx = Number(idxMatch[1]);
      if (Number.isInteger(idx) && idx >= 0 && idx < candidateCount && idx !== selfIndex) {
        return `proposal_index:${idx}`;
      }
      return null;
    }
    const num = Number(str);
    if (Number.isInteger(num) && validEventIds.has(num)) return num;
    return null;
  };
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const edgeType = text(item.edge_type);
    if (!EDGE_TYPES.has(edgeType)) continue;
    const hasSrc = item.source_event_id !== undefined && item.source_event_id !== null && item.source_event_id !== '';
    const hasTgt = item.target_event_id !== undefined && item.target_event_id !== null && item.target_event_id !== '';
    if (!hasSrc && !hasTgt) continue;
    const src = validateEndpoint(item.source_event_id);
    const tgt = validateEndpoint(item.target_event_id);
    if (src === null || tgt === null || src === tgt) continue;
    out.push({
      source_event_id: src,
      target_event_id: tgt,
      edge_type: edgeType,
      ...(text(item.note) ? { note: text(item.note) } : {}),
    });
  }
  return out;
}

function filterSuggestedScene(raw, chapterId, rosterIds, worldEntitiesMap) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const povRaw = raw.pov_character_id !== undefined && raw.pov_character_id !== null && raw.pov_character_id !== ''
    ? Number(raw.pov_character_id) : null;
  const povCharacterId = Number.isInteger(povRaw) && rosterIds.has(povRaw) ? povRaw : null;
  const locRaw = raw.location_entity_id !== undefined && raw.location_entity_id !== null && raw.location_entity_id !== ''
    ? Number(raw.location_entity_id) : null;
  const locationEntityId = Number.isInteger(locRaw) && worldEntitiesMap.has(locRaw) ? locRaw : null;
  const stoRaw = raw.story_time_order !== undefined && raw.story_time_order !== null && raw.story_time_order !== ''
    ? Number(raw.story_time_order) : null;
  const storyTimeOrder = stoRaw !== null && Number.isFinite(stoRaw) ? stoRaw : null;
  const title = text(raw.title);
  const locationLabel = text(raw.location_label);
  const abstractAct = text(raw.abstract_act);
  const storyTimeLabel = text(raw.story_time_label);
  if (!title && !povCharacterId && !locationEntityId && !locationLabel && !abstractAct && !storyTimeLabel) {
    return null;
  }
  return {
    chapter_id: Number(chapterId),
    title,
    pov_character_id: povCharacterId,
    location_entity_id: locationEntityId,
    location_label: locationLabel,
    abstract_act: abstractAct,
    story_time_order: storyTimeOrder,
    story_time_label: storyTimeLabel,
  };
}

async function extractChapterProposals(book, chapter, summary, modelClient, opts = {}) {
  const database = require('../db');
  const sourceType = opts.sourceType || 'chapter_summary';
  const sourcePath = sourceType === 'history_backfill' ? 'backfill' : 'finalize';
  const skipChange = typeof opts.skipChange === 'function'
    ? opts.skipChange
    : (opts.skipChange === false
      ? null
      : change => require('./backfill').isChangeCanonized(book.id, chapter.id, change));

  // A-1（G5 审计 P1-1）出生时验指纹：模型请求（await）**之前**记下本章正文修订哈希，
  // await 返回后在写入 event_proposals 的同一个同步事务里重读当前正文再算一次比对，
  // 不一致则整批不创建（旧来源提案若以 pending 落库，就会被采纳写进正典＝旧异步结果洗白）。
  const sourceHashAtCapture = revision(chapter.content);

  // 查询墓碑历史：若该修订哈希已被记录为 SOURCE_CHANGED 作废且当前库内正文已不同，避免冗余重抽旧版本
  const priorDiscards = queryDiscardHistory(database, book.id, chapter.id, sourceHashAtCapture);
  const supersededDiscard = priorDiscards.find(
    d => d.reason === 'SOURCE_CHANGED' && d.current_hash && d.current_hash !== sourceHashAtCapture
  );
  if (supersededDiscard) {
    const liveRow = database.get('SELECT content FROM chapters WHERE id = ? AND book_id = ?', [Number(chapter.id), book.id]);
    const liveHash = liveRow ? revision(liveRow.content) : '';
    if (liveHash !== sourceHashAtCapture) {
      return {
        proposals: [],
        warning: `该正文修订（${sourceHashAtCapture.slice(0, 12)}…）已有作废记录，跳过旧修订重复抽取`,
        skippedChanges: 0,
        discarded: [{
          chapterId: Number(chapter.id),
          code: 'SOURCE_CHANGED',
          expectedHash: sourceHashAtCapture,
          currentHash: liveHash,
          candidateCount: 0,
          fromDiscardHistory: true,
        }],
      };
    }
  }

  const ctx = loadBookExtractionContext(database, book.id, chapter.id, chapter.content, {
    model: llmConfig().model,
    catalogBudgets: opts.catalogBudgets,
  });
  const rosterIds = new Set((ctx.allRoster || ctx.roster).map(row => row.id));
  const stateFieldKeys = new Set(ctx.stateFields.map(row => row.field_key));
  const relationTypeIds = new Set(ctx.relationTypes.map(row => row.id));
  const existingRelations = new Map((ctx.allRelationRows || ctx.existingRelationRows).map(row => [row.public_id, row]));
  const worldEntitiesMap = new Map((ctx.allWorldEntities || ctx.worldEntities).map(row => [row.id, row]));
  const entityFieldKeysByType = new Map();
  for (const f of ctx.entityFields) {
    let set = entityFieldKeysByType.get(f.entity_type);
    if (!set) {
      set = new Set();
      entityFieldKeysByType.set(f.entity_type, set);
    }
    set.add(f.field_key);
  }
  const threadsMap = new Map((ctx.allOpenThreads || ctx.openThreads).map(row => [row.id, row]));
  const chapterSceneIds = new Set(ctx.chapterScenes.map(row => row.id));
  const validEventIds = new Set((ctx.allRecentEvents || ctx.recentEvents).map(row => row.id));
  const threadsDomain = require('./threads');

  const chunks = chunkNumberedChapterContent(chapter.content, {
    maxTokens: opts.chunkMaxTokens,
    overlapParagraphs: opts.overlapParagraphs !== undefined ? opts.overlapParagraphs : 1,
    model: llmConfig().model,
  });

  const warnings = [];
  let skippedChanges = 0;
  const stage1Items = [];
  const seenProposalKeys = new Set();
  const chunkGlobalIndices = new Map();
  let stage1FailedChunks = 0;
  let lastStage1Error = null;

  const buildProposalDedupKey = (item) => {
    const quoteKey = normalizeForMatch(item.source_quote || item.title || '').slice(0, 40);
    const changesKey = (Array.isArray(item.changes) ? item.changes : [])
      .map(c => `${text(c.change_kind)}:${text(c.subject_ref)}:${text(c.field_key)}:${JSON.stringify(c.new_value ?? null)}`)
      .sort()
      .join('|');
    return `${item.paragraph_index}::${quoteKey}::${changesKey}`;
  };

  for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx += 1) {
    const chunk = chunks[chunkIdx];
    const chunkNote = chunks.length > 1
      ? `（第 ${chunkIdx + 1}/${chunks.length} 段，覆盖段落 p${chunk.startParagraph}-p${chunk.endParagraph}）`
      : '';

    // Stage 1: 核心事件、场景、双时态标记与 5 类结构化变化
    const stage1Messages = [
      {
        role: 'system',
        content: '你是小说全本体事实抽取器（第一阶段：核心事件、场景、时态与状态变化）。只识别本章明确发生的事实，不推测、不直接写正典。正文已按 [p0],[p1]... 标出 0-based 段落号。输出严格 JSON：{"proposals":[{"title":"","summary":"","event_kind":"state_change|plot_event","paragraph_index":0,"importance":"normal","source_quote":"原文短句","confidence":0.85,"scene_id":null,"suggested_scene":null,"story_time_order":null,"story_time_label":"","changes":[{"change_kind":"character_state|relation|world_entity_state|thread_transition|plot_event","subject_ref":"对象id或rel_公开id","field_key":"允许字段","old_value":null,"new_value":"新值","metadata":{}}]}]}。规则：1) character_state 的 subject_ref 必须填【人物表】真实数字 id（可结合 aliases 识别简称/别名），field_key 只能选【状态字段】，枚举字段的 new_value 必须严格取自对应 options；2) relation 更新已有关系时 subject_ref 填【已有关系】的 rel_* public_id，新建关系时 field_key="snapshot" 且 relation_type_id 取自【关系类型】；3) world_entity_state 的 subject_ref 填【世界实体】数字 id，field_key 取自对应 entity_type 的【实体状态字段】；若某唯一物品（is_unique=true）易主，必须在同一条提案内同时配对输出 world_entity_state(holder) 与相关人物的 character_state(possession) 变化（满足 unique_item_owner 规则）；4) thread_transition 的 subject_ref 填【故事线索】数字 id；5) 纯情节/场景节点可设 event_kind="plot_event" 或附带 scene_id / suggested_scene（两者不可同时提供），此时允许 changes 为空数组。',
      },
      {
        role: 'user',
        content: JSON.stringify({
          book: { id: book.id, title: book.title },
          chapter: {
            id: chapter.id,
            title: chapter.title,
            content: chunk.text,
            ...(chunks.length > 1 ? { chunk_index: chunkIdx + 1, total_chunks: chunks.length } : {}),
          },
          summary,
          人物表: ctx.roster,
          状态字段: ctx.stateFields,
          已有关系: ctx.existingRelationRows,
          关系类型: ctx.relationTypes,
          世界实体: ctx.worldEntities,
          实体状态字段: ctx.entityFields,
          故事线索: ctx.openThreads,
          本章场景: ctx.chapterScenes,
          近期事件: ctx.recentEvents,
          人物认知: ctx.activeBeliefs,
        }),
      },
    ];

    const callStage1 = async (maxTokens, temperature, { messages = stage1Messages, attempt = 1, compact = false } = {}) => {
      const result = modelClient
        ? await modelClient(messages, { maxTokens, temperature, attempt, compact, chunkIndex: chunkIdx, totalChunks: chunks.length })
        : await callLLMFull(messages, {
            maxTokens,
            temperature,
            ...(opts.disableThinking === true ? { disableThinking: true } : {}),
            meta: { bookId: book.id, scope: 'chapter-extract-stage1' },
          });
      const rawContent = typeof result === 'string' ? result : result.content;
      const finishReason = result && typeof result === 'object' ? (result.finishReason || '') : '';
      const truncated = Boolean(result && typeof result === 'object' && (result.truncated === true || finishReason === 'length'));
      try {
        const items = parse(rawContent);
        if (truncated && attempt === 1) {
          const truncErr = new Error('一阶段输出在长度上限处被截断（finish_reason=length）');
          truncErr.code = 'LLM_TRUNCATED_OUTPUT';
          truncErr.finishReason = finishReason;
          truncErr.truncated = true;
          throw truncErr;
        }
        return { items, finishReason, truncated };
      } catch (parseErr) {
        if (truncated && parseErr && typeof parseErr === 'object') {
          parseErr.finishReason = finishReason;
          parseErr.truncated = true;
        }
        throw parseErr;
      }
    };

    let stage1ChunkOutcome = null;
    try {
      stage1ChunkOutcome = await callStage1(STAGE1_INITIAL_MAX_TOKENS, 0.15, { attempt: 1, compact: false });
    } catch (_) {
      try {
        stage1ChunkOutcome = await callStage1(STAGE1_RETRY_MAX_TOKENS, 0.25, { attempt: 2, compact: false });
      } catch (secondErr) {
        if (isEmptyOrTruncatedJsonError(secondErr)) {
          try {
            stage1ChunkOutcome = await callStage1(STAGE1_FALLBACK_MAX_TOKENS, 0.1, {
              messages: buildCompactStage1Messages(stage1Messages),
              attempt: 3,
              compact: true,
            });
          } catch (thirdErr) {
            stage1FailedChunks += 1;
            lastStage1Error = thirdErr;
            if (chunks.length === 1) {
              return { proposals: [], warning: `状态变化提取失败：${thirdErr.message}`, skippedChanges: 0, discarded: [] };
            }
            warnings.push(`一阶段分段${chunkNote}提取失败：${thirdErr.message}`);
            continue;
          }
        } else {
          stage1FailedChunks += 1;
          lastStage1Error = secondErr;
          if (chunks.length === 1) {
            return { proposals: [], warning: `状态变化提取失败：${secondErr.message}`, skippedChanges: 0, discarded: [] };
          }
          warnings.push(`一阶段分段${chunkNote}提取失败：${secondErr.message}`);
          continue;
        }
      }
    }

    if (stage1ChunkOutcome.truncated) {
      warnings.push(`一阶段输出在长度上限处截断（finish_reason=length）${chunkNote}，已保留已解析提案`);
    }

    const rawCandidates = stage1ChunkOutcome.items;
    const localToGlobal = [];

    for (const candidate of rawCandidates) {
      if (!candidate || typeof candidate !== 'object') continue;
      const imp = String(candidate.importance || '').toLowerCase();
      const importance = VALID_IMPORTANCE.has(imp) ? imp : 'normal';
      const eventKind = text(candidate.event_kind);
      const topChangeKind = text(candidate.change_kind);

      // 校验 scene_id 与 suggested_scene（互斥）
      let sceneId = null;
      if (candidate.scene_id !== undefined && candidate.scene_id !== null && candidate.scene_id !== '') {
        const sid = Number(candidate.scene_id);
        if (Number.isInteger(sid) && chapterSceneIds.has(sid)) sceneId = sid;
      }
      const suggestedScene = sceneId === null
        ? filterSuggestedScene(candidate.suggested_scene, chapter.id, rosterIds, worldEntitiesMap)
        : null;

      const stoRaw = candidate.story_time_order !== undefined && candidate.story_time_order !== null && candidate.story_time_order !== ''
        ? Number(candidate.story_time_order) : null;
      const storyTimeOrder = stoRaw !== null && Number.isFinite(stoRaw) ? stoRaw : null;
      const storyTimeLabel = text(candidate.story_time_label);

      let changes = Array.isArray(candidate.changes) ? candidate.changes : [];
      changes = changes.filter(change => {
        if (!change || typeof change !== 'object') { skippedChanges++; return false; }
        const kind = text(change.change_kind);
        if (kind === 'character_state') {
          const ref = Number(String(change.subject_ref == null ? '' : change.subject_ref));
          const fieldKey = text(change.field_key);
          const invalidRef = !Number.isInteger(ref) || !rosterIds.has(ref);
          const invalidField = !fieldKey || (stateFieldKeys.size > 0 && !stateFieldKeys.has(fieldKey));
          if (invalidRef || invalidField) { skippedChanges++; return false; }
        } else if (kind === 'relation') {
          const fieldKey = text(change.field_key);
          const subjectRef = text(change.subject_ref);
          if (!fieldKey || (subjectRef && !relations.PUBLIC_ID_RE.test(subjectRef))) {
            skippedChanges++;
            return false;
          }
          if (fieldKey === 'snapshot') {
            const val = change.new_value;
            if (!val || typeof val !== 'object') { skippedChanges++; return false; }
            const existing = subjectRef ? existingRelations.get(subjectRef) : null;
            const rawA = val.endpoint_a !== undefined
              ? val.endpoint_a
              : (val.character_a_id !== undefined ? val.character_a_id : (existing ? existing.endpoint_a : undefined));
            const rawB = val.endpoint_b !== undefined
              ? val.endpoint_b
              : (val.character_b_id !== undefined ? val.character_b_id : (existing ? existing.endpoint_b : undefined));
            const strA = rawA == null ? '' : String(rawA).trim();
            const strB = rawB == null ? '' : String(rawB).trim();
            const idA = strA ? Number(strA) : NaN;
            const idB = strB ? Number(strB) : NaN;
            if (!Number.isInteger(idA) || !Number.isInteger(idB) || !rosterIds.has(idA) || !rosterIds.has(idB) || idA === idB) {
              skippedChanges++;
              return false;
            }
            if (val.relation_type_id !== undefined && val.relation_type_id !== null && relationTypeIds.size > 0) {
              const rtId = Number(val.relation_type_id);
              if (!Number.isInteger(rtId) || !relationTypeIds.has(rtId)) {
                skippedChanges++;
                return false;
              }
            }
          } else if (!relations.MUTABLE_FIELDS.has(fieldKey) || !subjectRef || !existingRelations.has(subjectRef)) {
            skippedChanges++;
            return false;
          }
        } else if (kind === 'world_entity_state') {
          const entityId = Number(String(change.subject_ref == null ? '' : change.subject_ref));
          const fieldKey = text(change.field_key);
          const entity = Number.isInteger(entityId) ? worldEntitiesMap.get(entityId) : null;
          const allowedFields = entity ? entityFieldKeysByType.get(entity.entity_type) : null;
          if (!entity || !fieldKey || !allowedFields || !allowedFields.has(fieldKey)) {
            skippedChanges++;
            return false;
          }
        } else if (kind === 'thread_transition') {
          const threadId = Number(String(change.subject_ref == null ? '' : change.subject_ref));
          const fieldKey = text(change.field_key) || 'status';
          if (!Number.isInteger(threadId) || !threadsMap.has(threadId) || !threadsDomain.MUTABLE_FIELDS.has(fieldKey)) {
            skippedChanges++;
            return false;
          }
        } else if (kind === 'plot_event') {
          // 允许 plot_event 变化
        } else {
          skippedChanges++;
          return false;
        }
        if (skipChange && skipChange(change)) { skippedChanges++; return false; }
        return true;
      });

      const inlineWitnesses = filterWitnesses(candidate.witnesses, rosterIds, chapter.id);
      const inlineBeliefs = filterBeliefChanges(candidate.belief_changes, rosterIds, chapter.id);
      const inlineCausal = filterCausalEdges(candidate.causal_edges, validEventIds, rawCandidates.length, stage1Items.length);

      const hasOntologyPayload = changes.length > 0
        || eventKind === 'plot_event'
        || topChangeKind === 'plot_event'
        || sceneId !== null
        || suggestedScene !== null
        || inlineBeliefs.length > 0
        || inlineCausal.length > 0;
      if (!hasOntologyPayload) continue;

      // 引用吸附与规范 ch: 锚点绑定
      const snapped = snapQuoteToParagraph(chapter.content, candidate.source_quote, candidate.paragraph_index);
      const evidenceAnchor = chapterAnchor(chapter.id, snapped.paragraphIndex, sourceHashAtCapture);

      const item = {
        ...candidate,
        importance,
        event_kind: eventKind || undefined,
        change_kind: topChangeKind || undefined,
        scene_id: sceneId,
        suggested_scene: suggestedScene,
        story_time_order: storyTimeOrder,
        story_time_label: storyTimeLabel,
        paragraph_index: snapped.paragraphIndex,
        evidence_anchor: evidenceAnchor,
        witnesses: inlineWitnesses,
        belief_changes: inlineBeliefs,
        causal_edges: inlineCausal,
        changes,
        source_type: sourceType,
        chapter_id: chapter.id,
        source_revision_hash: sourceHashAtCapture,
        extraction_model: llmConfig().model,
        created_by: 'extractor',
        created_via: 'chapter_extraction',
        created_model: llmConfig().model,
        job_id: text(opts.jobId),
      };

      const dedupKey = buildProposalDedupKey(item);
      if (seenProposalKeys.has(dedupKey)) continue;
      seenProposalKeys.add(dedupKey);

      const globalIdx = stage1Items.length;
      stage1Items.push(item);
      localToGlobal.push(globalIdx);
    }

    if (localToGlobal.length > 0) {
      chunkGlobalIndices.set(chunkIdx, localToGlobal);
    }
  }

  if (stage1FailedChunks === chunks.length && lastStage1Error) {
    return { proposals: [], warning: `状态变化提取失败：${lastStage1Error.message}`, skippedChanges: 0, discarded: [] };
  }

  // Stage 2: 认知见证（witnesses）、主观信念更新（belief_changes）与因果边（causal_edges）补充
  // 若第一阶段在途期间正文本身已被修改或删除，跳过二阶段直接交由 commitExtractedProposals 落墓碑作废
  const liveBeforeStage2 = database.get(
    'SELECT content FROM chapters WHERE id = ? AND book_id = ?',
    [Number(chapter.id), book.id]
  );
  const sourceStillCurrent = Boolean(liveBeforeStage2 && revision(liveBeforeStage2.content) === sourceHashAtCapture);
  if (stage1Items.length > 0 && opts.enableStage2 !== false && sourceStillCurrent) {
    for (const [chunkIdx, globalIndices] of chunkGlobalIndices.entries()) {
      const chunk = chunks[chunkIdx];
      const chunkNote = chunks.length > 1 ? `（第 ${chunkIdx + 1}/${chunks.length} 段）` : '';
      const stage2Messages = [
        {
          role: 'system',
          content: '你是小说认知与因果抽取器（第二阶段）。基于第一阶段候选事件与本章正文，补充每个事件的见证者（witnesses）、人物认知更新（belief_changes）与因果边（causal_edges）。只识别本章明确体现的见证、认知变化或因果关联，不推测。输出严格 JSON：{"enrichments":[{"proposal_index":0,"witnesses":[{"character_id":1,"witness_role":"direct|overheard|reported|inferred","note":""}],"belief_changes":[{"character_id":1,"subject_kind":"fact|event|relation|character_state","subject_ref":"","fact_key":"事实键","status":"known|suspected|false_belief|unknown","belief_claim":"人物以为的内容","secret_keywords":[],"confidence":0.9}],"causal_edges":[{"source_event_id":"近期事件id或proposal_index:0","target_event_id":"self","edge_type":"caused_by|enables|prevents|resolves","note":""}]}]}。若无补充可返回 {"enrichments":[]}。',
        },
        {
          role: 'user',
          content: JSON.stringify({
            book: { id: book.id, title: book.title },
            chapter: { id: chapter.id, title: chapter.title, content: chunk.text },
            人物表: ctx.roster,
            近期事件: ctx.recentEvents,
            人物认知: ctx.activeBeliefs,
            候选事件: globalIndices.map((globalIdx, localIdx) => {
              const item = stage1Items[globalIdx];
              return {
                proposal_index: localIdx,
                title: item.title,
                summary: item.summary || '',
                paragraph_index: item.paragraph_index,
                source_quote: item.source_quote || '',
                changes: item.changes,
              };
            }),
          }),
        },
      ];
      const callStage2 = async (maxTokens, temperature, attempt = 1) => {
        const result = modelClient
          ? await modelClient(stage2Messages, { maxTokens, temperature, attempt, stage: 2, chunkIndex: chunkIdx })
          : await callLLMFull(stage2Messages, { maxTokens, temperature, meta: { bookId: book.id, scope: 'chapter-extract-stage2' } });
        const rawContent = typeof result === 'string' ? result : result.content;
        const finishReason = result && typeof result === 'object' ? (result.finishReason || '') : '';
        const truncated = Boolean(result && typeof result === 'object' && (result.truncated === true || finishReason === 'length'));
        const parsed = parseStage2(rawContent);
        if (truncated && attempt === 1) {
          const truncErr = new Error('二阶段输出在长度上限处被截断（finish_reason=length）');
          truncErr.code = 'LLM_TRUNCATED_OUTPUT';
          truncErr.finishReason = finishReason;
          truncErr.truncated = true;
          throw truncErr;
        }
        return { ...parsed, finishReason, truncated };
      };
      let stage2Result = null;
      try {
        stage2Result = await callStage2(4096, 0.15, 1);
      } catch (_) {
        try {
          stage2Result = await callStage2(8192, 0.3, 2);
        } catch (secondErr) {
          warnings.push(`认知与因果二阶段提取失败${chunkNote}，已保留一阶段提案：${secondErr.message}`);
        }
      }
      if (stage2Result && stage2Result.truncated) {
        warnings.push(`认知与因果二阶段输出在长度上限处截断（finish_reason=length）${chunkNote}，已保留已解析补充`);
      }
      if (stage2Result && stage2Result.kind === 'enrichments') {
        for (const enrich of stage2Result.items) {
          if (!enrich || typeof enrich !== 'object') continue;
          const localIdx = Number(enrich.proposal_index !== undefined ? enrich.proposal_index : enrich.index);
          if (!Number.isInteger(localIdx) || localIdx < 0 || localIdx >= globalIndices.length) continue;
          const globalIdx = globalIndices[localIdx];
          const target = stage1Items[globalIdx];
          const addW = filterWitnesses(enrich.witnesses, rosterIds, chapter.id);
          if (addW.length) {
            const seen = new Set(target.witnesses.map(w => w.character_id));
            for (const w of addW) {
              if (!seen.has(w.character_id)) {
                seen.add(w.character_id);
                target.witnesses.push(w);
              }
            }
          }
          const addB = filterBeliefChanges(enrich.belief_changes, rosterIds, chapter.id);
          if (addB.length) target.belief_changes.push(...addB);
          const remappedCausal = (Array.isArray(enrich.causal_edges) ? enrich.causal_edges : []).map(edge => {
            if (!edge || typeof edge !== 'object') return edge;
            const remapEndpoint = (val) => {
              const m = PROPOSAL_INDEX_REF_RE.exec(text(val));
              if (!m) return val;
              const refLocal = Number(m[1]);
              if (Number.isInteger(refLocal) && refLocal >= 0 && refLocal < globalIndices.length) {
                return `proposal_index:${globalIndices[refLocal]}`;
              }
              return val;
            };
            return {
              ...edge,
              source_event_id: remapEndpoint(edge.source_event_id),
              target_event_id: remapEndpoint(edge.target_event_id),
            };
          });
          const addC = filterCausalEdges(remappedCausal, validEventIds, stage1Items.length, globalIdx);
          if (addC.length) target.causal_edges.push(...addC);
        }
      }
    }
  }

  const outcome = commitExtractedProposals({
    book,
    chapterId: chapter.id,
    sourcePath,
    sourceHashAtCapture,
    inputs: stage1Items,
    model: llmConfig().model,
    jobId: text(opts.jobId),
  });
  warnings.push(...outcome.warnings);
  for (const p of outcome.created) {
    for (const w of (p.pre_commit_warnings || [])) {
      if (w.rule === 'unique_item_conflict') {
        warnings.push(`${p.title}：${w.message}`);
      }
    }
  }
  return {
    proposals: outcome.created,
    warning: warnings.length ? warnings.join('；') : null,
    skippedChanges,
    discarded: outcome.discarded ? [outcome.discarded] : [],
  };
}

// A-1（G5 审计 P1-1）出生时验指纹的落库点：**同一个同步 db.transaction** 内
// 「重读当前正文 + 比对 + （一致才）整批创建」，核验与写入之间没有 await。
//  · 不一致 → 不创建任何 event_proposals 行，在同事务内写 030 墓碑行并返回显式作废记录；
//  · 一致 → 逐条创建并解析批内 proposal_index:<idx> 因果引用为真实 proposal:<id>；
//    单条校验失败只记警告，不毒掉整批（与旧行为一致）。
function commitExtractedProposals({ book, chapterId, sourcePath, sourceHashAtCapture, inputs, model, jobId }) {
  const database = require('../db');
  const warnings = [];
  if (!inputs.length) return { created: [], discarded: null, warnings };
  const outcome = database.transaction(() => {
    const row = database.get('SELECT content FROM chapters WHERE id = ? AND book_id = ?', [Number(chapterId), book.id]);
    const currentHash = row ? revision(row.content) : '';
    if (!row || currentHash !== sourceHashAtCapture) {
      const discarded = {
        chapterId: Number(chapterId),
        code: row ? 'SOURCE_CHANGED' : 'CHAPTER_MISSING',
        expectedHash: sourceHashAtCapture,
        currentHash,
        candidateCount: inputs.length,
      };
      recordProposalDiscard({ bookId: book.id, sourcePath, model, jobId, ...discarded });
      return { created: [], discarded };
    }
    const created = [];
    const createdIdByIndex = new Map();
    const deferredForwardEdges = [];

    inputs.forEach((input, idx) => {
      const rawEdges = Array.isArray(input.causal_edges) ? input.causal_edges : [];
      const immediateEdges = [];
      let hasForward = false;
      for (const edge of rawEdges) {
        const resolveNow = val => {
          const m = PROPOSAL_INDEX_REF_RE.exec(String(val || ''));
          if (!m) return { resolved: val, pending: false };
          const refIdx = Number(m[1]);
          if (createdIdByIndex.has(refIdx)) {
            return { resolved: `proposal:${createdIdByIndex.get(refIdx)}`, pending: false };
          }
          if (refIdx > idx) return { resolved: val, pending: true };
          return { resolved: null, pending: false };
        };
        const s = resolveNow(edge.source_event_id);
        const t = resolveNow(edge.target_event_id);
        if (s.resolved === null || t.resolved === null) continue;
        if (s.pending || t.pending) {
          hasForward = true;
        } else {
          immediateEdges.push({ ...edge, source_event_id: s.resolved, target_event_id: t.resolved });
        }
      }
      try {
        const p = proposals.createProposalInTransaction(book.id, {
          ...input,
          causal_edges: immediateEdges,
        });
        created.push(p);
        createdIdByIndex.set(idx, p.id);
        if (hasForward) {
          deferredForwardEdges.push({ proposalId: p.id, rawEdges });
        }
      } catch (err) {
        warnings.push(`${text(input.title) || '未命名提案'}：${err.message}`);
      }
    });

    // 第二轮补齐批内前向引用（proposal_index:<j> where j > i）
    for (const item of deferredForwardEdges) {
      const resolvedAll = [];
      for (const edge of item.rawEdges) {
        const resolveFinal = val => {
          const m = PROPOSAL_INDEX_REF_RE.exec(String(val || ''));
          if (!m) return val;
          const refId = createdIdByIndex.get(Number(m[1]));
          return refId ? `proposal:${refId}` : null;
        };
        const s = resolveFinal(edge.source_event_id);
        const t = resolveFinal(edge.target_event_id);
        if (s === null || t === null || s === t) continue;
        resolvedAll.push({ ...edge, source_event_id: s, target_event_id: t });
      }
      if (resolvedAll.length) {
        database.run(
          'UPDATE event_proposals SET causal_edges_json = ? WHERE id = ? AND book_id = ?',
          [JSON.stringify(resolvedAll), item.proposalId, book.id]
        );
        const idxInCreated = created.findIndex(p => p.id === item.proposalId);
        if (idxInCreated >= 0) {
          const refreshed = proposals.getProposal(book.id, item.proposalId);
          refreshed.pre_commit_warnings = proposals.evaluatePreCommitWarnings(book.id, refreshed);
          created[idxInCreated] = refreshed;
        }
      }
    }

    return { created, discarded: null };
  });
  if (outcome.discarded) {
    console.warn(
      `[人物中枢] 提案抽取作废：${new Date().toISOString()} book=${book.id} chapter=${chapterId}` +
      ` path=${sourcePath} code=${outcome.discarded.code} candidates=${inputs.length}` +
      ` expected=${String(sourceHashAtCapture).slice(0, 12)}… current=${String(outcome.discarded.currentHash || '(章节已不存在)').slice(0, 12)}…` +
      ` model=${model || '(未知)'} —— 模型调用期间依据的正文已变化，整批不创建`
    );
  }
  return { ...outcome, warnings };
}

// 030 墓碑台账（全局表：不挂书级外键、不进 bookBackup、删书留作痕）。
// 只在 commitExtractedProposals 的事务内调用，与「整批不创建」同一次提交。
function recordProposalDiscard({ bookId, chapterId, code, expectedHash, currentHash, candidateCount, sourcePath, model, jobId }) {
  const database = require('../db');
  database.run(
    `INSERT INTO proposal_discards
       (book_id, chapter_id, source_path, reason, expected_hash, current_hash, candidate_count, model, job_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      Number(bookId), Number(chapterId), sourcePath, code,
      text(expectedHash), text(currentHash), Number(candidateCount) || 0,
      text(model), jobId ? text(jobId) : null, new Date().toISOString(),
    ]
  );
}

// 作废的显式文案（定稿路径与回填路径共用，措辞里带上原因码与双哈希前缀，便于从覆盖率/错误列表反查墓碑行）
function discardNote(discarded) {
  return discarded
    .map(item => `${item.code}：模型调用期间本章正文已变化，候选 ${item.candidateCount} 条整批作废`
      + `（expected ${String(item.expectedHash).slice(0, 12)}… / current ${String(item.currentHash || '(章节已不存在)').slice(0, 12)}…）`)
    .join('；');
}

// ---------------- 后台调度：正文变化后自动抽取状态提案 ----------------
// 提案仍是 pending，进账本工作台等作者审核；抽取失败只记日志，不影响写作主流程
const extractTimers = new Map();
const extractRunning = new Set();

function scheduleChapterExtraction(bookId, chapterId, delayMs = 6000) {
  const key = `${Number(bookId)}:${Number(chapterId)}`;
  if (extractRunning.has(key)) return 'busy';
  if (extractTimers.has(key)) clearTimeout(extractTimers.get(key));
  const timer = setTimeout(() => {
    extractTimers.delete(key);
    extractRunning.add(key);
    (async () => {
      const database = require('../db');
      const backfill = require('./backfill'); // 运行时 lazy require，避免与 backfill 的顶层循环依赖
      const chapter = database.get('SELECT * FROM chapters WHERE id = ? AND book_id = ?', [Number(chapterId), Number(bookId)]);
      const book = chapter && database.get('SELECT * FROM books WHERE id = ?', [Number(bookId)]);
      if (!chapter || !book || !chapter.content) return;
      const revisionHash = revision(chapter.content);
      // 覆盖率留痕：定稿自动抽取也写入 chapter_extraction_runs，供体检区分「从未抽取」与「抽取失败」
      backfill.recordExtractionRun(bookId, chapterId, revisionHash, 'chapter_summary', '', { status: 'running' });
      try {
        const created = await extractChapterProposals(book, chapter, text(chapter.summary), null, {
          sourceType: 'chapter_summary',
          skipChange: change => backfill.isChangeCanonized(bookId, chapterId, change),
        });
        const discarded = created.discarded || [];
        backfill.recordExtractionRun(bookId, chapterId, revisionHash, 'chapter_summary', '', {
          status: discarded.length ? 'failed' : 'success',
          proposal_count: created.proposals.length,
          error: discarded.length ? discardNote(discarded) : (created.warning || ''),
        });
        console.log(`[人物中枢] 第 ${chapterId} 章后台状态抽取完成：${created.proposals.length} 条提案${created.warning ? `（${created.warning}）` : ''}`);
      } catch (err) {
        backfill.recordExtractionRun(bookId, chapterId, revisionHash, 'chapter_summary', '', { status: 'failed', error: err.message });
        console.error(`[人物中枢] 第 ${chapterId} 章后台状态抽取失败：${err.message}`);
      }
    })().catch(err => {
      console.error(`[人物中枢] 第 ${chapterId} 章后台状态抽取异常：${err.message}`);
    }).finally(() => {
      extractRunning.delete(key);
    });
  }, delayMs);
  if (typeof timer.unref === 'function') timer.unref();
  extractTimers.set(key, timer);
  return 'scheduled';
}

module.exports = {
  extractChapterProposals,
  parse,
  scheduleChapterExtraction,
  discardNote,
  snapQuoteToParagraph,
  formatNumberedChapterContent,
  chunkNumberedChapterContent,
  loadBookExtractionContext,
  STAGE1_INITIAL_MAX_TOKENS,
  STAGE1_RETRY_MAX_TOKENS,
  STAGE1_FALLBACK_MAX_TOKENS,
  isEmptyOrTruncatedJsonError,
};
