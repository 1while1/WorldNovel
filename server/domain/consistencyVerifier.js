// Tier 2 证据锚定原子声明 LLM 一致性校验器（灵感源自 SCORE arXiv:2503.23512 与 ConStory-Checker arXiv:2603.05890）
// 流程：
//   1) 运行 Tier 1 零成本 SQLite 确定性不变量检查
//   2) 对完整章节草稿（不截断在 2000 字符）进行原子事实/时序声明拆解（超长时分段覆盖而非硬截断）
//   3) 为原子声明收集正典台账快照（character_state_values / character_relations / world_entities / story_threads）
//      并调用 searchEvidence 检索前文定稿/草稿证据
//   4) 由 LLM 严格对照正典与检索证据逐条核验，仅输出带 exact source_anchor 与 conflicting_quote 的结构化冲突
const db = require('../db');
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

function isEmptyOutputError(err) {
  return Boolean(err && typeof err === 'object' && err.code === 'LLM_EMPTY_OUTPUT');
}

async function callLlmWithEmptyOutputRetry(llmCall, messages, opts, retryMaxTokens) {
  try {
    return await llmCall(messages, opts);
  } catch (err) {
    if (isEmptyOutputError(err) && retryMaxTokens > (opts.maxTokens || 0)) {
      return await llmCall(messages, { ...opts, maxTokens: retryMaxTokens });
    }
    throw err;
  }
}

function selectBalancedEvidence(ledgerEntries, retrievedList, opts = {}) {
  const totalCap = Math.max(1, Number(opts.totalCap) || EVIDENCE_TOTAL_CAP);
  const ledgerQuota = Math.max(0, Number(opts.ledgerQuota) || EVIDENCE_LEDGER_QUOTA);
  const retrievedQuota = Math.max(0, Number(opts.retrievedQuota) || EVIDENCE_RETRIEVED_QUOTA);

  const ledgerBase = ledgerEntries.slice(0, ledgerQuota);
  const retrievedBase = retrievedList.slice(0, retrievedQuota);
  let remaining = Math.max(0, totalCap - ledgerBase.length - retrievedBase.length);

  const extraRetrieved = remaining > 0
    ? retrievedList.slice(retrievedBase.length, retrievedBase.length + remaining)
    : [];
  remaining = Math.max(0, remaining - extraRetrieved.length);

  const extraLedger = remaining > 0
    ? ledgerEntries.slice(ledgerBase.length, ledgerBase.length + remaining)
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

function chunkFullText(text) {
  const full = String(text || '').trim();
  if (!full) return [];
  if (full.length <= CHUNK_CHAR_LIMIT) return [full];
  const chunks = [];
  let offset = 0;
  while (offset < full.length) {
    const end = Math.min(full.length, offset + CHUNK_CHAR_LIMIT);
    chunks.push(full.slice(offset, end));
    if (end >= full.length) break;
    offset = end - CHUNK_OVERLAP_CHARS;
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
            title: `二阶认知·${charName}→${aboutName}·${b.fact_key}`,
            quote: `${charName}认为${aboutName}对「${b.fact_key}」处于${attrLabel}状态${claim}`,
            trustClass: 'canonical_ledger',
          });
        } else {
          const stLabel = STATUS_LABELS[b.status] || b.status;
          const claim = b.belief_claim ? `：${b.belief_claim}` : '';
          entries.push({
            anchor: anchors.belief(b.id),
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
          byEvent.set(eid, { title: w.event_title || `事件#${eid}`, list: [] });
        }
        byEvent.get(eid).list.push(`${w.character_name}(${w.witness_role || 'direct'})`);
      }
      let witnessEntryCount = 0;
      for (const [eid, info] of byEvent) {
        if (witnessEntryCount >= 15) break;
        entries.push({
          anchor: anchors.event(eid),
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

async function decomposeAtomicClaims(bookId, { title = '', content = '', maxClaims = DEFAULT_MAX_CLAIMS, signal = null, llmCall }) {
  const chunks = chunkFullText(content);
  const claims = [];
  const perChunkLimit = Math.max(4, Math.ceil(maxClaims / Math.max(1, chunks.length)));

  for (let i = 0; i < chunks.length; i++) {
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
    const reply = await callLlmWithEmptyOutputRetry(
      llmCall,
      messages,
      {
        maxTokens: DECOMPOSE_MAX_TOKENS,
        temperature: 0.1,
        signal,
        meta: { bookId, scope: 'consistency-decompose' },
      },
      DECOMPOSE_RETRY_MAX_TOKENS
    );
    const parsed = parseJsonLoose(reply);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.claims) ? parsed.claims : []);
    for (const item of list) {
      if (!item || !item.claim) continue;
      claims.push({
        id: `c${claims.length + 1}`,
        category: String(item.category || 'plot'),
        subject: String(item.subject || '').trim(),
        claim: String(item.claim || '').trim(),
        quote: String(item.quote || '').trim(),
      });
      if (claims.length >= maxClaims) break;
    }
    if (claims.length >= maxClaims) break;
  }

  return claims;
}

async function runTier2Verification(bookId, opts = {}) {
  const bid = Number(bookId);
  const content = String(opts.content || '').trim();
  if (!content) {
    return { tier: 2, ran: false, skipped_reason: 'empty_content', claims_checked: 0, findings: [] };
  }
  const llmCall = opts.llmCall || require('../llm').callLLM;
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

  const verifyReply = await callLlmWithEmptyOutputRetry(
    llmCall,
    verifyMessages,
    {
      maxTokens: VERIFY_MAX_TOKENS,
      temperature: 0.1,
      signal: opts.signal || null,
      meta: { bookId: bid, scope: 'consistency-verify' },
    },
    VERIFY_RETRY_MAX_TOKENS
  );
  const parsed = parseJsonLoose(verifyReply);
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
};
