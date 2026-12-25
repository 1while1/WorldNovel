// Post-simulation retrospective storyline planner & arc editor (Issue #75).
// Reads persisted simulation transcripts, BDI states, and optional canonical context
// (causalGraph, threads) to generate >=2 candidate storylines with causal-closure
// routine compression, evidence-gap detection, and narrative-vs-chronological ordering.
// Strictly preserves Zero-Auto-Canon and acquires ONLY sim:session:<simId>.
const crypto = require('crypto');
const db = require('../db');
const llm = require('../llm');
const contextBudget = require('../contextBudget');
const runSvc = require('../runtime/run-service');
const { DomainError } = require('../domain/errors');
const causalGraph = require('../domain/causalGraph');
const threads = require('../domain/threads');
const orchestrator = require('./orchestrator');
const budgetedAiRunner = require('./budgetedAiRunner');

const ROUTINE_KEYWORDS = [
  '日常', '交易', '集市', '例行', '巡逻', '照常', '清点', '采购', '寒暄',
  '记账', '常规', '平淡', '买卖', '摆摊', '进货', '歇脚', '打扫', '整理',
  'routine', 'daily', 'trade', 'patrol', 'market', 'chore', 'ledger',
];

const TURNING_POINT_KEYWORDS = [
  '断桥', '桥断', '坍塌', '断裂', '冲毁', '延误', '迟到', '救援', '求救',
  '误会', '误解', '质问', '决裂', '冲突', '受伤', '重伤', '袭击', '伏击',
  '背叛', '失踪', '危急', '危机', '泄密', '真相', '发现', '揭露', '约定',
  '密信', '急信', '送达', '阻断', '暴雨', '洪水', '崩塌', '陷落', '争执',
  'broken', 'bridge', 'collapse', 'rescue', 'delay', 'misunderstand',
  'conflict', 'injury', 'crisis', 'betray', 'secret', 'letter', 'trap',
];

const PREREQUISITE_SIGNAL_KEYWORDS = [
  '木桥', '桥桩', '断桥', '渡口', '绳索', '裂缝', '松动', '暴雨', '涨水',
  '急信', '密信', '信件', '药材', '马车', '约定', '口信', '钥匙',
  '线索', '令牌', '地图', '暗记', '火把', '通行', '山路', '驿站',
  'bridge', 'rope', 'crack', 'flood', 'letter', 'medicine', 'promise', 'clue', 'key',
];

const FORESHADOW_KEYWORDS = [
  '隐约', '隐患', '松动', '裂痕', '裂缝', '暗中', '传闻', '阴云', '预兆',
  '尚未', '未解', '疑点', '暗格', '伏笔', '警惕', '不安', '异样', '藏着',
  'foreshadow', 'crack', 'rumor', 'omen', 'suspicion', 'unresolved',
];

const CONFLICT_KEYWORDS = [
  '误会', '误解', '冲突', '质问', '决裂', '对峙', '怀疑', '指责', '隐瞒',
  '延迟', '延误', '断桥', '阻断', '危机', '争执', '矛盾', '不信任', '背叛',
  'conflict', 'misunderstand', 'confront', 'accuse', 'distrust', 'delay', 'crisis',
];

const STOP_TOKENS = new Set([
  '回合', '角色', '公开', '行动', '对话', '观察', '裁决', '进行', '继续',
  '决定', '开始', '完成', '没有', '已经', '自己', '对方', '众人', '大家',
  '我们', '他们', '这里', '那里', '今天', '昨日', '此时', '随后', '然后',
]);

function newStorylineId() {
  return `stl_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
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

function normalizeStringArray(values) {
  if (!Array.isArray(values)) return [];
  const out = [];
  const seen = new Set();
  for (const v of values) {
    const s = typeof v === 'string'
      ? v.trim()
      : (v && typeof v === 'object' ? String(v.summary || v.goal || v.text || v.title || '').trim() : '');
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function normalizeIntArray(values) {
  if (!Array.isArray(values)) return [];
  const out = [];
  const seen = new Set();
  for (const v of values) {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0 || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

function extractSalientTerms(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const terms = new Set();
  // Match CJK 2-4 char chunks around domain signals & quoted phrases
  const quoted = raw.match(/[「『“"《]([^」』”"》]{2,16})[」』”"》]/g) || [];
  for (const q of quoted) {
    const inner = q.slice(1, -1).trim();
    if (inner.length >= 2) terms.add(inner);
  }
  for (const kw of [...PREREQUISITE_SIGNAL_KEYWORDS, ...TURNING_POINT_KEYWORDS, ...FORESHADOW_KEYWORDS]) {
    if (raw.toLocaleLowerCase('zh-CN').includes(kw.toLocaleLowerCase('zh-CN'))) {
      terms.add(kw);
    }
  }
  // Extract English words >= 4 chars
  const enWords = raw.toLowerCase().match(/[a-z]{4,}/g) || [];
  for (const w of enWords) {
    if (!STOP_TOKENS.has(w)) terms.add(w);
  }
  return [...terms];
}

function loadCharacterStatesForRange(simId, turnStart, turnEnd) {
  try {
    const hasTable = Boolean(
      db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'simulation_character_states'")
    );
    if (!hasTable) return [];
    return db.all(
      `SELECT sim_id, character_id, turn, beliefs_json, desires_json, intentions_json,
              emotional_state, inner_monologue, public_action, disclosure_meta_json, created_at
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

function loadOptionalCanonicalContext(bookId, branchId) {
  const ctx = { causalEdges: [], openThreads: [] };
  try {
    const numericBranch = parsePositiveInt(branchId);
    const edges = causalGraph.listCausalEdges(bookId, numericBranch ? { branchId: numericBranch } : {});
    if (Array.isArray(edges)) {
      ctx.causalEdges = edges.slice(0, 40).map(e => ({
        id: e.id,
        sourceEventId: e.source_event_id,
        targetEventId: e.target_event_id,
        edgeType: e.edge_type,
        note: e.note || '',
      }));
    }
  } catch (_) {
    // Canonical context is strictly optional
  }
  try {
    const allThreads = threads.listThreads(bookId, { status: 'open' });
    if (Array.isArray(allThreads)) {
      ctx.openThreads = allThreads.slice(0, 30).map(th => ({
        id: th.id,
        type: th.type,
        title: th.title,
        summary: th.summary || '',
        importance: th.importance || 'normal',
        characterIds: Array.isArray(th.character_ids) ? th.character_ids : [],
      }));
    }
  } catch (_) {
    // Canonical context is strictly optional
  }
  return ctx;
}

function buildTurnCorpus(turn, stateRowsForTurn) {
  const parts = [];
  if (typeof turn.publicObservation === 'string' && turn.publicObservation.trim()) {
    parts.push(turn.publicObservation.trim());
  }
  if (typeof turn.public_observation === 'string' && turn.public_observation.trim()) {
    parts.push(turn.public_observation.trim());
  }
  if (typeof turn.observation === 'string' && turn.observation.trim()) {
    parts.push(turn.observation.trim());
  }
  for (const obs of (Array.isArray(turn.observations) ? turn.observations : [])) {
    if (obs && typeof obs.text === 'string' && obs.text.trim()) {
      parts.push(obs.text.trim());
    }
  }
  for (const a of (Array.isArray(turn.actions) ? turn.actions : [])) {
    if (!a || typeof a !== 'object') continue;
    const actor = String(a.characterName || a.character_name || '').trim();
    const act = String(a.action || a.publicAction || a.public_action || '').trim();
    if (act) parts.push(actor ? `${actor}：${act}` : act);
  }
  if (typeof turn.resolution === 'string' && turn.resolution.trim()) {
    parts.push(turn.resolution.trim());
  }
  for (const st of stateRowsForTurn) {
    if (st.publicAction) parts.push(st.publicAction);
  }
  return parts.join('\n');
}

function buildTurnEventRefs(simId, turn) {
  const refs = [];
  const turnNum = Number(turn.turn);
  const actions = Array.isArray(turn.actions) ? turn.actions : [];
  actions.forEach((a, idx) => {
    if (!a || typeof a !== 'object') return;
    const actor = String(a.characterName || a.character_name || '').trim() || `char_${a.characterId || idx + 1}`;
    const summary = String(a.action || a.publicAction || a.public_action || '').trim();
    if (!summary) return;
    refs.push({
      simId: String(simId),
      turn: turnNum,
      actor,
      characterId: parsePositiveInt(a.characterId ?? a.character_id),
      eventRef: `turn:${turnNum}:action:${idx + 1}`,
      summary,
    });
  });
  if (typeof turn.resolution === 'string' && turn.resolution.trim()) {
    refs.push({
      simId: String(simId),
      turn: turnNum,
      actor: 'game_master',
      characterId: null,
      eventRef: `turn:${turnNum}:resolution`,
      summary: turn.resolution.trim(),
    });
  }
  if (!refs.length) {
    refs.push({
      simId: String(simId),
      turn: turnNum,
      actor: 'world',
      characterId: null,
      eventRef: `turn:${turnNum}:summary`,
      summary: String(turn.publicObservation || turn.observation || `第 ${turnNum} 回合`).trim(),
    });
  }
  return refs;
}

function analyzeTurnsWithCausalClosure(sim, selectedTurns, stateRows, canonicalContext) {
  const statesByTurn = new Map();
  for (const st of stateRows) {
    if (!statesByTurn.has(st.turn)) statesByTurn.set(st.turn, []);
    statesByTurn.get(st.turn).push(st);
  }

  const charNameById = new Map();
  for (const c of (Array.isArray(sim.characters) ? sim.characters : [])) {
    if (c && c.id != null) charNameById.set(Number(c.id), String(c.name || `角色${c.id}`));
  }

  const analyzed = selectedTurns.map((t) => {
    const turnNum = Number(t.turn);
    const tStates = statesByTurn.get(turnNum) || [];
    const corpus = buildTurnCorpus(t, tStates);
    const low = corpus.toLocaleLowerCase('zh-CN');

    const routineHits = ROUTINE_KEYWORDS.filter(k => low.includes(k.toLocaleLowerCase('zh-CN')));
    const turningHits = TURNING_POINT_KEYWORDS.filter(k => low.includes(k.toLocaleLowerCase('zh-CN')));
    const prereqHits = PREREQUISITE_SIGNAL_KEYWORDS.filter(k => low.includes(k.toLocaleLowerCase('zh-CN')));
    const foreshadowHits = FORESHADOW_KEYWORDS.filter(k => low.includes(k.toLocaleLowerCase('zh-CN')));
    const conflictHits = CONFLICT_KEYWORDS.filter(k => low.includes(k.toLocaleLowerCase('zh-CN')));

    const characterIds = new Set();
    for (const a of (Array.isArray(t.actions) ? t.actions : [])) {
      const cid = parsePositiveInt(a?.characterId ?? a?.character_id);
      if (cid) characterIds.add(cid);
    }
    for (const st of tStates) {
      if (st.characterId) characterIds.add(st.characterId);
    }

    const characterGoals = [];
    for (const st of tStates) {
      const name = charNameById.get(st.characterId) || `角色#${st.characterId}`;
      const goals = [...normalizeStringArray(st.desires), ...normalizeStringArray(st.intentions)];
      for (const g of goals) {
        characterGoals.push({ characterId: st.characterId, characterName: name, goal: g });
      }
    }

    const salientTerms = extractSalientTerms([
      corpus,
      ...tStates.flatMap(s => [...s.beliefs, ...s.desires, ...s.intentions, s.innerMonologue]),
    ].join('\n'));

    const isTurningPoint = turningHits.length > 0 || conflictHits.length > 0;
    const isRoutineCandidate = routineHits.length > 0 && !isTurningPoint;

    return {
      turn: turnNum,
      rawTurn: t,
      states: tStates,
      corpus,
      salientTerms,
      routineHits,
      turningHits,
      prereqHits,
      foreshadowHits,
      conflictHits,
      characterIds: [...characterIds],
      characterGoals,
      eventRefs: buildTurnEventRefs(sim.id, t),
      isTurningPoint,
      isRoutineCandidate,
      prerequisiteForTurns: [],
      prerequisiteTurnIds: [],
    };
  });

  // Build causal & epistemic prerequisite links between earlier turns and later turning points.
  for (let i = 0; i < analyzed.length; i++) {
    const later = analyzed[i];
    if (!later.isTurningPoint) continue;
    const laterTerms = new Set(later.salientTerms.map(s => s.toLocaleLowerCase('zh-CN')));
    const laterLow = later.corpus.toLocaleLowerCase('zh-CN');

    for (let j = 0; j < i; j++) {
      const earlier = analyzed[j];
      const sharedTerms = earlier.salientTerms.filter(term => {
        const tl = term.toLocaleLowerCase('zh-CN');
        return laterTerms.has(tl) || laterLow.includes(tl);
      });
      // Check epistemic / BDI belief or foreshadow link
      const hasBeliefOrForeshadowSignal = earlier.foreshadowHits.length > 0
        || earlier.states.some(st =>
          st.beliefs.some(b => {
            const bTerms = extractSalientTerms(String(b));
            return bTerms.some(bt => laterTerms.has(bt.toLocaleLowerCase('zh-CN')) || laterLow.includes(bt.toLocaleLowerCase('zh-CN')));
          })
        );
      // Explicit prerequisite signals in routine turns (e.g., noticing loose bridge pilings during daily trade)
      const hasSharedDomainSignal = sharedTerms.some(t =>
        PREREQUISITE_SIGNAL_KEYWORDS.some(pk => pk.toLocaleLowerCase('zh-CN') === t.toLocaleLowerCase('zh-CN'))
      );

      if (hasSharedDomainSignal || (sharedTerms.length >= 1 && hasBeliefOrForeshadowSignal)) {
        if (!later.prerequisiteTurnIds.includes(earlier.turn)) {
          later.prerequisiteTurnIds.push(earlier.turn);
        }
        if (!earlier.prerequisiteForTurns.includes(later.turn)) {
          earlier.prerequisiteForTurns.push(later.turn);
        }
      }
    }
  }

  // Transitive causal closure: if turn A is a prerequisite of turn B and B is retained, retain A.
  const retainedTurnSet = new Set();
  for (const item of analyzed) {
    if (item.isTurningPoint || !item.isRoutineCandidate || item.prerequisiteForTurns.length > 0) {
      retainedTurnSet.add(item.turn);
    }
  }
  // If all turns are routine (e.g., quiet slice-of-life run), retain at least the first and last turn.
  if (retainedTurnSet.size === 0 && analyzed.length > 0) {
    retainedTurnSet.add(analyzed[0].turn);
    retainedTurnSet.add(analyzed[analyzed.length - 1].turn);
  }

  const compressedTurns = [];
  let pendingRoutine = [];
  const flushPendingRoutine = () => {
    if (!pendingRoutine.length) return;
    const turnIds = pendingRoutine.map(x => x.turn);
    const firstTurn = turnIds[0];
    const lastTurn = turnIds[turnIds.length - 1];
    const actors = [...new Set(pendingRoutine.flatMap(x => x.eventRefs.map(r => r.actor)).filter(a => a !== 'game_master' && a !== 'world'))];
    const snippets = pendingRoutine.map(x => {
      const firstLine = x.eventRefs[0]?.summary || x.corpus.split('\n')[0] || '';
      return firstLine.slice(0, 48);
    }).filter(Boolean);
    compressedTurns.push({
      groupId: `cmp_${firstTurn}_${lastTurn}`,
      turnIds,
      summary: `第${firstTurn}${lastTurn !== firstTurn ? `-${lastTurn}` : ''}回合日常过渡（${actors.join('、') || '众人'}）：${snippets.slice(0, 2).join('；')}`,
      reason: '低冲突日常回合，未构成后续关键转折的因果或认知前提，已压缩为过渡摘要',
      retainedPrerequisiteTurnIds: [],
    });
    pendingRoutine = [];
  };

  for (const item of analyzed) {
    if (!retainedTurnSet.has(item.turn)) {
      pendingRoutine.push(item);
    } else {
      flushPendingRoutine();
    }
  }
  flushPendingRoutine();

  const retainedTurns = analyzed.filter(item => retainedTurnSet.has(item.turn));

  // Optional canonical thread hints for foreshadowing enrichment
  const openThreadTitles = (canonicalContext?.openThreads || []).map(t => t.title).filter(Boolean);

  return {
    analyzed,
    retainedTurns,
    compressedTurns,
    openThreadTitles,
    charNameById,
  };
}

function buildBeatFromTurn(item, index, openThreadTitles = []) {
  const resolution = String(item.rawTurn.resolution || '').trim();
  const primaryAction = item.eventRefs[0]?.summary || item.corpus.split('\n')[0] || `第 ${item.turn} 回合事件`;
  const titleHint = item.turningHits[0] || item.conflictHits[0] || item.prereqHits[0] || `第${item.turn}回合`;
  const title = item.prerequisiteForTurns.length > 0 && !item.isTurningPoint
    ? `铺垫·${titleHint}（第${item.turn}回合）`
    : `节拍 ${index + 1}：${titleHint}（第${item.turn}回合）`;

  const consequences = [];
  if (resolution) consequences.push(resolution);
  else if (item.turningHits.length > 0) consequences.push(primaryAction);

  const unresolvedConflicts = [];
  if (item.conflictHits.length > 0) {
    unresolvedConflicts.push(
      resolution || `围绕「${item.conflictHits.slice(0, 2).join('、')}」的矛盾尚未彻底化解`
    );
  }

  const foreshadowing = [];
  if (item.prerequisiteForTurns.length > 0) {
    foreshadowing.push(`为第 ${item.prerequisiteForTurns.join('、')} 回合的转折埋下因果前提`);
  }
  if (item.foreshadowHits.length > 0) {
    foreshadowing.push(`伏笔线索：${item.foreshadowHits.slice(0, 2).join('、')}`);
  }
  for (const th of openThreadTitles) {
    if (item.corpus.includes(th)) {
      foreshadowing.push(`呼应主线伏笔「${th}」`);
    }
  }

  return {
    beatId: `beat_${index + 1}_t${item.turn}`,
    title,
    summary: resolution ? `${primaryAction}；结果：${resolution}` : primaryAction,
    sourceTurnIds: [item.turn],
    sourceEventRefs: item.eventRefs,
    characterIds: item.characterIds,
    characterGoals: item.characterGoals,
    consequences,
    unresolvedConflicts,
    foreshadowing,
    prerequisiteTurnIds: [...item.prerequisiteTurnIds],
    evidenceGaps: [],
    chronologicalOrder: index + 1,
    narrativeOrder: index + 1,
  };
}

function buildHeuristicCandidates(sim, analysis) {
  const { retainedTurns, compressedTurns, openThreadTitles } = analysis;
  const baseBeats = retainedTurns.map((item, idx) => buildBeatFromTurn(item, idx, openThreadTitles));

  // Candidate 1: Causal Spine / Turning-Point Chronological Arc
  const candidate1Beats = baseBeats.map((b, idx) => ({
    ...b,
    beatId: `c1_${b.beatId}`,
    chronologicalOrder: idx + 1,
    narrativeOrder: idx + 1,
  }));

  // Candidate 2: Character Motivation & Dramatic-Opening (In Medias Res / Epistemic Tension) Arc
  // Emphasizes character goals, unresolved conflicts, and opens on the highest-tension beat if >= 2 beats exist.
  const tensionIdx = baseBeats.reduce((bestIdx, b, idx) => {
    const score = b.unresolvedConflicts.length * 3 + b.consequences.length + b.prerequisiteTurnIds.length;
    const bestScore = baseBeats[bestIdx].unresolvedConflicts.length * 3
      + baseBeats[bestIdx].consequences.length
      + baseBeats[bestIdx].prerequisiteTurnIds.length;
    return score > bestScore ? idx : bestIdx;
  }, 0);

  const candidate2Beats = baseBeats.map((b, idx) => {
    let narrativeOrder = idx + 1;
    if (baseBeats.length >= 2 && tensionIdx > 0) {
      if (idx === tensionIdx) narrativeOrder = 1;
      else if (idx < tensionIdx) narrativeOrder = idx + 2;
      else narrativeOrder = idx + 1;
    }
    const goalSummary = b.characterGoals.length > 0
      ? `驱动动机：${b.characterGoals.slice(0, 2).map(g => `${g.characterName}试图${g.goal}`).join('；')}`
      : '';
    return {
      ...b,
      beatId: `c2_${b.beatId}`,
      title: `人物张力·${b.title.replace(/^节拍 \d+：/, '')}`,
      summary: goalSummary ? `${b.summary}（${goalSummary}）` : b.summary,
      chronologicalOrder: idx + 1,
      narrativeOrder,
    };
  });

  return [
    {
      candidateId: 'cand_causal_spine',
      title: '因果主干线（顺叙推进）',
      angle: 'causal_spine',
      summary: `保留 ${candidate1Beats.length} 个核心因果与前提节拍，压缩 ${compressedTurns.reduce((n, g) => n + g.turnIds.length, 0)} 个日常回合，按事件因果链顺叙展开。`,
      beats: candidate1Beats,
      compressedTurns,
    },
    {
      candidateId: 'cand_character_tension',
      title: '动机冲突线（倒叙/悬念切入）',
      angle: 'character_tension',
      summary: `围绕角色目标与未解误会组织 ${candidate2Beats.length} 个节拍，支持以高张力节点切入叙事而不改变客观时间线。`,
      beats: candidate2Beats,
      compressedTurns,
    },
  ];
}

function detectEvidenceGapsForBeats(beats, selectedTurns, stateRows, sim) {
  const validTurnMap = new Map(selectedTurns.map(t => [Number(t.turn), t]));
  const statesByChar = new Map();
  for (const st of stateRows) {
    if (!statesByChar.has(st.characterId)) statesByChar.set(st.characterId, []);
    statesByChar.get(st.characterId).push(st);
  }
  const allTranscriptText = selectedTurns
    .map(t => buildTurnCorpus(t, stateRows.filter(s => s.turn === Number(t.turn))))
    .join('\n')
    .toLocaleLowerCase('zh-CN');

  const allGaps = [];

  for (const beat of beats) {
    const beatGaps = Array.isArray(beat.evidenceGaps) ? [...beat.evidenceGaps] : [];
    const pushGap = (gap) => {
      const key = `${gap.type}:${gap.beatId}:${gap.message}`;
      if (!beatGaps.some(g => `${g.type}:${g.beatId}:${g.message}` === key)) {
        beatGaps.push(gap);
      }
      if (!allGaps.some(g => `${g.type}:${g.beatId}:${g.message}` === key)) {
        allGaps.push(gap);
      }
    };

    // 1. Check sourceTurnIds validity
    const sourceTurnIds = normalizeIntArray(beat.sourceTurnIds);
    const missingTurns = sourceTurnIds.filter(tid => !validTurnMap.has(tid));
    if (!sourceTurnIds.length || missingTurns.length > 0) {
      pushGap({
        id: `gap_${beat.beatId}_source`,
        type: 'missing_source_turn',
        severity: 'warning',
        beatId: beat.beatId,
        message: !sourceTurnIds.length
          ? `节拍「${beat.title}」未绑定任何推演回合，缺少事实依据`
          : `节拍「${beat.title}」引用了不存在于当前范围的回合：${missingTurns.join(', ')}`,
        missingTurnIds: missingTurns,
      });
    }

    // Build beat-local evidence haystack from bound source turns + character states
    const localTurns = sourceTurnIds.map(tid => validTurnMap.get(tid)).filter(Boolean);
    const localStates = stateRows.filter(st => sourceTurnIds.includes(st.turn));
    const localHaystack = [
      ...localTurns.map(t => buildTurnCorpus(t, localStates.filter(s => s.turn === Number(t.turn)))),
      ...localStates.flatMap(s => [
        ...s.beliefs, ...s.desires, ...s.intentions, s.innerMonologue, s.publicAction,
      ]),
    ].join('\n').toLocaleLowerCase('zh-CN');

    // 2. Check characterGoals against simulation_character_states & transcript
    const goals = Array.isArray(beat.characterGoals) ? beat.characterGoals : [];
    for (const g of goals) {
      const goalText = typeof g === 'string' ? g.trim() : String(g?.goal || '').trim();
      const charId = typeof g === 'object' && g ? parsePositiveInt(g.characterId ?? g.character_id) : null;
      if (!goalText) continue;
      const charStates = charId ? (statesByChar.get(charId) || []) : stateRows;
      const charHay = charStates
        .flatMap(s => [...s.desires, ...s.intentions, ...s.beliefs, s.innerMonologue, s.publicAction])
        .join('\n')
        .toLocaleLowerCase('zh-CN');
      const gLow = goalText.toLocaleLowerCase('zh-CN');
      const gTerms = extractSalientTerms(goalText);
      const exactMatch = charHay.includes(gLow) || localHaystack.includes(gLow) || allTranscriptText.includes(gLow);
      const tokenMatch = gTerms.length > 0 && gTerms.some(t => charHay.includes(t.toLocaleLowerCase('zh-CN')) || localHaystack.includes(t.toLocaleLowerCase('zh-CN')));
      // Also check 2-char CJK overlap if short phrase
      const normGoal = gLow.replace(/[\s\p{P}\p{S}]+/gu, '');
      let cjkSupported = false;
      if (!exactMatch && !tokenMatch && normGoal.length >= 2) {
        let hits = 0;
        const total = Math.max(1, normGoal.length - 1);
        for (let i = 0; i < normGoal.length - 1; i++) {
          const bg = normGoal.slice(i, i + 2);
          if (charHay.includes(bg) || localHaystack.includes(bg)) hits++;
        }
        cjkSupported = (hits / total) >= 0.45;
      }
      if (!exactMatch && !tokenMatch && !cjkSupported) {
        pushGap({
          id: `gap_${beat.beatId}_motive_${charId || 'any'}`,
          type: 'unsupported_motive',
          severity: 'warning',
          beatId: beat.beatId,
          characterId: charId,
          claimedGoal: goalText,
          message: `节拍「${beat.title}」中的角色动机「${goalText}」在推演回合与 BDI 状态记录中缺乏依据`,
        });
      }
    }

    // 3. Check consequences / ungrounded turning points against source turns
    const consequences = normalizeStringArray(beat.consequences);
    for (const cons of consequences) {
      const cLow = cons.toLocaleLowerCase('zh-CN');
      const normCons = cLow.replace(/[\s\p{P}\p{S}]+/gu, '');
      let supported = localHaystack.includes(cLow) || allTranscriptText.includes(cLow);
      if (!supported && normCons.length >= 3) {
        let hits = 0;
        const total = Math.max(1, normCons.length - 1);
        for (let i = 0; i < normCons.length - 1; i++) {
          const bg = normCons.slice(i, i + 2);
          if (localHaystack.includes(bg) || allTranscriptText.includes(bg)) hits++;
        }
        supported = (hits / total) >= 0.35;
      }
      if (!supported) {
        pushGap({
          id: `gap_${beat.beatId}_causal_${allGaps.length + 1}`,
          type: 'missing_causal_link',
          severity: 'warning',
          beatId: beat.beatId,
          claimedConsequence: cons,
          message: `节拍「${beat.title}」声称的后果「${cons}」在绑定回合中缺少因果证据支撑`,
        });
      }
    }

    // 4. Check prerequisiteTurnIds exist in range
    const prereqs = normalizeIntArray(beat.prerequisiteTurnIds);
    const missingPrereqs = prereqs.filter(tid => !validTurnMap.has(tid));
    if (missingPrereqs.length > 0) {
      pushGap({
        id: `gap_${beat.beatId}_prereq`,
        type: 'missing_causal_link',
        severity: 'warning',
        beatId: beat.beatId,
        missingPrerequisiteTurnIds: missingPrereqs,
        message: `节拍「${beat.title}」引用的前置因果回合 ${missingPrereqs.join(', ')} 缺失`,
      });
    }

    beat.evidenceGaps = beatGaps;
  }

  return allGaps;
}

function normalizeCandidate(rawCandidate, idx, sim, selectedTurns, stateRows, fallbackCompressedTurns) {
  const validTurnMap = new Map(selectedTurns.map(t => [Number(t.turn), t]));
  const candidateId = String(rawCandidate?.candidateId || rawCandidate?.id || `cand_${idx + 1}`).trim();
  const title = String(rawCandidate?.title || `候选故事线 ${idx + 1}`).trim();
  const angle = String(rawCandidate?.angle || 'custom').trim();
  const summary = String(rawCandidate?.summary || '').trim();

  const rawBeats = Array.isArray(rawCandidate?.beats) ? rawCandidate.beats : [];
  const normalizedBeats = rawBeats.map((b, bIdx) => {
    const sourceTurnIds = normalizeIntArray(b?.sourceTurnIds ?? b?.source_turn_ids);
    const sourceEventRefs = Array.isArray(b?.sourceEventRefs ?? b?.source_event_refs) && (b.sourceEventRefs || b.source_event_refs).length > 0
      ? (b.sourceEventRefs || b.source_event_refs)
      : sourceTurnIds.flatMap(tid => {
        const t = validTurnMap.get(tid);
        return t ? buildTurnEventRefs(sim.id, t) : [];
      });
    const characterIds = normalizeIntArray(b?.characterIds ?? b?.character_ids);
    const characterGoals = Array.isArray(b?.characterGoals ?? b?.character_goals)
      ? (b.characterGoals || b.character_goals)
      : [];
    const consequences = normalizeStringArray(b?.consequences);
    const unresolvedConflicts = normalizeStringArray(b?.unresolvedConflicts ?? b?.unresolved_conflicts);
    const foreshadowing = normalizeStringArray(b?.foreshadowing);
    const prerequisiteTurnIds = normalizeIntArray(b?.prerequisiteTurnIds ?? b?.prerequisite_turn_ids);
    const evidenceGaps = Array.isArray(b?.evidenceGaps ?? b?.evidence_gaps) ? [...(b.evidenceGaps || b.evidence_gaps)] : [];
    const minTurn = sourceTurnIds.length ? Math.min(...sourceTurnIds) : (bIdx + 1);
    return {
      beatId: String(b?.beatId || b?.id || `${candidateId}_beat_${bIdx + 1}`).trim(),
      title: String(b?.title || `节拍 ${bIdx + 1}`).trim(),
      summary: String(b?.summary || '').trim(),
      sourceTurnIds,
      sourceEventRefs,
      characterIds,
      characterGoals,
      consequences,
      unresolvedConflicts,
      foreshadowing,
      prerequisiteTurnIds,
      evidenceGaps,
      _minTurn: minTurn,
      _origIdx: bIdx,
      narrativeOrder: parsePositiveInt(b?.narrativeOrder ?? b?.narrative_order) ?? (bIdx + 1),
    };
  });

  // Assign immutable chronologicalOrder sorted by earliest sourceTurnId (stable tie-breaker by original index)
  const chronoSorted = [...normalizedBeats].sort((a, b) => (a._minTurn - b._minTurn) || (a._origIdx - b._origIdx));
  const chronoRank = new Map();
  chronoSorted.forEach((b, i) => chronoRank.set(b.beatId, i + 1));

  const beats = normalizedBeats.map((b, i) => {
    const { _minTurn, _origIdx, ...clean } = b;
    return {
      ...clean,
      chronologicalOrder: chronoRank.get(b.beatId) || (i + 1),
      narrativeOrder: clean.narrativeOrder || (i + 1),
    };
  });

  const evidenceGaps = detectEvidenceGapsForBeats(beats, selectedTurns, stateRows, sim);
  const compressedTurns = Array.isArray(rawCandidate?.compressedTurns ?? rawCandidate?.compressed_turns)
    ? (rawCandidate.compressedTurns || rawCandidate.compressed_turns)
    : fallbackCompressedTurns;

  return {
    candidateId,
    title,
    angle,
    summary,
    beats,
    compressedTurns,
    evidenceGaps,
  };
}

function formatStorylineRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    simId: row.sim_id,
    bookId: Number(row.book_id),
    turnStart: Number(row.turn_start),
    turnEnd: Number(row.turn_end),
    candidates: parseJsonSafe(row.candidates_json, []),
    selectedCandidateId: row.selected_candidate_id ?? null,
    beats: parseJsonSafe(row.beats_json, []),
    compressedTurns: parseJsonSafe(row.compressed_turns_json, []),
    evidenceGaps: parseJsonSafe(row.evidence_gaps_json, []),
    modelName: row.model_name ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function compactPlannerText(value, maxTokens) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return '';
  if (contextBudget.estimateTokens(s) <= maxTokens) return s;
  return llm.fitTextToTokenBudget(s, maxTokens, { mode: 'head', suffix: '…' });
}

function projectStorylinePayload({
  premise = '',
  turnStart = 1,
  turnEnd = 1,
  selectedTurns = [],
  stateRows = [],
  compressedTurns = [],
  openThreads = [],
  tokenBudget = 8000,
} = {}) {
  const limit = Math.max(600, Math.floor(Number(tokenBudget) || 8000));
  const turnsBudget = Math.max(240, Math.floor(limit * 0.56));
  const statesBudget = Math.max(80, Math.floor(limit * 0.16));
  const compressedBudget = Math.max(60, Math.floor(limit * 0.12));
  const threadsBudget = Math.max(60, Math.floor(limit * 0.10));

  let inputTruncated = false;
  const projectedPremise = compactPlannerText(premise, Math.max(60, Math.floor(limit * 0.06)));
  if (projectedPremise.length < String(premise || '').trim().length) {
    inputTruncated = true;
  }

  const turns = [];
  let turnsUsed = 0;
  for (const t of (Array.isArray(selectedTurns) ? selectedTurns : [])) {
    if (!t || typeof t !== 'object') continue;
    const obs = compactPlannerText(t.publicObservation || t.public_observation || t.observation || '', 80);
    const actions = (Array.isArray(t.actions) ? t.actions : [])
      .map(a => {
        if (!a || typeof a !== 'object') return null;
        const action = compactPlannerText(a.action || a.publicAction || a.public_action || '', 80);
        if (!action) return null;
        return {
          characterId: a.characterId ?? a.character_id,
          characterName: a.characterName || a.character_name || '',
          action,
        };
      })
      .filter(Boolean);
    const resolution = compactPlannerText(t.resolution || '', 100);
    const entry = {
      turn: Number(t.turn),
      ...(obs ? { publicObservation: obs } : {}),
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
    const emo = compactPlannerText(st.emotionalState ?? st.emotional_state ?? '', 24);
    const intentions = Array.isArray(st.intentions)
      ? st.intentions.slice(0, 2).map(x => compactPlannerText(x, 24)).filter(Boolean)
      : [];
    if (emo) item.emotionalState = emo;
    if (intentions.length) item.intentions = intentions;
    if (Object.keys(item).length <= 2) continue;
    const cost = contextBudget.estimateTokens(JSON.stringify(item));
    if (statesUsed + cost > statesBudget && stateDeltas.length > 0) {
      inputTruncated = true;
      break;
    }
    stateDeltas.push(item);
    statesUsed += cost;
  }

  const projectedCompressed = [];
  let compressedUsed = 0;
  for (const g of (Array.isArray(compressedTurns) ? compressedTurns : [])) {
    if (!g || typeof g !== 'object') continue;
    const item = {
      turnIds: Array.isArray(g.turnIds) ? g.turnIds : [],
      summary: compactPlannerText(g.summary || '', 60),
    };
    const cost = contextBudget.estimateTokens(JSON.stringify(item));
    if (compressedUsed + cost > compressedBudget && projectedCompressed.length > 0) {
      inputTruncated = true;
      break;
    }
    projectedCompressed.push(item);
    compressedUsed += cost;
  }

  const projectedThreads = [];
  let threadsUsed = 0;
  for (const th of (Array.isArray(openThreads) ? openThreads.slice(0, 10) : [])) {
    if (!th || typeof th !== 'object') continue;
    const item = {
      id: th.id,
      title: compactPlannerText(th.title || '', 32),
      status: th.status || '',
      summary: compactPlannerText(th.summary || '', 48),
    };
    const cost = contextBudget.estimateTokens(JSON.stringify(item));
    if (threadsUsed + cost > threadsBudget && projectedThreads.length > 0) {
      inputTruncated = true;
      break;
    }
    projectedThreads.push(item);
    threadsUsed += cost;
  }

  const payload = {
    premise: projectedPremise,
    turnRange: [Number(turnStart), Number(turnEnd)],
    turns,
    stateDeltas,
    compressedTurns: projectedCompressed,
    openThreads: projectedThreads,
  };

  let serialized = JSON.stringify(payload);
  while (contextBudget.estimateTokens(serialized) > limit) {
    inputTruncated = true;
    if (payload.openThreads.length > 0) {
      payload.openThreads.pop();
    } else if (payload.stateDeltas.length > 0) {
      payload.stateDeltas.pop();
    } else if (payload.compressedTurns.length > 0) {
      payload.compressedTurns.pop();
    } else if (payload.turns.length > 1) {
      payload.turns.pop();
    } else {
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

async function planSimulationStoryline(simId, options = {}) {
  const simKey = String(simId || '').trim();
  if (!simKey) {
    throw new DomainError('VALIDATION_ERROR', 'simId 不能为空', 400, { field: 'simId' });
  }

  // Acquire ONLY sim:session:<simId>; NEVER acquire book:write:<bookId>.
  const scopes = [runSvc.simSessionScope(simKey)];
  const ownerId = `sim-storyline:${simKey}:${crypto.randomBytes(3).toString('hex')}`;
  const acquired = runSvc.acquireScopes(scopes, ownerId);
  if (!acquired.ok) {
    throw new DomainError('SIMULATION_BUSY', '推演会话正被占用，请稍后再试', 409, { busy: acquired.busy });
  }

  try {
    const sim = orchestrator.getSimulation(simKey);
    const requestedBookId = parsePositiveInt(options.bookId ?? options.book_id);
    if (requestedBookId && Number(sim.bookId) !== requestedBookId) {
      throw new DomainError('SIMULATION_NOT_FOUND', '推演会话不属于当前书籍', 404, {
        bookId: requestedBookId,
        simId: simKey,
      });
    }
    const bookId = Number(sim.bookId);

    const transcript = Array.isArray(sim.transcript) ? sim.transcript : [];
    if (!transcript.length) {
      throw new DomainError('VALIDATION_ERROR', '推演尚无已完成回合，无法规划故事线', 400, { simId: simKey });
    }

    const minTurn = Number(transcript[0].turn) || 1;
    const maxTurn = Number(transcript[transcript.length - 1].turn) || minTurn;
    const rawStart = parsePositiveInt(options.turnStart ?? options.turn_start);
    const rawEnd = parsePositiveInt(options.turnEnd ?? options.turn_end);
    const turnStart = rawStart != null ? Math.max(minTurn, Math.min(maxTurn, rawStart)) : minTurn;
    const turnEnd = rawEnd != null ? Math.max(turnStart, Math.min(maxTurn, rawEnd)) : maxTurn;

    const selectedTurns = transcript.filter(t => Number(t.turn) >= turnStart && Number(t.turn) <= turnEnd);
    if (!selectedTurns.length) {
      throw new DomainError('VALIDATION_ERROR', '指定回合范围内没有可规划的推演记录', 400, { turnStart, turnEnd });
    }

    const stateRows = loadCharacterStatesForRange(simKey, turnStart, turnEnd);
    const canonicalContext = loadOptionalCanonicalContext(bookId, sim.branchId);
    const analysis = analyzeTurnsWithCausalClosure(sim, selectedTurns, stateRows, canonicalContext);
    const heuristicCandidates = buildHeuristicCandidates(sim, analysis);

    const modelOverride = options.modelOverride ?? options.model_override;
    let rawCandidates = null;
    let resolvedModelName = 'heuristic-storyline-planner';
    const diagnostics = {
      mode: 'heuristic',
      truncated: false,
      heuristicFallback: false,
      fallbackReason: null,
      inputTruncated: false,
      finishReason: null,
    };

    if (typeof options.plannerRunner === 'function') {
      diagnostics.mode = 'runner';
      const runnerOutput = await options.plannerRunner({
        simId: simKey,
        bookId,
        turnStart,
        turnEnd,
        transcript: selectedTurns,
        characterStates: stateRows,
        canonicalContext,
        heuristicCandidates,
        compressedTurns: analysis.compressedTurns,
        modelOverride,
      });
      if (runnerOutput && typeof runnerOutput === 'object') {
        if (runnerOutput.modelName) resolvedModelName = runnerOutput.modelName;
        if (Array.isArray(runnerOutput.candidates) && runnerOutput.candidates.length > 0) {
          rawCandidates = runnerOutput.candidates;
        } else if (typeof runnerOutput.text === 'string') {
          const parsed = extractJsonObject(runnerOutput.text);
          if (parsed && Array.isArray(parsed.candidates) && parsed.candidates.length > 0) {
            rawCandidates = parsed.candidates;
          }
        }
      } else if (typeof runnerOutput === 'string') {
        const parsed = extractJsonObject(runnerOutput);
        if (parsed && Array.isArray(parsed.candidates) && parsed.candidates.length > 0) {
          rawCandidates = parsed.candidates;
        }
      }
      if (!rawCandidates) {
        diagnostics.heuristicFallback = true;
        diagnostics.fallbackReason = 'runner_invalid_output';
      }
    } else if (options.useLlm === true) {
      diagnostics.mode = 'llm';
      try {
        const systemPrompt = [
          '你是小说故事线编排器（IPOCL/DOC 事后故事线规划器）。',
          '基于开放式推演回合与角色 BDI 状态，提炼至少 2 条不同叙事焦点的候选故事线。',
          '绝不编造未在回合中发生的事实；若动机或因果缺口存在，须显式保留缺口标记。',
          '严格输出 JSON：{"candidates":[{"candidateId":"...","title":"...","angle":"...","summary":"...","beats":[{"beatId":"...","title":"...","summary":"...","sourceTurnIds":[1],"characterIds":[],"characterGoals":[],"consequences":[],"unresolvedConflicts":[],"foreshadowing":[],"prerequisiteTurnIds":[],"narrativeOrder":1}]}]}',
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
        const projected = projectStorylinePayload({
          premise: sim.premise,
          turnStart,
          turnEnd,
          selectedTurns,
          stateRows,
          compressedTurns: analysis.compressedTurns,
          openThreads: canonicalContext.openThreads,
          tokenBudget: inputTokenBudget,
        });
        diagnostics.inputTruncated = projected.inputTruncated;

        const runResult = await budgetedAiRunner.runBudgetedGenerateText({
          role: 'utility_json',
          modelRole: 'storyline_planner',
          modelOverride,
          operation: 'chat',
          minOutputTokens: 4096,
          system: systemPrompt,
          prompt: projected.serialized,
          abortSignal: options.abortSignal || options.signal,
          bookId,
          simulationId: simKey,
          scope: 'storyline_plan',
          generateTextImpl: options.generateTextImpl,
          getModelImpl: options.getModelImpl,
        });
        diagnostics.finishReason = runResult.finishReason || null;
        diagnostics.truncated = Boolean(runResult.truncated);

        const parsed = extractJsonObject(runResult.text);
        if (parsed && Array.isArray(parsed.candidates) && parsed.candidates.length > 0) {
          rawCandidates = parsed.candidates;
          resolvedModelName = runResult.modelName || 'llm-storyline-planner';
        } else {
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

    let normalizedCandidates = (rawCandidates || heuristicCandidates).map((cand, idx) =>
      normalizeCandidate(cand, idx, sim, selectedTurns, stateRows, analysis.compressedTurns)
    );

    // Guarantee at least 2 distinct candidate storylines even if runner returned only 1
    if (normalizedCandidates.length < 2) {
      for (const fallback of heuristicCandidates) {
        if (normalizedCandidates.length >= 2) break;
        if (!normalizedCandidates.some(c => c.candidateId === fallback.candidateId)) {
          normalizedCandidates.push(
            normalizeCandidate(fallback, normalizedCandidates.length, sim, selectedTurns, stateRows, analysis.compressedTurns)
          );
        }
      }
    }

    const selectedCandidate = normalizedCandidates[0];
    const storylineId = newStorylineId();
    const now = new Date().toISOString();

    // Zero-Auto-Canon: persist ONLY to simulation_storylines.
    db.run(
      `INSERT INTO simulation_storylines (
         id, sim_id, book_id, turn_start, turn_end,
         candidates_json, selected_candidate_id, beats_json,
         compressed_turns_json, evidence_gaps_json, model_name,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        storylineId,
        simKey,
        bookId,
        turnStart,
        turnEnd,
        JSON.stringify(normalizedCandidates),
        selectedCandidate.candidateId,
        JSON.stringify(selectedCandidate.beats),
        JSON.stringify(selectedCandidate.compressedTurns),
        JSON.stringify(selectedCandidate.evidenceGaps),
        resolvedModelName,
        now,
        now,
      ]
    );

    const row = db.get('SELECT * FROM simulation_storylines WHERE id = ?', [storylineId]);
    const formatted = formatStorylineRow(row);
    formatted.truncated = diagnostics.truncated;
    formatted.heuristicFallback = diagnostics.heuristicFallback;
    formatted.fallbackReason = diagnostics.fallbackReason;
    formatted.diagnostics = diagnostics;
    return formatted;
  } finally {
    runSvc.releaseScopes(scopes, ownerId);
  }
}

function listSimulationStorylines(bookId, simId) {
  const bid = parsePositiveInt(bookId);
  if (!bid) throw new DomainError('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  const sim = orchestrator.getSimulation(simId);
  if (Number(sim.bookId) !== bid) {
    throw new DomainError('SIMULATION_NOT_FOUND', '推演会话不属于当前书籍', 404, { bookId: bid, simId });
  }
  const rows = db.all(
    'SELECT * FROM simulation_storylines WHERE sim_id = ? AND book_id = ? ORDER BY created_at DESC, rowid DESC',
    [String(simId), bid]
  );
  return rows.map(formatStorylineRow);
}

function getSimulationStoryline(bookId, simId, storylineId) {
  const bid = parsePositiveInt(bookId);
  if (!bid) throw new DomainError('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  const row = db.get(
    'SELECT * FROM simulation_storylines WHERE id = ? AND sim_id = ? AND book_id = ?',
    [String(storylineId || ''), String(simId || ''), bid]
  );
  if (!row) {
    throw new DomainError('STORYLINE_NOT_FOUND', '指定的故事线规划记录不存在', 404, {
      bookId: bid,
      simId: String(simId || ''),
      storylineId: String(storylineId || ''),
    });
  }
  return formatStorylineRow(row);
}

function updateSimulationStoryline(bookId, simId, storylineId, patch = {}) {
  const bid = parsePositiveInt(bookId);
  if (!bid) throw new DomainError('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  const simKey = String(simId || '').trim();
  if (!simKey) throw new DomainError('VALIDATION_ERROR', 'simId 不能为空', 400, { field: 'simId' });

  const scopes = [runSvc.simSessionScope(simKey)];
  const ownerId = `sim-storyline-patch:${simKey}:${crypto.randomBytes(3).toString('hex')}`;
  const acquired = runSvc.acquireScopes(scopes, ownerId);
  if (!acquired.ok) {
    throw new DomainError('SIMULATION_BUSY', '推演会话正被占用，请稍后再试', 409, { busy: acquired.busy });
  }

  try {
    const existing = getSimulationStoryline(bid, simKey, storylineId);
    const candidates = Array.isArray(existing.candidates) ? existing.candidates.map(c => ({ ...c })) : [];
    let selectedCandidateId = existing.selectedCandidateId;
    let beats = Array.isArray(existing.beats) ? existing.beats.map(b => ({ ...b })) : [];
    let compressedTurns = Array.isArray(existing.compressedTurns) ? [...existing.compressedTurns] : [];
    let evidenceGaps = Array.isArray(existing.evidenceGaps) ? [...existing.evidenceGaps] : [];

    // 1. Candidate switching
    const requestedCandidateId = patch.selectedCandidateId ?? patch.selected_candidate_id;
    if (requestedCandidateId !== undefined && requestedCandidateId !== null && String(requestedCandidateId).trim()) {
      const targetId = String(requestedCandidateId).trim();
      const targetCandidate = candidates.find(c => c.candidateId === targetId);
      if (!targetCandidate) {
        throw new DomainError('CANDIDATE_NOT_FOUND', '指定的候选故事线不存在', 404, {
          storylineId,
          candidateId: targetId,
        });
      }
      selectedCandidateId = targetCandidate.candidateId;
      beats = Array.isArray(targetCandidate.beats) ? targetCandidate.beats.map(b => ({ ...b })) : [];
      compressedTurns = Array.isArray(targetCandidate.compressedTurns) ? [...targetCandidate.compressedTurns] : compressedTurns;
      evidenceGaps = Array.isArray(targetCandidate.evidenceGaps) ? [...targetCandidate.evidenceGaps] : [];
    }

    // 2. Narrative reordering (strictly immutable chronologicalOrder & sourceTurnIds)
    const beatOrder = patch.beatOrder ?? patch.beat_order;
    const rawBeatPatches = Array.isArray(patch.beats) ? patch.beats : null;

    if (Array.isArray(beatOrder) && beatOrder.length > 0) {
      const beatMap = new Map(beats.map(b => [b.beatId, b]));
      const seen = new Set();
      const reordered = [];
      for (const id of beatOrder) {
        const key = String(id || '').trim();
        if (!beatMap.has(key) || seen.has(key)) continue;
        seen.add(key);
        reordered.push(beatMap.get(key));
      }
      for (const b of beats) {
        if (!seen.has(b.beatId)) reordered.push(b);
      }
      beats = reordered.map((b, idx) => ({
        ...b,
        // Preserve immutable factual chronology & source bindings verbatim
        chronologicalOrder: b.chronologicalOrder,
        sourceTurnIds: [...b.sourceTurnIds],
        sourceEventRefs: [...b.sourceEventRefs],
        prerequisiteTurnIds: [...b.prerequisiteTurnIds],
        narrativeOrder: idx + 1,
      }));
    } else if (rawBeatPatches && rawBeatPatches.length > 0) {
      const orderById = new Map();
      for (const bp of rawBeatPatches) {
        if (!bp || typeof bp !== 'object') continue;
        const id = String(bp.beatId || bp.id || '').trim();
        if (!id) continue;
        const navOrder = parsePositiveInt(bp.narrativeOrder ?? bp.narrative_order);
        if (navOrder != null) {
          orderById.set(id, navOrder);
        }
        // Any attempt to mutate chronologicalOrder, sourceTurnIds, sourceEventRefs, or prerequisiteTurnIds is strictly ignored.
      }
      if (orderById.size > 0) {
        beats = beats.map(b => ({
          ...b,
          chronologicalOrder: b.chronologicalOrder,
          sourceTurnIds: [...b.sourceTurnIds],
          sourceEventRefs: [...b.sourceEventRefs],
          prerequisiteTurnIds: [...b.prerequisiteTurnIds],
          narrativeOrder: orderById.has(b.beatId) ? orderById.get(b.beatId) : b.narrativeOrder,
        }));
        // Normalize narrativeOrder to contiguous 1..N while keeping relative order
        const sorted = [...beats].sort((a, b) => (a.narrativeOrder - b.narrativeOrder) || (a.chronologicalOrder - b.chronologicalOrder));
        const normalizedOrder = new Map();
        sorted.forEach((b, idx) => normalizedOrder.set(b.beatId, idx + 1));
        beats = beats.map(b => ({
          ...b,
          narrativeOrder: normalizedOrder.get(b.beatId) || b.narrativeOrder,
        }));
      }
    }

    // Sync updated beats back into the selected candidate entry
    const updatedCandidates = candidates.map(c => (
      c.candidateId === selectedCandidateId
        ? { ...c, beats, compressedTurns, evidenceGaps }
        : c
    ));

    const now = new Date().toISOString();
    db.run(
      `UPDATE simulation_storylines
       SET candidates_json = ?, selected_candidate_id = ?, beats_json = ?,
           compressed_turns_json = ?, evidence_gaps_json = ?, updated_at = ?
       WHERE id = ? AND sim_id = ? AND book_id = ?`,
      [
        JSON.stringify(updatedCandidates),
        selectedCandidateId,
        JSON.stringify(beats),
        JSON.stringify(compressedTurns),
        JSON.stringify(evidenceGaps),
        now,
        storylineId,
        simKey,
        bid,
      ]
    );

    const row = db.get('SELECT * FROM simulation_storylines WHERE id = ?', [storylineId]);
    return formatStorylineRow(row);
  } finally {
    runSvc.releaseScopes(scopes, ownerId);
  }
}

module.exports = {
  planSimulationStoryline,
  listSimulationStorylines,
  getSimulationStoryline,
  updateSimulationStoryline,
  detectEvidenceGapsForBeats,
  projectStorylinePayload,
};
