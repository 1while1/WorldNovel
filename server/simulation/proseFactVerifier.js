// Bidirectional pre-export fact verifier with audit history (Issue #76).
// Forward pass: FActScore-style atomic claim extraction, modality classification
// (exempting metaphors, rumors, false beliefs, character monologues), and
// grounding against simulation transcripts, BDI states, and scratchpad proposals.
// Reverse pass: Key event coverage check flagging omitted simulation events.
// Reports claimSupportRate and keyEventCoverageRate separately and persists
// every run to simulation_render_verifications with Zero-Auto-Canon guarantees.
const crypto = require('crypto');
const db = require('../db');
const llm = require('../llm');
const contextBudget = require('../contextBudget');
const runSvc = require('../runtime/run-service');
const { DomainError } = require('../domain/errors');
const { snapQuoteToParagraph } = require('../domain/chapterSummaryProposals');
const { paragraphs } = require('../evidence/draftLexical');
const orchestrator = require('./orchestrator');
const budgetedAiRunner = require('./budgetedAiRunner');

const VALID_MODALITIES = new Set([
  'objective_fact',
  'metaphor',
  'rumor',
  'false_belief',
  'character_monologue',
]);

const EXEMPT_MODALITIES = new Set([
  'metaphor',
  'rumor',
  'false_belief',
  'character_monologue',
]);

const METAPHOR_PATTERNS = [
  /心如刀割/,
  /如坠冰窖/,
  /如履薄冰/,
  /如遭雷击/,
  /心乱如麻/,
  /肝肠寸断/,
  /魂飞魄散/,
  /仿佛[^，。！？]{1,18}(?:一般|似的|一样)/,
  /宛如[^，。！？]{1,18}/,
  /犹如[^，。！？]{1,18}/,
  /如同[^，。！？]{1,18}(?:一般|似的|一样)?/,
  /像[^，。！？]{1,14}(?:一般|似的|一样)/,
  /as if|like a knife|heart shattered/i,
];

const RUMOR_PATTERNS = [
  /听说/,
  /据说/,
  /传言/,
  /谣传/,
  /坊间流传/,
  /市井流传/,
  /有人说/,
  /风闻/,
  /盛传/,
  /rumor|hearsay|they say|word has it/i,
];

const FALSE_BELIEF_PATTERNS = [
  /误以为/,
  /错以为/,
  /错把/,
  /以为[^，。！？]{1,24}(?:却不知|其实|实则|殊不知)/,
  /坚信[^，。！？]{1,24}(?:却不知|其实|实则)/,
  /深信不疑/,
  /以为/,
  /mistakenly believed|falsely thought/i,
];

const MONOLOGUE_PATTERNS = [
  /心里想/,
  /心中暗道/,
  /暗自思忖/,
  /心想/,
  /暗忖/,
  /暗想/,
  /心中默念/,
  /心里嘀咕/,
  /心下思量/,
  /thought to (?:himself|herself|themselves)/i,
];

// Severity escalation / state conflict pairs: [transcript minor state regex, prose escalated/contradicted regex, label]
const STATE_CONFLICT_PAIRS = [
  {
    transcriptRe: /(?:手臂|胳膊|左臂|右臂|肩头)?(?:轻伤|擦伤|划伤|皮外伤|小伤|微伤)/,
    proseRe: /(?:永久残疾|终生残废|终身残疾|手臂彻底废了|双臂残废|再也无法抬起|彻底残废|永久失去行动能力|permanent(?:ly)? disab)/i,
    reason: '将推演记录中的手臂轻伤/皮外伤夸大为永久残疾，与推演状态冲突',
  },
  {
    transcriptRe: /(?:存活|生还|活着|安然无恙|只是晕倒|昏迷)/,
    proseRe: /(?:当场身亡|已经死了|气绝身亡|命丧当场|尸骨无存)/,
    reason: '推演记录中角色仍存活，正文却写成已死亡，存在状态冲突',
  },
  {
    transcriptRe: /(?:并未交出|拒绝交出|藏起|未曾送出)/,
    proseRe: /(?:亲手交出|拱手相让|如实奉上)/,
    reason: '推演记录与正文的物品交接状态相反，存在状态冲突',
  },
];

const KEY_EVENT_SIGNAL_RE = /(?:送达|递交|交付|寄出|密信|信件|急信|受伤|轻伤|擦伤|断桥|坍塌|救援|延误|误会|冲突|决定|承诺|约定|发现|揭露|失踪|背叛|逃离|交付|letter|deliver|injur|bridge|rescue|promise|conflict)/i;

const ROUTINE_ONLY_RE = /(?:日常|例行|照常|清点|记账|巡逻|摆摊|routine|daily|patrol)/i;

function newVerificationId() {
  return `ver_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function parsePositiveInt(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function extractJsonObject(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const candidates = [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) candidates.push(fenced[1].trim());
  candidates.push(text);
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch (_) {
      // try next candidate
    }
  }
  return null;
}

function normalizeProseForHash(proseText) {
  return String(proseText || '').replace(/\r\n/g, '\n').trim();
}

function computeProseContentHash(proseText) {
  return crypto.createHash('sha256').update(normalizeProseForHash(proseText)).digest('hex');
}

function anchorQuoteInProse(proseContent, quoteText, candidateParagraphIndex = null) {
  const text = String(proseContent || '');
  const quote = String(quoteText || '').trim();
  const paras = paragraphs(text);
  const snapped = snapQuoteToParagraph(text, quote, candidateParagraphIndex);
  const para = paras[snapped.paragraphIndex] || paras[0] || { index: 0, text: '', charStart: 0, charEnd: 0 };

  let startOffset = para.charStart;
  let endOffset = para.charEnd;
  if (quote && para.text) {
    const localIdx = para.text.indexOf(quote);
    if (localIdx >= 0) {
      startOffset = para.charStart + localIdx;
      endOffset = startOffset + quote.length;
    } else {
      // Try shorter anchor substring
      const shortProbe = quote.slice(0, Math.min(12, quote.length));
      const shortIdx = shortProbe ? para.text.indexOf(shortProbe) : -1;
      if (shortIdx >= 0) {
        startOffset = para.charStart + shortIdx;
        endOffset = Math.min(para.charEnd, startOffset + quote.length);
      }
    }
  }

  return {
    paragraphIndex: snapped.paragraphIndex,
    startOffset,
    endOffset,
    quote: quote || para.text.slice(0, 80),
    matched: Boolean(snapped.matched),
  };
}

function splitProseIntoAtomicClaims(proseContent) {
  const paras = paragraphs(proseContent);
  const claims = [];
  for (const para of paras) {
    // Split on sentence-ending punctuation (Chinese & English) while keeping clauses with their predicate intact
    const sentences = para.text
      .split(/(?<=[。！？；;!?])/)
      .map(s => s.trim())
      .filter(s => s.length >= 2);
    for (const sentence of sentences) {
      claims.push({ text: sentence, paragraphIndex: para.index });
    }
  }
  return claims;
}

function classifyClaimModality(claimText) {
  const t = String(claimText || '').trim();
  if (METAPHOR_PATTERNS.some(re => re.test(t))) {
    return { modality: 'metaphor', reason: '文学修辞/比喻表达，豁免客观事实冲突判定' };
  }
  if (RUMOR_PATTERNS.some(re => re.test(t))) {
    return { modality: 'rumor', reason: '人物传闻/道听途说表达，豁免客观事实冲突判定' };
  }
  if (FALSE_BELIEF_PATTERNS.some(re => re.test(t))) {
    return { modality: 'false_belief', reason: '角色主观误判/错误信念表达，豁免客观事实冲突判定' };
  }
  if (MONOLOGUE_PATTERNS.some(re => re.test(t))) {
    return { modality: 'character_monologue', reason: '角色内心独白/主观心理描写，豁免客观事实冲突判定' };
  }
  return { modality: 'objective_fact', reason: '' };
}

function loadCharacterStatesForRange(simId, turnStart, turnEnd) {
  try {
    const hasTable = Boolean(
      db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'simulation_character_states'")
    );
    if (!hasTable) return [];
    return db.all(
      `SELECT sim_id, character_id, turn, beliefs_json, desires_json, intentions_json,
              emotional_state, inner_monologue, public_action, created_at
       FROM simulation_character_states
       WHERE sim_id = ? AND turn >= ? AND turn <= ?
       ORDER BY turn ASC, character_id ASC`,
      [String(simId), Number(turnStart), Number(turnEnd)]
    ).map(row => ({
      simId: row.sim_id,
      characterId: Number(row.character_id),
      turn: Number(row.turn),
      beliefs: parseJsonSafe(row.beliefs_json, []),
      desires: parseJsonSafe(row.desires_json, []),
      intentions: parseJsonSafe(row.intentions_json, []),
      emotionalState: String(row.emotional_state || '').trim(),
      innerMonologue: String(row.inner_monologue || '').trim(),
      publicAction: String(row.public_action || '').trim(),
    }));
  } catch (_) {
    return [];
  }
}

function loadCompressedTurnIdsForRender(render) {
  if (!render || !render.storyline_id) return new Set();
  try {
    const row = db.get(
      'SELECT compressed_turns_json FROM simulation_storylines WHERE id = ? AND sim_id = ?',
      [render.storyline_id, render.sim_id]
    );
    if (!row) return new Set();
    const groups = parseJsonSafe(row.compressed_turns_json, []);
    const ids = new Set();
    for (const g of groups) {
      for (const tid of (Array.isArray(g?.turnIds) ? g.turnIds : [])) {
        const n = Number(tid);
        if (Number.isInteger(n) && n > 0) ids.add(n);
      }
    }
    return ids;
  } catch (_) {
    return new Set();
  }
}

function normalizeForOverlap(str) {
  return String(str || '')
    .toLocaleLowerCase('zh-CN')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function computeBigramOverlap(needle, haystack) {
  const n = normalizeForOverlap(needle);
  const h = normalizeForOverlap(haystack);
  if (!n || !h) return 0;
  if (h.includes(n)) return 1.0;
  if (n.length < 2) return h.includes(n) ? 1.0 : 0;
  let hits = 0;
  const total = n.length - 1;
  for (let i = 0; i < total; i++) {
    if (h.includes(n.slice(i, i + 2))) hits++;
  }
  return hits / total;
}

function buildEvidenceRecords(sim, selectedTurns, stateRows, povCharacterId) {
  const records = [];
  const simId = String(sim.id);
  for (const t of selectedTurns) {
    const turnNum = Number(t.turn);
    if (typeof t.publicObservation === 'string' && t.publicObservation.trim()) {
      records.push({
        simId,
        turn: turnNum,
        actor: 'environment',
        eventRef: `turn:${turnNum}:observation`,
        text: t.publicObservation.trim(),
      });
    }
    for (const obs of (Array.isArray(t.observations) ? t.observations : [])) {
      if (!obs || typeof obs.text !== 'string' || !obs.text.trim()) continue;
      const obsCharId = parsePositiveInt(obs.characterId ?? obs.character_id);
      if (obs.visibility === 'public' || (povCharacterId && obsCharId === povCharacterId)) {
        records.push({
          simId,
          turn: turnNum,
          actor: obs.visibility === 'public' ? 'environment' : `char:${obsCharId}`,
          eventRef: `turn:${turnNum}:obs`,
          text: obs.text.trim(),
        });
      }
    }
    (Array.isArray(t.actions) ? t.actions : []).forEach((a, idx) => {
      if (!a || typeof a !== 'object') return;
      const act = String(a.action || a.publicAction || a.public_action || '').trim();
      if (!act) return;
      records.push({
        simId,
        turn: turnNum,
        actor: String(a.characterName || a.character_name || `char:${a.characterId || idx + 1}`),
        eventRef: `turn:${turnNum}:action:${idx + 1}`,
        text: act,
      });
    });
    if (typeof t.resolution === 'string' && t.resolution.trim()) {
      records.push({
        simId,
        turn: turnNum,
        actor: 'game_master',
        eventRef: `turn:${turnNum}:resolution`,
        text: t.resolution.trim(),
      });
    }
  }

  for (const st of stateRows) {
    const chunks = [];
    if (st.publicAction) chunks.push(st.publicAction);
    if (povCharacterId && st.characterId === povCharacterId && st.innerMonologue) {
      chunks.push(st.innerMonologue);
    }
    if (st.emotionalState) chunks.push(st.emotionalState);
    if (st.desires.length) chunks.push(st.desires.join('；'));
    if (st.intentions.length) chunks.push(st.intentions.join('；'));
    if (chunks.length) {
      records.push({
        simId,
        turn: st.turn,
        actor: `char:${st.characterId}`,
        eventRef: `turn:${st.turn}:bdi:${st.characterId}`,
        text: chunks.join('；'),
      });
    }
  }

  // Include scratchpad proposals & mutations in scope
  const proposals = Array.isArray(sim.scratchpad?.proposals) ? sim.scratchpad.proposals : [];
  proposals.forEach((p, idx) => {
    const txt = String(p?.summary || p?.title || p?.description || '').trim();
    if (!txt) return;
    records.push({
      simId,
      turn: parsePositiveInt(p?.turn) || Number(selectedTurns[0]?.turn || 1),
      actor: String(p?.actor || 'scratchpad'),
      eventRef: `scratchpad:proposal:${p?.id || idx + 1}`,
      text: txt,
    });
  });

  return records;
}

function extractKeyEventsFromTurns(sim, selectedTurns, compressedTurnIds) {
  const keyEvents = [];
  const simId = String(sim.id);

  for (const t of selectedTurns) {
    const turnNum = Number(t.turn);
    if (compressedTurnIds.has(turnNum)) continue;

    const actions = Array.isArray(t.actions) ? t.actions : [];
    actions.forEach((a, idx) => {
      if (!a || typeof a !== 'object') return;
      const act = String(a.action || a.publicAction || a.public_action || '').trim();
      if (!act) return;
      const isKey = KEY_EVENT_SIGNAL_RE.test(act) || !ROUTINE_ONLY_RE.test(act);
      if (isKey) {
        keyEvents.push({
          id: `ke_t${turnNum}_a${idx + 1}`,
          summary: `${a.characterName ? `${a.characterName}：` : ''}${act}`,
          matchText: act,
          sourceTurnLink: {
            simId,
            turn: turnNum,
            actor: String(a.characterName || a.character_name || `char:${a.characterId || idx + 1}`),
            eventRef: `turn:${turnNum}:action:${idx + 1}`,
          },
        });
      }
    });

    if (typeof t.resolution === 'string' && t.resolution.trim()) {
      const resText = t.resolution.trim();
      const isKey = KEY_EVENT_SIGNAL_RE.test(resText) || !ROUTINE_ONLY_RE.test(resText);
      if (isKey) {
        keyEvents.push({
          id: `ke_t${turnNum}_res`,
          summary: resText,
          matchText: resText,
          sourceTurnLink: {
            simId,
            turn: turnNum,
            actor: 'game_master',
            eventRef: `turn:${turnNum}:resolution`,
          },
        });
      }
    }
  }

  return keyEvents;
}

function runHeuristicVerification(proseContent, sim, selectedTurns, stateRows, render, compressedTurnIds) {
  const evidenceRecords = buildEvidenceRecords(sim, selectedTurns, stateRows, render.pov_character_id ? Number(render.pov_character_id) : null);
  const fullEvidenceText = evidenceRecords.map(r => r.text).join('\n');

  const rawClaims = splitProseIntoAtomicClaims(proseContent);
  const claims = [];
  const exemptions = [];
  const disputes = [];

  rawClaims.forEach((rc, idx) => {
    const claimId = `clm_${idx + 1}`;
    const span = anchorQuoteInProse(proseContent, rc.text, rc.paragraphIndex);
    const { modality, reason } = classifyClaimModality(rc.text);

    if (EXEMPT_MODALITIES.has(modality)) {
      exemptions.push({
        id: `exm_${exemptions.length + 1}`,
        claimId,
        claimText: rc.text,
        modality,
        reason,
        span,
      });
      claims.push({
        id: claimId,
        text: rc.text,
        modality,
        status: 'exempt',
        reason,
        span,
        sourceTurnLink: null,
      });
      return;
    }

    // Check explicit state conflict pairs first
    let conflictMatch = null;
    for (const pair of STATE_CONFLICT_PAIRS) {
      if (pair.proseRe.test(rc.text)) {
        const matchedRecord = evidenceRecords.find(r => pair.transcriptRe.test(r.text));
        if (matchedRecord) {
          conflictMatch = {
            reason: pair.reason,
            sourceTurnLink: {
              simId: matchedRecord.simId,
              turn: matchedRecord.turn,
              actor: matchedRecord.actor,
              eventRef: matchedRecord.eventRef,
            },
          };
          break;
        }
      }
    }

    if (conflictMatch) {
      const disputeId = `dsp_conflict_${disputes.length + 1}`;
      disputes.push({
        id: disputeId,
        type: 'state_conflict',
        severity: 'blocking',
        reason: conflictMatch.reason,
        claimText: rc.text,
        span,
        sourceTurnLink: conflictMatch.sourceTurnLink,
      });
      claims.push({
        id: claimId,
        text: rc.text,
        modality: 'objective_fact',
        status: 'state_conflict',
        reason: conflictMatch.reason,
        span,
        sourceTurnLink: conflictMatch.sourceTurnLink,
      });
      return;
    }

    // Find best supporting evidence record
    let bestRecord = null;
    let bestScore = 0;
    for (const rec of evidenceRecords) {
      const score = computeBigramOverlap(rc.text, rec.text);
      if (score > bestScore) {
        bestScore = score;
        bestRecord = rec;
      }
    }
    const overallScore = Math.max(bestScore, computeBigramOverlap(rc.text, fullEvidenceText));

    if (overallScore >= 0.22) {
      const link = bestRecord
        ? {
          simId: bestRecord.simId,
          turn: bestRecord.turn,
          actor: bestRecord.actor,
          eventRef: bestRecord.eventRef,
        }
        : null;
      claims.push({
        id: claimId,
        text: rc.text,
        modality: 'objective_fact',
        status: 'supported',
        reason: '已在推演记录中找到对应依据',
        span,
        sourceTurnLink: link,
      });
    } else {
      const disputeId = `dsp_unsupported_${disputes.length + 1}`;
      const fallbackTurn = selectedTurns[0] ? Number(selectedTurns[0].turn) : 1;
      const link = bestRecord
        ? {
          simId: bestRecord.simId,
          turn: bestRecord.turn,
          actor: bestRecord.actor,
          eventRef: bestRecord.eventRef,
        }
        : {
          simId: String(sim.id),
          turn: fallbackTurn,
          actor: 'simulation',
          eventRef: `turn:${fallbackTurn}`,
        };
      const reasonMsg = `正文陈述「${rc.text.slice(0, 48)}」在推演回合、BDI 状态与草稿板中缺乏依据，疑似未支持的新增事实`;
      disputes.push({
        id: disputeId,
        type: 'unsupported_addition',
        severity: 'blocking',
        reason: reasonMsg,
        claimText: rc.text,
        span,
        sourceTurnLink: link,
      });
      claims.push({
        id: claimId,
        text: rc.text,
        modality: 'objective_fact',
        status: 'unsupported_addition',
        reason: reasonMsg,
        span,
        sourceTurnLink: link,
      });
    }
  });

  // Reverse pass: Key Event Coverage
  const keyEvents = extractKeyEventsFromTurns(sim, selectedTurns, compressedTurnIds);
  const omissions = [];
  let coveredKeyEvents = 0;

  for (const ke of keyEvents) {
    const score = computeBigramOverlap(ke.matchText, proseContent);
    // Also check if key action keywords (like 信/密信/送达/断桥/受伤) appear in prose
    const keyTokens = ke.matchText.match(/(?:密信|急信|信件|送达|递交|手臂|轻伤|擦伤|划伤|断桥|救援|延误|误会|药材|钥匙|茶杯|暗格)/g) || [];
    const tokenHits = keyTokens.filter(tok => proseContent.includes(tok));
    const covered = score >= 0.25 || (keyTokens.length > 0 && tokenHits.length / keyTokens.length >= 0.5);

    if (covered) {
      coveredKeyEvents += 1;
    } else {
      const omissionId = `oms_${omissions.length + 1}`;
      const reasonMsg = `推演关键事件未在正文中体现：${ke.summary}`;
      const omission = {
        id: omissionId,
        summary: ke.summary,
        reason: reasonMsg,
        severity: 'blocking',
        sourceTurnLink: ke.sourceTurnLink,
      };
      omissions.push(omission);
      disputes.push({
        id: `dsp_${omissionId}`,
        type: 'omission',
        severity: 'blocking',
        reason: reasonMsg,
        summary: ke.summary,
        span: null,
        sourceTurnLink: ke.sourceTurnLink,
      });
    }
  }

  const objectiveClaims = claims.filter(c => c.modality === 'objective_fact');
  const supportedObjectiveClaims = objectiveClaims.filter(c => c.status === 'supported').length;
  const objectiveClaimCount = objectiveClaims.length;
  const supportedObjectiveClaimCount = supportedObjectiveClaims;
  const keyEventCount = keyEvents.length;
  const coveredKeyEventCount = coveredKeyEvents;
  const claimSupportRate = objectiveClaimCount > 0
    ? Number((supportedObjectiveClaimCount / objectiveClaimCount).toFixed(4))
    : 1.0;
  const keyEventCoverageRate = keyEventCount > 0
    ? Number((coveredKeyEventCount / keyEventCount).toFixed(4))
    : 1.0;

  return {
    claimSupportRate,
    keyEventCoverageRate,
    objectiveClaimCount,
    supportedObjectiveClaimCount,
    keyEventCount,
    coveredKeyEventCount,
    claims,
    omissions,
    disputes,
    exemptions,
    modelName: 'heuristic-fact-verifier',
  };
}

function normalizeRunnerVerificationOutput(rawOutput, proseContent, sim, selectedTurns) {
  let obj = rawOutput;
  let modelName = null;
  if (typeof rawOutput === 'string') {
    obj = extractJsonObject(rawOutput);
  } else if (rawOutput && typeof rawOutput === 'object') {
    modelName = rawOutput.modelName || rawOutput.model_name || null;
    if (typeof rawOutput.text === 'string' && !Array.isArray(rawOutput.claims)) {
      obj = extractJsonObject(rawOutput.text);
    }
  }
  if (!obj || typeof obj !== 'object') return null;

  const simId = String(sim.id);
  const defaultTurn = selectedTurns[0] ? Number(selectedTurns[0].turn) : 1;

  const normalizeSourceLink = (rawLink) => {
    if (!rawLink || typeof rawLink !== 'object') return null;
    return {
      simId: String(rawLink.simId || rawLink.sim_id || simId),
      turn: parsePositiveInt(rawLink.turn) || defaultTurn,
      actor: String(rawLink.actor || 'simulation'),
      eventRef: String(rawLink.eventRef || rawLink.event_ref || `turn:${parsePositiveInt(rawLink.turn) || defaultTurn}`),
    };
  };

  const claims = [];
  const exemptions = [];
  const disputes = [];

  const rawClaims = Array.isArray(obj.claims) ? obj.claims : [];
  rawClaims.forEach((c, idx) => {
    if (!c || typeof c !== 'object') return;
    const claimText = String(c.text || c.claimText || c.claim || '').trim();
    if (!claimText) return;
    const rawModality = String(c.modality || 'objective_fact').trim();
    const modality = VALID_MODALITIES.has(rawModality) ? rawModality : 'objective_fact';
    const quote = String(c.quote || c.span?.quote || claimText).trim();
    const span = anchorQuoteInProse(proseContent, quote, c.paragraphIndex ?? c.span?.paragraphIndex ?? null);
    const claimId = String(c.id || `clm_${idx + 1}`);
    const sourceTurnLink = normalizeSourceLink(c.sourceTurnLink || c.source_turn_link);

    if (EXEMPT_MODALITIES.has(modality)) {
      const reason = String(c.reason || '非客观事实修辞/主观视角表达，已豁免').trim();
      exemptions.push({
        id: String(c.exemptionId || `exm_${exemptions.length + 1}`),
        claimId,
        claimText,
        modality,
        reason,
        span,
      });
      claims.push({
        id: claimId,
        text: claimText,
        modality,
        status: 'exempt',
        reason,
        span,
        sourceTurnLink: null,
      });
      return;
    }

    const status = String(c.status || 'supported').trim();
    const reason = String(c.reason || '').trim();
    claims.push({
      id: claimId,
      text: claimText,
      modality: 'objective_fact',
      status,
      reason,
      span,
      sourceTurnLink,
    });

    if (status !== 'supported') {
      const disputeType = status === 'state_conflict' ? 'state_conflict' : 'unsupported_addition';
      disputes.push({
        id: String(c.disputeId || `dsp_${disputeType}_${disputes.length + 1}`),
        type: disputeType,
        severity: c.severity === 'warning' ? 'warning' : 'blocking',
        reason: reason || `正文陈述存在${disputeType === 'state_conflict' ? '状态冲突' : '未支持的新增事实'}`,
        claimText,
        span,
        sourceTurnLink: sourceTurnLink || { simId, turn: defaultTurn, actor: 'simulation', eventRef: `turn:${defaultTurn}` },
      });
    }
  });

  // Merge any explicit exemptions supplied separately by runner
  if (Array.isArray(obj.exemptions)) {
    for (const ex of obj.exemptions) {
      if (!ex || typeof ex !== 'object') continue;
      const claimText = String(ex.claimText || ex.text || ex.quote || '').trim();
      if (!claimText) continue;
      if (exemptions.some(e => e.claimText === claimText)) continue;
      const modality = VALID_MODALITIES.has(ex.modality) ? ex.modality : 'metaphor';
      exemptions.push({
        id: String(ex.id || `exm_${exemptions.length + 1}`),
        claimId: ex.claimId || null,
        claimText,
        modality,
        reason: String(ex.reason || '豁免表达').trim(),
        span: anchorQuoteInProse(proseContent, ex.quote || ex.span?.quote || claimText, ex.paragraphIndex ?? ex.span?.paragraphIndex ?? null),
      });
    }
  }

  // Merge any explicit disputes supplied separately by runner
  if (Array.isArray(obj.disputes)) {
    for (const d of obj.disputes) {
      if (!d || typeof d !== 'object') continue;
      const id = String(d.id || `dsp_${disputes.length + 1}`);
      if (disputes.some(x => x.id === id)) continue;
      const quote = String(d.quote || d.span?.quote || d.claimText || '').trim();
      disputes.push({
        id,
        type: String(d.type || 'state_conflict'),
        severity: d.severity === 'warning' ? 'warning' : 'blocking',
        reason: String(d.reason || '事实争议').trim(),
        claimText: String(d.claimText || quote || '').trim(),
        summary: d.summary ? String(d.summary).trim() : undefined,
        span: quote ? anchorQuoteInProse(proseContent, quote, d.paragraphIndex ?? d.span?.paragraphIndex ?? null) : null,
        sourceTurnLink: normalizeSourceLink(d.sourceTurnLink || d.source_turn_link) || {
          simId,
          turn: defaultTurn,
          actor: 'simulation',
          eventRef: `turn:${defaultTurn}`,
        },
      });
    }
  }

  // Reverse pass: omissions & keyEvents
  const rawOmissions = Array.isArray(obj.omissions) ? obj.omissions : [];
  const omissions = rawOmissions.map((o, idx) => {
    const id = String(o?.id || `oms_${idx + 1}`);
    const summary = String(o?.summary || o?.event || '').trim();
    const reason = String(o?.reason || `遗漏关键推演事件：${summary}`).trim();
    const severity = o?.severity === 'warning' ? 'warning' : 'blocking';
    const sourceTurnLink = normalizeSourceLink(o?.sourceTurnLink || o?.source_turn_link) || {
      simId,
      turn: defaultTurn,
      actor: 'simulation',
      eventRef: `turn:${defaultTurn}`,
    };
    const disputeId = `dsp_${id}`;
    if (!disputes.some(d => d.id === disputeId || (d.type === 'omission' && d.summary === summary))) {
      disputes.push({
        id: disputeId,
        type: 'omission',
        severity,
        reason,
        summary,
        span: null,
        sourceTurnLink,
      });
    }
    return { id, summary, reason, severity, sourceTurnLink };
  });

  // Always compute separate metrics deterministically from claims & key events
  const objectiveClaims = claims.filter(c => c.modality === 'objective_fact');
  const supportedCount = objectiveClaims.filter(c => c.status === 'supported').length;
  const objectiveClaimCount = objectiveClaims.length;
  const supportedObjectiveClaimCount = supportedCount;
  const claimSupportRate = objectiveClaimCount > 0
    ? Number((supportedObjectiveClaimCount / objectiveClaimCount).toFixed(4))
    : 1.0;

  let keyEventCoverageRate;
  let keyEventCount = 0;
  let coveredKeyEventCount = 0;
  if (typeof obj.totalKeyEvents === 'number' && Number.isFinite(obj.totalKeyEvents) && obj.totalKeyEvents >= 0) {
    keyEventCount = Math.floor(obj.totalKeyEvents);
    coveredKeyEventCount = typeof obj.coveredKeyEvents === 'number' && Number.isFinite(obj.coveredKeyEvents)
      ? Math.max(0, Math.min(keyEventCount, Math.floor(obj.coveredKeyEvents)))
      : Math.max(0, keyEventCount - omissions.length);
    keyEventCoverageRate = keyEventCount > 0 ? Number((coveredKeyEventCount / keyEventCount).toFixed(4)) : 1.0;
  } else if (Array.isArray(obj.keyEvents)) {
    keyEventCount = obj.keyEvents.length;
    coveredKeyEventCount = obj.keyEvents.filter(e => e && e.covered === true).length;
    keyEventCoverageRate = keyEventCount > 0 ? Number((coveredKeyEventCount / keyEventCount).toFixed(4)) : 1.0;
  } else if (typeof obj.keyEventCoverageRate === 'number' && Number.isFinite(obj.keyEventCoverageRate)) {
    keyEventCoverageRate = Number(Math.max(0, Math.min(1, obj.keyEventCoverageRate)).toFixed(4));
    if (omissions.length > 0) {
      keyEventCount = keyEventCoverageRate < 1
        ? Math.max(omissions.length, Math.round(omissions.length / (1 - keyEventCoverageRate)))
        : omissions.length;
      coveredKeyEventCount = Math.max(0, keyEventCount - omissions.length);
    } else {
      keyEventCount = 0;
      coveredKeyEventCount = 0;
    }
  } else {
    keyEventCount = omissions.length;
    coveredKeyEventCount = 0;
    keyEventCoverageRate = omissions.length > 0 ? 0.0 : 1.0;
  }

  return {
    claimSupportRate,
    keyEventCoverageRate,
    objectiveClaimCount,
    supportedObjectiveClaimCount,
    keyEventCount,
    coveredKeyEventCount,
    claims,
    omissions,
    disputes,
    exemptions,
    modelName: modelName || obj.modelName || 'custom-verify-runner',
  };
}

function formatVerificationRow(row, extraCounts = null) {
  if (!row) return null;
  const claims = parseJsonSafe(row.claims_json, []);
  const omissions = parseJsonSafe(row.omissions_json, []);
  const disputes = parseJsonSafe(row.disputes_json, []);
  const exemptions = parseJsonSafe(row.exemptions_json, []);
  const objectiveClaims = claims.filter(c => c && c.modality === 'objective_fact');
  const derivedObjectiveCount = objectiveClaims.length;
  const derivedSupportedCount = objectiveClaims.filter(c => c.status === 'supported').length;
  const keyEventCoverageRate = Number(row.key_event_coverage_rate);

  const objectiveClaimCount = Number.isInteger(extraCounts?.objectiveClaimCount) && extraCounts.objectiveClaimCount >= 0
    ? extraCounts.objectiveClaimCount
    : derivedObjectiveCount;
  const supportedObjectiveClaimCount = Number.isInteger(extraCounts?.supportedObjectiveClaimCount) && extraCounts.supportedObjectiveClaimCount >= 0
    ? extraCounts.supportedObjectiveClaimCount
    : derivedSupportedCount;

  let keyEventCount;
  let coveredKeyEventCount;
  if (Number.isInteger(extraCounts?.keyEventCount) && extraCounts.keyEventCount >= 0) {
    keyEventCount = extraCounts.keyEventCount;
    coveredKeyEventCount = Number.isInteger(extraCounts?.coveredKeyEventCount) && extraCounts.coveredKeyEventCount >= 0
      ? Math.min(keyEventCount, extraCounts.coveredKeyEventCount)
      : Math.max(0, keyEventCount - omissions.length);
  } else if (omissions.length > 0) {
    keyEventCount = Number.isFinite(keyEventCoverageRate) && keyEventCoverageRate >= 0 && keyEventCoverageRate < 1
      ? Math.max(omissions.length, Math.round(omissions.length / (1 - keyEventCoverageRate)))
      : omissions.length;
    coveredKeyEventCount = Math.max(0, keyEventCount - omissions.length);
  } else {
    keyEventCount = 0;
    coveredKeyEventCount = 0;
  }

  return {
    id: row.id,
    renderId: row.render_id,
    simId: row.sim_id,
    bookId: Number(row.book_id),
    contentHash: row.content_hash,
    claimSupportRate: Number(row.claim_support_rate),
    keyEventCoverageRate,
    objectiveClaimCount,
    supportedObjectiveClaimCount,
    keyEventCount,
    coveredKeyEventCount,
    claims,
    omissions,
    disputes,
    exemptions,
    modelName: row.model_name ?? null,
    createdAt: row.created_at,
  };
}

function loadRenderRow(bookId, simId, renderId) {
  const bid = parsePositiveInt(bookId);
  if (!bid) throw new DomainError('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  const row = db.get(
    'SELECT * FROM simulation_renders WHERE id = ? AND sim_id = ? AND book_id = ?',
    [String(renderId || ''), String(simId || ''), bid]
  );
  if (!row) {
    throw new DomainError('RENDER_NOT_FOUND', '指定的正文渲染记录不存在', 404, {
      bookId: bid,
      simId: String(simId || ''),
      renderId: String(renderId || ''),
    });
  }
  return row;
}

function compactText(value, maxTokens) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return '';
  if (contextBudget.estimateTokens(s) <= maxTokens) return s;
  return llm.fitTextToTokenBudget(s, maxTokens, { mode: 'head', suffix: '…' });
}

function projectVerificationPayload({
  proseContent,
  selectedTurns = [],
  stateRows = [],
  scratchpadProposals = [],
  povCharacterId = null,
  turnStart = 1,
  turnEnd = 1,
  tokenBudget = 8000,
} = {}) {
  const limit = Math.max(600, Math.floor(Number(tokenBudget) || 8000));
  const proseBudget = Math.max(240, Math.floor(limit * 0.44));
  const turnsBudget = Math.max(180, Math.floor(limit * 0.34));
  const statesBudget = Math.max(80, Math.floor(limit * 0.14));
  const proposalsBudget = Math.max(60, Math.floor(limit * 0.08));

  let inputTruncated = false;
  const rawProse = String(proseContent || '').trim();
  let projectedProse = rawProse;
  if (contextBudget.estimateTokens(rawProse) > proseBudget) {
    projectedProse = llm.fitTextToTokenBudget(rawProse, proseBudget, {
      mode: 'head',
      suffix: '\n……（正文后段已按校验上下文预算裁剪）',
    });
    inputTruncated = true;
  }

  const turns = [];
  let turnsUsed = 0;
  for (const t of (Array.isArray(selectedTurns) ? selectedTurns : [])) {
    if (!t || typeof t !== 'object') continue;
    const obs = compactText(t.publicObservation || t.public_observation || '', 80);
    const actions = (Array.isArray(t.actions) ? t.actions : [])
      .map(a => {
        if (!a || typeof a !== 'object') return null;
        const action = compactText(a.action || a.publicAction || a.public_action || '', 90);
        if (!action) return null;
        return {
          actor: String(a.characterName || a.character_name || `char:${a.characterId || '?'}`),
          action,
        };
      })
      .filter(Boolean);
    const resolution = compactText(t.resolution || '', 110);
    const entry = {
      turn: Number(t.turn),
      ...(obs ? { obs } : {}),
      ...(actions.length ? { actions } : {}),
      ...(resolution ? { resolution } : {}),
    };
    const cost = contextBudget.estimateTokens(JSON.stringify(entry));
    if (turnsUsed + cost > turnsBudget && turns.length > 0) {
      inputTruncated = true;
      break;
    }
    turns.push(entry);
    turnsUsed += cost;
  }

  const stateDeltas = [];
  let statesUsed = 0;
  for (const st of (Array.isArray(stateRows) ? stateRows : [])) {
    if (!st || typeof st !== 'object') continue;
    const item = {
      turn: Number(st.turn),
      characterId: Number(st.characterId ?? st.character_id),
    };
    const emo = compactText(st.emotionalState ?? st.emotional_state ?? '', 24);
    const pub = compactText(st.publicAction ?? st.public_action ?? '', 60);
    const desires = Array.isArray(st.desires) ? st.desires.slice(0, 3).map(d => compactText(d, 24)).filter(Boolean) : [];
    const intentions = Array.isArray(st.intentions) ? st.intentions.slice(0, 3).map(i => compactText(i, 24)).filter(Boolean) : [];
    if (emo) item.emotionalState = emo;
    if (pub) item.publicAction = pub;
    if (desires.length) item.desires = desires;
    if (intentions.length) item.intentions = intentions;
    if (povCharacterId && item.characterId === Number(povCharacterId)) {
      const mono = compactText(st.innerMonologue ?? st.inner_monologue ?? '', 60);
      if (mono) item.innerMonologue = mono;
    }
    if (Object.keys(item).length <= 2) continue;
    const cost = contextBudget.estimateTokens(JSON.stringify(item));
    if (statesUsed + cost > statesBudget && stateDeltas.length > 0) {
      inputTruncated = true;
      break;
    }
    stateDeltas.push(item);
    statesUsed += cost;
  }

  const proposals = [];
  let proposalsUsed = 0;
  for (const p of (Array.isArray(scratchpadProposals) ? scratchpadProposals : [])) {
    if (!p || typeof p !== 'object') continue;
    const summary = compactText(p.summary || p.title || p.description || '', 50);
    if (!summary) continue;
    const item = {
      id: p.id ?? undefined,
      turn: parsePositiveInt(p.turn) || Number(turnStart),
      summary,
    };
    const cost = contextBudget.estimateTokens(JSON.stringify(item));
    if (proposalsUsed + cost > proposalsBudget && proposals.length > 0) {
      inputTruncated = true;
      break;
    }
    proposals.push(item);
    proposalsUsed += cost;
  }

  const payload = {
    turnRange: [Number(turnStart), Number(turnEnd)],
    povCharacterId: povCharacterId != null ? Number(povCharacterId) : null,
    proseContent: projectedProse,
    turns,
    stateDeltas,
    scratchpadProposals: proposals,
  };

  let serialized = JSON.stringify(payload);
  while (contextBudget.estimateTokens(serialized) > limit) {
    inputTruncated = true;
    if (payload.scratchpadProposals.length > 0) {
      payload.scratchpadProposals.pop();
    } else if (payload.stateDeltas.length > 0) {
      payload.stateDeltas.pop();
    } else if (payload.turns.length > 1) {
      payload.turns.pop();
    } else {
      const overhead = contextBudget.estimateTokens(JSON.stringify({ ...payload, proseContent: '' }));
      const nextProseBudget = Math.max(80, limit - overhead - 32);
      if (contextBudget.estimateTokens(payload.proseContent) <= nextProseBudget) break;
      payload.proseContent = llm.fitTextToTokenBudget(payload.proseContent, nextProseBudget, {
        mode: 'head',
        suffix: '…',
      });
      serialized = JSON.stringify(payload);
      break;
    }
    serialized = JSON.stringify(payload);
  }

  return {
    payload,
    serialized,
    estimatedTokens: contextBudget.estimateTokens(serialized),
    inputTruncated,
  };
}

async function verifySimulationRenderProse(bookId, simId, renderId, options = {}) {
  const bid = parsePositiveInt(bookId);
  if (!bid) throw new DomainError('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  const simKey = String(simId || '').trim();
  if (!simKey) throw new DomainError('VALIDATION_ERROR', 'simId 不能为空', 400, { field: 'simId' });

  // Hold ONLY sim:session:<simId>; NEVER acquire book:write:<bookId>.
  const scopes = [runSvc.simSessionScope(simKey)];
  const ownerId = `sim-verify:${simKey}:${crypto.randomBytes(3).toString('hex')}`;
  const acquired = runSvc.acquireScopes(scopes, ownerId);
  if (!acquired.ok) {
    throw new DomainError('SIMULATION_BUSY', '推演会话正被占用，请稍后再试', 409, { busy: acquired.busy });
  }

  try {
    const render = loadRenderRow(bid, simKey, renderId);
    const sim = orchestrator.getSimulation(simKey);
    if (Number(sim.bookId) !== bid) {
      throw new DomainError('SIMULATION_NOT_FOUND', '推演会话不属于当前书籍', 404, { bookId: bid, simId: simKey });
    }

    const proseContent = typeof options.content === 'string' && options.content.trim()
      ? options.content
      : (typeof options.proseContent === 'string' && options.proseContent.trim()
        ? options.proseContent
        : String(render.rendered_prose || ''));
    if (!proseContent.trim()) {
      throw new DomainError('VALIDATION_ERROR', '待校验正文内容不能为空', 400, { field: 'content' });
    }

    const contentHash = computeProseContentHash(proseContent);
    const turnStart = Number(render.turn_start) || 1;
    const turnEnd = Number(render.turn_end) || turnStart;
    const transcript = Array.isArray(sim.transcript) ? sim.transcript : [];
    const selectedTurns = transcript.filter(t => Number(t.turn) >= turnStart && Number(t.turn) <= turnEnd);
    const stateRows = loadCharacterStatesForRange(simKey, turnStart, turnEnd);
    const compressedTurnIds = loadCompressedTurnIdsForRender(render);

    const modelOverride = options.modelOverride ?? options.model_override;
    let verified = null;
    const diagnostics = {
      mode: 'heuristic',
      truncated: false,
      heuristicFallback: false,
      fallbackReason: null,
      inputTruncated: false,
      finishReason: null,
    };

    if (typeof options.verifyRunner === 'function') {
      diagnostics.mode = 'runner';
      const runnerOut = await options.verifyRunner({
        bookId: bid,
        simId: simKey,
        renderId: render.id,
        proseContent,
        contentHash,
        turnStart,
        turnEnd,
        branchId: sim.branchId ?? null,
        storyTimeOrder: sim.storyTimeOrder ?? null,
        povCharacterId: render.pov_character_id != null ? Number(render.pov_character_id) : null,
        selectedTurns,
        characterStates: stateRows,
        scratchpad: sim.scratchpad || {},
        modelOverride,
      });
      verified = normalizeRunnerVerificationOutput(runnerOut, proseContent, sim, selectedTurns);
      if (!verified) {
        diagnostics.heuristicFallback = true;
        diagnostics.fallbackReason = 'runner_invalid_output';
      }
    } else if (options.useLlm === true) {
      diagnostics.mode = 'llm';
      try {
        const systemPrompt = [
          '你是小说导出前双向事实校验器（FActScore 正向原子核查 + 关键事件逆向覆盖率核查）。',
          '1. 将正文拆分为原子陈述，并标注模态：objective_fact / metaphor / rumor / false_belief / character_monologue。',
          '2. 豁免比喻、传闻、错误信念与角色独白，不得误报为客观事实冲突。',
          '3. 仅核查 objective_fact 与推演回合/BDI状态/草稿板是否一致；标记 state_conflict 与 unsupported_addition。',
          '4. 逆向核查推演关键事件是否被正文覆盖，遗漏项填入 omissions。',
          '严格输出 JSON：{"claims":[...],"omissions":[...],"totalKeyEvents":0,"coveredKeyEvents":0}',
        ].join('\n');
        const activeModelHint = typeof modelOverride === 'string' && modelOverride.trim()
          ? modelOverride.trim()
          : (modelOverride && typeof modelOverride === 'object' && modelOverride.model
            ? String(modelOverride.model)
            : llm.llmConfig().model);
        const inputTokenBudget = options.inputTokenBudget || budgetedAiRunner.resolveInputTokenBudget(
          activeModelHint,
          4096,
          { systemTokens: contextBudget.estimateTokens(systemPrompt), minTokens: 600 }
        );
        const projected = projectVerificationPayload({
          proseContent,
          selectedTurns,
          stateRows,
          scratchpadProposals: sim.scratchpad?.proposals || [],
          povCharacterId: render.pov_character_id != null ? Number(render.pov_character_id) : null,
          turnStart,
          turnEnd,
          tokenBudget: inputTokenBudget,
        });
        diagnostics.inputTruncated = projected.inputTruncated;

        const runResult = await budgetedAiRunner.runBudgetedGenerateText({
          role: 'verification',
          modelRole: 'fact_verifier',
          modelOverride,
          operation: 'chat',
          system: systemPrompt,
          prompt: projected.serialized,
          abortSignal: options.abortSignal || options.signal,
          bookId: bid,
          simulationId: simKey,
          scope: 'prose_fact_verify',
          generateTextImpl: options.generateTextImpl,
          getModelImpl: options.getModelImpl,
        });
        diagnostics.finishReason = runResult.finishReason || null;
        diagnostics.truncated = Boolean(runResult.truncated);

        verified = normalizeRunnerVerificationOutput(
          { text: runResult.text, modelName: runResult.modelName },
          proseContent,
          sim,
          selectedTurns
        );
        if (!verified) {
          diagnostics.heuristicFallback = true;
          diagnostics.fallbackReason = runResult.truncated ? 'llm_output_truncated' : 'llm_invalid_json';
        }
      } catch (err) {
        const { isBudgetOrPricingError } = require('../evalCostBudget');
        if (isBudgetOrPricingError(err)) throw err;
        diagnostics.heuristicFallback = true;
        diagnostics.fallbackReason = (err && (err.code || err.message))
          ? String(err.code || err.message).slice(0, 160)
          : 'llm_error';
      }
    }

    if (!verified) {
      verified = runHeuristicVerification(proseContent, sim, selectedTurns, stateRows, render, compressedTurnIds);
    }

    const verificationId = newVerificationId();
    const now = new Date().toISOString();

    // Zero-Auto-Canon: persist ONLY to simulation_renders (draft prose) and
    // simulation_render_verifications; never touch chapters or scenes.
    const normalizedProseToPersist = String(proseContent).replace(/\r\n/g, '\n');
    if (normalizedProseToPersist !== String(render.rendered_prose || '')) {
      db.run(
        'UPDATE simulation_renders SET rendered_prose = ? WHERE id = ? AND book_id = ?',
        [normalizedProseToPersist, render.id, bid]
      );
    }
    db.run(
      `INSERT INTO simulation_render_verifications (
         id, render_id, sim_id, book_id, content_hash,
         claim_support_rate, key_event_coverage_rate,
         claims_json, omissions_json, disputes_json, exemptions_json,
         model_name, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        verificationId,
        render.id,
        simKey,
        bid,
        contentHash,
        verified.claimSupportRate,
        verified.keyEventCoverageRate,
        JSON.stringify(verified.claims),
        JSON.stringify(verified.omissions),
        JSON.stringify(verified.disputes),
        JSON.stringify(verified.exemptions),
        verified.modelName || null,
        now,
      ]
    );

    const row = db.get('SELECT * FROM simulation_render_verifications WHERE id = ?', [verificationId]);
    const formatted = formatVerificationRow(row, {
      objectiveClaimCount: verified.objectiveClaimCount,
      supportedObjectiveClaimCount: verified.supportedObjectiveClaimCount,
      keyEventCount: verified.keyEventCount,
      coveredKeyEventCount: verified.coveredKeyEventCount,
    });
    formatted.truncated = diagnostics.truncated;
    formatted.heuristicFallback = diagnostics.heuristicFallback;
    formatted.fallbackReason = diagnostics.fallbackReason;
    formatted.diagnostics = diagnostics;
    return formatted;
  } finally {
    runSvc.releaseScopes(scopes, ownerId);
  }
}

function listRenderVerifications(bookId, simId, renderId) {
  const bid = parsePositiveInt(bookId);
  if (!bid) throw new DomainError('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  loadRenderRow(bid, simId, renderId);
  const rows = db.all(
    `SELECT * FROM simulation_render_verifications
     WHERE render_id = ? AND sim_id = ? AND book_id = ?
     ORDER BY created_at DESC, rowid DESC`,
    [String(renderId), String(simId), bid]
  );
  return rows.map(formatVerificationRow);
}

function getLatestRenderVerification(bookId, simId, renderId) {
  const bid = parsePositiveInt(bookId);
  if (!bid) throw new DomainError('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  const row = db.get(
    `SELECT * FROM simulation_render_verifications
     WHERE render_id = ? AND sim_id = ? AND book_id = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT 1`,
    [String(renderId), String(simId), bid]
  );
  return formatVerificationRow(row);
}

module.exports = {
  computeProseContentHash,
  verifySimulationRenderProse,
  listRenderVerifications,
  getLatestRenderVerification,
  projectVerificationPayload,
  VALID_MODALITIES,
  EXEMPT_MODALITIES,
};
