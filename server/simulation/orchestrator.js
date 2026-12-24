// Headless Concordia-style multi-agent simulation orchestrator.
// Separates a Game Master agent (framing observations + resolving turn outcomes into an isolated scratchpad)
// from participating character agents (using the 6-tool read-only 'character' profile + viewerCharacterId),
// with optional critic review (HoLLMwood / Agents' Room). Holds only sim:session:<simId> (and optional branch lock),
// never book:write:<bookId>, so writing chat and chapter edits proceed without contention.
const crypto = require('crypto');
const db = require('../db');
const { runAgentHeadless } = require('../agent/agent');
const runSvc = require('../runtime/run-service');
const runPolicy = require('../chat/run-policy');
const { DomainError } = require('../domain/errors');
const disclosureGate = require('../domain/disclosureGate');
const epistemic = require('../domain/epistemic');
const scenes = require('../domain/scenes');
const { narrativeScope } = require('../domain/narrativeScope');
const { createScratchpad } = require('./scratchpad');

const DEFAULT_TURNS = 3;
const MAX_TURNS = 20;
const DEFAULT_MAX_TURN_RETRIES = 1;
const MAX_TURN_RETRIES_CAP = 3;
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_CACHED_SESSIONS = 100;
const REDACTED_ACTION_TEXT = '[已由视角保密门禁拦截：输出包含该角色未知的受控秘密]';
const VALID_CRITIC_ACTIONS = new Set(['approve', 'steer_next_turn', 'retry_turn', 'pause_for_author']);

let sessionTtlMs = DEFAULT_SESSION_TTL_MS;
let maxCachedSessions = DEFAULT_MAX_CACHED_SESSIONS;

const GM_SYSTEM_PROMPT = `你是故事推演沙盒的「主持人（Game Master）」。
你的职责：
1. 在每回合开始时，根据场景前提与前序回合结果，向参与角色客观描述当前环境、局势与观察到的线索；严格隔离各角色的私人认知，绝不向角色泄露他人私密认知或未见证秘密。
2. 收集各角色的行动与台词提案后，结合世界观、既有正典与二阶心智理论（角色对他人知情/误信/不知情的判断）裁决本回合的合理结果，保持叙事一致；公开裁决正文应仅描述在场公开可见的结果与局势变化，不要复述尚未公开的某角色私人观察或私密秘密。
3. 如本回合产生了值得沉淀到故事台账的人物状态变化或关系变化，可调用 propose_story_event 或 propose_relation_change 工具记录到沙盒暂存区；如本回合出现秘密揭示、误信形成或欺骗行为导致角色一阶/二阶认知变化，请调用 propose_belief_update 工具记录认知更新提案（均只写入沙盒暂存区，不会直接修改正典或 character_beliefs，也不会中断推演）。
4. 回答简洁清晰，使用中文。`;

const ATTRIBUTED_STATUS_LABELS = {
  known: '已知晓',
  suspected: '怀疑',
  false_belief: '误信',
  unknown: '不知情',
};

function buildGmEpistemicCues(bookId, characters, { chapterId = null, branchId = null, storyTimeOrder = null, targetCharacterId = null } = {}) {
  try {
    const charIds = characters.map(c => Number(c.id)).filter(id => Number.isInteger(id) && id > 0);
    if (!charIds.length) return '';
    const charIdSet = new Set(charIds);
    const numericBranchId = branchId != null && /^\d+$/.test(String(branchId)) ? Number(branchId) : null;
    const queryOpts = {
      ...(chapterId != null ? { as_of_chapter_id: chapterId, chapter_id: chapterId } : {}),
      ...(storyTimeOrder != null ? { story_time_order: storyTimeOrder } : {}),
      ...(numericBranchId != null ? { branch_id: numericBranchId } : {}),
    };
    const allSecondOrder = epistemic.getSecondOrderBeliefs(bookId, {
      ...queryOpts,
      ...(targetCharacterId != null ? { character_id: targetCharacterId } : {}),
      latest_only: true,
    });
    const relevantSecondOrder = (allSecondOrder || [])
      .filter(b => charIdSet.has(Number(b.character_id))
        && (b.about_character_id == null || charIdSet.has(Number(b.about_character_id))))
      .slice(0, 8);

    const ironyReport = epistemic.computeDramaticIrony(bookId, {
      ...queryOpts,
      character_ids: charIds,
    });
    const relevantIrony = (ironyReport?.items || [])
      .filter(item => {
        if (targetCharacterId == null) return true;
        const tid = Number(targetCharacterId);
        if (item.irony_type === 'false_second_order_attribution') {
          return Number(item.holder_character_id) === tid || Number(item.about_character_id) === tid;
        }
        if (item.irony_type === 'first_order_false_belief') {
          return Number(item.character_id) === tid;
        }
        return true;
      })
      .slice(0, 6);

    const lines = [];
    if (relevantSecondOrder.length) {
      lines.push('【二阶认知态势（仅主持人可见）】');
      for (const b of relevantSecondOrder) {
        const holder = b.character_name || `#${b.character_id}`;
        const about = b.about_character_name || `#${b.about_character_id}`;
        const attrLabel = ATTRIBUTED_STATUS_LABELS[b.attributed_status] || b.attributed_status || '认知';
        const claim = b.belief_claim || b.fact_key;
        lines.push(`- ${holder}认为${about}${attrLabel}（${b.fact_key}）：${claim}`);
      }
    }
    if (relevantIrony.length) {
      lines.push('【戏剧反讽与信息差提示（仅主持人可见，严禁泄露给不知情角色）】');
      for (const item of relevantIrony) {
        if (item.irony_type === 'false_second_order_attribution') {
          const attrLabel = ATTRIBUTED_STATUS_LABELS[item.attributed_status] || item.attributed_status;
          const actualLabel = ATTRIBUTED_STATUS_LABELS[item.actual_status] || item.actual_status;
          lines.push(`- 认知偏差：${item.holder_name || `#${item.holder_character_id}`}以为${item.about_character_name || `#${item.about_character_id}`}${attrLabel}（${item.fact_key}），实际为${actualLabel}`);
        } else if (item.irony_type === 'first_order_false_belief') {
          lines.push(`- 角色误信：${item.character_name || `#${item.character_id}`}误信「${item.belief_claim || item.fact_key}」`);
        } else if (item.irony_type === 'asymmetric_secret') {
          const knowNames = (item.knowers || []).slice(0, 3).map(k => k.name).join('、');
          const ignNames = (item.ignorant || []).slice(0, 3).map(k => k.name).join('、');
          lines.push(`- 信息差（${item.fact_key}）：知情(${knowNames || '无'}) / 不知情(${ignNames || '无'})`);
        }
      }
    }
    return lines.join('\n');
  } catch (_) {
    return '';
  }
}

const CRITIC_SYSTEM_PROMPT = `你是故事推演沙盒的「剧情评论员（Critic）」。
请审阅当前回合的推演记录，评估人物动机一致性、台词张力、节拍推进与世界观细节（只读分析，不做写操作）。
请输出结构化 JSON 裁决：
{"action":"approve"|"steer_next_turn"|"retry_turn"|"pause_for_author","reason":"简明评审理由","directive":"给下一回合或重试回合的导演指引（approve 时可为空）"}`;

const sessions = new Map(); // simId -> session record

function newSimId() {
  return `sim_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function parsePositiveInt(value) {
  if (typeof value === 'boolean') return null;
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseOptionalFiniteNumber(value) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseBranchId(value) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return null;
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  return trimmed;
}

function parseNumericBranchId(value) {
  const parsed = parseBranchId(value);
  return typeof parsed === 'number' ? parsed : null;
}

function buildSimulationScope(bookId, {
  chapterId = null,
  branchId = null,
  sceneId = null,
  storyTimeOrder = null,
  viewerCharacterId = null,
  epistemicMode = null,
} = {}) {
  let resolvedChapterId = parsePositiveInt(chapterId);
  const resolvedSceneId = parsePositiveInt(sceneId);
  const normalizedBranchId = parseBranchId(branchId);
  const numericBranchId = parseNumericBranchId(normalizedBranchId);
  let explicitStoryTimeOrder = parseOptionalFiniteNumber(storyTimeOrder);

  let sceneRow = null;
  if (resolvedSceneId != null) {
    sceneRow = scenes.getScene(bookId, resolvedSceneId);
    if (resolvedChapterId == null && sceneRow?.chapter_id != null) {
      resolvedChapterId = parsePositiveInt(sceneRow.chapter_id);
    }
    if (explicitStoryTimeOrder == null && sceneRow?.story_time_order !== undefined && sceneRow?.story_time_order !== null) {
      explicitStoryTimeOrder = parseOptionalFiniteNumber(sceneRow.story_time_order);
    }
  }

  const scopeOpts = {};
  if (numericBranchId != null) scopeOpts.branchId = numericBranchId;
  if (resolvedSceneId != null) scopeOpts.sceneId = resolvedSceneId;
  if (explicitStoryTimeOrder != null) scopeOpts.storyTimeOrder = explicitStoryTimeOrder;
  const parsedViewerId = parsePositiveInt(viewerCharacterId);
  if (parsedViewerId != null) scopeOpts.viewerCharacterId = parsedViewerId;
  if (epistemicMode) scopeOpts.epistemicMode = epistemicMode;

  const hasAnyScopeParam = resolvedChapterId != null
    || numericBranchId != null
    || resolvedSceneId != null
    || explicitStoryTimeOrder != null
    || parsedViewerId != null;

  const scope = hasAnyScopeParam
    ? narrativeScope(bookId, resolvedChapterId, null, scopeOpts)
    : null;

  return {
    scope,
    sceneRow,
    chapterId: scope?.chapterId ?? resolvedChapterId ?? null,
    branchId: normalizedBranchId,
    numericBranchId: scope?.branchId ?? numericBranchId ?? null,
    sceneId: scope?.sceneId ?? resolvedSceneId ?? null,
    storyTimeOrder: scope?.storyTimeOrder ?? explicitStoryTimeOrder ?? null,
  };
}

function reconstructTurnObservationsFromEvents(events) {
  const byTurn = new Map();
  if (!Array.isArray(events)) return byTurn;

  for (const evt of events) {
    if (!evt || evt.type !== 'gm_observation' || !evt.payload || typeof evt.payload !== 'object') continue;
    const p = evt.payload;
    const turn = Number(p.turn);
    if (!Number.isInteger(turn) || turn <= 0) continue;
    const attempt = Number.isInteger(Number(p.attempt)) && Number(p.attempt) > 0 ? Number(p.attempt) : 1;
    let turnBucket = byTurn.get(turn);
    if (!turnBucket) {
      turnBucket = { maxAttempt: 0, attempts: new Map() };
      byTurn.set(turn, turnBucket);
    }
    if (attempt > turnBucket.maxAttempt) turnBucket.maxAttempt = attempt;
    let list = turnBucket.attempts.get(attempt);
    if (!list) {
      list = [];
      turnBucket.attempts.set(attempt, list);
    }
    const charId = parsePositiveInt(p.characterId ?? p.character_id);
    const visibility = p.visibility === 'public' ? 'public' : (charId != null ? 'private' : 'unknown');
    list.push({
      characterId: charId,
      characterName: String(p.characterName ?? p.character_name ?? '').trim(),
      visibility,
      text: String(p.text || ''),
      ...(p.modelName !== undefined ? { modelName: p.modelName } : {}),
      ...(p.outcome !== undefined ? { outcome: p.outcome } : {}),
    });
  }

  const result = new Map();
  for (const [turn, bucket] of byTurn.entries()) {
    const rawList = bucket.attempts.get(bucket.maxAttempt) || [];
    // Deduplicate by characterId (keeping latest entry in case attempt wasn't tagged on older events)
    const deduped = [];
    const indexByCharKey = new Map();
    for (const item of rawList) {
      const key = item.visibility === 'public'
        ? `public:${deduped.length}`
        : (item.characterId != null ? `char:${item.characterId}` : `anon:${deduped.length}`);
      if (indexByCharKey.has(key)) {
        deduped[indexByCharKey.get(key)] = item;
      } else {
        indexByCharKey.set(key, deduped.length);
        deduped.push(item);
      }
    }
    result.set(turn, deduped);
  }
  return result;
}

function loadBookAndCharacters(bookId, characterIds) {
  const bid = parsePositiveInt(bookId);
  if (!bid) throw new DomainError('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  const book = db.get('SELECT id, title FROM books WHERE id = ?', [bid]);
  if (!book) throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404, { bookId: bid });

  const rawIds = Array.isArray(characterIds) ? characterIds : [];
  const uniqueIds = [...new Set(rawIds.map(parsePositiveInt).filter(Boolean))];
  if (!uniqueIds.length) {
    throw new DomainError('VALIDATION_ERROR', '至少需要指定一位参与推演的角色', 400, { field: 'characterIds' });
  }
  const chars = [];
  for (const cid of uniqueIds) {
    const row = db.get(
      'SELECT id, book_id, name, role, intro, personality, background, note FROM characters WHERE id = ? AND book_id = ?',
      [cid, bid]
    );
    if (!row) {
      throw new DomainError('CHARACTER_NOT_FOUND', `人物 ${cid} 不存在或不属于书籍 ${bid}`, 404, { characterId: cid, bookId: bid });
    }
    chars.push(row);
  }
  return { book, characters: chars };
}

function buildCharacterSystemPrompt(character, premise, bdiState = null) {
  const lines = [
    `你正在故事推演沙盒中扮演角色「${character.name}」（character_id=${character.id}）。`,
    character.role ? `角色定位：${character.role}` : '',
    character.intro ? `人物简介：${character.intro}` : '',
    character.personality ? `性格特征：${character.personality}` : '',
    character.background ? `背景设定：${character.background}` : '',
    premise ? `当前场景前提：${premise}` : '',
    bdiState ? formatBdiBlock(bdiState) : '',
    '行为规则：',
    '1. 始终以该角色的视角、性格和已知信息思考并提出本回合的行动与台词。',
    '2. 需要查证背景、关系、时间线或线索时，使用你可用的只读角色工具（character profile）；不得尝试直接修改正典。',
    '3. 请以结构化 JSON 输出本回合双通道响应（inner_monologue 仅自己与导演可见，public_action 为在场可见的行动与台词）：',
    '{"inner_monologue":"你的私密内心独白与算计","public_action":"你公开说出的台词与可见动作","bdi_update":{"beliefs":["更新后的认知要点"],"desires":["当前愿望"],"intentions":["下一步意图"],"emotional_state":"当前情绪"}}',
  ].filter(Boolean);
  return lines.join('\n');
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    const s = typeof item === 'string'
      ? item.trim()
      : (item && typeof item === 'object' ? String(item.claim || item.text || item.label || JSON.stringify(item)).trim() : '');
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function formatBdiBlock(bdi) {
  if (!bdi || typeof bdi !== 'object') return '';
  const beliefs = Array.isArray(bdi.beliefs) ? bdi.beliefs : [];
  const desires = Array.isArray(bdi.desires) ? bdi.desires : [];
  const intentions = Array.isArray(bdi.intentions) ? bdi.intentions : [];
  const emotionalState = String(bdi.emotionalState ?? bdi.emotional_state ?? '').trim();
  if (!beliefs.length && !desires.length && !intentions.length && !emotionalState) return '';
  const lines = ['【你的当前心智状态（BDI，仅你本人可见）】'];
  if (beliefs.length) lines.push(`- 认知(Beliefs)：${beliefs.join('；')}`);
  if (desires.length) lines.push(`- 愿望(Desires)：${desires.join('；')}`);
  if (intentions.length) lines.push(`- 意图(Intentions)：${intentions.join('；')}`);
  if (emotionalState) lines.push(`- 情绪(Emotional State)：${emotionalState}`);
  return lines.join('\n');
}

function extractJsonObject(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const candidates = [];
  const fencedRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fencedRegex.exec(text)) !== null) {
    if (match[1] && match[1].trim()) candidates.push(match[1].trim());
  }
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
      // Try next candidate
    }
  }
  return null;
}

function cloneBdi(bdi = null) {
  return {
    beliefs: Array.isArray(bdi?.beliefs) ? [...bdi.beliefs] : [],
    desires: Array.isArray(bdi?.desires) ? [...bdi.desires] : [],
    intentions: Array.isArray(bdi?.intentions) ? [...bdi.intentions] : [],
    emotionalState: String(bdi?.emotionalState ?? bdi?.emotional_state ?? '').trim(),
  };
}

function parseCharacterDualChannelOutput(rawText, prevBdi = null) {
  const baseBdi = cloneBdi(prevBdi);
  const parsed = extractJsonObject(rawText);
  if (parsed && (
    typeof parsed.public_action === 'string'
    || typeof parsed.publicAction === 'string'
    || typeof parsed.inner_monologue === 'string'
    || typeof parsed.innerMonologue === 'string'
    || (parsed.bdi_update && typeof parsed.bdi_update === 'object')
  )) {
    const publicAction = typeof parsed.public_action === 'string'
      ? parsed.public_action
      : (typeof parsed.publicAction === 'string'
        ? parsed.publicAction
        : (typeof parsed.action === 'string' ? parsed.action : ''));
    const innerMonologue = typeof parsed.inner_monologue === 'string'
      ? parsed.inner_monologue
      : (typeof parsed.innerMonologue === 'string' ? parsed.innerMonologue : '');
    const upd = parsed.bdi_update && typeof parsed.bdi_update === 'object'
      ? parsed.bdi_update
      : (parsed.bdiUpdate && typeof parsed.bdiUpdate === 'object' ? parsed.bdiUpdate : {});
    const nextBdi = {
      beliefs: Array.isArray(upd.beliefs) ? normalizeStringList(upd.beliefs) : baseBdi.beliefs,
      desires: Array.isArray(upd.desires) ? normalizeStringList(upd.desires) : baseBdi.desires,
      intentions: Array.isArray(upd.intentions) ? normalizeStringList(upd.intentions) : baseBdi.intentions,
      emotionalState: typeof upd.emotional_state === 'string'
        ? upd.emotional_state.trim()
        : (typeof upd.emotionalState === 'string' ? upd.emotionalState.trim() : baseBdi.emotionalState),
    };
    return {
      structured: true,
      publicAction,
      innerMonologue,
      bdi: nextBdi,
    };
  }
  return {
    structured: false,
    publicAction: String(rawText || ''),
    innerMonologue: '',
    bdi: baseBdi,
  };
}

function normalizeBeatSheet(rawBeats) {
  if (!Array.isArray(rawBeats) || !rawBeats.length) return [];
  const normalized = [];
  rawBeats.forEach((raw, idx) => {
    if (typeof raw === 'string') {
      const text = raw.trim();
      if (!text) return;
      normalized.push({
        id: `beat_${normalized.length + 1}`,
        title: text.slice(0, 48),
        goal: text,
        exitCondition: '',
        maxTurns: 2,
        status: 'pending',
      });
      return;
    }
    if (!raw || typeof raw !== 'object') return;
    const title = String(raw.title || raw.name || `节拍 ${idx + 1}`).trim();
    const goal = String(raw.goal || raw.description || title).trim();
    if (!title && !goal) return;
    const rawMax = parsePositiveInt(raw.maxTurns ?? raw.max_turns);
    normalized.push({
      id: String(raw.id || `beat_${normalized.length + 1}`).trim(),
      title: title || `节拍 ${normalized.length + 1}`,
      goal,
      exitCondition: String(raw.exitCondition ?? raw.exit_condition ?? '').trim(),
      maxTurns: rawMax ? Math.min(MAX_TURNS, rawMax) : 2,
      status: 'pending',
    });
  });
  return normalized;
}

function parseSceneAbstractActToBeats(scene) {
  if (!scene) return [];
  const rawAct = String(scene.abstract_act || '').trim();
  const sceneTitle = String(scene.title || '').trim();
  if (!rawAct) {
    if (!sceneTitle) return [];
    return normalizeBeatSheet([{ id: 'beat_1', title: sceneTitle, goal: sceneTitle, exitCondition: '', maxTurns: 2 }]);
  }
  const segments = rawAct
    .split(/\r?\n|[；;]+/)
    .map(s => s.replace(/^\s*(?:[-*•]|\d+[.)、:：])\s*/, '').trim())
    .filter(Boolean);
  if (segments.length <= 1) {
    return normalizeBeatSheet([{
      id: 'beat_1',
      title: sceneTitle || rawAct.slice(0, 48),
      goal: rawAct,
      exitCondition: '',
      maxTurns: 2,
    }]);
  }
  return normalizeBeatSheet(segments.map((seg, idx) => ({
    id: `beat_${idx + 1}`,
    title: sceneTitle ? `${sceneTitle} · 节拍 ${idx + 1}` : seg.slice(0, 48),
    goal: seg,
    exitCondition: '',
    maxTurns: 2,
  })));
}

function createInitialBeatState(beatSheet) {
  if (!Array.isArray(beatSheet) || !beatSheet.length) return null;
  return {
    currentBeatIndex: 0,
    turnsOnCurrentBeat: 0,
    beats: beatSheet.map(b => ({
      id: b.id,
      title: b.title,
      goal: b.goal,
      exitCondition: b.exitCondition || '',
      maxTurns: b.maxTurns || 2,
      status: 'pending',
      startedTurn: null,
      completedTurn: null,
      reason: null,
    })),
  };
}

function parseBeatVerdict(resolutionText) {
  const parsed = extractJsonObject(resolutionText);
  if (parsed && typeof parsed.beat_status === 'string') {
    const st = parsed.beat_status.trim().toLowerCase();
    if (st === 'completed' || st === 'in_progress') {
      return {
        beat_status: st,
        reason: typeof parsed.reason === 'string' ? parsed.reason.trim() : '',
      };
    }
  }
  return { beat_status: 'in_progress', reason: '' };
}

function parseCriticVerdict(criticText) {
  const parsed = extractJsonObject(criticText);
  if (parsed && typeof parsed.action === 'string') {
    const action = parsed.action.trim().toLowerCase();
    if (VALID_CRITIC_ACTIONS.has(action)) {
      return {
        structured: true,
        action,
        reason: typeof parsed.reason === 'string' ? parsed.reason.trim() : '',
        directive: typeof parsed.directive === 'string' ? parsed.directive.trim() : '',
      };
    }
  }
  return {
    structured: false,
    action: 'approve',
    reason: '',
    directive: '',
  };
}

function formatActiveBeatPrompt(beatState) {
  if (!beatState || !Array.isArray(beatState.beats) || !beatState.beats.length) return '';
  const idx = Number(beatState.currentBeatIndex) || 0;
  const active = beatState.beats[idx];
  if (!active) return '';
  const remaining = Math.max(1, (Number(active.maxTurns) || 2) - (Number(beatState.turnsOnCurrentBeat) || 0));
  return [
    `【当前节拍 (${idx + 1}/${beatState.beats.length})】${active.title} (id=${active.id})`,
    `节拍目标：${active.goal}`,
    active.exitCondition ? `退出条件：${active.exitCondition}` : '',
    `当前节拍剩余回合预算：${remaining}`,
  ].filter(Boolean).join('\n');
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function hasSimulationTables() {
  try {
    return Boolean(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'simulation_sessions'"));
  } catch (_) {
    return false;
  }
}

function hasCharacterStatesTable() {
  try {
    return Boolean(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'simulation_character_states'"));
  } catch (_) {
    return false;
  }
}

function hasExtendedSessionColumns() {
  try {
    return db.all('PRAGMA table_info(simulation_sessions)').some(col => col.name === 'beat_sheet_json');
  } catch (_) {
    return false;
  }
}

function formatCharacterStateRow(row) {
  if (!row) return null;
  return {
    id: row.id != null ? Number(row.id) : null,
    simId: row.sim_id,
    characterId: Number(row.character_id),
    turn: Number(row.turn),
    beliefs: parseJsonSafe(row.beliefs_json, []),
    desires: parseJsonSafe(row.desires_json, []),
    intentions: parseJsonSafe(row.intentions_json, []),
    emotionalState: row.emotional_state || '',
    innerMonologue: row.inner_monologue || '',
    publicAction: row.public_action || '',
    disclosureMeta: parseJsonSafe(row.disclosure_meta_json, {}),
    createdAt: row.created_at,
  };
}

function persistCharacterState(simId, characterId, turn, state) {
  if (!simId || !hasCharacterStatesTable()) return;
  try {
    const now = state.createdAt || new Date().toISOString();
    db.run(
      `INSERT INTO simulation_character_states (
         sim_id, character_id, turn, beliefs_json, desires_json, intentions_json,
         emotional_state, inner_monologue, public_action, disclosure_meta_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sim_id, character_id, turn) DO UPDATE SET
         beliefs_json = excluded.beliefs_json,
         desires_json = excluded.desires_json,
         intentions_json = excluded.intentions_json,
         emotional_state = excluded.emotional_state,
         inner_monologue = excluded.inner_monologue,
         public_action = excluded.public_action,
         disclosure_meta_json = excluded.disclosure_meta_json`,
      [
        String(simId),
        Number(characterId),
        Number(turn),
        JSON.stringify(Array.isArray(state.beliefs) ? state.beliefs : []),
        JSON.stringify(Array.isArray(state.desires) ? state.desires : []),
        JSON.stringify(Array.isArray(state.intentions) ? state.intentions : []),
        String(state.emotionalState ?? state.emotional_state ?? ''),
        String(state.innerMonologue ?? state.inner_monologue ?? ''),
        String(state.publicAction ?? state.public_action ?? ''),
        JSON.stringify(state.disclosureMeta && typeof state.disclosureMeta === 'object' ? state.disclosureMeta : {}),
        now,
      ]
    );
  } catch (_) {
    // Best-effort persistence
  }
}

function loadCharacterStatesFromDb(simId, characterId = null) {
  if (!simId || !hasCharacterStatesTable()) return [];
  try {
    const cid = parsePositiveInt(characterId);
    const rows = cid
      ? db.all(
        'SELECT * FROM simulation_character_states WHERE sim_id = ? AND character_id = ? ORDER BY turn ASC',
        [String(simId), cid]
      )
      : db.all(
        'SELECT * FROM simulation_character_states WHERE sim_id = ? ORDER BY character_id ASC, turn ASC',
        [String(simId)]
      );
    return rows.map(formatCharacterStateRow);
  } catch (_) {
    return [];
  }
}

function groupCharacterStates(rows) {
  const grouped = {};
  for (const row of rows || []) {
    const key = String(row.characterId);
    if (!grouped[key]) grouped[key] = [];
    grouped[key].push(row);
  }
  return grouped;
}

function setSessionCharacterState(session, entry) {
  if (!session.characterStates || typeof session.characterStates !== 'object') {
    session.characterStates = {};
  }
  const key = String(entry.characterId);
  if (!Array.isArray(session.characterStates[key])) {
    session.characterStates[key] = [];
  }
  const list = session.characterStates[key];
  const idx = list.findIndex(item => Number(item.turn) === Number(entry.turn));
  if (idx >= 0) list[idx] = entry;
  else list.push(entry);
  list.sort((a, b) => Number(a.turn) - Number(b.turn));
}

function getLatestCharacterBdi(session, characterId) {
  const list = session?.characterStates?.[String(characterId)];
  if (!Array.isArray(list) || !list.length) {
    return cloneBdi(null);
  }
  return cloneBdi(list[list.length - 1]);
}

function seedInitialCharacterBdi(session, characters, { chapterScope = null, chapterId = null, branchId = null } = {}) {
  const numericBranchId = branchId != null && /^\d+$/.test(String(branchId)) ? Number(branchId) : null;
  for (const char of characters) {
    const existing = session.characterStates?.[String(char.id)] || [];
    if (existing.some(s => Number(s.turn) === 0)) continue;

    const beliefs = [];
    try {
      const state = epistemic.getViewerEpistemicState(session.bookId, char.id, {
        chapterId: chapterScope ? chapterScope.chapterId : chapterId,
        storyTimeOrder: chapterScope ? chapterScope.storyTimeOrder : undefined,
        branchId: numericBranchId,
        allowedIdSet: chapterScope ? chapterScope.allowedIdSet : undefined,
      });
      // Strictly include ONLY knownBeliefs, suspectedBeliefs, falseBeliefs, and secondOrderBeliefs.
      // NEVER include unknownBeliefs or secretKeywords.
      for (const b of (state?.knownBeliefs || [])) {
        const claim = String(b.belief_claim || b.fact_key || '').trim();
        if (claim) beliefs.push(`[已知] ${b.fact_key ? `${b.fact_key}: ` : ''}${claim}`);
      }
      for (const b of (state?.suspectedBeliefs || [])) {
        const claim = String(b.belief_claim || b.fact_key || '').trim();
        if (claim) beliefs.push(`[怀疑] ${b.fact_key ? `${b.fact_key}: ` : ''}${claim}`);
      }
      for (const b of (state?.falseBeliefs || [])) {
        const claim = String(b.belief_claim || b.fact_key || '').trim();
        if (claim) beliefs.push(`[确信] ${b.fact_key ? `${b.fact_key}: ` : ''}${claim}`);
      }
      for (const b of (state?.secondOrderBeliefs || [])) {
        const about = b.about_character_name || (b.about_character_id ? `#${b.about_character_id}` : '');
        const attrLabel = ATTRIBUTED_STATUS_LABELS[b.attributed_status] || b.attributed_status || '认知';
        const claim = String(b.belief_claim || b.fact_key || '').trim();
        if (claim) beliefs.push(`[他人认知] 认为${about}${attrLabel}(${b.fact_key || ''}): ${claim}`);
      }
    } catch (_) {
      // Epistemic seeding is best-effort
    }

    const turn0 = {
      simId: session.id,
      characterId: Number(char.id),
      turn: 0,
      beliefs: normalizeStringList(beliefs),
      desires: [],
      intentions: [],
      emotionalState: '',
      innerMonologue: '',
      publicAction: '',
      disclosureMeta: {},
      createdAt: new Date().toISOString(),
    };
    setSessionCharacterState(session, turn0);
    persistCharacterState(session.id, char.id, 0, turn0);
  }
}

function persistSession(session) {
  if (!session || !hasSimulationTables()) return;
  try {
    const now = new Date().toISOString();
    if (hasExtendedSessionColumns()) {
      db.run(
        `INSERT INTO simulation_sessions (
           id, book_id, book_title, premise, characters_json, turns, current_turn,
           chapter_id, branch_id, scene_id, beat_sheet_json, beat_state_json, steering_queue_json,
           model_overrides_json, budgets_json, include_critic,
           status, reason, error, critic_notes, scratchpad_json, events_json,
           created_at, updated_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           turns = excluded.turns,
           current_turn = excluded.current_turn,
           scene_id = excluded.scene_id,
           beat_sheet_json = excluded.beat_sheet_json,
           beat_state_json = excluded.beat_state_json,
           steering_queue_json = excluded.steering_queue_json,
           status = excluded.status,
           reason = excluded.reason,
           error = excluded.error,
           critic_notes = excluded.critic_notes,
           scratchpad_json = excluded.scratchpad_json,
           events_json = excluded.events_json,
           updated_at = excluded.updated_at,
           finished_at = excluded.finished_at`,
        [
          session.id,
          session.bookId,
          session.bookTitle || '',
          session.premise || '',
          JSON.stringify(session.characters || []),
          session.turns,
          session.currentTurn,
          session.chapterId ?? null,
          session.branchId ?? null,
          session.sceneId ?? null,
          JSON.stringify(session.beatSheet || []),
          JSON.stringify(session.beatState || {}),
          JSON.stringify(session.steeringQueue || []),
          JSON.stringify(session.modelOverrides || {}),
          JSON.stringify(session.budgets || {}),
          session.includeCritic ? 1 : 0,
          session.status,
          session.reason ?? null,
          session.error ?? null,
          session.criticNotes ?? null,
          JSON.stringify(session.scratchpad.snapshot()),
          JSON.stringify(session.events || []),
          session.createdAt,
          now,
          session.finishedAt ?? null,
        ]
      );
      return;
    }
    db.run(
      `INSERT INTO simulation_sessions (
         id, book_id, book_title, premise, characters_json, turns, current_turn,
         chapter_id, branch_id, model_overrides_json, budgets_json, include_critic,
         status, reason, error, critic_notes, scratchpad_json, events_json,
         created_at, updated_at, finished_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         turns = excluded.turns,
         current_turn = excluded.current_turn,
         status = excluded.status,
         reason = excluded.reason,
         error = excluded.error,
         critic_notes = excluded.critic_notes,
         scratchpad_json = excluded.scratchpad_json,
         events_json = excluded.events_json,
         updated_at = excluded.updated_at,
         finished_at = excluded.finished_at`,
      [
        session.id,
        session.bookId,
        session.bookTitle || '',
        session.premise || '',
        JSON.stringify(session.characters || []),
        session.turns,
        session.currentTurn,
        session.chapterId ?? null,
        session.branchId ?? null,
        JSON.stringify(session.modelOverrides || {}),
        JSON.stringify(session.budgets || {}),
        session.includeCritic ? 1 : 0,
        session.status,
        session.reason ?? null,
        session.error ?? null,
        session.criticNotes ?? null,
        JSON.stringify(session.scratchpad.snapshot()),
        JSON.stringify(session.events || []),
        session.createdAt,
        now,
        session.finishedAt ?? null,
      ]
    );
  } catch (_) {
    // Best-effort persistence (e.g. if DB was closed during test teardown)
  }
}

function persistTurn(simId, turnEntry) {
  if (!simId || !turnEntry || !hasSimulationTables()) return;
  try {
    db.run(
      `INSERT INTO simulation_turns (
         sim_id, turn, observation, actions_json, resolution,
         gm_model_name, gm_tool_events_json, outcome_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sim_id, turn) DO UPDATE SET
         observation = excluded.observation,
         actions_json = excluded.actions_json,
         resolution = excluded.resolution,
         gm_model_name = excluded.gm_model_name,
         gm_tool_events_json = excluded.gm_tool_events_json,
         outcome_json = excluded.outcome_json`,
      [
        simId,
        turnEntry.turn,
        turnEntry.observation || '',
        JSON.stringify(turnEntry.actions || []),
        turnEntry.resolution || '',
        turnEntry.gmModelName ?? null,
        JSON.stringify(turnEntry.gmToolEvents || []),
        turnEntry.outcome !== undefined ? JSON.stringify(turnEntry.outcome) : null,
        new Date().toISOString(),
      ]
    );
  } catch (_) {
    // Best-effort persistence
  }
}

function loadTurnsFromDb(simId, events = null) {
  if (!hasSimulationTables()) return [];
  try {
    const rows = db.all(
      'SELECT * FROM simulation_turns WHERE sim_id = ? ORDER BY turn ASC',
      [simId]
    );
    const obsByTurn = Array.isArray(events) && events.length
      ? reconstructTurnObservationsFromEvents(events)
      : new Map();
    return rows.map(row => {
      const turnNum = Number(row.turn);
      const reconstructedObs = obsByTurn.get(turnNum);
      return {
        turn: turnNum,
        observation: row.observation || '',
        ...(reconstructedObs && reconstructedObs.length ? { observations: reconstructedObs } : {}),
        actions: parseJsonSafe(row.actions_json, []),
        resolution: row.resolution || '',
        gmModelName: row.gm_model_name ?? undefined,
        gmToolEvents: parseJsonSafe(row.gm_tool_events_json, []),
        outcome: parseJsonSafe(row.outcome_json, null),
      };
    });
  } catch (_) {
    return [];
  }
}

function hydrateSessionFromDb(simId) {
  if (!simId || !hasSimulationTables()) return null;
  let row;
  try {
    row = db.get('SELECT * FROM simulation_sessions WHERE id = ?', [String(simId)]);
  } catch (_) {
    return null;
  }
  if (!row) return null;
  const characters = parseJsonSafe(row.characters_json, []);
  const modelOverrides = parseJsonSafe(row.model_overrides_json, {});
  const budgets = parseJsonSafe(row.budgets_json, {});
  const scratchpadState = parseJsonSafe(row.scratchpad_json, null);
  const events = parseJsonSafe(row.events_json, []);
  const transcript = loadTurnsFromDb(row.id, events);
  const beatSheet = parseJsonSafe(row.beat_sheet_json, []);
  const rawBeatState = parseJsonSafe(row.beat_state_json, null);
  const beatState = rawBeatState && Array.isArray(rawBeatState.beats) && rawBeatState.beats.length ? rawBeatState : null;
  const steeringQueue = parseJsonSafe(row.steering_queue_json, []);
  const characterStates = groupCharacterStates(loadCharacterStatesFromDb(row.id));

  const session = createSessionObject({
    simId: row.id,
    book: { id: Number(row.book_id), title: row.book_title || '' },
    characters,
    premise: row.premise || '',
    turns: Number(row.turns) || DEFAULT_TURNS,
    chapterId: row.chapter_id != null ? Number(row.chapter_id) : null,
    branchId: parseBranchId(row.branch_id),
    sceneId: row.scene_id != null ? Number(row.scene_id) : parsePositiveInt(scratchpadState?.sceneId),
    storyTimeOrder: parseOptionalFiniteNumber(scratchpadState?.storyTimeOrder),
    beatSheet,
    beatState,
    steeringQueue,
    characterStates,
    modelOverrides,
    budgets,
    includeCritic: Boolean(row.include_critic),
    initialScratchpad: scratchpadState,
  });
  session.currentTurn = Number(row.current_turn) || 0;
  session.status = row.status || 'finished';
  session.reason = row.reason ?? null;
  session.error = row.error ?? null;
  session.criticNotes = row.critic_notes ?? null;
  session.createdAt = row.created_at;
  session.finishedAt = row.finished_at ?? null;
  session.transcript.push(...transcript);
  session.events.push(...events);
  session.lastAccessedAt = Date.now();
  sessions.set(session.id, session);
  return session;
}

function sessionRowToJSON(row) {
  const events = parseJsonSafe(row.events_json, []);
  const transcript = loadTurnsFromDb(row.id, events);
  const beatSheet = parseJsonSafe(row.beat_sheet_json, []);
  const rawBeatState = parseJsonSafe(row.beat_state_json, null);
  const beatState = rawBeatState && Array.isArray(rawBeatState.beats) && rawBeatState.beats.length ? rawBeatState : null;
  const steeringQueue = parseJsonSafe(row.steering_queue_json, []);
  const characterStates = groupCharacterStates(loadCharacterStatesFromDb(row.id));
  const scratchpad = parseJsonSafe(row.scratchpad_json, {
    simId: row.id,
    bookId: Number(row.book_id),
    branchId: parseBranchId(row.branch_id),
    chapterId: row.chapter_id != null ? Number(row.chapter_id) : null,
    sceneId: row.scene_id != null ? Number(row.scene_id) : null,
    storyTimeOrder: null,
    mutations: [],
    proposals: [],
    notes: [],
  });
  return {
    id: row.id,
    bookId: Number(row.book_id),
    bookTitle: row.book_title || '',
    premise: row.premise || '',
    characters: parseJsonSafe(row.characters_json, []),
    turns: Number(row.turns) || DEFAULT_TURNS,
    currentTurn: Number(row.current_turn) || 0,
    chapterId: row.chapter_id != null ? Number(row.chapter_id) : null,
    branchId: parseBranchId(row.branch_id),
    sceneId: row.scene_id != null ? Number(row.scene_id) : parsePositiveInt(scratchpad?.sceneId),
    storyTimeOrder: parseOptionalFiniteNumber(scratchpad?.storyTimeOrder),
    beatSheet,
    beatState,
    steeringQueue,
    characterStates,
    status: row.status,
    reason: row.reason ?? null,
    error: row.error ?? null,
    criticNotes: row.critic_notes ?? null,
    createdAt: row.created_at,
    finishedAt: row.finished_at ?? null,
    transcript,
    scratchpad,
    eventCount: events.length,
  };
}

function evictExpiredSessions(now = Date.now()) {
  let evicted = 0;
  for (const [id, session] of sessions.entries()) {
    if (session.status === 'running' || session.subscribers.size > 0) continue;
    const anchor = session.lastAccessedAt
      || Date.parse(session.finishedAt || session.createdAt)
      || 0;
    if (now - anchor >= sessionTtlMs) {
      persistSession(session);
      sessions.delete(id);
      evicted += 1;
    }
  }
  if (sessions.size > maxCachedSessions) {
    const evictable = [];
    for (const [id, session] of sessions.entries()) {
      if (session.status === 'running' || session.subscribers.size > 0) continue;
      const anchor = session.lastAccessedAt
        || Date.parse(session.finishedAt || session.createdAt)
        || 0;
      evictable.push({ id, session, anchor });
    }
    evictable.sort((a, b) => a.anchor - b.anchor);
    for (const item of evictable) {
      if (sessions.size <= maxCachedSessions) break;
      persistSession(item.session);
      sessions.delete(item.id);
      evicted += 1;
    }
  }
  return evicted;
}

function setSessionTtlMs(ms) {
  const val = Number(ms);
  sessionTtlMs = Number.isFinite(val) && val >= 0 ? val : DEFAULT_SESSION_TTL_MS;
}

function setMaxCachedSessions(limit) {
  const val = Number(limit);
  maxCachedSessions = Number.isInteger(val) && val >= 0 ? val : DEFAULT_MAX_CACHED_SESSIONS;
}

function hasInMemorySession(simId) {
  return sessions.has(String(simId || ''));
}

function createSessionObject({
  simId, book, characters, premise, turns, chapterId, branchId,
  sceneId = null, storyTimeOrder = null, beatSheet = [], beatState = null, steeringQueue = [], characterStates = {},
  modelOverrides, budgets, includeCritic, maxTurnRetries = DEFAULT_MAX_TURN_RETRIES, initialScratchpad = null,
}) {
  const controller = new AbortController();
  const normalizedBranchId = parseBranchId(branchId);
  const normalizedStoryTimeOrder = parseOptionalFiniteNumber(storyTimeOrder);
  const scratchpad = createScratchpad({
    simId,
    bookId: book.id,
    branchId: normalizedBranchId,
    chapterId,
    sceneId,
    storyTimeOrder: normalizedStoryTimeOrder,
    initialState: initialScratchpad,
  });
  const events = [];
  const subscribers = new Set();
  const transcript = [];

  const session = {
    id: simId,
    bookId: book.id,
    bookTitle: book.title,
    premise: String(premise || '').trim(),
    characters: characters.map(c => ({ id: c.id, name: c.name, role: c.role || '' })),
    turns,
    currentTurn: 0,
    chapterId,
    branchId: normalizedBranchId,
    sceneId: sceneId ?? null,
    storyTimeOrder: normalizedStoryTimeOrder,
    beatSheet: Array.isArray(beatSheet) ? beatSheet : [],
    beatState: beatState || null,
    steeringQueue: Array.isArray(steeringQueue) ? [...steeringQueue] : [],
    characterStates: characterStates && typeof characterStates === 'object' ? { ...characterStates } : {},
    modelOverrides: modelOverrides || {},
    budgets,
    includeCritic: Boolean(includeCritic),
    maxTurnRetries,
    status: 'running',
    reason: null,
    error: null,
    criticNotes: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
    lastAccessedAt: Date.now(),
    transcript,
    events,
    scratchpad,
    controller,
    subscribers,
    promise: null,
  };

  session.emit = (type, payload = {}) => {
    const isEphemeral = (type === 'agent_event' && payload && payload.type === 'text_delta')
      || type === 'text_delta';
    const evt = {
      seq: isEphemeral ? events.length : events.length + 1,
      ...(isEphemeral ? { ephemeral: true } : {}),
      simId,
      type,
      payload,
      createdAt: new Date().toISOString(),
    };
    if (!isEphemeral) {
      events.push(evt);
    }
    for (const listener of [...subscribers]) {
      try { listener(evt); } catch (_) { /* 单个订阅者异常不影响推演 */ }
    }
    return evt;
  };

  session.toJSON = () => ({
    id: session.id,
    bookId: session.bookId,
    bookTitle: session.bookTitle,
    premise: session.premise,
    characters: session.characters,
    turns: session.turns,
    currentTurn: session.currentTurn,
    chapterId: session.chapterId,
    branchId: session.branchId,
    sceneId: session.sceneId,
    storyTimeOrder: session.storyTimeOrder ?? null,
    beatSheet: session.beatSheet,
    beatState: session.beatState,
    steeringQueue: session.steeringQueue,
    characterStates: session.characterStates,
    status: session.status,
    reason: session.reason,
    error: session.error,
    criticNotes: session.criticNotes,
    createdAt: session.createdAt,
    finishedAt: session.finishedAt,
    transcript: session.transcript,
    scratchpad: session.scratchpad.snapshot(),
    eventCount: session.events.length,
  });

  return session;
}

function executeSimulationLoop(session, {
  book,
  characters,
  runner,
  scopes,
  ownerId,
  startTurn = 1,
  gateConfig = {},
  chapterScope = null,
  maxTurnRetries = DEFAULT_MAX_TURN_RETRIES,
  isResume = false,
}) {
  const simId = session.id;
  const premise = session.premise;
  const chapterId = chapterScope?.chapterId ?? session.chapterId ?? null;
  const branchId = session.branchId ?? null;
  const numericBranchId = chapterScope?.branchId ?? parseNumericBranchId(branchId);
  const sceneId = chapterScope?.sceneId ?? session.sceneId ?? null;
  const storyTimeOrder = chapterScope?.storyTimeOrder ?? session.storyTimeOrder ?? null;
  const modelOverrides = session.modelOverrides || {};
  const budgets = session.budgets || {
    maxSteps: runPolicy.DEFAULT_MAX_STEPS,
    maxResultChars: runPolicy.DEFAULT_MAX_RESULT_CHARS,
    maxDurationMs: runPolicy.DEFAULT_MAX_DURATION_MS,
    turnMaxDurationMs: runPolicy.DEFAULT_MAX_DURATION_MS,
  };
  const maxDisclosureRetries = Number.isInteger(gateConfig.maxRetries) && gateConfig.maxRetries >= 0
    ? gateConfig.maxRetries
    : 1;
  const sessionStartedAt = Date.now();
  const isTimedOut = () => (Date.now() - sessionStartedAt) >= budgets.maxDurationMs;
  const remainingMs = () => Math.max(1, budgets.maxDurationMs - (Date.now() - sessionStartedAt));

  const handleRunnerOutcome = (result, turn) => {
    const outcome = result && result.outcome && typeof result.outcome === 'object' ? result.outcome : null;
    const status = outcome ? outcome.status : null;
    if (session.controller.signal.aborted || status === 'cancelled') {
      session.status = 'cancelled';
      session.reason = (outcome && outcome.reason) || 'user_cancelled';
      session.emit('simulation_cancelled', { turn, reason: session.reason });
      return true;
    }
    if (status === 'paused') {
      session.status = 'paused';
      session.reason = (outcome && outcome.reason) || 'paused';
      session.emit('simulation_paused', { turn, reason: session.reason });
      return true;
    }
    if (status === 'failed') {
      session.status = 'failed';
      session.reason = (outcome && outcome.reason) || 'runner_failed';
      session.error = (outcome && (outcome.error || outcome.message))
        || (result && result.error)
        || session.reason;
      session.emit('simulation_error', { turn, code: session.reason, message: session.error });
      return true;
    }
    return false;
  };

  return (async () => {
    if (isResume) {
      session.emit('simulation_resumed', {
        bookId: book.id,
        fromTurn: startTurn,
        turns: session.turns,
        characters: session.characters,
        scopes,
      });
    } else {
      session.emit('simulation_started', {
        bookId: book.id,
        turns: session.turns,
        characters: session.characters,
        scopes,
      });
    }

    try {
      // Seed Turn 0 BDI snapshot from read-only epistemic state before Turn 1.
      seedInitialCharacterBdi(session, characters, { chapterScope, chapterId, branchId });

      const historySummary = session.transcript.map(
        t => `第 ${t.turn} 回合：${String(t.resolution || '').slice(0, 300)}`
      );

      for (let turn = startTurn; turn <= session.turns; turn += 1) {
        if (session.controller.signal.aborted) {
          session.status = 'cancelled';
          session.reason = 'user_cancelled';
          session.emit('simulation_cancelled', { turn, reason: session.reason });
          return session.toJSON();
        }
        if (isTimedOut()) {
          session.status = 'paused';
          session.reason = 'time_budget';
          session.emit('simulation_paused', { turn, reason: session.reason });
          return session.toJSON();
        }

        session.currentTurn = turn;
        session.emit('turn_started', { turn });

        // Activate current beat if beatSheet is present.
        let activeBeat = null;
        if (session.beatState && Array.isArray(session.beatState.beats)) {
          const idx = Number(session.beatState.currentBeatIndex) || 0;
          if (idx < session.beatState.beats.length) {
            activeBeat = session.beatState.beats[idx];
            if (activeBeat.status === 'pending') {
              activeBeat.status = 'active';
              activeBeat.startedTurn = turn;
              session.emit('beat_started', {
                turn,
                beatIndex: idx,
                beat: { ...activeBeat },
              });
              persistSession(session);
            }
          }
        }

        // Drain queued steering directives once for this turn.
        const drainedSteering = session.steeringQueue.length ? [...session.steeringQueue] : [];
        if (drainedSteering.length) {
          session.steeringQueue.length = 0;
          persistSession(session);
        }

        const turnContext = {
          bookId: book.id,
          chapterId,
          branchId: numericBranchId,
          sceneId,
          storyTimeOrder,
          narrativeScope: chapterScope,
          sessionId: `sim:${simId}`,
          turn,
        };

        let retryDirective = '';
        for (let turnRetry = 0; ; turnRetry += 1) {
          const activeDirectives = [
            ...drainedSteering.map(item => `[${item.source === 'critic' ? '评论员' : '导演'}指令] ${item.text}`),
            ...(retryDirective ? [`[本回合重试修正指令] ${retryDirective}`] : []),
          ];
          const steeringBlock = activeDirectives.length
            ? `【导演/评论员即时指令】\n${activeDirectives.join('\n')}`
            : '';
          const beatPromptBlock = formatActiveBeatPrompt(session.beatState);

          // Step 1: Game Master frames private per-character observations for this turn.
          const observations = [];
          const observationsByCharId = new Map();
          const gmObsToolEvents = [];
          for (const char of characters) {
            if (session.controller.signal.aborted) {
              session.status = 'cancelled';
              session.reason = 'user_cancelled';
              session.emit('simulation_cancelled', { turn, reason: session.reason });
              return session.toJSON();
            }
            if (isTimedOut()) {
              session.status = 'paused';
              session.reason = 'time_budget';
              session.emit('simulation_paused', { turn, reason: session.reason });
              return session.toJSON();
            }

            const gmObsEpistemicCues = buildGmEpistemicCues(book.id, characters, {
              chapterId,
              branchId: numericBranchId,
              storyTimeOrder,
              targetCharacterId: char.id,
            });
            const obsPrompt = [
              `【场景前提】${premise}`,
              `【目标视角角色】${char.name}(id=${char.id})`,
              `【参与角色】${characters.map(c => `${c.name}(id=${c.id})`).join('、')}`,
              beatPromptBlock,
              steeringBlock,
              gmObsEpistemicCues,
              historySummary.length ? `【前序回合摘要】\n${historySummary.join('\n')}` : '【前序回合摘要】本回合为第 1 回合。',
              `请作为主持人（Game Master），仅从「${char.name}」的视角描述第 ${turn} 回合该角色能够观察到的当前局面与线索；不得向其泄露其他角色的私密认知或未见证的秘密。`,
            ].filter(Boolean).join('\n\n');

            const gmObsResult = await runner(
              [{ role: 'user', content: obsPrompt }],
              {
                role: 'game_master',
                systemPrompt: GM_SYSTEM_PROMPT,
                modelOverride: modelOverrides.game_master,
                toolProfile: 'agent',
                autonomyMode: 'sandbox',
                targetCharacterId: char.id,
                chapterId,
                branchId: numericBranchId,
                sceneId,
                storyTimeOrder,
                narrativeScope: chapterScope,
                scratchpad: session.scratchpad,
                maxSteps: budgets.maxSteps,
                maxResultChars: budgets.maxResultChars,
                watchdogMs: Math.min(budgets.turnMaxDurationMs, remainingMs()),
                signal: session.controller.signal,
                turn,
                onEvent: (evt) => session.emit('agent_event', { turn, phase: 'observation', characterId: char.id, ...evt }),
              },
              turnContext
            );

            if (handleRunnerOutcome(gmObsResult, turn)) {
              return session.toJSON();
            }

            const charObsText = gmObsResult.finalContent || gmObsResult.text || '';
            observationsByCharId.set(char.id, charObsText);
            observations.push({
              characterId: char.id,
              characterName: char.name,
              visibility: 'private',
              text: charObsText,
              modelName: gmObsResult.modelName,
              outcome: gmObsResult.outcome,
            });
            if (Array.isArray(gmObsResult.toolEvents)) {
              gmObsToolEvents.push(...gmObsResult.toolEvents);
            }
            session.emit('gm_observation', {
              turn,
              attempt: turnRetry + 1,
              characterId: char.id,
              characterName: char.name,
              visibility: 'private',
              text: charObsText,
              modelName: gmObsResult.modelName,
              outcome: gmObsResult.outcome,
            });
          }

          const observationText = observations.length === 1
            ? observations[0].text
            : observations.map(o => `${o.characterName}：${o.text}`).join('\n');

          // Step 2: Each participating character queries canon via 'character' profile and proposes
          // dual-channel output (private inner_monologue + public_action + bdi_update) based ONLY on
          // their own private GM observation and their own latest persisted BDI snapshot.
          const actions = [];
          const pendingBdiRows = [];
          for (const char of characters) {
            if (session.controller.signal.aborted) {
              session.status = 'cancelled';
              session.reason = 'user_cancelled';
              session.emit('simulation_cancelled', { turn, reason: session.reason });
              return session.toJSON();
            }
            if (isTimedOut()) {
              session.status = 'paused';
              session.reason = 'time_budget';
              session.emit('simulation_paused', { turn, reason: session.reason });
              return session.toJSON();
            }

            const prevBdi = getLatestCharacterBdi(session, char.id);
            const charBdiBlock = formatBdiBlock(prevBdi);
            const charObservation = observationsByCharId.get(char.id) || '';
            const charPrompt = [
              charBdiBlock,
              `【第 ${turn} 回合·你的私人观察】\n${charObservation}`,
              `请以「${char.name}」的身份思考并输出你的内心独白（inner_monologue）、公开行动与台词（public_action）及心智状态更新（bdi_update）。`,
            ].filter(Boolean).join('\n\n');

            const promptMessages = [{ role: 'user', content: charPrompt }];
            let charResult = null;
            let parsedDual = null;
            let candidateAction = '';
            let innerMonologue = '';
            let updatedBdi = cloneBdi(prevBdi);
            let verification = null;
            let monologueAudit = null;
            let attempts = 0;
            let redacted = false;

            const charScopeInfo = buildSimulationScope(book.id, {
              chapterId,
              branchId: numericBranchId,
              sceneId,
              storyTimeOrder,
              viewerCharacterId: char.id,
              epistemicMode: 'pov',
            });
            const charTurnContext = {
              ...turnContext,
              chapterId: charScopeInfo.chapterId,
              branchId: charScopeInfo.numericBranchId,
              sceneId: charScopeInfo.sceneId,
              storyTimeOrder: charScopeInfo.storyTimeOrder,
              viewerCharacterId: char.id,
              epistemicMode: 'pov',
              narrativeScope: charScopeInfo.scope,
            };

            for (let attempt = 0; attempt <= maxDisclosureRetries; attempt += 1) {
              attempts = attempt + 1;
              charResult = await runner(
                promptMessages,
                {
                  role: 'character',
                  systemPrompt: buildCharacterSystemPrompt(char, premise, prevBdi),
                  modelOverride: modelOverrides.character,
                  toolProfile: 'character',
                  autonomyMode: 'sandbox',
                  chapterId: charScopeInfo.chapterId,
                  branchId: charScopeInfo.numericBranchId,
                  sceneId: charScopeInfo.sceneId,
                  storyTimeOrder: charScopeInfo.storyTimeOrder,
                  viewerCharacterId: char.id,
                  epistemicMode: 'pov',
                  narrativeScope: charScopeInfo.scope,
                  scratchpad: session.scratchpad,
                  maxSteps: budgets.maxSteps,
                  maxResultChars: budgets.maxResultChars,
                  watchdogMs: Math.min(budgets.turnMaxDurationMs, remainingMs()),
                  signal: session.controller.signal,
                  turn,
                  actor: `character:${char.id}`,
                  onEvent: (evt) => session.emit('agent_event', { turn, phase: 'character_action', characterId: char.id, ...evt }),
                },
                charTurnContext
              );

              if (handleRunnerOutcome(charResult, turn)) {
                return session.toJSON();
              }

              const rawContent = charResult.finalContent || charResult.text || '';
              parsedDual = parseCharacterDualChannelOutput(rawContent, prevBdi);
              candidateAction = parsedDual.publicAction;
              innerMonologue = parsedDual.innerMonologue;
              updatedBdi = parsedDual.bdi;

              const peerListenerIds = characters
                .filter(c => Number(c.id) !== Number(char.id))
                .map(c => Number(c.id));
              // Strict epistemic isolation: blocking disclosure gate validates ONLY public_action.
              verification = await disclosureGate.verifyDisclosure(book.id, char.id, candidateAction, {
                chapterId,
                storyTimeOrder: storyTimeOrder ?? undefined,
                branchId: numericBranchId,
                allowedIdSet: chapterScope ? chapterScope.allowedIdSet : undefined,
                listenerCharacterIds: peerListenerIds,
                enableLlmCheck: Boolean(gateConfig.enableLlmCheck),
                llmVerifier: typeof gateConfig.llmVerifier === 'function' ? gateConfig.llmVerifier : undefined,
              });

              if (verification.passed) {
                if (attempt > 0) {
                  session.emit('disclosure_gate', {
                    turn,
                    characterId: char.id,
                    characterName: char.name,
                    attempt: attempts,
                    blocked: false,
                    outcome: 'passed_after_retry',
                    stage: verification.stage,
                    leakedFactIds: [],
                    violationTypes: [],
                    violations: [],
                  });
                }
                break;
              }

              const canRetry = attempt < maxDisclosureRetries && !session.controller.signal.aborted && !isTimedOut();
              const violationTypes = [...new Set((verification.violations || []).map(v => v.violationType || 'first_order_leak'))];
              session.emit('disclosure_gate', {
                turn,
                characterId: char.id,
                characterName: char.name,
                attempt: attempts,
                blocked: true,
                outcome: canRetry ? 'retry' : 'redacted',
                stage: verification.stage,
                leakedFactIds: verification.leakedFactIds,
                violationTypes,
                violations: verification.violations,
              });

              if (canRetry) {
                const violationSummary = (verification.violations || []).length
                  ? verification.violations.map(v => `${v.factId} (${v.violationType || 'first_order_leak'})`).join(', ')
                  : verification.leakedFactIds.join(', ');
                const feedback = `上次输出触发了视角保密门禁（违规项：${violationSummary}）。请仅依据「${char.name}」亲历或已知的信息并遵守对在场听众的隐瞒边界重写本回合的行动与台词，不要提及、暗示或预设未见证的事件与保密关系。`;
                promptMessages.push(
                  { role: 'assistant', content: rawContent },
                  { role: 'user', content: feedback }
                );
              } else {
                redacted = true;
                candidateAction = REDACTED_ACTION_TEXT;
              }
            }

            if (session.controller.signal.aborted) {
              session.status = 'cancelled';
              session.reason = 'user_cancelled';
              session.emit('simulation_cancelled', { turn, reason: session.reason });
              return session.toJSON();
            }

            // Non-blocking disclosure audit on inner_monologue (1st-order only; no peer listeners).
            if (innerMonologue && innerMonologue.trim()) {
              try {
                const audit = await disclosureGate.verifyDisclosure(book.id, char.id, innerMonologue, {
                  chapterId,
                  storyTimeOrder: storyTimeOrder ?? undefined,
                  branchId: numericBranchId,
                  allowedIdSet: chapterScope ? chapterScope.allowedIdSet : undefined,
                  listenerCharacterIds: [],
                  enableLlmCheck: Boolean(gateConfig.enableLlmCheck),
                  llmVerifier: typeof gateConfig.llmVerifier === 'function' ? gateConfig.llmVerifier : undefined,
                });
                monologueAudit = {
                  passed: Boolean(audit.passed),
                  blocked: Boolean(audit.blocked),
                  stage: audit.stage || null,
                  leakedFactIds: Array.isArray(audit.leakedFactIds) ? audit.leakedFactIds : [],
                  violations: Array.isArray(audit.violations) ? audit.violations : [],
                };
              } catch (_) {
                monologueAudit = null;
              }
            }

            const disclosureMeta = {
              publicAction: {
                passed: Boolean(verification && verification.passed),
                redacted,
                attempts,
                leakedFactIds: verification && verification.blocked ? verification.leakedFactIds : [],
              },
              ...(monologueAudit ? { innerMonologue: monologueAudit } : {}),
            };

            const bdiRecord = {
              simId,
              characterId: Number(char.id),
              characterName: char.name,
              turn,
              beliefs: updatedBdi.beliefs,
              desires: updatedBdi.desires,
              intentions: updatedBdi.intentions,
              emotionalState: updatedBdi.emotionalState,
              innerMonologue,
              publicAction: candidateAction,
              disclosureMeta,
              createdAt: new Date().toISOString(),
            };
            pendingBdiRows.push(bdiRecord);

            const actionRecord = {
              characterId: char.id,
              characterName: char.name,
              action: candidateAction,
              innerMonologue,
              bdiState: {
                beliefs: updatedBdi.beliefs,
                desires: updatedBdi.desires,
                intentions: updatedBdi.intentions,
                emotionalState: updatedBdi.emotionalState,
              },
              modelName: charResult.modelName,
              toolEvents: charResult.toolEvents || [],
              outcome: charResult.outcome,
              disclosure: {
                passed: Boolean(verification && verification.passed),
                redacted,
                attempts,
                leakedFactIds: verification && verification.blocked ? verification.leakedFactIds : [],
                ...(monologueAudit ? { innerMonologueWarning: Boolean(monologueAudit.blocked), innerMonologueLeakedFactIds: monologueAudit.leakedFactIds } : {}),
              },
            };
            actions.push(actionRecord);
            session.emit('character_action', {
              turn,
              characterId: char.id,
              characterName: char.name,
              action: actionRecord.action,
              innerMonologue: actionRecord.innerMonologue,
              bdiState: actionRecord.bdiState,
              monologueDisclosureWarning: Boolean(monologueAudit && monologueAudit.blocked),
              modelName: actionRecord.modelName,
              toolCount: actionRecord.toolEvents.length,
              redacted,
            });
          }

          if (session.controller.signal.aborted) {
            session.status = 'cancelled';
            session.reason = 'user_cancelled';
            session.emit('simulation_cancelled', { turn, reason: session.reason });
            return session.toJSON();
          }

          // Step 3: Game Master resolves the turn outcome and emits any sandboxed state deltas.
          // STRICT EPISTEMIC ISOLATION: resolvePrompt receives ONLY public action (a.action),
          // NEVER any character's innerMonologue or private BDI.
          const gmResolveEpistemicCues = buildGmEpistemicCues(book.id, characters, {
            chapterId,
            branchId: numericBranchId,
            storyTimeOrder,
          });
          const resolvePrompt = [
            `【第 ${turn} 回合·初始观察】\n${observationText}`,
            `【角色行动提案】\n${actions.map(a => `- ${a.characterName}(id=${a.characterId})：${a.action}`).join('\n')}`,
            beatPromptBlock,
            gmResolveEpistemicCues,
            activeBeat
              ? '请作为主持人（Game Master）裁决本回合的结果与局势变化（公开裁决仅描述公开可见结果，不要复述未公开的私人观察），并在回复末尾附带节拍完成判定 JSON：{"beat_status":"completed"|"in_progress","reason":"简明原因"}；如有需要沉淀的人物状态或关系变化，请通过 propose_story_event / propose_relation_change / propose_belief_update 暂存到沙盒（严禁直接修改正典）。'
              : '请作为主持人（Game Master）裁决本回合的结果与局势变化（公开裁决仅描述公开可见结果，不要复述未公开的私人观察）；如有需要沉淀的人物状态或关系变化，请通过 propose_story_event / propose_relation_change 记录到沙盒暂存区；如本回合出现秘密揭示、误信形成或欺骗导致角色一阶/二阶认知变化，请调用 propose_belief_update 暂存认知更新提案（严禁直接修改正典）。',
          ].filter(Boolean).join('\n\n');

          const gmResolveResult = await runner(
            [{ role: 'user', content: resolvePrompt }],
            {
              role: 'game_master',
              systemPrompt: GM_SYSTEM_PROMPT,
              modelOverride: modelOverrides.game_master,
              toolProfile: 'agent',
              autonomyMode: 'sandbox',
              chapterId,
              branchId: numericBranchId,
              sceneId,
              storyTimeOrder,
              narrativeScope: chapterScope,
              scratchpad: session.scratchpad,
              maxSteps: budgets.maxSteps,
              maxResultChars: budgets.maxResultChars,
              watchdogMs: Math.min(budgets.turnMaxDurationMs, remainingMs()),
              signal: session.controller.signal,
              turn,
              onEvent: (evt) => session.emit('agent_event', { turn, phase: 'resolution', ...evt }),
            },
            turnContext
          );

          if (handleRunnerOutcome(gmResolveResult, turn)) {
            return session.toJSON();
          }

          const resolutionText = gmResolveResult.finalContent || gmResolveResult.text || '';
          session.scratchpad.addNote({ turn, role: 'game_master', text: resolutionText });

          // Step 4: Per-turn Structured Critic Gate when includeCritic is enabled.
          let shouldPauseForAuthor = false;
          let pauseMeta = null;
          if (session.includeCritic && !session.controller.signal.aborted && !isTimedOut()) {
            const criticPrompt = [
              `【场景前提】${premise}`,
              beatPromptBlock,
              historySummary.length ? `【前序回合摘要】\n${historySummary.slice(-4).join('\n')}` : '',
              `【第 ${turn} 回合记录】\n观察：${observationText}\n行动：${actions.map(a => `${a.characterName}:${a.action}`).join(' | ')}\n裁决：${resolutionText}`,
              '请输出 JSON 裁决：{"action":"approve"|"steer_next_turn"|"retry_turn"|"pause_for_author","reason":"理由","directive":"导演指令"}',
            ].filter(Boolean).join('\n\n');

            const criticResult = await runner(
              [{ role: 'user', content: criticPrompt }],
              {
                role: 'critic',
                systemPrompt: CRITIC_SYSTEM_PROMPT,
                modelOverride: modelOverrides.critic,
                toolProfile: 'agent-discuss',
                autonomyMode: 'sandbox',
                chapterId,
                branchId: numericBranchId,
                sceneId,
                storyTimeOrder,
                narrativeScope: chapterScope,
                scratchpad: session.scratchpad,
                maxSteps: budgets.maxSteps,
                maxResultChars: budgets.maxResultChars,
                watchdogMs: Math.min(budgets.turnMaxDurationMs, remainingMs()),
                signal: session.controller.signal,
                turn,
              },
              turnContext
            );

            if (handleRunnerOutcome(criticResult, turn)) {
              return session.toJSON();
            }

            const criticText = criticResult.finalContent || criticResult.text || '';
            const verdict = parseCriticVerdict(criticText);
            session.criticNotes = session.criticNotes
              ? `${session.criticNotes}\n[第${turn}回合] ${verdict.reason || criticText}`
              : (verdict.reason || criticText);

            if (verdict.action === 'retry_turn') {
              const canRetryTurn = turnRetry < maxTurnRetries
                && !session.controller.signal.aborted
                && !isTimedOut();
              if (canRetryTurn) {
                session.emit('critic_verdict', {
                  turn,
                  attempt: turnRetry + 1,
                  action: 'retry_turn',
                  effectiveAction: 'retry_turn',
                  reason: verdict.reason,
                  directive: verdict.directive,
                  modelName: criticResult.modelName,
                });
                session.scratchpad.rollbackTurn(turn);
                retryDirective = verdict.directive || verdict.reason || '请修正本回合的人物动机与节奏偏差并重新推演。';
                continue;
              }
              // Retry cap exhausted -> deterministically fall back to steer_next_turn.
              const fallbackDirective = verdict.directive || verdict.reason || '';
              session.emit('critic_verdict', {
                turn,
                attempt: turnRetry + 1,
                action: 'retry_turn',
                effectiveAction: 'steer_next_turn',
                retryCapExhausted: true,
                reason: verdict.reason,
                directive: fallbackDirective,
                modelName: criticResult.modelName,
              });
              if (fallbackDirective) {
                session.steeringQueue.push({
                  id: `steer_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
                  text: fallbackDirective,
                  source: 'critic',
                  turn,
                  createdAt: new Date().toISOString(),
                });
              }
            } else {
              session.emit('critic_verdict', {
                turn,
                attempt: turnRetry + 1,
                action: verdict.action,
                effectiveAction: verdict.action,
                reason: verdict.reason,
                directive: verdict.directive,
                modelName: criticResult.modelName,
              });
              if (verdict.action === 'steer_next_turn') {
                const dirText = verdict.directive || verdict.reason || '';
                if (dirText) {
                  session.steeringQueue.push({
                    id: `steer_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
                    text: dirText,
                    source: 'critic',
                    turn,
                    createdAt: new Date().toISOString(),
                  });
                }
              } else if (verdict.action === 'pause_for_author') {
                shouldPauseForAuthor = true;
                pauseMeta = { reason: verdict.reason, directive: verdict.directive };
              }
            }
          }

          // Commit turn: persist BDI rows, emit character_bdi_updated, evaluate beat advancement,
          // persist turn & session.
          for (const bdiRow of pendingBdiRows) {
            setSessionCharacterState(session, bdiRow);
            persistCharacterState(simId, bdiRow.characterId, turn, bdiRow);
            session.emit('character_bdi_updated', {
              turn,
              characterId: bdiRow.characterId,
              characterName: bdiRow.characterName,
              beliefs: bdiRow.beliefs,
              desires: bdiRow.desires,
              intentions: bdiRow.intentions,
              emotionalState: bdiRow.emotionalState,
              innerMonologue: bdiRow.innerMonologue,
              publicAction: bdiRow.publicAction,
              disclosureMeta: bdiRow.disclosureMeta,
            });
          }

          if (activeBeat && session.beatState) {
            const beatVerdict = parseBeatVerdict(resolutionText);
            session.beatState.turnsOnCurrentBeat = (Number(session.beatState.turnsOnCurrentBeat) || 0) + 1;
            let advanceReason = null;
            if (beatVerdict.beat_status === 'completed') {
              advanceReason = 'condition_met';
            } else if (session.beatState.turnsOnCurrentBeat >= (Number(activeBeat.maxTurns) || 2)) {
              advanceReason = 'max_turns_reached';
            }
            if (advanceReason) {
              const prevIndex = Number(session.beatState.currentBeatIndex) || 0;
              activeBeat.status = 'completed';
              activeBeat.completedTurn = turn;
              activeBeat.reason = advanceReason;
              session.beatState.currentBeatIndex = prevIndex + 1;
              session.beatState.turnsOnCurrentBeat = 0;
              const nextBeat = session.beatState.beats[session.beatState.currentBeatIndex] || null;
              session.emit('beat_advanced', {
                turn,
                beatIndex: prevIndex,
                beatId: activeBeat.id,
                reason: advanceReason,
                detail: beatVerdict.reason || '',
                nextBeatIndex: nextBeat ? session.beatState.currentBeatIndex : null,
                nextBeatId: nextBeat ? nextBeat.id : null,
              });
            }
          }

          const turnEntry = {
            turn,
            observation: observationText,
            observations,
            actions,
            resolution: resolutionText,
            gmModelName: gmResolveResult.modelName,
            gmToolEvents: [...gmObsToolEvents, ...(gmResolveResult.toolEvents || [])],
            outcome: gmResolveResult.outcome,
          };
          session.transcript.push(turnEntry);
          historySummary.push(`第 ${turn} 回合：${resolutionText.slice(0, 300)}`);

          session.emit('gm_resolution', {
            turn,
            text: resolutionText,
            modelName: gmResolveResult.modelName,
            proposalCount: session.scratchpad.snapshot().proposals.length,
          });
          session.emit('turn_finished', { turn });
          persistTurn(simId, turnEntry);
          persistSession(session);

          if (shouldPauseForAuthor) {
            session.status = 'paused';
            session.reason = 'critic_pause';
            session.emit('simulation_paused', {
              turn,
              reason: 'critic_pause',
              criticReason: pauseMeta?.reason || '',
              directive: pauseMeta?.directive || '',
            });
            persistSession(session);
            return session.toJSON();
          }

          break;
        }
      }

      if (session.controller.signal.aborted) {
        session.status = 'cancelled';
        session.reason = 'user_cancelled';
        session.emit('simulation_cancelled', { reason: session.reason });
      } else {
        session.status = 'finished';
        session.reason = null;
        session.emit('simulation_finished', {
          turns: session.transcript.length,
          proposals: session.scratchpad.snapshot().proposals.length,
        });
      }
      return session.toJSON();
    } catch (err) {
      if (session.controller.signal.aborted) {
        session.status = 'cancelled';
        session.reason = 'user_cancelled';
        session.emit('simulation_cancelled', { reason: session.reason });
      } else {
        session.status = 'failed';
        session.reason = err && err.code ? err.code : 'simulation_error';
        session.error = err && err.message ? err.message : String(err);
        session.emit('simulation_error', { code: session.reason, message: session.error });
      }
      return session.toJSON();
    } finally {
      session.finishedAt = new Date().toISOString();
      session.lastAccessedAt = Date.now();
      persistSession(session);
      runSvc.releaseScopes(scopes, ownerId);
    }
  })();
}

function startSimulation(options = {}) {
  const { book, characters } = loadBookAndCharacters(options.bookId, options.characterIds);
  const premise = String(options.premise || '').trim();
  if (!premise) {
    throw new DomainError('VALIDATION_ERROR', '推演场景前提 premise 不能为空', 400, { field: 'premise' });
  }
  const turnsRaw = options.turns === undefined ? DEFAULT_TURNS : Number(options.turns);
  const turns = Number.isInteger(turnsRaw) && turnsRaw >= 1 ? Math.min(MAX_TURNS, turnsRaw) : DEFAULT_TURNS;
  const rawChapterId = parsePositiveInt(options.chapterId ?? options.chapter_id);
  const rawBranchId = parseBranchId(options.branchId ?? options.branch_id);
  const rawSceneId = parsePositiveInt(options.sceneId ?? options.scene_id);
  const rawStoryTimeOrder = parseOptionalFiniteNumber(options.storyTimeOrder ?? options.story_time_order);
  const resolvedScopeInfo = buildSimulationScope(book.id, {
    chapterId: rawChapterId,
    branchId: rawBranchId,
    sceneId: rawSceneId,
    storyTimeOrder: rawStoryTimeOrder,
    epistemicMode: 'omniscient',
  });
  const chapterId = resolvedScopeInfo.chapterId;
  const branchId = resolvedScopeInfo.branchId;
  const sceneId = resolvedScopeInfo.sceneId;
  const storyTimeOrder = resolvedScopeInfo.storyTimeOrder;
  const rawBeatSheet = options.beatSheet ?? options.beat_sheet ?? options.beats;
  let beatSheet = normalizeBeatSheet(rawBeatSheet);
  if (!beatSheet.length && sceneId) {
    // Strictly read-only scene import; never mutates scenes table.
    const sceneRow = resolvedScopeInfo.sceneRow || scenes.getScene(book.id, sceneId);
    beatSheet = parseSceneAbstractActToBeats(sceneRow);
  }
  const beatState = createInitialBeatState(beatSheet);
  const rawMaxRetries = options.maxTurnRetries !== undefined ? options.maxTurnRetries : options.max_turn_retries;
  const maxTurnRetries = Number.isInteger(Number(rawMaxRetries)) && Number(rawMaxRetries) >= 0 && rawMaxRetries !== undefined && rawMaxRetries !== null && rawMaxRetries !== ''
    ? Math.min(MAX_TURN_RETRIES_CAP, Number(rawMaxRetries))
    : DEFAULT_MAX_TURN_RETRIES;

  const simId = typeof options.simId === 'string' && options.simId.trim() ? options.simId.trim() : newSimId();
  const modelOverrides = options.modelOverrides && typeof options.modelOverrides === 'object' ? options.modelOverrides : {};
  const rawBudgets = options.budgets && typeof options.budgets === 'object' ? options.budgets : {};
  const budgets = {
    maxSteps: rawBudgets.maxSteps ?? runPolicy.DEFAULT_MAX_STEPS,
    maxResultChars: rawBudgets.maxResultChars ?? runPolicy.DEFAULT_MAX_RESULT_CHARS,
    maxDurationMs: rawBudgets.maxDurationMs ?? runPolicy.DEFAULT_MAX_DURATION_MS,
    turnMaxDurationMs: rawBudgets.turnMaxDurationMs ?? rawBudgets.maxDurationMs ?? runPolicy.DEFAULT_MAX_DURATION_MS,
  };

  // Acquire ONLY simulation-scoped (and optional branch-scoped) locks; NEVER book:write:<bookId>.
  const scopes = [runSvc.simSessionScope(simId)];
  if (branchId) scopes.push(runSvc.branchWriteScope(book.id, branchId));
  const ownerId = `sim:${simId}`;
  const acquired = runSvc.acquireScopes(scopes, ownerId);
  if (!acquired.ok) {
    throw new DomainError('SIMULATION_BUSY', '推演会话或目标分支正被占用', 409, { busy: acquired.busy });
  }

  evictExpiredSessions();
  const session = createSessionObject({
    simId, book, characters, premise, turns, chapterId, branchId,
    sceneId, storyTimeOrder, beatSheet, beatState,
    modelOverrides, budgets, includeCritic: options.includeCritic, maxTurnRetries,
  });
  sessions.set(simId, session);
  persistSession(session);

  const gateConfig = options.disclosureGate && typeof options.disclosureGate === 'object'
    ? options.disclosureGate
    : {};
  const chapterScope = resolvedScopeInfo.scope;
  const runner = typeof options.headlessRunner === 'function' ? options.headlessRunner : runAgentHeadless;

  session.promise = executeSimulationLoop(session, {
    book,
    characters,
    runner,
    scopes,
    ownerId,
    startTurn: 1,
    gateConfig,
    chapterScope,
    maxTurnRetries,
    isResume: false,
  });
  // Prevent unhandled rejection when caller uses fire-and-forget mode
  session.promise.catch(() => {});

  return { session: session.toJSON(), promise: session.promise };
}

function getSimulationCharacterStates(simId, characterId = null) {
  const session = getSessionRecord(simId);
  const cid = characterId !== undefined && characterId !== null && characterId !== ''
    ? parsePositiveInt(characterId)
    : null;
  if (characterId !== undefined && characterId !== null && characterId !== '' && !cid) {
    throw new DomainError('VALIDATION_ERROR', 'characterId 必须是正整数', 400, { field: 'characterId' });
  }
  const dbRows = loadCharacterStatesFromDb(session.id, cid);
  if (dbRows.length) return dbRows;
  if (cid) {
    return Array.isArray(session.characterStates?.[String(cid)])
      ? session.characterStates[String(cid)].map(s => ({ ...s }))
      : [];
  }
  return Object.values(session.characterStates || {}).flat().map(s => ({ ...s }));
}

function interveneSimulation(simId, options = {}) {
  const session = getSessionRecord(simId);
  if (session.status !== 'running' && session.status !== 'paused') {
    throw new DomainError(
      'SIMULATION_NOT_ACTIVE',
      `仅允许对 running 或 paused 状态的推演注入导演指令（当前状态：${session.status}）`,
      409,
      { simId: session.id, status: session.status }
    );
  }
  const text = String(options.note ?? options.directorNote ?? options.director_note ?? '').trim();
  if (!text) {
    throw new DomainError('VALIDATION_ERROR', '导演干预指令 note 不能为空', 400, { field: 'note' });
  }
  const intervention = {
    id: `dir_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    text,
    source: 'director',
    turn: options.turn !== undefined && options.turn !== null ? Number(options.turn) : session.currentTurn,
    createdAt: new Date().toISOString(),
  };
  session.steeringQueue.push(intervention);
  session.emit('director_intervention', {
    turn: session.currentTurn,
    intervention,
  });
  persistSession(session);
  return { simulation: session.toJSON(), intervention };
}

function resumeSimulation(simId, options = {}) {
  const session = getSessionRecord(simId);
  if (session.status !== 'paused') {
    throw new DomainError(
      'SIMULATION_NOT_PAUSED',
      `仅允许恢复 paused 状态的推演会话（当前状态：${session.status}）`,
      409,
      { simId: session.id, status: session.status }
    );
  }

  const charIds = (session.characters || []).map(c => c.id);
  const { book, characters } = loadBookAndCharacters(session.bookId, charIds);

  // Acquire ONLY simulation-scoped (and optional branch-scoped) locks; NEVER book:write:<bookId>.
  const scopes = [runSvc.simSessionScope(session.id)];
  if (session.branchId) scopes.push(runSvc.branchWriteScope(book.id, session.branchId));
  const ownerId = `sim:${session.id}`;
  const acquired = runSvc.acquireScopes(scopes, ownerId);
  if (!acquired.ok) {
    throw new DomainError('SIMULATION_BUSY', '推演会话或目标分支正被占用', 409, { busy: acquired.busy });
  }

  const noteText = String(options.note ?? options.directorNote ?? options.director_note ?? '').trim();
  if (noteText) {
    const intervention = {
      id: `dir_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      text: noteText,
      source: 'director',
      turn: session.currentTurn,
      createdAt: new Date().toISOString(),
    };
    session.steeringQueue.push(intervention);
    session.emit('director_intervention', {
      turn: session.currentTurn,
      intervention,
    });
  }

  const addRaw = parsePositiveInt(options.additionalTurns ?? options.additional_turns);
  const explicitTurns = parsePositiveInt(options.turns);
  if (addRaw) {
    session.turns = Math.min(MAX_TURNS, Math.max(session.turns, session.currentTurn) + addRaw);
  } else if (explicitTurns) {
    session.turns = Math.min(MAX_TURNS, Math.max(session.currentTurn + 1, explicitTurns));
  } else if (session.currentTurn >= session.turns) {
    session.turns = Math.min(MAX_TURNS, session.currentTurn + 1);
  }

  if (options.budgets && typeof options.budgets === 'object') {
    session.budgets = { ...session.budgets, ...options.budgets };
  }
  if (options.modelOverrides && typeof options.modelOverrides === 'object') {
    session.modelOverrides = { ...session.modelOverrides, ...options.modelOverrides };
  }
  if (options.includeCritic !== undefined) {
    session.includeCritic = Boolean(options.includeCritic);
  }

  const rawMaxRetries = options.maxTurnRetries !== undefined ? options.maxTurnRetries : options.max_turn_retries;
  const maxTurnRetries = Number.isInteger(Number(rawMaxRetries)) && Number(rawMaxRetries) >= 0 && rawMaxRetries !== undefined && rawMaxRetries !== null && rawMaxRetries !== ''
    ? Math.min(MAX_TURN_RETRIES_CAP, Number(rawMaxRetries))
    : (session.maxTurnRetries ?? DEFAULT_MAX_TURN_RETRIES);

  session.controller = new AbortController();
  session.status = 'running';
  session.reason = null;
  session.error = null;
  session.finishedAt = null;
  session.lastAccessedAt = Date.now();
  persistSession(session);

  const gateConfig = options.disclosureGate && typeof options.disclosureGate === 'object'
    ? options.disclosureGate
    : {};
  const resumeStoryTimeOrder = parseOptionalFiniteNumber(
    options.storyTimeOrder ?? options.story_time_order ?? session.storyTimeOrder
  );
  const resolvedScopeInfo = buildSimulationScope(book.id, {
    chapterId: session.chapterId,
    branchId: session.branchId,
    sceneId: session.sceneId,
    storyTimeOrder: resumeStoryTimeOrder,
    epistemicMode: 'omniscient',
  });
  session.chapterId = resolvedScopeInfo.chapterId;
  session.sceneId = resolvedScopeInfo.sceneId;
  session.storyTimeOrder = resolvedScopeInfo.storyTimeOrder;
  const chapterScope = resolvedScopeInfo.scope;
  const runner = typeof options.headlessRunner === 'function' ? options.headlessRunner : runAgentHeadless;

  session.promise = executeSimulationLoop(session, {
    book,
    characters,
    runner,
    scopes,
    ownerId,
    startTurn: session.currentTurn + 1,
    gateConfig,
    chapterScope,
    maxTurnRetries,
    isResume: true,
  });
  session.promise.catch(() => {});

  return { session: session.toJSON(), promise: session.promise };
}

async function runSimulation(options = {}) {
  const { promise } = startSimulation(options);
  return promise;
}

function getSessionRecord(simId) {
  evictExpiredSessions();
  const key = String(simId || '');
  let session = sessions.get(key);
  if (!session) {
    session = hydrateSessionFromDb(key);
  }
  if (!session) throw new DomainError('SIMULATION_NOT_FOUND', '推演会话不存在', 404, { simId });
  session.lastAccessedAt = Date.now();
  return session;
}

function getSimulation(simId) {
  return getSessionRecord(simId).toJSON();
}

function listSimulations(bookId) {
  evictExpiredSessions();
  const bid = bookId != null ? parsePositiveInt(bookId) : null;
  const byId = new Map();
  for (const session of sessions.values()) {
    if (bid && session.bookId !== bid) continue;
    byId.set(session.id, session.toJSON());
  }
  if (hasSimulationTables()) {
    try {
      const rows = bid
        ? db.all('SELECT * FROM simulation_sessions WHERE book_id = ? ORDER BY created_at DESC', [bid])
        : db.all('SELECT * FROM simulation_sessions ORDER BY created_at DESC');
      for (const row of rows) {
        if (!byId.has(row.id)) {
          byId.set(row.id, sessionRowToJSON(row));
        }
      }
    } catch (_) {
      // Ignore DB read failures if uninitialized
    }
  }
  return [...byId.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

function listSimulationEvents(simId, { afterSeq = 0, limit = 200 } = {}) {
  const session = getSessionRecord(simId);
  const after = Math.max(0, Number(afterSeq) || 0);
  const max = Math.min(500, Math.max(1, Number(limit) || 200));
  return session.events.filter(evt => evt.seq > after).slice(0, max);
}

// Subscribe to live events. Unsubscribing (e.g. on SSE client disconnect) NEVER aborts the simulation.
function subscribeSimulation(simId, listener) {
  const session = getSessionRecord(simId);
  session.subscribers.add(listener);
  return () => {
    session.subscribers.delete(listener);
  };
}

function cancelSimulation(simId) {
  const session = getSessionRecord(simId);
  if (session.status === 'running' && !session.controller.signal.aborted) {
    session.controller.abort(Object.assign(new Error('simulation cancelled'), { name: 'AbortError' }));
  }
  return session.toJSON();
}

function promoteSimulationProposals(simId, options = {}) {
  const session = getSessionRecord(simId);
  const result = session.scratchpad.promoteToEventProposals({
    bookId: session.bookId,
    sessionId: `sim:${session.id}`,
    proposalIds: options.proposalIds,
    model: options.model,
  });
  session.emit('proposals_promoted', {
    promotedCount: result.promoted.length,
    skippedCount: result.skipped.length,
    errorCount: result.errors.length,
  });
  persistSession(session);
  return result;
}

function clearSessions() {
  for (const session of sessions.values()) {
    if (session.status === 'running' && !session.controller.signal.aborted) {
      try { session.controller.abort(); } catch (_) { /* ignore */ }
    }
    session.subscribers.clear();
  }
  sessions.clear();
}

module.exports = {
  startSimulation,
  runSimulation,
  getSimulation,
  listSimulations,
  listSimulationEvents,
  subscribeSimulation,
  cancelSimulation,
  interveneSimulation,
  resumeSimulation,
  getSimulationCharacterStates,
  promoteSimulationProposals,
  clearSessions,
  evictExpiredSessions,
  setSessionTtlMs,
  setMaxCachedSessions,
  hasInMemorySession,
  parseCharacterDualChannelOutput,
  parseBeatVerdict,
  parseCriticVerdict,
  REDACTED_ACTION_TEXT,
  GM_SYSTEM_PROMPT,
  CRITIC_SYSTEM_PROMPT,
};
