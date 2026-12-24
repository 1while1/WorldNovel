// Tier 2 证据锚定原子声明 LLM 一致性校验器（灵感源自 SCORE arXiv:2503.23512 与 ConStory-Checker arXiv:2603.05890）
// 流程：
//   1) 运行 Tier 1 零成本 SQLite 确定性不变量检查
//   2) 对完整章节草稿（不截断在 2000 字符）进行原子事实/时序声明拆解（超长时分段覆盖而非硬截断）
//   3) 为原子声明收集正典台账快照（character_state_values / character_relations / world_entities / story_threads）
//      并调用 searchEvidence 检索前文定稿/草稿证据
//   4) 由 LLM 严格对照正典与检索证据逐条核验，仅输出带 exact source_anchor 与 conflicting_quote 的结构化冲突
const db = require('../db');
const llm = require('../llm');
const { estimateTokens } = require('../contextBudget');
const { checkChapterInvariants } = require('./consistencyInvariants');
const { searchEvidence } = require('../evidence/search');
const anchors = require('../evidence/anchors');

const CHUNK_CHAR_LIMIT = 24000;
const CHUNK_OVERLAP_CHARS = 500;
const DEFAULT_MAX_CLAIMS = 12;
const EVIDENCE_TOTAL_CAP = 80;
const EVIDENCE_LEDGER_QUOTA = 50;
const EVIDENCE_RETRIEVED_QUOTA = 30;
const DECOMPOSE_MAX_TOKENS = 4096;
const DECOMPOSE_RETRY_MAX_TOKENS = 8192;
const VERIFY_MAX_TOKENS = 6000;
const VERIFY_RETRY_MAX_TOKENS = 10000;

const ONTOLOGY_CATEGORIES = Object.freeze([
  'character_state',
  'character_relation',
  'entity_state',
  'story_thread',
  'character_belief',
  'event_witness',
]);

const DEFAULT_CATEGORY_QUOTAS = Object.freeze({
  character_state: 10,
  character_relation: 8,
  entity_state: 10,
  story_thread: 8,
  character_belief: 8,
  event_witness: 6,
});

function isEmptyOutputError(err) {
  return Boolean(err && typeof err === 'object' && (err.code === 'LLM_EMPTY_OUTPUT' || err.code === 'LLM_TRUNCATED_OUTPUT'));
}

function normalizeLlmResult(raw) {
  if (typeof raw === 'string') {
    return { rawText: raw, finishReason: '', truncated: false };
  }
  if (raw && typeof raw === 'object') {
    const rawText = String(raw.content ?? raw.text ?? '');
    const finishReason = String(raw.finishReason ?? raw.finish_reason ?? '');
    const truncated = Boolean(raw.truncated === true || finishReason === 'length');
    return { rawText, finishReason, truncated };
  }
  return { rawText: '', finishReason: '', truncated: false };
}

function buildConsistencyLlmError(code, message, details = {}) {
  const err = new Error(message);
  err.code = code;
  err.details = details;
  return err;
}

async function callLlmWithEmptyOutputRetry(llmCall, messages, opts, retryMaxTokens, { parseJson = false, stage = 'consistency' } = {}) {
  const invoke = async (callOpts) => {
    const res = await llmCall(messages, callOpts);
    return normalizeLlmResult(res);
  };

  let result;
  let retried = false;
  try {
    result = await invoke(opts);
  } catch (err) {
    if (isEmptyOutputError(err) && retryMaxTokens > (opts.maxTokens || 0)) {
      retried = true;
      result = await invoke({ ...opts, maxTokens: retryMaxTokens });
    } else {
      throw err;
    }
  }

  if (!parseJson) {
    return result.rawText;
  }

  let parsed = parseJsonLoose(result.rawText);
  if ((result.truncated || parsed === null) && !retried && retryMaxTokens > (opts.maxTokens || 0)) {
    retried = true;
    result = await invoke({ ...opts, maxTokens: retryMaxTokens });
    parsed = parseJsonLoose(result.rawText);
  }

  if (result.truncated) {
    throw buildConsistencyLlmError(
      'CONSISTENCY_LLM_TRUNCATED',
      `一致性核验（${stage}）输出在长度上限处截断（finish_reason=${result.finishReason || 'length'}）`,
      { stage, finishReason: result.finishReason || 'length', retried }
    );
  }
  if (parsed === null) {
    throw buildConsistencyLlmError(
      'CONSISTENCY_JSON_PARSE_FAILED',
      `一致性核验（${stage}）返回了无法解析的 JSON 输出`,
      { stage, finishReason: result.finishReason || '', retried }
    );
  }

  return { parsed, rawText: result.rawText, finishReason: result.finishReason, truncated: false, retried };
}

function inferLedgerCategory(entry) {
  if (!entry || typeof entry !== 'object') return 'other';
  if (entry.category && ONTOLOGY_CATEGORIES.includes(entry.category)) return entry.category;
  if (entry.kind && ONTOLOGY_CATEGORIES.includes(entry.kind)) return entry.kind;
  const anchor = String(entry.anchor || '').toLowerCase();
  if (anchor.startsWith('char:') || anchor.startsWith('ledger:char:')) return 'character_state';
  if (anchor.startsWith('rel:') || anchor.startsWith('ledger:rel:')) return 'character_relation';
  if (anchor.startsWith('world:') || anchor.startsWith('entity:')) return 'entity_state';
  if (anchor.startsWith('thread:')) return 'story_thread';
  if (anchor.startsWith('belief:')) return 'character_belief';
  if (anchor.startsWith('event:')) return 'event_witness';
  return 'other';
}

function scoreLedgerRelevance(entry, claims) {
  if (!Array.isArray(claims) || claims.length === 0) return 0;
  const names = Array.isArray(entry.entityNames)
    ? entry.entityNames.map(n => String(n || '').trim().toLocaleLowerCase('zh-CN')).filter(Boolean)
    : [];
  const titleLow = String(entry.title || '').toLocaleLowerCase('zh-CN');
  const quoteLow = String(entry.quote || entry.excerpt || '').toLocaleLowerCase('zh-CN');

  let score = 0;
  for (const c of claims) {
    if (!c || typeof c !== 'object') continue;
    const subj = String(c.subject || '').trim().toLocaleLowerCase('zh-CN');
    const claimBody = `${String(c.claim || '')} ${String(c.quote || '')}`.toLocaleLowerCase('zh-CN');
    if (subj && subj.length >= 2) {
      if (names.some(n => n === subj || n.includes(subj) || subj.includes(n))) {
        score += 100;
      } else if (titleLow.includes(subj)) {
        score += 60;
      } else if (quoteLow.includes(subj)) {
        score += 40;
      }
    }
    for (const n of names) {
      if (n.length >= 2 && claimBody.includes(n)) {
        score += 35;
      }
    }
  }
  return score;
}

function resolveCategoryQuotas(ledgerQuota, customQuotas) {
  const base = { ...DEFAULT_CATEGORY_QUOTAS, ...(customQuotas || {}) };
  const baseSum = ONTOLOGY_CATEGORIES.reduce((acc, cat) => acc + Math.max(0, Number(base[cat]) || 0), 0);
  if (ledgerQuota <= 0 || baseSum <= 0) {
    return Object.fromEntries(ONTOLOGY_CATEGORIES.map(cat => [cat, 0]));
  }
  if (baseSum <= ledgerQuota) {
    return Object.fromEntries(ONTOLOGY_CATEGORIES.map(cat => [cat, Math.max(0, Math.floor(Number(base[cat]) || 0))]));
  }
  const scaled = {};
  let allocated = 0;
  for (const cat of ONTOLOGY_CATEGORIES) {
    const q = Math.floor((Math.max(0, Number(base[cat]) || 0) / baseSum) * ledgerQuota);
    scaled[cat] = q;
    allocated += q;
  }
  let rem = ledgerQuota - allocated;
  for (const cat of ONTOLOGY_CATEGORIES) {
    if (rem <= 0) break;
    scaled[cat] += 1;
    rem -= 1;
  }
  return scaled;
}

function selectBalancedEvidence(ledgerEntries, retrievedList, opts = {}) {
  const totalCap = Math.max(1, Number(opts.totalCap) || EVIDENCE_TOTAL_CAP);
  const ledgerQuota = Math.max(0, Number(opts.ledgerQuota) || EVIDENCE_LEDGER_QUOTA);
  const retrievedQuota = Math.max(0, Number(opts.retrievedQuota) || EVIDENCE_RETRIEVED_QUOTA);
  const claims = Array.isArray(opts.claims) ? opts.claims : [];

  const scoredLedger = (Array.isArray(ledgerEntries) ? ledgerEntries : []).map((entry, idx) => ({
    entry,
    idx,
    category: inferLedgerCategory(entry),
    score: scoreLedgerRelevance(entry, claims),
  }));

  const byCategory = new Map(ONTOLOGY_CATEGORIES.map(cat => [cat, []]));
  for (const item of scoredLedger) {
    if (byCategory.has(item.category)) {
      byCategory.get(item.category).push(item);
    }
  }
  for (const list of byCategory.values()) {
    list.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  }

  const quotas = resolveCategoryQuotas(ledgerQuota, opts.categoryQuotas);
  const pickedIdx = new Set();
  const ledgerBase = [];

  // Pass 1: reserve per-category slots so all 6 ontology categories survive
  for (const cat of ONTOLOGY_CATEGORIES) {
    const quota = quotas[cat] || 0;
    const list = byCategory.get(cat) || [];
    for (let i = 0; i < Math.min(quota, list.length); i++) {
      if (ledgerBase.length >= ledgerQuota) break;
      pickedIdx.add(list[i].idx);
      ledgerBase.push(list[i].entry);
    }
  }

  // Pass 2: spillover unused category slots to highest-scored remaining ledger entries
  const remainingLedgerPool = scoredLedger
    .filter(item => !pickedIdx.has(item.idx))
    .sort((a, b) => (b.score - a.score) || (a.idx - b.idx));

  let poolCursor = 0;
  while (ledgerBase.length < ledgerQuota && poolCursor < remainingLedgerPool.length) {
    const next = remainingLedgerPool[poolCursor++];
    pickedIdx.add(next.idx);
    ledgerBase.push(next.entry);
  }

  const retrievedSafe = Array.isArray(retrievedList) ? retrievedList : [];
  const retrievedBase = retrievedSafe.slice(0, retrievedQuota);
  let remaining = Math.max(0, totalCap - ledgerBase.length - retrievedBase.length);

  const extraRetrieved = remaining > 0
    ? retrievedSafe.slice(retrievedBase.length, retrievedBase.length + remaining)
    : [];
  remaining = Math.max(0, remaining - extraRetrieved.length);

  const extraLedger = remaining > 0
    ? remainingLedgerPool.slice(poolCursor, poolCursor + remaining).map(item => item.entry)
    : [];

  return [...ledgerBase, ...extraLedger, ...retrievedBase, ...extraRetrieved];
}

function parseJsonLoose(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : s;
  try {
    return JSON.parse(candidate);
  } catch (_) {
    const startObj = candidate.indexOf('{');
    const startArr = candidate.indexOf('[');
    const start = startObj === -1 ? startArr : (startArr === -1 ? startObj : Math.min(startObj, startArr));
    if (start === -1) return null;
    const end = Math.max(candidate.lastIndexOf('}'), candidate.lastIndexOf(']'));
    if (end <= start) return null;
    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch (_) {
      return null;
    }
  }
}

function resolveDynamicChunkTokenLimit(opts = {}) {
  if (Number(opts.maxTokens) > 0) {
    return Math.max(256, Math.floor(Number(opts.maxTokens)));
  }
  let win = llm.DEFAULT_CONTEXT_WINDOW || 64000;
  try {
    const model = opts.model || llm.llmConfig().model;
    const resolved = llm.resolveContextWindow(model);
    if (Number.isFinite(resolved) && resolved > 0) win = Math.floor(resolved);
  } catch (_) {
    // fallback when DB is not initialized
  }
  return Math.max(1200, Math.min(8000, Math.floor(win * 0.25)));
}

function chunkFullText(text, opts = {}) {
  const full = String(text || '').trim();
  if (!full) return [];
  const charLimit = Number(opts.maxChars) > 0 ? Math.max(200, Math.floor(Number(opts.maxChars))) : CHUNK_CHAR_LIMIT;
  const tokenLimit = resolveDynamicChunkTokenLimit(opts);
  if (full.length <= charLimit && estimateTokens(full) <= tokenLimit) return [full];

  const chunks = [];
  let offset = 0;
  while (offset < full.length) {
    const maxEnd = Math.min(full.length, offset + charLimit);
    let end = maxEnd;
    if (estimateTokens(full.slice(offset, end)) > tokenLimit) {
      let lo = offset + 1;
      let hi = maxEnd;
      let best = offset + 1;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (estimateTokens(full.slice(offset, mid)) <= tokenLimit) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      end = best;
    }
    // Prefer breaking cleanly on a newline near the end of the chunk when possible
    if (end < full.length) {
      const searchStart = Math.max(offset + Math.floor((end - offset) * 0.7), offset + 1);
      const nl = full.lastIndexOf('\n', end);
      if (nl >= searchStart) end = nl + 1;
    }
    const piece = full.slice(offset, end).trim();
    if (piece) chunks.push(piece);
    if (end >= full.length) break;
    const overlap = Math.min(CHUNK_OVERLAP_CHARS, Math.floor((end - offset) * 0.15));
    offset = Math.max(offset + 1, end - overlap);
  }
  return chunks;
}

function collectCanonicalLedgerEntries(bookId, opts = {}) {
  const entries = [];
  const states = db.all(
    `SELECT c.id AS character_id, c.name, v.field_key, v.value_json, v.last_event_id, d.label
     FROM character_state_values v
     JOIN characters c ON c.id = v.character_id AND c.book_id = v.book_id
     LEFT JOIN state_field_definitions d ON d.book_id = v.book_id AND d.field_key = v.field_key
     WHERE v.book_id = ?
     ORDER BY v.updated_at DESC, c.id LIMIT 30`,
    [bookId]
  );
  for (const row of states) {
    let val = row.value_json;
    try { val = JSON.parse(row.value_json); } catch (_) { /* keep raw */ }
    const rendered = Array.isArray(val) ? val.join('、') : String(val == null ? '' : val);
    if (!rendered) continue;
    entries.push({
      anchor: anchors.character(row.character_id, row.field_key),
      category: 'character_state',
      entityNames: [row.name].filter(Boolean),
      title: `正典状态·${row.name}·${row.label || row.field_key}`,
      quote: `${row.name}的${row.label || row.field_key}为「${rendered}」（事件#${row.last_event_id || 0}）`,
      trustClass: 'canonical_ledger',
    });
  }

  const rels = db.all(
    `SELECT r.public_id, a.name AS an, b.name AS bn, t.forward_label, r.strength, r.polarity, r.secrecy, r.note
     FROM character_relations r
     JOIN characters a ON a.id = r.endpoint_a
     JOIN characters b ON b.id = r.endpoint_b
     JOIN relation_type_definitions t ON t.id = r.relation_type_id
     WHERE r.book_id = ? AND r.lifecycle = 'active'
     ORDER BY r.strength DESC LIMIT 30`,
    [bookId]
  );
  for (const r of rels) {
    entries.push({
      anchor: anchors.relation(r.public_id),
      category: 'character_relation',
      entityNames: [r.an, r.bn].filter(Boolean),
      title: `正典关系·${r.an}与${r.bn}`,
      quote: `${r.an}与${r.bn}：${r.forward_label || '关联'}（强度${r.strength}，${r.polarity}${r.note ? `，${r.note}` : ''}）`,
      trustClass: 'canonical_ledger',
    });
  }

  const hasWorldEntities = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'world_entities'");
  if (hasWorldEntities) {
    const entityStates = db.all(
      `SELECT we.id AS entity_id, we.name, we.entity_type, ev.field_key, ev.value_json, ev.last_event_id
       FROM entity_state_values ev
       JOIN world_entities we ON we.id = ev.entity_id AND we.book_id = ev.book_id
       WHERE ev.book_id = ? AND we.archived_at IS NULL
       ORDER BY ev.updated_at DESC LIMIT 40`,
      [bookId]
    );
    const byEntityId = new Map();
    for (const es of entityStates) {
      let val = es.value_json;
      try { val = JSON.parse(es.value_json); } catch (_) { /* keep raw */ }
      const rendered = Array.isArray(val) ? val.join('、') : String(val == null ? '' : val);
      if (!rendered) continue;
      const eid = Number(es.entity_id);
      const snippet = `${es.name}的${es.field_key}为「${rendered}」（事件#${es.last_event_id || 0}）`;
      if (!byEntityId.has(eid)) {
        byEntityId.set(eid, {
          anchor: anchors.world(eid),
          category: 'entity_state',
          entityNames: [es.name].filter(Boolean),
          title: `正典实体·${es.name}(${es.entity_type})`,
          quotes: [snippet],
          trustClass: 'canonical_ledger',
        });
      } else {
        byEntityId.get(eid).quotes.push(snippet);
      }
    }
    for (const item of byEntityId.values()) {
      entries.push({
        anchor: item.anchor,
        category: item.category,
        entityNames: item.entityNames,
        title: item.title,
        quote: item.quotes.join('；'),
        trustClass: item.trustClass,
      });
    }
  }

  const threads = db.all(
    `SELECT id, type, title, summary, status, importance
     FROM story_threads
     WHERE book_id = ? AND status IN ('open', 'progressing', 'resolved')
     ORDER BY updated_at DESC LIMIT 25`,
    [bookId]
  );
  for (const t of threads) {
    entries.push({
      anchor: anchors.thread(t.id),
      category: 'story_thread',
      entityNames: [t.title].filter(Boolean),
      title: `故事线索·${t.title}`,
      quote: `[${t.type}/${t.status}] ${t.title}${t.summary ? `：${t.summary}` : ''}`,
      trustClass: 'canonical_ledger',
    });
  }

  // 加载活跃一阶/二阶角色认知（character_beliefs）与事件见证（event_witnesses）供 Tier 2 认知一致性核验
  const hasBeliefsTable = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'character_beliefs'");
  if (hasBeliefsTable) {
    try {
      const epistemic = require('./epistemic');
      const STATUS_LABELS = {
        known: '已知',
        suspected: '怀疑',
        false_belief: '误信',
        unknown: '未知',
      };
      const activeBeliefs = epistemic.listBeliefs(bookId, {
        latest_only: true,
        ...(opts.branchId != null ? { branch_id: opts.branchId } : {}),
        ...(opts.chapterId != null ? { as_of_chapter_id: opts.chapterId } : {}),
        ...(opts.storyTimeOrder != null ? { story_time_order: opts.storyTimeOrder } : {}),
      }).slice(0, 25);
      for (const b of activeBeliefs) {
        const charName = b.character_name || `角色#${b.character_id}`;
        if (Number(b.belief_order || 1) === 2) {
          const aboutName = b.about_character_name || `角色#${b.about_character_id}`;
          const attrLabel = STATUS_LABELS[b.attributed_status] || b.attributed_status || '未知';
          const claim = b.belief_claim ? `：${b.belief_claim}` : '';
          entries.push({
            anchor: anchors.belief(b.id),
            category: 'character_belief',
            entityNames: [charName, aboutName, b.fact_key].filter(Boolean),
            title: `二阶认知·${charName}→${aboutName}·${b.fact_key}`,
            quote: `${charName}认为${aboutName}对「${b.fact_key}」处于${attrLabel}状态${claim}`,
            trustClass: 'canonical_ledger',
          });
        } else {
          const stLabel = STATUS_LABELS[b.status] || b.status;
          const claim = b.belief_claim ? `：${b.belief_claim}` : '';
          entries.push({
            anchor: anchors.belief(b.id),
            category: 'character_belief',
            entityNames: [charName, b.fact_key].filter(Boolean),
            title: `角色认知·${charName}·${b.fact_key}`,
            quote: `${charName}对「${b.fact_key}」的认知状态为${stLabel}${claim}`,
            trustClass: 'canonical_ledger',
          });
        }
      }
    } catch (_) {
      // 认知表加载降级不阻断主核验
    }
  }

  const hasWitnessesTable = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event_witnesses'");
  if (hasWitnessesTable) {
    try {
      const witnessRows = db.all(
        `SELECT ew.event_id, ew.character_id, ew.witness_role, ew.visibility,
                c.name AS character_name, e.title AS event_title
         FROM event_witnesses ew
         JOIN characters c ON c.id = ew.character_id
         JOIN story_events e ON e.id = ew.event_id
         WHERE ew.book_id = ? AND ew.branch_id IS NULL AND e.branch_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
         ORDER BY ew.event_id DESC, ew.id ASC LIMIT 60`,
        [bookId]
      );
      const byEvent = new Map();
      for (const w of witnessRows) {
        const eid = Number(w.event_id);
        if (!byEvent.has(eid)) {
          byEvent.set(eid, { title: w.event_title || `事件#${eid}`, list: [], names: new Set() });
        }
        const info = byEvent.get(eid);
        info.list.push(`${w.character_name}(${w.witness_role || 'direct'})`);
        if (w.character_name) info.names.add(w.character_name);
      }
      let witnessEntryCount = 0;
      for (const [eid, info] of byEvent) {
        if (witnessEntryCount >= 15) break;
        entries.push({
          anchor: anchors.event(eid),
          category: 'event_witness',
          entityNames: [info.title, ...info.names].filter(Boolean),
          title: `事件见证·${info.title}`,
          quote: `事件「${info.title}」的见证人物：${info.list.join('、')}`,
          trustClass: 'canonical_ledger',
        });
        witnessEntryCount += 1;
      }
    } catch (_) {
      // 见证表加载降级不阻断主核验
    }
  }

  return entries;
}

async function decomposeAtomicClaims(bookId, { title = '', content = '', maxClaims = DEFAULT_MAX_CLAIMS, signal = null, llmCall, chunkMaxTokens = null, chunkMaxChars = null }) {
  const chunks = chunkFullText(content, {
    ...(chunkMaxTokens ? { maxTokens: chunkMaxTokens } : {}),
    ...(chunkMaxChars ? { maxChars: chunkMaxChars } : {}),
  });
  const claims = [];
  if (!chunks.length) return claims;

  // Distribute maxClaims proportionally across ALL chunks so later chunks are never starved
  const basePerChunk = Math.floor(maxClaims / chunks.length);
  const remainder = maxClaims % chunks.length;
  const chunkQuotas = chunks.map((_, idx) => Math.max(1, basePerChunk + (idx < remainder ? 1 : 0)));
  let unusedCarry = 0;

  for (let i = 0; i < chunks.length; i++) {
    const remainingChunks = chunks.length - i;
    const reservedForFuture = chunkQuotas.slice(i + 1).reduce((a, b) => a + b, 0);
    const maxRemainingTotal = Math.max(1, maxClaims - claims.length - (remainingChunks > 1 ? Math.min(reservedForFuture, Math.max(0, maxClaims - claims.length - 1)) : 0));
    const perChunkLimit = Math.max(1, Math.min(chunkQuotas[i] + unusedCarry, maxRemainingTotal));
    const partHeader = chunks.length > 1 ? `（第 ${i + 1}/${chunks.length} 段，全文覆盖无截断）` : '';
    const messages = [
      {
        role: 'system',
        content: `你是小说一致性分析器（步骤1：原子声明拆解）。
请从完整章节正文中提取最多 ${perChunkLimit} 条最关键的原子事实或时序声明（重点覆盖：人物生死/伤势/位置/持有物、人物关系、唯一物品归属、时间先后、世界观硬规则、人物认知边界——包括角色是否知晓某秘密、是否误信、以及角色认为他人知情/不知情的二阶认知）。
只输出严格 JSON：{"claims":[{"id":"c1","category":"character_state|relation|item|location|temporal|world_rule|epistemic|plot","subject":"主体名称","claim":"简洁原子事实","quote":"正文中的精确原句摘录"}]}。不要输出多余解释。`,
      },
      {
        role: 'user',
        content: `【章节标题】${title || '未命名章节'}${partHeader}\n\n【完整正文】\n${chunks[i]}`,
      },
    ];
    const { parsed } = await callLlmWithEmptyOutputRetry(
      llmCall,
      messages,
      {
        maxTokens: DECOMPOSE_MAX_TOKENS,
        temperature: 0.1,
        signal,
        meta: { bookId, scope: 'consistency-decompose' },
      },
      DECOMPOSE_RETRY_MAX_TOKENS,
      { parseJson: true, stage: 'decompose' }
    );
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.claims) ? parsed.claims : []);
    let addedInChunk = 0;
    for (const item of list) {
      if (!item || !item.claim) continue;
      if (addedInChunk >= perChunkLimit) break;
      claims.push({
        id: `c${claims.length + 1}`,
        category: String(item.category || 'plot'),
        subject: String(item.subject || '').trim(),
        claim: String(item.claim || '').trim(),
        quote: String(item.quote || '').trim(),
      });
      addedInChunk += 1;
    }
    unusedCarry = Math.max(0, perChunkLimit - addedInChunk);
  }

  return claims.slice(0, maxClaims);
}

async function runTier2Verification(bookId, opts = {}) {
  const bid = Number(bookId);
  const content = String(opts.content || '').trim();
  if (!content) {
    return { tier: 2, ran: false, skipped_reason: 'empty_content', claims_checked: 0, findings: [] };
  }
  const llmCall = opts.llmCall || llm.callLLMFull;
  const evidenceSearchFn = opts.evidenceSearch || searchEvidence;
  const chapterId = opts.chapterId != null ? Number(opts.chapterId) : null;
  const maxClaims = Math.max(1, Math.min(24, Number(opts.maxClaims) || DEFAULT_MAX_CLAIMS));

  // Step 1: 完整章节原子声明拆解（无 2000 字符截断）
  const claims = await decomposeAtomicClaims(bid, {
    title: opts.title || '',
    content,
    maxClaims,
    signal: opts.signal || null,
    llmCall,
    chunkMaxTokens: opts.chunkMaxTokens || null,
    chunkMaxChars: opts.chunkMaxChars || null,
  });
  if (!claims.length) {
    return { tier: 2, ran: true, claims_checked: 0, findings: [] };
  }

  // Step 2: 收集正典台账 + 按声明检索前文证据（去重）
  const ledgerEntries = collectCanonicalLedgerEntries(bid, {
    chapterId,
    branchId: opts.branchId ?? opts.branch_id ?? opts.narrativeScope?.branchId ?? null,
    storyTimeOrder: opts.storyTimeOrder ?? opts.story_time_order ?? opts.narrativeScope?.storyTimeOrder ?? null,
  });
  const evidenceByAnchor = new Map();
  for (const entry of ledgerEntries) {
    evidenceByAnchor.set(entry.anchor, entry);
  }

  const retrievedList = [];
  const seenQueries = new Set();
  for (const claim of claims) {
    const q = `${claim.subject} ${claim.claim}`.trim().slice(0, 200);
    if (!q || seenQueries.has(q)) continue;
    seenQueries.add(q);
    try {
      const res = await evidenceSearchFn(bid, q, {
        topK: 4,
        excludeChapterId: chapterId,
        chapterId,
        narrativeScope: opts.narrativeScope,
      });
      for (const hit of (res?.hits || [])) {
        if (!hit || !hit.anchor || evidenceByAnchor.has(hit.anchor)) continue;
        const entry = {
          anchor: hit.anchor,
          title: hit.title || hit.sourceType || '证据',
          quote: String(hit.quote || '').slice(0, 320),
          trustClass: hit.trustClass || 'evidence',
        };
        evidenceByAnchor.set(hit.anchor, entry);
        retrievedList.push(entry);
      }
    } catch (_) {
      // 检索降级不阻断核验
    }
  }

  const allEvidence = selectBalancedEvidence(ledgerEntries, retrievedList, {
    totalCap: opts.maxEvidence || EVIDENCE_TOTAL_CAP,
    ledgerQuota: opts.ledgerQuota || EVIDENCE_LEDGER_QUOTA,
    retrievedQuota: opts.retrievedQuota || EVIDENCE_RETRIEVED_QUOTA,
    claims,
    categoryQuotas: opts.categoryQuotas,
  });
  if (!allEvidence.length) {
    return { tier: 2, ran: true, claims_checked: claims.length, findings: [] };
  }

  // Step 3: 证据锚定 LLM 冲突判定
  const claimsText = claims.map(c =>
    `- [${c.id}] (${c.category}) 主体:${c.subject || '未知'} | 声明:${c.claim} | 草稿原句:${c.quote}`
  ).join('\n');
  const evidenceText = allEvidence.map(e =>
    `- [${e.anchor}] ${e.title}：${e.quote}`
  ).join('\n');

  const verifyMessages = [
    {
      role: 'system',
      content: `你是小说证据锚定一致性校验员（步骤2：冲突判定）。
请逐条比对「草稿原子声明」与「正典台账及前文检索证据」，只报告**有明确证据支撑**的事实、时序或认知边界冲突（包括角色知晓其未见证/未知的秘密、违背一阶误信或违背二阶认知判断，须以 epistemic 类别标出并引用对应 belief:<id> 或 event:<id> 锚点）；没有冲突或证据不足的不要编造。
每条冲突必须引用上方列表中的精确 source_anchor。
只输出严格 JSON：{"findings":[{"claim_id":"c1","severity":"high|medium|low","category":"factual|temporal|character_state|relation|item|location|world_rule|epistemic","message":"冲突说明","conflicting_quote":"草稿冲突原句","evidence_quote":"正典或前文证据原文","source_anchor":"精确锚点","suggestion":"修正建议"}]}。若无冲突返回 {"findings":[]}。`,
    },
    {
      role: 'user',
      content: `【草稿原子声明】\n${claimsText}\n\n【正典台账与前文检索证据】\n${evidenceText}`,
    },
  ];

  const { parsed } = await callLlmWithEmptyOutputRetry(
    llmCall,
    verifyMessages,
    {
      maxTokens: VERIFY_MAX_TOKENS,
      temperature: 0.1,
      signal: opts.signal || null,
      meta: { bookId: bid, scope: 'consistency-verify' },
    },
    VERIFY_RETRY_MAX_TOKENS,
    { parseJson: true, stage: 'verify' }
  );
  const rawFindings = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.findings) ? parsed.findings : []);
  const claimMap = new Map(claims.map(c => [c.id, c]));

  const findings = [];
  for (const item of rawFindings) {
    if (!item || !item.message) continue;
    const severity = ['high', 'medium', 'low'].includes(item.severity) ? item.severity : 'medium';
    const anchor = String(item.source_anchor || '').trim();
    const matchedClaim = claimMap.get(String(item.claim_id || ''));
    const citation = anchor ? (evidenceByAnchor.get(anchor) || null) : null;
    const hasVerifiedCitation = Boolean(citation && citation.anchor);
    findings.push({
      tier: 2,
      rule: 'evidence_contradiction',
      claim_id: matchedClaim ? matchedClaim.id : (item.claim_id || null),
      severity,
      blocking: severity === 'high' && hasVerifiedCitation,
      category: String(item.category || matchedClaim?.category || 'factual'),
      message: String(item.message).trim(),
      conflicting_quote: String(item.conflicting_quote || matchedClaim?.quote || '').trim(),
      evidence_quote: String(item.evidence_quote || citation?.quote || '').trim(),
      source_anchor: hasVerifiedCitation ? citation.anchor : (anchor || 'unanchored'),
      citation,
      suggestion: String(item.suggestion || '').trim(),
    });
  }

  return {
    tier: 2,
    ran: true,
    claims_checked: claims.length,
    evidence_considered: allEvidence.length,
    findings,
  };
}

/**
 * 统一双层一致性核验入口（Tier 1 零成本确定性不变量 + 可选 Tier 2 证据锚定 LLM 核验）。
 */
async function verifyChapterConsistency(bookId, opts = {}) {
  const bid = Number(bookId);
  let content = opts.content;
  let title = opts.title || '';
  const chapterId = opts.chapterId != null ? Number(opts.chapterId) : null;
  if ((content === undefined || content === null) && chapterId) {
    const ch = db.get('SELECT title, content FROM chapters WHERE id = ? AND book_id = ?', [chapterId, bid]);
    if (ch) {
      content = ch.content || '';
      if (!title) title = ch.title || '';
    }
  }
  const resolvedContent = String(content || '');
  const resolvedNarrativeScope = opts.narrativeScope !== undefined
    ? opts.narrativeScope
    : (chapterId != null ? require('./narrativeScope').narrativeScope(bid, chapterId) : null);
  const tier1 = opts.runTier1 === false
    ? { tier: 1, ok: true, blocked: false, findings: [], summary: { total: 0, blocking: 0, high: 0, medium: 0, low: 0 } }
    : checkChapterInvariants(bid, {
      chapterId,
      sceneId: opts.sceneId ?? opts.scene_id ?? null,
      storyTimeOrder: opts.storyTimeOrder ?? opts.story_time_order ?? null,
      branchId: opts.branchId ?? opts.branch_id ?? null,
      povCharacterId: opts.povCharacterId ?? opts.pov_character_id ?? opts.viewerCharacterId ?? opts.viewer_character_id ?? null,
      strictEpistemic: opts.strictEpistemic,
      content: resolvedContent,
      strictProjection: opts.strictProjection,
    });

  let tier2 = { tier: 2, ran: false, skipped_reason: 'disabled', claims_checked: 0, findings: [] };
  if (opts.runTier2 !== false) {
    tier2 = await runTier2Verification(bid, {
      ...opts,
      chapterId,
      title,
      content: resolvedContent,
      narrativeScope: resolvedNarrativeScope,
    });
  }

  const findings = [...tier1.findings, ...tier2.findings];
  let blocking = 0;
  let high = 0;
  let medium = 0;
  let low = 0;
  for (const f of findings) {
    if (f.blocking) blocking++;
    if (f.severity === 'high') high++;
    else if (f.severity === 'medium') medium++;
    else low++;
  }

  return {
    ok: blocking === 0,
    blocked: blocking > 0,
    tier1,
    tier2,
    findings,
    summary: { total: findings.length, blocking, high, medium, low },
  };
}

module.exports = {
  verifyChapterConsistency,
  runTier2Verification,
  decomposeAtomicClaims,
  collectCanonicalLedgerEntries,
  selectBalancedEvidence,
  parseJsonLoose,
  chunkFullText,
  ONTOLOGY_CATEGORIES,
  DEFAULT_CATEGORY_QUOTAS,
};
