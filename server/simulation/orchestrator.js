// Headless Concordia-style multi-agent simulation orchestrator.
// Separates a Game Master agent (framing observations + resolving turn outcomes into an isolated scratchpad)
// from participating character agents (using the 6-tool read-only 'character' profile + viewerCharacterId),
// with optional critic review (HoLLMwood / Agents' Room). Holds only sim:session:<simId> (and optional branch lock),
// never book:write:<bookId>, so writing chat and chapter edits proceed without contention.
const crypto = require('crypto');
const db = require('../db');
const llm = require('../llm');
const llmCallLog = require('../llmCallLog');
const contextBudget = require('../contextBudget');
const { buildModelOptions, OUTPUT_TOKEN_CEIL } = require('../runtime/model-options');
const { runAgentHeadless } = require('../agent/agent');
const runSvc = require('../runtime/run-service');
const runPolicy = require('../chat/run-policy');
const { DomainError } = require('../domain/errors');
const disclosureGate = require('../domain/disclosureGate');
const epistemic = require('../domain/epistemic');
const scenes = require('../domain/scenes');
const worldClock = require('../domain/worldClock');
const causalGraph = require('../domain/causalGraph');
const actionAdjudicator = require('../domain/actionAdjudicator');
const storyLedger = require('../domain/storyLedger');
const simulationControl = require('../domain/simulationControl');
const offscreenEngine = require('../domain/offscreenEngine');
const branches = require('../domain/branches');
const { narrativeScope } = require('../domain/narrativeScope');
const { validateWorldbuildingSetup } = require('../domain/worldbuildingValidator');
const { createScratchpad } = require('./scratchpad');
const {
  compileCharacterDecisionInput,
  buildCharacterSystemPrompt: buildCompiledCharacterSystemPrompt,
  formatBdiBlock: formatCompiledBdiBlock,
  diffDecisionInputs,
  normalizeActionSignature,
  capDecisionInputSnapshot,
  runCounterfactualDiff,
  syncAdoptedSimulationSessions,
} = require('./decisionInput');

const DEFAULT_TURNS = 3;
const MAX_TURNS = 365;
const MAX_HORIZON_DAYS = 365;
const DEFAULT_SIM_MAX_RESULT_CHARS = 64000;
const DEFAULT_SIM_TURN_DURATION_MS = runPolicy.DEFAULT_MAX_DURATION_MS;
const MAX_SIM_DURATION_CAP_MS = 30 * 60 * 1000;

function computeDefaultSimMaxDurationMs(turns) {
  const safeTurns = Math.max(1, Math.floor(Number(turns) || 1));
  return Math.min(MAX_SIM_DURATION_CAP_MS, safeTurns * DEFAULT_SIM_TURN_DURATION_MS);
}
const VALID_REPLAY_MODES = new Set(['live', 'record', 'replay']);
const DEFAULT_MAX_TURN_RETRIES = 1;
const MAX_TURN_RETRIES_CAP = 3;
const DEFAULT_MAX_BLOCKED_RETRIES = 2;
const MAX_BLOCKED_RETRIES_CAP = 5;
const MAX_CHAR_PARSE_RETRIES = 2;
const CHAR_HISTORY_RECENT_TURNS = 6;
const SIM_REPAIR_MIN_OUTPUT_TOKENS = 2048;
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_CACHED_SESSIONS = 100;
const REDACTED_ACTION_TEXT = '[已由视角保密门禁拦截：输出包含该角色未知的受控秘密]';
const REDACTED_OBSERVATION_TEXT = '[已由视角保密门禁脱敏：主持人观察包含该角色未知的受控秘密，仅保留当前公开环境态势]';
const VALID_CRITIC_ACTIONS = new Set(['approve', 'steer_next_turn', 'retry_turn', 'pause_for_author']);
const VALID_ACTION_TYPES = new Set(['act', 'wait', 'abandon', 'replan']);
const VALID_OUTCOME_STATUSES = new Set(['succeeded', 'partial', 'blocked', 'failed']);
const VALID_PLAN_DECISIONS = new Set(['continue', 'adjust', 'abandon', 'complete']);
const DEAD_VALUES = new Set(['死亡', '已死', '身亡', '阵亡', '逝世', '殒命', 'dead', 'deceased']);

let sessionTtlMs = DEFAULT_SESSION_TTL_MS;
let maxCachedSessions = DEFAULT_MAX_CACHED_SESSIONS;

const GM_SYSTEM_PROMPT = `你是故事推演沙盒的「主持人（Game Master）」。
你的职责：
1. 提示词中已经完整提供了当前场景前提、角色二阶认知与信息差提示以及前序回合摘要。在每回合观察构建阶段（gm_obs），请直接基于提示词中的信息，用简洁清晰的中文输出该角色能够观察到的当前环境、局势与线索，不要调用批量读取/检索类工具；严格隔离各角色的私人认知，绝不向角色泄露他人私密认知或未见证秘密。
2. 收集各角色的行动与台词提案后，在裁决阶段（gm_resolve）结合世界观、既有正典与二阶心智理论（角色对他人知情/误信/不知情的判断）裁决本回合的合理结果，保持叙事一致；公开裁决正文应仅描述在场公开可见的结果与局势变化，不要复述尚未公开的某角色私人观察或私密秘密，也不要调用不必要的批量读取工具。
3. 在裁决阶段（gm_resolve），仅当本回合确实产生了值得沉淀到故事台账的人物状态变化、关系变化或认知变化时，才调用 propose_story_event、propose_relation_change 或 propose_belief_update 工具记录到沙盒暂存区（均只写入沙盒暂存区，不会直接修改正典或 character_beliefs，也不会中断推演）。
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

function defaultStoryTimeLabel(storyTime, unit = 'day') {
  if (storyTime === null || storyTime === undefined || !Number.isFinite(Number(storyTime))) return '';
  if (unit === 'day') return `第${Number(storyTime)}日`;
  if (unit === 'hour') return `第${Number(storyTime)}时`;
  return `${unit}:${Number(storyTime)}`;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return value;
}

function resolveSimulationClock(bookId, numericBranchId, {
  explicitStoryTimeOrder = null,
  explicitStoryTimeLabel = '',
  scopeStoryTimeOrder = null,
} = {}) {
  let clock = null;
  try {
    clock = worldClock.getWorldClock(db, bookId, numericBranchId);
  } catch (_) {
    clock = null;
  }
  const calendarUnit = clock?.calendar_unit || 'day';
  const clockPersisted = Boolean(clock && clock.persisted);
  let storyTimeOrder = explicitStoryTimeOrder;
  let scopeTimeForQuery = explicitStoryTimeOrder;

  if (storyTimeOrder === null || storyTimeOrder === undefined) {
    if (clockPersisted && clock && Number.isFinite(Number(clock.current_story_time))) {
      storyTimeOrder = Number(clock.current_story_time);
      scopeTimeForQuery = storyTimeOrder;
    } else if (scopeStoryTimeOrder !== null && scopeStoryTimeOrder !== undefined) {
      storyTimeOrder = Number(scopeStoryTimeOrder);
      scopeTimeForQuery = storyTimeOrder;
    } else if (clock && Number.isFinite(Number(clock.current_story_time))) {
      storyTimeOrder = Number(clock.current_story_time);
    }
  }

  let storyTimeLabel = String(explicitStoryTimeLabel || '').trim();
  if (!storyTimeLabel && storyTimeOrder !== null && storyTimeOrder !== undefined) {
    if (clock && Number(clock.current_story_time) === Number(storyTimeOrder) && clock.story_time_label) {
      storyTimeLabel = String(clock.story_time_label).trim();
    } else {
      storyTimeLabel = defaultStoryTimeLabel(storyTimeOrder, calendarUnit);
    }
  }

  return {
    storyTimeOrder: storyTimeOrder !== undefined ? storyTimeOrder : null,
    storyTimeLabel,
    scopeTimeForQuery: scopeTimeForQuery !== undefined ? scopeTimeForQuery : null,
    clockPersisted,
    calendarUnit,
    clock,
  };
}

function buildPinnedTickSnapshot(bookId, {
  turn,
  branchId = null,
  numericBranchId = null,
  chapterId = null,
  sceneId = null,
  storyTimeOrder = null,
  storyTimeLabel = '',
} = {}) {
  let worldState = null;
  try {
    worldState = actionAdjudicator.buildStateSnapshotData(db, bookId, numericBranchId);
  } catch (_) {
    worldState = null;
  }
  return deepFreeze({
    turn: Number(turn),
    bookId: Number(bookId),
    branchId: branchId ?? null,
    numericBranchId: numericBranchId ?? null,
    chapterId: chapterId ?? null,
    sceneId: sceneId ?? null,
    storyTimeOrder: storyTimeOrder ?? null,
    storyTimeLabel: String(storyTimeLabel || '').trim(),
    baseEventId: worldState?.base_event_id ?? 0,
    worldClock: worldState?.world_clock ?? null,
    characterStates: worldState?.character_states ?? {},
    entityStates: worldState?.entity_states ?? {},
  });
}

function extractRawActionIntent(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const nested = parsed.action_intent && typeof parsed.action_intent === 'object' && !Array.isArray(parsed.action_intent)
    ? parsed.action_intent
    : (parsed.actionIntent && typeof parsed.actionIntent === 'object' && !Array.isArray(parsed.actionIntent)
      ? parsed.actionIntent
      : null);
  const resourceClaims = Array.isArray(nested?.resource_claims)
    ? nested.resource_claims
    : (Array.isArray(nested?.resourceClaims)
      ? nested.resourceClaims
      : (Array.isArray(parsed.resource_claims) ? parsed.resource_claims : []));
  const changes = Array.isArray(nested?.changes)
    ? nested.changes
    : (Array.isArray(parsed.changes) ? parsed.changes : []);
  const travel = nested?.travel && typeof nested.travel === 'object'
    ? nested.travel
    : (parsed.travel && typeof parsed.travel === 'object' ? parsed.travel : null);
  const preconditions = nested?.preconditions ?? parsed.preconditions ?? null;
  if (!nested && !resourceClaims.length && !changes.length && !travel) {
    return null;
  }
  return {
    title: String(nested?.title || '').trim(),
    summary: String(nested?.summary || '').trim(),
    priority: nested?.priority ?? parsed.priority ?? undefined,
    initiative: nested?.initiative ?? parsed.initiative ?? undefined,
    resource_claims: resourceClaims,
    changes,
    travel,
    preconditions,
  };
}

function buildCanonicalActionIntent(actionRecord, {
  chapterId = null,
  sceneId = null,
  storyTimeOrder = null,
  storyTimeLabel = '',
} = {}) {
  const raw = actionRecord.rawActionIntent || null;
  const resourceClaims = Array.isArray(raw?.resource_claims) ? raw.resource_claims : [];
  const changes = Array.isArray(raw?.changes) ? raw.changes : [];
  const travel = raw?.travel && typeof raw.travel === 'object' ? raw.travel : null;
  const hasExecutableEffects = resourceClaims.length > 0 || changes.length > 0 || Boolean(travel);
  return {
    action_id: actionRecord.action_id,
    character_id: Number(actionRecord.characterId),
    character_name: actionRecord.characterName,
    action_type: actionRecord.actionType || 'act',
    title: raw?.title || `${actionRecord.characterName}的回合行动`,
    summary: raw?.summary || String(actionRecord.action || '').slice(0, 240),
    ...(raw?.priority !== undefined ? { priority: raw.priority } : {}),
    ...(raw?.initiative !== undefined ? { initiative: raw.initiative } : {}),
    chapter_id: chapterId,
    scene_id: sceneId,
    story_time_order: storyTimeOrder,
    story_time_label: storyTimeLabel || '',
    resource_claims: resourceClaims,
    changes,
    travel,
    preconditions: raw?.preconditions ?? null,
    hasExecutableEffects,
  };
}

function runSandboxAdjudication(bookId, numericBranchId, {
  intents = [],
  priorSandboxDeltas = [],
  chapterId = null,
  sceneId = null,
  storyTimeOrder = null,
  storyTimeLabel = '',
} = {}) {
  const executableIntents = intents.filter(i => i && i.hasExecutableEffects);
  if (!executableIntents.length) {
    return {
      action_intents: intents.map(({ hasExecutableEffects, ...rest }) => rest),
      adjudication_verdicts: [],
      state_deltas: [],
      approved_count: 0,
      rejected_count: 0,
    };
  }

  let adjResult = null;
  const SANDBOX_ROLLBACK = Symbol('SIM_ADJUDICATION_SANDBOX_ROLLBACK');
  const exec = () => {
    try {
      db.savepoint('sim_turn_adjudicate_sandbox', () => {
        if (Array.isArray(priorSandboxDeltas) && priorSandboxDeltas.length > 0) {
          storyLedger.commitEventInTransaction(
            bookId,
            {
              title: '模拟沙盒前序回合状态差量',
              summary: 'sandbox replay prior deltas',
              chapter_id: chapterId,
              scene_id: sceneId,
              story_time_order: storyTimeOrder,
              story_time_label: storyTimeLabel || '',
              branch_id: numericBranchId,
              origin: 'manual',
              changes: priorSandboxDeltas.map(d => ({
                change_kind: d.change_kind,
                subject_ref: String(d.subject_ref ?? ''),
                field_key: String(d.field_key ?? ''),
                old_value: d.old_value ?? null,
                new_value: d.new_value ?? null,
              })),
            },
            'sim:sandbox_replay',
            {
              branchId: numericBranchId,
              checkOld: false,
              validateWorldRules: false,
              skipWorldRules: true,
              triggerPropagation: false,
            }
          );
        }
        adjResult = actionAdjudicator.adjudicateTurnActions(db, bookId, {
          branch_id: numericBranchId,
          chapter_id: chapterId,
          scene_id: sceneId,
          story_time_order: storyTimeOrder,
          intents: executableIntents.map(({ hasExecutableEffects, character_name, action_type, ...rest }) => rest),
          actor: 'sim:adjudicator',
          dry_run: false,
          capture_snapshot: false,
          trigger_propagation: false,
        });
        throw SANDBOX_ROLLBACK;
      });
    } catch (err) {
      if (err !== SANDBOX_ROLLBACK) throw err;
    }
  };

  if (typeof db.inTransaction === 'function' && db.inTransaction()) {
    exec();
  } else {
    db.transaction(exec);
  }

  return {
    action_intents: intents.map(({ hasExecutableEffects, ...rest }) => rest),
    adjudication_verdicts: Array.isArray(adjResult?.adjudication_verdicts) ? adjResult.adjudication_verdicts : [],
    state_deltas: Array.isArray(adjResult?.state_deltas) ? adjResult.state_deltas : [],
    approved_count: Number(adjResult?.approved_count || 0),
    rejected_count: Number(adjResult?.rejected_count || 0),
  };
}

function formatAdjudicationPromptBlock(verdicts = [], stateDeltas = []) {
  if (!verdicts.length && !stateDeltas.length) return '';
  const lines = ['【前置确定性行动裁决结果（权威事实，叙述必须严格遵守，严禁违背裁决结果或重复扣减已裁决资源）】'];
  for (const v of verdicts) {
    const statusLabel = v.status === 'approved' ? '通过(approved)' : '拒绝(rejected)';
    const extra = v.status === 'rejected'
      ? `；reason_code=${v.reason_code || 'REJECTED'}${v.rule_key ? `；rule_key=${v.rule_key}` : ''}${v.conflict_with ? `；conflict_with=${v.conflict_with}` : ''}；原因=${v.message || '规则拒绝'}`
      : '';
    lines.push(`- action_id=${v.action_id} (character_id=${v.character_id})：${statusLabel}${extra}`);
  }
  if (stateDeltas.length) {
    lines.push('【已通过校验的权威状态差量（state_deltas，禁止主持人在工具中重复扣减以下字段）】');
    for (const d of stateDeltas) {
      lines.push(`- ${d.change_kind}:${d.subject_ref}.${d.field_key}: ${JSON.stringify(d.old_value)} -> ${JSON.stringify(d.new_value)} (action_id=${d.action_id})`);
    }
  }
  return lines.join('\n');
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

function isDeadLifeStatus(value) {
  if (value === null || value === undefined) return false;
  const s = String(value).trim();
  return DEAD_VALUES.has(s) || DEAD_VALUES.has(s.toLowerCase());
}

function loadBookAndCharacters(bookId, characterIds, options = {}) {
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
      'SELECT id, book_id, name, role, intro, personality, background, note, archived_at FROM characters WHERE id = ? AND book_id = ?',
      [cid, bid]
    );
    if (!row) {
      throw new DomainError('CHARACTER_NOT_FOUND', `人物 ${cid} 不存在或不属于书籍 ${bid}`, 404, { characterId: cid, bookId: bid });
    }
    if (!options.skipLifecycleGuard) {
      if (row.archived_at) {
        throw new DomainError(
          'WORLDBUILDING_VALIDATION_FAILED',
          `推演参与者「${row.name}」(#${cid}) 已归档，不能参与推演`,
          422,
          {
            validation: {
              valid: false,
              errors: [{
                code: 'PARTICIPANT_ARCHIVED',
                severity: 'error',
                entity_type: 'character',
                entity_id: cid,
                field: 'archived_at',
                message: `推演参与者「${row.name}」(#${cid}) 已归档，不能参与推演`,
              }],
              warnings: [],
            },
          }
        );
      }
      const lifeRow = db.get(
        "SELECT value_json FROM character_state_values WHERE book_id = ? AND character_id = ? AND field_key = 'life_status'",
        [bid, cid]
      );
      const lifeVal = lifeRow ? parseJsonSafe(lifeRow.value_json, null) : null;
      if (isDeadLifeStatus(lifeVal)) {
        throw new DomainError(
          'WORLDBUILDING_VALIDATION_FAILED',
          `推演参与者「${row.name}」(#${cid}) 生存状态为「${lifeVal}」，不能参与推演`,
          422,
          {
            validation: {
              valid: false,
              errors: [{
                code: 'PARTICIPANT_DEAD',
                severity: 'error',
                entity_type: 'character',
                entity_id: cid,
                field: 'life_status',
                message: `推演参与者「${row.name}」(#${cid}) 生存状态为「${lifeVal}」，不能参与推演`,
              }],
              warnings: [],
            },
          }
        );
      }
    }
    chars.push(row);
  }
  return { book, characters: chars };
}

function buildCharacterSystemPrompt(character, premise, bdiState = null, compiledInput = null, opts = {}) {
  return buildCompiledCharacterSystemPrompt(character, premise, bdiState, compiledInput, opts);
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

function formatBdiBlock(bdi, extra = {}) {
  return formatCompiledBdiBlock(bdi, extra);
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

function extractAllJsonObjects(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return [];
  const results = [];
  const fencedRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fencedRegex.exec(text)) !== null) {
    if (match[1] && match[1].trim()) {
      try {
        const parsed = JSON.parse(match[1].trim());
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) results.push(parsed);
      } catch (_) {
        // ignore
      }
    }
  }
  const single = extractJsonObject(text);
  if (single) results.push(single);
  // Also scan balanced brace substrings for trailing JSON blocks
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) depth -= 1;
      if (depth === 0 && start >= 0) {
        const slice = text.slice(start, i + 1);
        try {
          const parsed = JSON.parse(slice);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) results.push(parsed);
        } catch (_) {
          // ignore
        }
        start = -1;
      }
    }
  }
  return results;
}

function cloneBdi(bdi = null) {
  return {
    beliefs: Array.isArray(bdi?.beliefs) ? [...bdi.beliefs] : [],
    desires: Array.isArray(bdi?.desires) ? [...bdi.desires] : [],
    intentions: Array.isArray(bdi?.intentions) ? [...bdi.intentions] : [],
    emotionalState: String(bdi?.emotionalState ?? bdi?.emotional_state ?? '').trim(),
  };
}

function createInitialPlanState(compiledInput = null) {
  const topGoal = compiledInput?.goals?.[0] || null;
  return {
    status: 'active',
    active_goal_id: topGoal ? String(topGoal.item_id) : null,
    revision_count: 0,
    failed_attempts: 0,
    blocked_action_counts: {},
    last_blocker: '',
    last_world_constraint: '',
    wait_condition: '',
    abandon_reason: '',
  };
}

function clonePlanState(planState = null) {
  const base = createInitialPlanState(null);
  if (!planState || typeof planState !== 'object') return base;
  return {
    status: String(planState.status || 'active'),
    active_goal_id: planState.active_goal_id ?? null,
    revision_count: Number(planState.revision_count || 0),
    failed_attempts: Number(planState.failed_attempts || 0),
    blocked_action_counts: planState.blocked_action_counts && typeof planState.blocked_action_counts === 'object'
      ? { ...planState.blocked_action_counts }
      : {},
    last_blocker: String(planState.last_blocker || ''),
    last_world_constraint: String(planState.last_world_constraint || ''),
    wait_condition: String(planState.wait_condition || ''),
    abandon_reason: String(planState.abandon_reason || ''),
  };
}

function normalizePlanRevisions(rawRevisions) {
  if (!Array.isArray(rawRevisions)) return [];
  const out = [];
  for (const rev of rawRevisions) {
    if (!rev || typeof rev !== 'object') continue;
    const planId = String(rev.plan_id ?? rev.planId ?? rev.item_id ?? '').trim();
    const decision = String(rev.decision || '').trim().toLowerCase();
    if (!planId || !VALID_PLAN_DECISIONS.has(decision)) continue;
    out.push({
      plan_id: planId,
      decision,
      rationale: String(rev.rationale || rev.reason || '').trim(),
      evidence_refs: normalizeStringList(rev.evidence_refs ?? rev.evidenceRefs ?? []),
    });
  }
  return out;
}

function normalizeProvenance(rawProv) {
  if (!rawProv || typeof rawProv !== 'object' || Array.isArray(rawProv)) {
    return {
      goal_id: null,
      epistemic_refs: [],
      capabilities_used: [],
      constraints_respected: [],
      wait_condition: '',
      abandon_reason: '',
    };
  }
  const rawGoalId = rawProv.goal_id ?? rawProv.goalId ?? null;
  return {
    goal_id: rawGoalId !== null && rawGoalId !== undefined && String(rawGoalId).trim() ? String(rawGoalId).trim() : null,
    epistemic_refs: normalizeStringList(rawProv.epistemic_refs ?? rawProv.epistemicRefs ?? []),
    capabilities_used: normalizeStringList(rawProv.capabilities_used ?? rawProv.capabilitiesUsed ?? []),
    constraints_respected: normalizeStringList(rawProv.constraints_respected ?? rawProv.constraintsRespected ?? []),
    wait_condition: String(rawProv.wait_condition ?? rawProv.waitCondition ?? '').trim(),
    abandon_reason: String(rawProv.abandon_reason ?? rawProv.abandonReason ?? '').trim(),
  };
}

function extractFinishReason(result) {
  const raw = result?.finishReason
    ?? result?.finish_reason
    ?? result?.outcome?.finishReason
    ?? result?.outcome?.finish_reason
    ?? '';
  return llmCallLog.sanitizeFinishReason(String(raw || ''));
}

function safeResolveSimContextWindow(modelName) {
  try {
    const win = Number(llm.resolveContextWindow(modelName));
    if (Number.isFinite(win) && win > 0) return win;
  } catch (_) {
    // Fallback when DB settings are unavailable
  }
  return 8192;
}

function resolveEffectiveModelName(modelOverride) {
  if (typeof modelOverride === 'string' && modelOverride.trim()) return modelOverride.trim();
  if (modelOverride && typeof modelOverride === 'object' && typeof modelOverride.model === 'string' && modelOverride.model.trim()) {
    return modelOverride.model.trim();
  }
  try {
    return llm.llmConfig().model || '';
  } catch (_) {
    return '';
  }
}

function resolveStepOutputBudget(modelOverride, explicitMaxTokens = null) {
  if (Number(explicitMaxTokens) > 0) {
    return Math.min(OUTPUT_TOKEN_CEIL, Math.floor(Number(explicitMaxTokens)));
  }
  const modelName = resolveEffectiveModelName(modelOverride);
  try {
    const opts = buildModelOptions({ model: modelName, operation: 'agent' });
    if (Number(opts.maxOutputTokens) > 0) {
      return Math.min(OUTPUT_TOKEN_CEIL, Math.floor(Number(opts.maxOutputTokens)));
    }
  } catch (_) {
    // Fallback below
  }
  return 4096;
}

function bumpOutputTokens(currentTokens, retryIndex = 1) {
  const base = Math.max(SIM_REPAIR_MIN_OUTPUT_TOKENS, Math.floor(Number(currentTokens) || 0));
  const bumped = Math.max(base + 2048 * Math.max(1, retryIndex), Math.round(base * 1.5));
  return Math.min(OUTPUT_TOKEN_CEIL, bumped);
}

function trimHistoryTextToTokens(text, maxTokens) {
  const str = String(text || '');
  const limit = Math.max(0, Math.floor(Number(maxTokens) || 0));
  if (!str || limit <= 0) return '';
  if (contextBudget.estimateTokens(str) <= limit) return str;
  const chars = Array.from(str);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${chars.slice(0, mid).join('')}…`;
    if (contextBudget.estimateTokens(candidate) <= limit) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo > 0 ? `${chars.slice(0, lo).join('')}…` : '';
}

function buildBoundedCharacterHistory(historyLines, options = {}) {
  const lines = Array.isArray(historyLines) ? historyLines.map(l => String(l || '').trim()).filter(Boolean) : [];
  if (!lines.length) {
    return { text: '', recentCount: 0, summarizedCount: 0, estimatedTokens: 0, maxTokens: 0 };
  }
  const recentWindow = Number.isInteger(options.recentWindow) && options.recentWindow > 0
    ? options.recentWindow
    : CHAR_HISTORY_RECENT_TURNS;
  const contextWindow = Number(options.contextWindow) > 0
    ? Math.floor(Number(options.contextWindow))
    : safeResolveSimContextWindow(options.model || '');
  const maxTokens = Number(options.maxTokens) > 0
    ? Math.floor(Number(options.maxTokens))
    : Math.max(512, Math.min(4096, Math.floor(contextWindow * 0.25)));

  const buildEpisodicSummary = (earlierLines, budgetTokens) => {
    if (!earlierLines.length || budgetTokens <= 0) return '';
    const maxSamples = 6;
    const picked = [];
    if (earlierLines.length <= maxSamples) {
      picked.push(...earlierLines);
    } else {
      for (let i = 0; i < maxSamples; i += 1) {
        const idx = Math.min(earlierLines.length - 1, Math.floor((i * (earlierLines.length - 1)) / (maxSamples - 1)));
        picked.push(earlierLines[idx]);
      }
    }
    const perBulletCap = Math.max(16, Math.floor(budgetTokens / Math.max(1, picked.length)) - 6);
    const bullets = picked.map(line => `- ${trimHistoryTextToTokens(line.replace(/\s+/g, ' '), perBulletCap)}`);
    const rawBlock = `【早期经历压缩摘要（共 ${earlierLines.length} 回合）】\n${bullets.join('\n')}`;
    return trimHistoryTextToTokens(rawBlock, budgetTokens);
  };

  let recent = lines.slice(-recentWindow);
  let earlier = lines.slice(0, Math.max(0, lines.length - recentWindow));
  const summaryBudget = Math.max(96, Math.floor(maxTokens * 0.3));
  let summaryBlock = buildEpisodicSummary(earlier, summaryBudget);

  const assemble = () => [summaryBlock, ...recent].filter(Boolean).join('\n');
  let combined = assemble();

  while (contextBudget.estimateTokens(combined) > maxTokens && recent.length > 1) {
    earlier = [...earlier, recent.shift()];
    summaryBlock = buildEpisodicSummary(earlier, summaryBudget);
    combined = assemble();
  }

  if (contextBudget.estimateTokens(combined) > maxTokens) {
    if (summaryBlock) {
      const reducedSummaryBudget = Math.max(48, Math.floor(maxTokens * 0.2));
      summaryBlock = buildEpisodicSummary(earlier, reducedSummaryBudget);
    }
    const remainingForRecent = Math.max(64, maxTokens - contextBudget.estimateTokens(summaryBlock) - 8);
    recent = recent.map(line => trimHistoryTextToTokens(line, Math.max(48, Math.floor(remainingForRecent / Math.max(1, recent.length)))));
    combined = trimHistoryTextToTokens(assemble(), maxTokens);
  }

  return {
    text: combined,
    recentCount: recent.length,
    summarizedCount: earlier.length,
    estimatedTokens: contextBudget.estimateTokens(combined),
    maxTokens,
  };
}

function parseCharacterDualChannelOutput(rawText, prevBdi = null, options = {}) {
  const baseBdi = cloneBdi(prevBdi);
  const finishReason = String(options?.finishReason || '').trim().toLowerCase();
  const truncated = Boolean(options?.truncated || finishReason === 'length');
  if (truncated) {
    return {
      structured: false,
      truncated: true,
      publicAction: '',
      innerMonologue: '',
      actionType: 'wait',
      actionIntent: null,
      provenance: normalizeProvenance(null),
      planRevisions: [],
      mentalStateUpdates: [],
      transmissions: [],
      bdi: baseBdi,
    };
  }
  const parsed = extractJsonObject(rawText);
  if (parsed && (
    typeof parsed.public_action === 'string'
    || typeof parsed.publicAction === 'string'
    || typeof parsed.inner_monologue === 'string'
    || typeof parsed.innerMonologue === 'string'
    || typeof parsed.action_type === 'string'
    || typeof parsed.actionType === 'string'
    || (parsed.bdi_update && typeof parsed.bdi_update === 'object')
  )) {
    const publicAction = typeof parsed.public_action === 'string'
      ? parsed.public_action.trim()
      : (typeof parsed.publicAction === 'string'
        ? parsed.publicAction.trim()
        : (typeof parsed.action === 'string' ? parsed.action.trim() : ''));
    if (!publicAction) {
      return {
        structured: false,
        truncated: false,
        publicAction: '',
        innerMonologue: '',
        actionType: 'wait',
        actionIntent: null,
        provenance: normalizeProvenance(null),
        planRevisions: [],
        mentalStateUpdates: [],
        transmissions: [],
        bdi: baseBdi,
      };
    }
    const innerMonologue = typeof parsed.inner_monologue === 'string'
      ? parsed.inner_monologue
      : (typeof parsed.innerMonologue === 'string' ? parsed.innerMonologue : '');
    const upd = parsed.bdi_update && typeof parsed.bdi_update === 'object'
      ? parsed.bdi_update
      : (parsed.bdiUpdate && typeof parsed.bdiUpdate === 'object' ? parsed.bdiUpdate : {});
    const rawActionType = String(parsed.action_type ?? parsed.actionType ?? 'act').trim().toLowerCase();
    const actionType = VALID_ACTION_TYPES.has(rawActionType) ? rawActionType : 'act';
    const provenance = normalizeProvenance(parsed.provenance);
    const planRevisions = normalizePlanRevisions(
      parsed.plan_revisions ?? parsed.planRevisions ?? upd.plan_revisions ?? upd.planRevisions
    );
    const mentalStateUpdates = Array.isArray(parsed.mental_state_updates)
      ? parsed.mental_state_updates
      : (Array.isArray(upd.mental_state_updates) ? upd.mental_state_updates : []);
    const rawTransmissions = Array.isArray(parsed.transmissions)
      ? parsed.transmissions
      : (Array.isArray(parsed.claims) ? parsed.claims : []);
    const transmissions = rawTransmissions
      .filter(t => t && typeof t === 'object')
      .map(t => ({
        listener_id: parsePositiveInt(t.listener_id ?? t.listenerId ?? t.to_character_id ?? t.toCharacterId),
        fact_key: String(t.fact_key ?? t.factKey ?? '').trim(),
        fact_id: t.fact_id ?? t.factId ?? null,
        speaker_believed_content: String(t.speaker_believed_content ?? t.speakerBelievedContent ?? t.speaker_believed_claim ?? '').trim(),
        stated_content: String(t.stated_content ?? t.statedContent ?? t.stated_claim ?? '').trim(),
        distortion_type: String(t.distortion_type ?? t.distortionType ?? t.distortion_kind ?? 'truthful').trim().toLowerCase() || 'truthful',
        deception_motive: String(t.deception_motive ?? t.deceptionMotive ?? t.motive ?? '').trim(),
        source_transmission_id: parsePositiveInt(t.source_transmission_id ?? t.sourceTransmissionId ?? t.parent_transmission_id),
        source_type: String(t.source_type ?? t.sourceType ?? 'hearsay').trim() || 'hearsay',
        source_event_id: parsePositiveInt(t.source_event_id ?? t.sourceEventId),
      }))
      .filter(t => t.fact_key);
    const actionIntent = extractRawActionIntent(parsed);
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
      truncated: false,
      publicAction,
      innerMonologue,
      actionType,
      actionIntent,
      provenance,
      planRevisions,
      mentalStateUpdates,
      transmissions,
      bdi: nextBdi,
    };
  }
  return {
    structured: false,
    truncated: false,
    publicAction: '',
    innerMonologue: '',
    actionType: 'wait',
    actionIntent: null,
    provenance: normalizeProvenance(null),
    planRevisions: [],
    mentalStateUpdates: [],
    transmissions: [],
    bdi: baseBdi,
  };
}

function parseGmActionOutcomes(resolutionText, characters = [], options = {}) {
  const finishReason = String(options?.finishReason || '').trim().toLowerCase();
  const truncated = Boolean(options?.truncated || finishReason === 'length');
  if (truncated) {
    return {
      structured: false,
      truncated: true,
      outcomes: [],
    };
  }
  const allowedCharIds = new Set(characters.map(ch => Number(ch.id)).filter(id => Number.isInteger(id) && id > 0));
  const objs = extractAllJsonObjects(resolutionText);
  let rawList = null;
  for (const obj of objs) {
    if (obj && Array.isArray(obj.action_outcomes)) {
      rawList = obj.action_outcomes;
      break;
    }
  }
  if (!Array.isArray(rawList)) {
    return {
      structured: false,
      truncated: false,
      outcomes: [],
    };
  }
  const outcomeMap = new Map();
  let matchedCount = 0;
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const cid = parsePositiveInt(item.character_id ?? item.characterId);
    if (!cid) continue;
    if (allowedCharIds.size > 0 && !allowedCharIds.has(cid)) continue;
    const st = String(item.status || '').trim().toLowerCase();
    if (!VALID_OUTCOME_STATUSES.has(st)) continue;
    outcomeMap.set(cid, {
      character_id: cid,
      status: st,
      blocker_reason: String(item.blocker_reason ?? item.blockerReason ?? '').trim(),
      world_constraint: String(item.world_constraint ?? item.worldConstraint ?? '').trim(),
    });
    matchedCount += 1;
  }
  if (allowedCharIds.size > 0 && matchedCount === 0) {
    return {
      structured: false,
      truncated: false,
      outcomes: [],
    };
  }
  const ordered = [];
  if (allowedCharIds.size > 0) {
    for (const ch of characters) {
      const cid = Number(ch.id);
      if (outcomeMap.has(cid)) {
        ordered.push(outcomeMap.get(cid));
      } else {
        ordered.push({
          character_id: cid,
          status: 'partial',
          blocker_reason: '主持人未显式裁决该角色结果',
          world_constraint: '',
        });
      }
    }
  } else {
    ordered.push(...outcomeMap.values());
  }
  return {
    structured: true,
    truncated: false,
    outcomes: ordered,
  };
}

function validateActionProvenance(provenance, compiledInput, gatedSecrets = []) {
  const prov = normalizeProvenance(provenance);
  const activeGoalIds = new Set((compiledInput?.goals || []).map(g => String(g.item_id)));
  const goalValid = !prov.goal_id || activeGoalIds.has(prov.goal_id);

  const allowedRefs = new Set();
  for (const group of ['known', 'suspected', 'falseBeliefs', 'secondOrder']) {
    for (const b of (compiledInput?.beliefs?.[group] || [])) {
      if (b.fact_key) allowedRefs.add(String(b.fact_key));
      if (b.id != null) allowedRefs.add(`belief:${b.id}`);
      if (b.subject_kind && b.subject_ref) allowedRefs.add(`${b.subject_kind}:${b.subject_ref}`);
    }
  }
  for (const rel of (compiledInput?.relations || [])) {
    if (rel.public_id) allowedRefs.add(`relation:${rel.public_id}`);
  }
  const gatedRefSet = new Set();
  for (const sec of (gatedSecrets || [])) {
    if (sec.factId) gatedRefSet.add(String(sec.factId));
    if (sec.factKey) gatedRefSet.add(String(sec.factKey));
  }

  const invalidEpistemicRefs = [];
  const sanitizedEpistemicRefs = [];
  for (const ref of prov.epistemic_refs) {
    const r = String(ref).trim();
    if (!r) continue;
    const isGated = gatedRefSet.has(r);
    const isPublicObservation = r.startsWith('obs:') || r.startsWith('public:') || r.startsWith('turn:');
    if (isGated || (!isPublicObservation && allowedRefs.size > 0 && !allowedRefs.has(r))) {
      invalidEpistemicRefs.push(r);
    } else {
      sanitizedEpistemicRefs.push(r);
    }
  }

  return {
    provenance: {
      ...prov,
      epistemic_refs: sanitizedEpistemicRefs,
    },
    validation: {
      valid: goalValid && invalidEpistemicRefs.length === 0,
      goalValid,
      invalidEpistemicRefs,
    },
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

function parseBeatVerdict(resolutionText, options = {}) {
  const finishReason = String(options?.finishReason || '').trim().toLowerCase();
  const truncated = Boolean(options?.truncated || finishReason === 'length');
  if (truncated) {
    return { structured: false, truncated: true, beat_status: 'in_progress', reason: '' };
  }
  const objs = extractAllJsonObjects(resolutionText);
  for (const parsed of objs) {
    if (parsed && typeof parsed.beat_status === 'string') {
      const st = parsed.beat_status.trim().toLowerCase();
      if (st === 'completed' || st === 'in_progress') {
        return {
          structured: true,
          truncated: false,
          beat_status: st,
          reason: typeof parsed.reason === 'string' ? parsed.reason.trim() : '',
        };
      }
    }
  }
  return { structured: false, truncated: false, beat_status: 'in_progress', reason: '' };
}

function parseCriticVerdict(criticText, options = {}) {
  const finishReason = String(options?.finishReason || '').trim().toLowerCase();
  const truncated = Boolean(options?.truncated || finishReason === 'length');
  if (!truncated) {
    const parsed = extractJsonObject(criticText);
    if (parsed && typeof parsed.action === 'string') {
      const action = parsed.action.trim().toLowerCase();
      if (VALID_CRITIC_ACTIONS.has(action)) {
        return {
          structured: true,
          truncated: false,
          action,
          reason: typeof parsed.reason === 'string' ? parsed.reason.trim() : '',
          directive: typeof parsed.directive === 'string' ? parsed.directive.trim() : '',
        };
      }
    }
  }
  return {
    structured: false,
    truncated,
    action: 'pause_for_author',
    reason: truncated
      ? '评论员输出被长度截断，按安全策略暂停等待作者确认。'
      : '评论员输出缺少有效结构化裁决，按安全策略暂停等待作者确认。',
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

function hasWave1SessionColumns() {
  try {
    return db.all('PRAGMA table_info(simulation_sessions)').some(col => col.name === 'proactive_mode');
  } catch (_) {
    return false;
  }
}

function hasWave1StateColumns() {
  try {
    return db.all('PRAGMA table_info(simulation_character_states)').some(col => col.name === 'decision_input_json');
  } catch (_) {
    return false;
  }
}

function hasWave2ClockSessionColumns() {
  try {
    return db.all('PRAGMA table_info(simulation_sessions)').some(col => col.name === 'story_time_label');
  } catch (_) {
    return false;
  }
}

function hasWave2TurnColumns() {
  try {
    return db.all('PRAGMA table_info(simulation_turns)').some(col => col.name === 'action_intents_json');
  } catch (_) {
    return false;
  }
}

function hasWave4LongRunColumns() {
  try {
    return db.all('PRAGMA table_info(simulation_sessions)').some(col => col.name === 'horizon_days');
  } catch (_) {
    return false;
  }
}

function hasOffscreenEnabledColumn() {
  try {
    return db.all('PRAGMA table_info(simulation_sessions)').some(col => col.name === 'offscreen_enabled');
  } catch (_) {
    return false;
  }
}

function hasWorldStatePersistenceColumns() {
  try {
    const names = new Set(db.all('PRAGMA table_info(simulation_sessions)').map(col => col.name));
    return (
      names.has('start_world_day') &&
      names.has('days_per_turn') &&
      names.has('protagonist_id') &&
      names.has('protagonist_location_id') &&
      names.has('present_character_ids_json')
    );
  } catch (_) {
    return false;
  }
}

function serializePresentCharacterIds(spec) {
  if (spec === null || spec === undefined || typeof spec === 'function') return null;
  if (Array.isArray(spec) || typeof spec === 'object') {
    try {
      return JSON.stringify(spec);
    } catch (_) {
      return null;
    }
  }
  return null;
}

function parsePresentCharacterIds(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const parsed = parseJsonSafe(raw, null);
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') return parsed;
  return null;
}

function presentCharacterIdsToJSON(spec) {
  if (spec === null || spec === undefined || typeof spec === 'function') return null;
  if (Array.isArray(spec)) return [...spec];
  if (typeof spec === 'object') return { ...spec };
  return null;
}

function persistOffscreenEnabledColumn(session) {
  if (!session || !hasOffscreenEnabledColumn()) return;
  try {
    const val = session.offscreenEnabled === false
      ? 0
      : (session.offscreenEnabled === true ? 1 : null);
    db.run(
      'UPDATE simulation_sessions SET offscreen_enabled = ? WHERE id = ?',
      [val, session.id]
    );
  } catch (_) {
    // Best-effort persistence
  }
}

function persistWorldStateColumns(session) {
  if (!session || !hasWorldStatePersistenceColumns()) return;
  try {
    const startWorldDay = session.startWorldDay != null && Number.isFinite(Number(session.startWorldDay))
      ? Math.floor(Number(session.startWorldDay))
      : null;
    const daysPerTurn = session.daysPerTurn != null && Number.isFinite(Number(session.daysPerTurn))
      ? Number(session.daysPerTurn)
      : null;
    db.run(
      `UPDATE simulation_sessions
       SET start_world_day = ?,
           days_per_turn = ?,
           protagonist_id = ?,
           protagonist_location_id = ?,
           present_character_ids_json = ?
       WHERE id = ?`,
      [
        startWorldDay,
        daysPerTurn,
        parsePositiveInt(session.protagonistId),
        parsePositiveInt(session.protagonistLocationId),
        serializePresentCharacterIds(session.presentCharacterIds),
        session.id,
      ]
    );
  } catch (_) {
    // Best-effort persistence
  }
}

function hasLlmCallsSimulationColumn() {
  try {
    return db.all('PRAGMA table_info(llm_calls)').some(col => col.name === 'simulation_id');
  } catch (_) {
    return false;
  }
}

function persistWave4LongRunColumns(session, now) {
  if (!session || !hasWave4LongRunColumns()) return;
  try {
    db.run(
      `UPDATE simulation_sessions
       SET horizon_days = ?,
           world_clock_day = ?,
           world_clock_minute = ?,
           pending_queue_json = ?,
           actor_plans_json = ?,
           completed_actions_json = ?,
           max_llm_calls = ?,
           used_llm_calls = ?,
           max_tokens = ?,
           used_tokens = ?,
           max_cost_usd = ?,
           used_cost_usd = ?,
           pause_reason = ?,
           replay_mode = ?,
           replay_source_session_id = ?,
           checkpoint_seq = ?,
           current_phase = ?,
           current_turn_index = ?,
           budgets_json = ?,
           updated_at = ?
       WHERE id = ?`,
      [
        session.horizonDays ?? null,
        Number(session.worldClockDay ?? 1),
        Number(session.worldClockMinute ?? 0),
        JSON.stringify(session.pendingQueue || []),
        JSON.stringify(session.actorPlans || []),
        JSON.stringify(session.completedActions || []),
        session.maxLlmCalls ?? null,
        Number(session.usedLlmCalls ?? 0),
        session.maxTokens ?? null,
        Number(session.usedTokens ?? 0),
        session.maxCostUsd ?? null,
        Number(session.usedCostUsd ?? 0),
        session.pauseReason ?? null,
        session.replayMode || 'live',
        session.replaySourceSessionId ?? null,
        Number(session.checkpointSeq ?? 0),
        session.currentPhase || 'idle',
        Number(session.currentTurnIndex ?? session.currentTurn ?? 0),
        JSON.stringify(session.budgets || {}),
        now || new Date().toISOString(),
        session.id,
      ]
    );
  } catch (_) {
    // Best-effort persistence
  }
  persistOffscreenEnabledColumn(session);
  persistWorldStateColumns(session);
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
    decisionInput: parseJsonSafe(row.decision_input_json, {}),
    planState: parseJsonSafe(row.plan_state_json, {}),
    pendingFeedback: parseJsonSafe(row.pending_feedback_json, []),
    provenance: parseJsonSafe(row.provenance_json, {}),
    createdAt: row.created_at,
  };
}

function persistCharacterState(simId, characterId, turn, state) {
  if (!simId || !hasCharacterStatesTable()) return;
  try {
    const now = state.createdAt || new Date().toISOString();
    const cappedDecisionInput = capDecisionInputSnapshot(state.decisionInput || {});
    const planStateObj = state.planState && typeof state.planState === 'object' ? state.planState : {};
    const pendingFeedbackArr = Array.isArray(state.pendingFeedback) ? state.pendingFeedback : [];
    const provenanceObj = state.provenance && typeof state.provenance === 'object' ? state.provenance : {};

    if (hasWave1StateColumns()) {
      db.run(
        `INSERT INTO simulation_character_states (
           sim_id, character_id, turn, beliefs_json, desires_json, intentions_json,
           emotional_state, inner_monologue, public_action, disclosure_meta_json,
           decision_input_json, plan_state_json, pending_feedback_json, provenance_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(sim_id, character_id, turn) DO UPDATE SET
           beliefs_json = excluded.beliefs_json,
           desires_json = excluded.desires_json,
           intentions_json = excluded.intentions_json,
           emotional_state = excluded.emotional_state,
           inner_monologue = excluded.inner_monologue,
           public_action = excluded.public_action,
           disclosure_meta_json = excluded.disclosure_meta_json,
           decision_input_json = excluded.decision_input_json,
           plan_state_json = excluded.plan_state_json,
           pending_feedback_json = excluded.pending_feedback_json,
           provenance_json = excluded.provenance_json`,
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
          JSON.stringify(cappedDecisionInput),
          JSON.stringify(planStateObj),
          JSON.stringify(pendingFeedbackArr),
          JSON.stringify(provenanceObj),
          now,
        ]
      );
      return;
    }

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

function getLatestCharacterStateEntry(session, characterId) {
  const list = session?.characterStates?.[String(characterId)];
  if (!Array.isArray(list) || !list.length) return null;
  return list[list.length - 1];
}

function getLatestCharacterBdi(session, characterId) {
  const latest = getLatestCharacterStateEntry(session, characterId);
  if (!latest) return cloneBdi(null);
  return cloneBdi(latest);
}

function getLatestCharacterPlanState(session, characterId, compiledInput = null) {
  const latest = getLatestCharacterStateEntry(session, characterId);
  if (latest && latest.planState && typeof latest.planState === 'object' && Object.keys(latest.planState).length > 0) {
    return clonePlanState(latest.planState);
  }
  return createInitialPlanState(compiledInput);
}

function getLatestCharacterPendingFeedback(session, characterId) {
  const latest = getLatestCharacterStateEntry(session, characterId);
  return Array.isArray(latest?.pendingFeedback) ? latest.pendingFeedback.map(f => ({ ...f })) : [];
}

function seedInitialCharacterBdi(session, characters, { chapterScope = null, chapterId = null, branchId = null } = {}) {
  const numericBranchId = branchId != null && /^\d+$/.test(String(branchId)) ? Number(branchId) : null;
  const effectiveChapterId = chapterScope ? chapterScope.chapterId : chapterId;
  const effectiveStoryTimeOrder = chapterScope?.storyTimeOrder ?? null;
  syncAdoptedSimulationSessions(db, session.bookId);

  for (const char of characters) {
    const existing = session.characterStates?.[String(char.id)] || [];
    if (existing.some(s => Number(s.turn) === 0)) continue;

    const beliefs = [];
    const desires = [];
    const intentions = [];
    let emotionalState = '';
    let compiled = null;

    try {
      compiled = compileCharacterDecisionInput(db, session.bookId, char, {
        premise: session.premise,
        branchId: numericBranchId,
        asOfChapter: effectiveChapterId,
        storyTimeOrder: effectiveStoryTimeOrder,
        allowedIdSet: chapterScope ? chapterScope.allowedIdSet : undefined,
        proactiveMode: session.proactiveMode,
      });
      const ci = compiled.compiledInput;
      // Strictly include ONLY knownBeliefs, suspectedBeliefs, falseBeliefs, and secondOrderBeliefs.
      // NEVER include unknownBeliefs or secretKeywords.
      for (const b of (ci.beliefs?.known || [])) {
        const claim = String(b.belief_claim || b.fact_key || '').trim();
        if (claim) beliefs.push(`[已知] ${b.fact_key ? `${b.fact_key}: ` : ''}${claim}`);
      }
      for (const b of (ci.beliefs?.suspected || [])) {
        const claim = String(b.belief_claim || b.fact_key || '').trim();
        if (claim) beliefs.push(`[怀疑] ${b.fact_key ? `${b.fact_key}: ` : ''}${claim}`);
      }
      for (const b of (ci.beliefs?.falseBeliefs || [])) {
        const claim = String(b.belief_claim || b.fact_key || '').trim();
        if (claim) beliefs.push(`[确信] ${b.fact_key ? `${b.fact_key}: ` : ''}${claim}`);
      }
      for (const b of (ci.beliefs?.secondOrder || [])) {
        const about = b.about_character_name || (b.about_character_id ? `#${b.about_character_id}` : '');
        const attrLabel = ATTRIBUTED_STATUS_LABELS[b.attributed_status] || b.attributed_status || '认知';
        const claim = String(b.belief_claim || b.fact_key || '').trim();
        if (claim) beliefs.push(`[他人认知] 认为${about}${attrLabel}(${b.fact_key || ''}): ${claim}`);
      }
      // Hydrate Turn 0 desires/intentions/emotions from replayed mental state + worldbuilding setup (#68 AC1)
      for (const g of (ci.goals || [])) {
        const src = g.source_session_id ? ` [来源:${g.source_session_id}]` : '';
        desires.push(`${g.title}${g.progress > 0 ? `（进度${Math.round(g.progress * 100)}%）` : ''}${src}`);
      }
      for (const p of (ci.plans || [])) {
        const src = p.source_session_id ? ` [来源:${p.source_session_id}]` : '';
        intentions.push(`[计划:${p.item_id}] ${p.title}${src}`);
      }
      for (const c of (ci.commitments || [])) {
        const due = c.due_condition ? `（${c.due_condition}）` : '';
        const src = c.source_session_id ? ` [来源:${c.source_session_id}]` : '';
        intentions.push(`[承诺:${c.commitment_id}] ${c.summary}${due}${src}`);
      }
      if (ci.emotions && ci.emotions.length > 0) {
        emotionalState = ci.emotions
          .map(e => String(e.emotional_state || e.title || '').trim())
          .filter(Boolean)
          .join('；');
      }
    } catch (_) {
      // Best-effort seeding
    }

    const planState = createInitialPlanState(compiled?.compiledInput || null);
    const decisionInputSnapshot = compiled
      ? capDecisionInputSnapshot({
        compiledInput: compiled.compiledInput,
        systemPrompt: compiled.systemPrompt,
        charPrompt: '',
        secretLeakCheck: compiled.secretLeakCheck,
      })
      : {};

    const turn0 = {
      simId: session.id,
      characterId: Number(char.id),
      turn: 0,
      beliefs: normalizeStringList(beliefs),
      desires: normalizeStringList(desires),
      intentions: normalizeStringList(intentions),
      emotionalState,
      innerMonologue: '',
      publicAction: '',
      disclosureMeta: {},
      decisionInput: decisionInputSnapshot,
      planState,
      pendingFeedback: [],
      provenance: {},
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
    if (hasExtendedSessionColumns() && hasWave1SessionColumns()) {
      const hasClockLabel = hasWave2ClockSessionColumns();
      if (hasClockLabel) {
        db.run(
          `INSERT INTO simulation_sessions (
             id, book_id, book_title, premise, characters_json, turns, current_turn,
             chapter_id, branch_id, scene_id, story_time_order, story_time_label, adoption_status, proactive_mode, max_blocked_retries,
             beat_sheet_json, beat_state_json, steering_queue_json,
             model_overrides_json, budgets_json, include_critic,
             status, reason, error, critic_notes, scratchpad_json, events_json,
             created_at, updated_at, finished_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             turns = excluded.turns,
             current_turn = excluded.current_turn,
             scene_id = excluded.scene_id,
             story_time_order = excluded.story_time_order,
             story_time_label = excluded.story_time_label,
             adoption_status = CASE WHEN simulation_sessions.adoption_status = 'adopted' THEN 'adopted' ELSE excluded.adoption_status END,
             proactive_mode = excluded.proactive_mode,
             max_blocked_retries = excluded.max_blocked_retries,
             beat_sheet_json = excluded.beat_sheet_json,
             beat_state_json = excluded.beat_state_json,
             steering_queue_json = excluded.steering_queue_json,
             budgets_json = excluded.budgets_json,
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
            session.storyTimeOrder ?? null,
            String(session.storyTimeLabel || '').trim(),
            session.adoptionStatus || 'draft',
            session.proactiveMode ? 1 : 0,
            Number.isInteger(session.maxBlockedRetries) ? session.maxBlockedRetries : DEFAULT_MAX_BLOCKED_RETRIES,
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
        persistWave4LongRunColumns(session, now);
        return;
      }
      db.run(
        `INSERT INTO simulation_sessions (
           id, book_id, book_title, premise, characters_json, turns, current_turn,
           chapter_id, branch_id, scene_id, story_time_order, adoption_status, proactive_mode, max_blocked_retries,
           beat_sheet_json, beat_state_json, steering_queue_json,
           model_overrides_json, budgets_json, include_critic,
           status, reason, error, critic_notes, scratchpad_json, events_json,
           created_at, updated_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           turns = excluded.turns,
           current_turn = excluded.current_turn,
           scene_id = excluded.scene_id,
           story_time_order = excluded.story_time_order,
           adoption_status = CASE WHEN simulation_sessions.adoption_status = 'adopted' THEN 'adopted' ELSE excluded.adoption_status END,
           proactive_mode = excluded.proactive_mode,
           max_blocked_retries = excluded.max_blocked_retries,
           beat_sheet_json = excluded.beat_sheet_json,
           beat_state_json = excluded.beat_state_json,
           steering_queue_json = excluded.steering_queue_json,
           budgets_json = excluded.budgets_json,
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
          session.storyTimeOrder ?? null,
          session.adoptionStatus || 'draft',
          session.proactiveMode ? 1 : 0,
          Number.isInteger(session.maxBlockedRetries) ? session.maxBlockedRetries : DEFAULT_MAX_BLOCKED_RETRIES,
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
           budgets_json = excluded.budgets_json,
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
         budgets_json = excluded.budgets_json,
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
    if (hasWave2TurnColumns()) {
      const storyOrder = parseOptionalFiniteNumber(turnEntry.storyTimeOrder ?? turnEntry.story_time_order);
      const storyLabel = String(turnEntry.storyTimeLabel ?? turnEntry.story_time_label ?? '').trim();
      const actionIntents = Array.isArray(turnEntry.action_intents)
        ? turnEntry.action_intents
        : (Array.isArray(turnEntry.actionIntents) ? turnEntry.actionIntents : []);
      const adjudicationVerdicts = Array.isArray(turnEntry.adjudication_verdicts)
        ? turnEntry.adjudication_verdicts
        : (Array.isArray(turnEntry.adjudicationVerdicts) ? turnEntry.adjudicationVerdicts : []);
      const stateDeltas = Array.isArray(turnEntry.state_deltas)
        ? turnEntry.state_deltas
        : (Array.isArray(turnEntry.stateDeltas) ? turnEntry.stateDeltas : []);
      const observations = Array.isArray(turnEntry.observations) ? turnEntry.observations : [];

      db.run(
        `INSERT INTO simulation_turns (
           sim_id, turn, observation, actions_json, resolution,
           gm_model_name, gm_tool_events_json, outcome_json,
           story_time_order, story_time_label, action_intents_json,
           adjudication_verdicts_json, state_deltas_json, observations_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(sim_id, turn) DO UPDATE SET
           observation = excluded.observation,
           actions_json = excluded.actions_json,
           resolution = excluded.resolution,
           gm_model_name = excluded.gm_model_name,
           gm_tool_events_json = excluded.gm_tool_events_json,
           outcome_json = excluded.outcome_json,
           story_time_order = excluded.story_time_order,
           story_time_label = excluded.story_time_label,
           action_intents_json = excluded.action_intents_json,
           adjudication_verdicts_json = excluded.adjudication_verdicts_json,
           state_deltas_json = excluded.state_deltas_json,
           observations_json = excluded.observations_json`,
        [
          simId,
          turnEntry.turn,
          turnEntry.observation || '',
          JSON.stringify(turnEntry.actions || []),
          turnEntry.resolution || '',
          turnEntry.gmModelName ?? null,
          JSON.stringify(turnEntry.gmToolEvents || []),
          turnEntry.outcome !== undefined ? JSON.stringify(turnEntry.outcome) : null,
          storyOrder,
          storyLabel,
          JSON.stringify(actionIntents),
          JSON.stringify(adjudicationVerdicts),
          JSON.stringify(stateDeltas),
          JSON.stringify(observations),
          new Date().toISOString(),
        ]
      );
      return;
    }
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
      const persistedObs = parseJsonSafe(row.observations_json, null);
      const reconstructedObs = obsByTurn.get(turnNum);
      const observations = Array.isArray(persistedObs) && persistedObs.length
        ? persistedObs
        : (reconstructedObs && reconstructedObs.length ? reconstructedObs : null);
      const storyTimeOrder = parseOptionalFiniteNumber(row.story_time_order);
      const storyTimeLabel = String(row.story_time_label || '').trim();
      const actionIntents = parseJsonSafe(row.action_intents_json, []);
      const adjudicationVerdicts = parseJsonSafe(row.adjudication_verdicts_json, []);
      const stateDeltas = parseJsonSafe(row.state_deltas_json, []);
      return {
        turn: turnNum,
        storyTimeOrder,
        story_time_order: storyTimeOrder,
        storyTimeLabel,
        story_time_label: storyTimeLabel,
        observation: row.observation || '',
        ...(observations ? { observations } : {}),
        actions: parseJsonSafe(row.actions_json, []),
        action_intents: Array.isArray(actionIntents) ? actionIntents : [],
        adjudication_verdicts: Array.isArray(adjudicationVerdicts) ? adjudicationVerdicts : [],
        state_deltas: Array.isArray(stateDeltas) ? stateDeltas : [],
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

function resolveHydratedStartWorldDay(row) {
  if (row && row.start_world_day != null && Number.isFinite(Number(row.start_world_day))) {
    return Number(row.start_world_day);
  }
  if (row && row.id && hasWave4LongRunColumns()) {
    try {
      const cp = db.get(
        'SELECT world_day FROM simulation_checkpoints WHERE sim_id = ? AND world_day IS NOT NULL ORDER BY turn_index ASC, id ASC LIMIT 1',
        [String(row.id)]
      );
      if (cp && cp.world_day != null && Number.isFinite(Number(cp.world_day))) {
        return Number(cp.world_day);
      }
    } catch (_) {
      // Ignore checkpoint lookup failure
    }
  }
  return row && row.world_clock_day != null && Number.isFinite(Number(row.world_clock_day))
    ? Number(row.world_clock_day)
    : 1;
}

function resolveHydratedDaysPerTurn(row, horizonDays) {
  if (row && row.days_per_turn != null && Number.isFinite(Number(row.days_per_turn))) {
    return Number(row.days_per_turn);
  }
  return horizonDays != null ? 1 : 0;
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
    storyTimeOrder: row.story_time_order != null ? parseOptionalFiniteNumber(row.story_time_order) : parseOptionalFiniteNumber(scratchpadState?.storyTimeOrder),
    storyTimeLabel: String(row.story_time_label || scratchpadState?.storyTimeLabel || '').trim(),
    adoptionStatus: row.adoption_status || 'draft',
    proactiveMode: Boolean(row.proactive_mode),
    maxBlockedRetries: row.max_blocked_retries != null ? Number(row.max_blocked_retries) : DEFAULT_MAX_BLOCKED_RETRIES,
    beatSheet,
    beatState,
    steeringQueue,
    characterStates,
    modelOverrides,
    budgets,
    includeCritic: Boolean(row.include_critic),
    initialScratchpad: scratchpadState,
    horizonDays: row.horizon_days != null ? Number(row.horizon_days) : null,
    startWorldDay: resolveHydratedStartWorldDay(row),
    daysPerTurn: resolveHydratedDaysPerTurn(row, row.horizon_days != null ? Number(row.horizon_days) : null),
    worldClockDay: row.world_clock_day != null ? Number(row.world_clock_day) : 1,
    worldClockMinute: row.world_clock_minute != null ? Number(row.world_clock_minute) : 0,
    pendingQueue: parseJsonSafe(row.pending_queue_json, []),
    actorPlans: parseJsonSafe(row.actor_plans_json, []),
    completedActions: parseJsonSafe(row.completed_actions_json, []),
    maxLlmCalls: row.max_llm_calls != null ? Number(row.max_llm_calls) : null,
    usedLlmCalls: Number(row.used_llm_calls ?? 0),
    maxTokens: row.max_tokens != null ? Number(row.max_tokens) : null,
    usedTokens: Number(row.used_tokens ?? 0),
    maxCostUsd: row.max_cost_usd != null ? Number(row.max_cost_usd) : null,
    usedCostUsd: Number(row.used_cost_usd ?? 0),
    pauseReason: row.pause_reason ?? null,
    replayMode: row.replay_mode || 'live',
    replaySourceSessionId: row.replay_source_session_id ?? null,
    checkpointSeq: Number(row.checkpoint_seq ?? 0),
    currentPhase: row.current_phase || 'idle',
    currentTurnIndex: Number(row.current_turn_index ?? row.current_turn ?? 0),
    offscreenEnabled: row.offscreen_enabled != null ? Boolean(Number(row.offscreen_enabled)) : true,
    protagonistId: parsePositiveInt(row.protagonist_id),
    protagonistLocationId: parsePositiveInt(row.protagonist_location_id),
    presentCharacterIds: parsePresentCharacterIds(row.present_character_ids_json),
  });
  session.currentTurn = Number(row.current_turn) || 0;
  session.status = row.status || 'finished';
  session.reason = row.reason ?? null;
  session.pauseReason = row.pause_reason ?? session.pauseReason ?? null;
  session.error = row.error ?? null;
  session.criticNotes = row.critic_notes ?? null;
  session.createdAt = row.created_at;
  session.finishedAt = row.finished_at ?? null;
  session.transcript.push(...transcript);
  for (const t of transcript) {
    if (Array.isArray(t.state_deltas) && t.state_deltas.length) {
      session.sandboxDeltas.push(...t.state_deltas);
    }
  }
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
    storyTimeOrder: row.story_time_order != null ? parseOptionalFiniteNumber(row.story_time_order) : null,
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
    storyTimeOrder: row.story_time_order != null ? parseOptionalFiniteNumber(row.story_time_order) : parseOptionalFiniteNumber(scratchpad?.storyTimeOrder),
    storyTimeLabel: String(row.story_time_label || scratchpad?.storyTimeLabel || '').trim(),
    adoptionStatus: row.adoption_status || 'draft',
    proactiveMode: Boolean(row.proactive_mode),
    maxBlockedRetries: row.max_blocked_retries != null ? Number(row.max_blocked_retries) : DEFAULT_MAX_BLOCKED_RETRIES,
    beatSheet,
    beatState,
    steeringQueue,
    characterStates,
    status: row.status,
    reason: row.reason ?? null,
    pauseReason: row.pause_reason ?? null,
    error: row.error ?? null,
    criticNotes: row.critic_notes ?? null,
    budgets: parseJsonSafe(row.budgets_json, {}),
    horizonDays: row.horizon_days != null ? Number(row.horizon_days) : null,
    startWorldDay: resolveHydratedStartWorldDay(row),
    daysPerTurn: resolveHydratedDaysPerTurn(row, row.horizon_days != null ? Number(row.horizon_days) : null),
    worldClockDay: row.world_clock_day != null ? Number(row.world_clock_day) : 1,
    worldClockMinute: row.world_clock_minute != null ? Number(row.world_clock_minute) : 0,
    pendingQueue: parseJsonSafe(row.pending_queue_json, []),
    actorPlans: parseJsonSafe(row.actor_plans_json, []),
    completedActions: parseJsonSafe(row.completed_actions_json, []),
    maxLlmCalls: row.max_llm_calls != null ? Number(row.max_llm_calls) : null,
    usedLlmCalls: Number(row.used_llm_calls ?? 0),
    maxTokens: row.max_tokens != null ? Number(row.max_tokens) : null,
    usedTokens: Number(row.used_tokens ?? 0),
    maxCostUsd: row.max_cost_usd != null ? Number(row.max_cost_usd) : null,
    usedCostUsd: Number(row.used_cost_usd ?? 0),
    replayMode: row.replay_mode || 'live',
    replaySourceSessionId: row.replay_source_session_id ?? null,
    checkpointSeq: Number(row.checkpoint_seq ?? 0),
    currentPhase: row.current_phase || 'idle',
    currentTurnIndex: Number(row.current_turn_index ?? row.current_turn ?? 0),
    offscreenEnabled: row.offscreen_enabled != null ? Boolean(Number(row.offscreen_enabled)) : true,
    protagonistId: parsePositiveInt(row.protagonist_id),
    protagonistLocationId: parsePositiveInt(row.protagonist_location_id),
    presentCharacterIds: parsePresentCharacterIds(row.present_character_ids_json),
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
  sceneId = null, storyTimeOrder = null, storyTimeLabel = '', adoptionStatus = 'draft',
  proactiveMode = false, maxBlockedRetries = DEFAULT_MAX_BLOCKED_RETRIES,
  beatSheet = [], beatState = null, steeringQueue = [], characterStates = {},
  modelOverrides, budgets, includeCritic, maxTurnRetries = DEFAULT_MAX_TURN_RETRIES, initialScratchpad = null,
  horizonDays = null, startWorldDay = null, daysPerTurn = null, worldClockDay = 1, worldClockMinute = 0,
  pendingQueue = [], actorPlans = [], completedActions = [],
  maxLlmCalls = null, usedLlmCalls = 0, maxTokens = null, usedTokens = 0,
  maxCostUsd = null, usedCostUsd = 0, pauseReason = null,
  replayMode = 'live', replaySourceSessionId = null,
  checkpointSeq = 0, currentPhase = 'idle', currentTurnIndex = 0,
  offscreenEnabled = null, protagonistId = null, protagonistLocationId = null,
  presentCharacterIds = null,
}) {
  const controller = new AbortController();
  const normalizedBranchId = parseBranchId(branchId);
  const normalizedStoryTimeOrder = parseOptionalFiniteNumber(storyTimeOrder);
  const normalizedStoryTimeLabel = String(storyTimeLabel || '').trim();
  const scratchpad = createScratchpad({
    simId,
    bookId: book.id,
    branchId: normalizedBranchId,
    chapterId,
    sceneId,
    storyTimeOrder: normalizedStoryTimeOrder,
    storyTimeLabel: normalizedStoryTimeLabel,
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
    storyTimeLabel: normalizedStoryTimeLabel,
    adoptionStatus: adoptionStatus || 'draft',
    proactiveMode: Boolean(proactiveMode),
    maxBlockedRetries: Number.isInteger(Number(maxBlockedRetries)) && Number(maxBlockedRetries) >= 1
      ? Math.min(MAX_BLOCKED_RETRIES_CAP, Number(maxBlockedRetries))
      : DEFAULT_MAX_BLOCKED_RETRIES,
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
    pauseRequested: false,
    pauseReason: pauseReason ?? null,
    horizonDays: horizonDays != null ? Number(horizonDays) : null,
    daysPerTurn: daysPerTurn != null && Number.isFinite(Number(daysPerTurn)) ? Number(daysPerTurn) : (horizonDays != null ? 1 : 0),
    startWorldDay: startWorldDay != null && Number.isFinite(Number(startWorldDay)) ? Number(startWorldDay) : Number(worldClockDay ?? 1),
    worldClockDay: Number(worldClockDay ?? 1),
    worldClockMinute: Number(worldClockMinute ?? 0),
    pendingQueue: Array.isArray(pendingQueue) ? [...pendingQueue] : [],
    actorPlans: Array.isArray(actorPlans) ? [...actorPlans] : [],
    completedActions: Array.isArray(completedActions) ? [...completedActions] : [],
    maxLlmCalls: maxLlmCalls != null ? Number(maxLlmCalls) : null,
    usedLlmCalls: Number(usedLlmCalls ?? 0),
    maxTokens: maxTokens != null ? Number(maxTokens) : null,
    usedTokens: Number(usedTokens ?? 0),
    maxCostUsd: maxCostUsd != null ? Number(maxCostUsd) : null,
    usedCostUsd: Number(usedCostUsd ?? 0),
    replayMode: VALID_REPLAY_MODES.has(String(replayMode || 'live')) ? String(replayMode || 'live') : 'live',
    replaySourceSessionId: replaySourceSessionId ? String(replaySourceSessionId).trim() : null,
    checkpointSeq: Number(checkpointSeq ?? 0),
    currentPhase: currentPhase || 'idle',
    currentTurnIndex: Number(currentTurnIndex ?? 0),
    offscreenEnabled: offscreenEnabled === undefined ? null : offscreenEnabled,
    protagonistId: parsePositiveInt(protagonistId),
    protagonistLocationId: parsePositiveInt(protagonistLocationId),
    presentCharacterIds: presentCharacterIds ?? null,
    offscreenEvents: [],
    discoveredClues: [],
    sandboxDeltas: [],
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
    storyTimeLabel: session.storyTimeLabel || '',
    adoptionStatus: session.adoptionStatus || 'draft',
    proactiveMode: Boolean(session.proactiveMode),
    maxBlockedRetries: session.maxBlockedRetries ?? DEFAULT_MAX_BLOCKED_RETRIES,
    beatSheet: session.beatSheet,
    beatState: session.beatState,
    steeringQueue: session.steeringQueue,
    characterStates: session.characterStates,
    status: session.status,
    reason: session.reason,
    pauseReason: session.pauseReason ?? null,
    error: session.error,
    criticNotes: session.criticNotes,
    budgets: {
      ...(session.budgets || {}),
      max_llm_calls: session.maxLlmCalls ?? null,
      used_llm_calls: Number(session.usedLlmCalls ?? 0),
      remaining_llm_calls: session.maxLlmCalls != null ? Math.max(0, Number(session.maxLlmCalls) - Number(session.usedLlmCalls ?? 0)) : null,
      max_tokens: session.maxTokens ?? null,
      used_tokens: Number(session.usedTokens ?? 0),
      remaining_tokens: session.maxTokens != null ? Math.max(0, Number(session.maxTokens) - Number(session.usedTokens ?? 0)) : null,
      max_cost_usd: session.maxCostUsd ?? null,
      used_cost_usd: Number(session.usedCostUsd ?? 0),
      remaining_cost_usd: session.maxCostUsd != null
        ? Math.max(0, Math.round((Number(session.maxCostUsd) - Number(session.usedCostUsd ?? 0)) * 1000000) / 1000000)
        : null,
    },
    horizonDays: session.horizonDays ?? null,
    startWorldDay: Number(session.startWorldDay ?? session.worldClockDay ?? 1),
    daysPerTurn: Number(session.daysPerTurn ?? 0),
    worldClockDay: Number(session.worldClockDay ?? 1),
    worldClockMinute: Number(session.worldClockMinute ?? 0),
    pendingQueue: session.pendingQueue || [],
    actorPlans: session.actorPlans || [],
    completedActions: session.completedActions || [],
    maxLlmCalls: session.maxLlmCalls ?? null,
    usedLlmCalls: Number(session.usedLlmCalls ?? 0),
    maxTokens: session.maxTokens ?? null,
    usedTokens: Number(session.usedTokens ?? 0),
    maxCostUsd: session.maxCostUsd ?? null,
    usedCostUsd: Number(session.usedCostUsd ?? 0),
    replayMode: session.replayMode || 'live',
    replaySourceSessionId: session.replaySourceSessionId ?? null,
    checkpointSeq: Number(session.checkpointSeq ?? 0),
    currentPhase: session.currentPhase || 'idle',
    currentTurnIndex: Number(session.currentTurnIndex ?? session.currentTurn ?? 0),
    offscreenEnabled: session.offscreenEnabled,
    protagonistId: session.protagonistId ?? null,
    protagonistLocationId: session.protagonistLocationId ?? null,
    presentCharacterIds: presentCharacterIdsToJSON(session.presentCharacterIds),
    offscreenEvents: session.offscreenEvents || [],
    discoveredClues: session.discoveredClues || [],
    createdAt: session.createdAt,
    finishedAt: session.finishedAt,
    transcript: session.transcript,
    scratchpad: session.scratchpad.snapshot(),
    eventCount: session.events.length,
  });

  return session;
}

function scheduleCharactersForTurn(session, characters, { chapterScope = null, chapterId = null, numericBranchId = null, storyTimeOrder = null } = {}) {
  if (!session.proactiveMode || characters.length <= 1) {
    return { ordered: characters, schedule: null };
  }
  const scored = characters.map((char, idx) => {
    let compiled = null;
    try {
      compiled = compileCharacterDecisionInput(db, session.bookId, char, {
        premise: session.premise,
        branchId: numericBranchId,
        asOfChapter: chapterId,
        storyTimeOrder,
        allowedIdSet: chapterScope ? chapterScope.allowedIdSet : undefined,
        proactiveMode: true,
      });
    } catch (_) {
      compiled = null;
    }
    const goals = compiled?.compiledInput?.goals || [];
    const topGoal = goals[0] || null;
    const topPriority = topGoal
      ? Number(topGoal.priority || 0)
      : (compiled?.compiledInput?.states?.goal ? 50 : 0);
    const pendingFeedback = getLatestCharacterPendingFeedback(session, char.id);
    const planState = getLatestCharacterPlanState(session, char.id, compiled?.compiledInput || null);
    const prevEntry = getLatestCharacterStateEntry(session, char.id);
    const prevBeliefCount = Array.isArray(prevEntry?.beliefs) ? prevEntry.beliefs.length : 0;
    const currentBeliefCount = (compiled?.compiledInput?.beliefs?.known?.length || 0)
      + (compiled?.compiledInput?.beliefs?.suspected?.length || 0)
      + (compiled?.compiledInput?.beliefs?.falseBeliefs?.length || 0);
    const recentEpistemicBoost = currentBeliefCount > prevBeliefCount ? 40 : 0;
    const feedbackBoost = pendingFeedback.length > 0 ? 150 : 0;
    const commitmentBoost = (compiled?.compiledInput?.commitments?.length || 0) > 0 ? 25 : 0;
    const waitingPenalty = planState.status === 'waiting' || planState.status === 'abandoned' ? -500 : 0;
    const score = topPriority * 10 + feedbackBoost + recentEpistemicBoost + commitmentBoost + waitingPenalty;
    return {
      char,
      idx,
      score,
      topGoalId: topGoal ? topGoal.item_id : null,
      topPriority,
      hasPendingFeedback: pendingFeedback.length > 0,
      planStatus: planState.status,
    };
  });
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return {
    ordered: scored.map(s => s.char),
    schedule: scored.map(s => ({
      characterId: Number(s.char.id),
      characterName: s.char.name,
      topGoalId: s.topGoalId,
      topPriority: s.topPriority,
      hasPendingFeedback: s.hasPendingFeedback,
      planStatus: s.planStatus,
      score: s.score,
    })),
  };
}

function resolvePresentCharacterIdsForTurn(session, characters, turn) {
  const allIds = characters.map(c => Number(c.id));
  const spec = session.presentCharacterIds;
  if (spec === null || spec === undefined) return new Set(allIds);
  let raw = null;
  if (typeof spec === 'function') {
    raw = spec(turn, session);
  } else if (Array.isArray(spec)) {
    raw = spec;
  } else if (typeof spec === 'object') {
    raw = spec[String(turn)] ?? spec[turn] ?? spec.default ?? null;
  }
  if (!Array.isArray(raw)) return new Set(allIds);
  const validSet = new Set(allIds);
  const out = new Set();
  for (const id of raw) {
    const num = Number(id);
    if (Number.isInteger(num) && validSet.has(num)) out.add(num);
  }
  return out;
}

function extractUsageAndCost(result) {
  const usage = result && result.usage && typeof result.usage === 'object' ? result.usage : {};
  const promptTokens = Math.max(0, Number(usage.prompt_tokens ?? usage.promptTokens ?? usage.input_tokens ?? result?.promptTokens ?? 0) || 0);
  const completionTokens = Math.max(0, Number(usage.completion_tokens ?? usage.completionTokens ?? usage.output_tokens ?? result?.completionTokens ?? 0) || 0);
  const reasoningTokens = Math.max(0, Number(usage.reasoning_tokens ?? usage.reasoningTokens ?? result?.reasoningTokens ?? 0) || 0);
  const totalTokens = Math.max(
    promptTokens + completionTokens,
    Number(usage.total_tokens ?? usage.totalTokens ?? result?.totalTokens ?? 0) || 0
  );
  const explicitCost = usage.cost_usd ?? usage.costUsd ?? result?.cost_usd ?? result?.costUsd;
  const costUsd = explicitCost !== undefined && explicitCost !== null && Number.isFinite(Number(explicitCost))
    ? Math.max(0, Number(explicitCost))
    : (totalTokens > 0 ? Math.round(totalTokens * 0.000002 * 1000000) / 1000000 : 0);
  return { promptTokens, completionTokens, reasoningTokens, totalTokens, costUsd };
}

function recordSimulationLlmCall({
  bookId,
  simId,
  role = 'simulation',
  modelName = '',
  baseUrl = '',
  promptTokens = 0,
  completionTokens = 0,
  reasoningTokens = 0,
  outputReserve = 0,
  finishReason = '',
  truncated = false,
  errorCode = '',
  error = '',
  costUsd = 0,
  durationMs = 0,
  status = 'ok',
}) {
  if (!hasLlmCallsSimulationColumn()) return;
  const cleanFinishReason = llmCallLog.sanitizeFinishReason(String(finishReason || ''));
  llmCallLog.record({
    bookId: Number(bookId) || null,
    conversationId: null,
    scope: `simulation:${role}`,
    model: String(modelName || ''),
    baseUrl: String(baseUrl || ''),
    promptTokens: promptTokens | 0,
    completionTokens: completionTokens | 0,
    reasoningTokens: reasoningTokens | 0,
    outputReserve: outputReserve | 0,
    finishReason: cleanFinishReason,
    truncated: Boolean(truncated || cleanFinishReason === 'length'),
    status: String(status || 'ok'),
    error: String(error || '').slice(0, 300),
    errorCode: String(errorCode || ''),
    simulationId: simId ? String(simId) : null,
    costUsd: Number(costUsd || 0),
    durationMs: durationMs | 0,
  });
}

function buildSessionBudgetPayload(session) {
  return {
    ...(session.budgets || {}),
    max_llm_calls: session.maxLlmCalls ?? null,
    used_llm_calls: Number(session.usedLlmCalls ?? 0),
    max_tokens: session.maxTokens ?? null,
    used_tokens: Number(session.usedTokens ?? 0),
    max_cost_usd: session.maxCostUsd ?? null,
    used_cost_usd: Number(session.usedCostUsd ?? 0),
  };
}

function buildCheckpointDeltas(session, stateDeltas = [], turn = 0) {
  const sp = session.scratchpad ? session.scratchpad.snapshot() : {};
  const deltas = [];
  const seenIds = new Set();
  if (Array.isArray(sp.proposals)) {
    for (const p of sp.proposals) {
      const id = String(p.id || `sp_${deltas.length}`);
      seenIds.add(id);
      deltas.push({
        id,
        kind: p.tool === 'adjudicate_turn_actions' ? 'state_change' : 'proposal',
        target: p.changes?.[0]?.subject_ref || '',
        field: p.changes?.[0]?.field_key || '',
        before: p.changes?.[0]?.old_value ?? null,
        after: p.changes?.[0]?.new_value ?? p.summary ?? null,
        title: p.title || '',
        summary: p.summary || p.title || '',
        turn_index: p.turn ?? turn,
        world_day: p.occurred_day ?? session.worldClockDay ?? 1,
      });
    }
  }
  for (let i = 0; i < (Array.isArray(stateDeltas) ? stateDeltas.length : 0); i += 1) {
    const d = stateDeltas[i];
    if (!d || typeof d !== 'object') continue;
    const id = `sd_t${turn}_${i}`;
    if (seenIds.has(id)) continue;
    deltas.push({
      id,
      kind: d.change_kind || 'state_change',
      target: String(d.subject_ref ?? ''),
      field: String(d.field_key ?? ''),
      before: d.old_value ?? null,
      after: d.new_value ?? null,
      summary: `${d.change_kind || 'state'}:${d.subject_ref}.${d.field_key}`,
      turn_index: turn,
      world_day: session.worldClockDay ?? 1,
    });
  }
  return deltas;
}

function saveCheckpointForSession(session, { turnIndex, phase, stateSnapshot = {} } = {}) {
  if (!session || !hasWave4LongRunColumns()) return null;
  try {
    const numericBranchId = parseNumericBranchId(session.branchId);
    const cp = simulationControl.saveSimulationCheckpoint(db, {
      sessionId: session.id,
      bookId: session.bookId,
      branchId: numericBranchId,
      turnIndex: Number(turnIndex ?? session.currentTurnIndex ?? session.currentTurn ?? 0),
      phase: String(phase || session.currentPhase || 'committed'),
      worldDay: Number(session.worldClockDay ?? 1),
      worldMinute: Number(session.worldClockMinute ?? 0),
      pendingQueue: session.pendingQueue || [],
      actorPlans: session.actorPlans || [],
      completedActions: session.completedActions || [],
      budgets: buildSessionBudgetPayload(session),
      stateSnapshot,
    });
    if (cp) {
      session.checkpointSeq = Number(cp.seq ?? session.checkpointSeq ?? 0);
      session.currentTurnIndex = Number(cp.turn_index ?? session.currentTurnIndex ?? 0);
      session.currentPhase = cp.phase || session.currentPhase;
    }
    return cp;
  } catch (_) {
    return null;
  }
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
  resumeCheckpoint = null,
  onPhaseCheckpoint = null,
  interruptAfterPhase = null,
  interruptAtTurn = null,
}) {
  const simId = session.id;
  const premise = session.premise;
  const chapterId = chapterScope?.chapterId ?? session.chapterId ?? null;
  const branchId = session.branchId ?? null;
  const numericBranchId = chapterScope?.branchId ?? parseNumericBranchId(branchId);
  const sceneId = chapterScope?.sceneId ?? session.sceneId ?? null;
  const storyTimeOrder = session.storyTimeOrder ?? chapterScope?.storyTimeOrder ?? null;
  const scopeStoryTimeOrder = chapterScope?.storyTimeOrder ?? null;
  const storyTimeLabel = String(session.storyTimeLabel || '').trim();
  const modelOverrides = session.modelOverrides || {};
  const budgets = session.budgets || {
    maxSteps: runPolicy.DEFAULT_MAX_STEPS,
    maxResultChars: DEFAULT_SIM_MAX_RESULT_CHARS,
    maxDurationMs: computeDefaultSimMaxDurationMs(session.turns),
    turnMaxDurationMs: DEFAULT_SIM_TURN_DURATION_MS,
  };
  const maxDisclosureRetries = Number.isInteger(gateConfig.maxRetries) && gateConfig.maxRetries >= 0
    ? gateConfig.maxRetries
    : 1;
  const priorElapsedMs = Math.max(0, Number(budgets.elapsedDurationMs || 0));
  const sessionStartedAt = Date.now();
  const elapsedMs = () => priorElapsedMs + (Date.now() - sessionStartedAt);
  const isTimedOut = () => elapsedMs() >= budgets.maxDurationMs;
  const remainingMs = () => Math.max(1, budgets.maxDurationMs - elapsedMs());
  let activeResumeCheckpoint = resumeCheckpoint && resumeCheckpoint.phase === 'decided'
    ? resumeCheckpoint
    : null;

  const pauseForBudget = (turn, budgetCheck) => {
    session.status = 'paused';
    session.reason = 'budget_exhausted';
    session.pauseReason = 'budget_exhausted';
    session.budgets.elapsedDurationMs = elapsedMs();
    if (budgetCheck?.used) {
      session.usedLlmCalls = Number(budgetCheck.used.llm_calls ?? session.usedLlmCalls ?? 0);
      session.usedTokens = Number(budgetCheck.used.tokens ?? session.usedTokens ?? 0);
      session.usedCostUsd = Number(budgetCheck.used.cost_usd ?? session.usedCostUsd ?? 0);
    }
    saveCheckpointForSession(session, {
      turnIndex: turn,
      phase: session.currentPhase || 'paused_budget',
      stateSnapshot: {
        turn,
        world_day: session.worldClockDay,
        world_minute: session.worldClockMinute,
        reason: 'budget_exhausted',
        exceeded: budgetCheck?.exceeded || [],
        deltas: buildCheckpointDeltas(session, [], turn),
        rejected_delta_ids: session.scratchpad.snapshot().rejectedDeltaIds || [],
      },
    });
    session.emit('simulation_paused', {
      turn: session.currentTurn,
      pausedAtTurn: turn,
      reason: 'budget_exhausted',
      pauseReason: 'budget_exhausted',
      exceeded: budgetCheck?.exceeded || [],
      used: budgetCheck?.used || null,
      limits: budgetCheck?.limits || null,
    });
    persistSession(session);
  };

  const invokeModelWithControl = async ({ turn, stepKey, messages, spec, ctx }) => {
    const wave4Ready = hasWave4LongRunColumns();
    const resolvedOutputReserve = resolveStepOutputBudget(spec?.modelOverride, spec?.maxOutputTokens);
    const estimatedPromptTokens = contextBudget.estimateMessagesTokens(messages)
      + contextBudget.estimateTokens(String(spec?.systemPrompt || ''));
    const estimatedCallTokens = estimatedPromptTokens + resolvedOutputReserve;

    if (wave4Ready) {
      const preBudget = simulationControl.checkAndConsumeBudget(db, session.id, {
        llmCalls: 1,
        tokens: 0,
        reservedTokens: estimatedCallTokens,
        costUsd: 0,
      });
      if (!preBudget.allowed) {
        pauseForBudget(turn, preBudget);
        return { budgetExhausted: true, result: null };
      }
      session.usedLlmCalls = Number(preBudget.used.llm_calls ?? session.usedLlmCalls);
      session.usedTokens = Number(preBudget.used.tokens ?? session.usedTokens);
      session.usedCostUsd = Number(preBudget.used.cost_usd ?? session.usedCostUsd);
      session.budgets = {
        ...session.budgets,
        ...buildSessionBudgetPayload(session),
      };
    }

    const callStart = Date.now();
    let result = null;
    let replayed = false;
    if (session.replayMode === 'replay' && wave4Ready) {
      const sourceSimId = session.replaySourceSessionId || session.id;
      const cassette = simulationControl.findLlmCassette(db, {
        sessionId: sourceSimId,
        turnIndex: turn,
        stepKey,
      });
      if (cassette) {
        replayed = true;
        const resp = cassette.response && typeof cassette.response === 'object' ? cassette.response : {};
        result = {
          finalContent: resp.finalContent ?? resp.text ?? '',
          text: resp.text ?? resp.finalContent ?? '',
          modelName: resp.modelName || cassette.model || 'cassette-replay',
          toolEvents: Array.isArray(resp.toolEvents) ? resp.toolEvents : [],
          outcome: resp.outcome || { status: 'completed' },
          finishReason: resp.finishReason || '',
          usage: resp.usage || {
            prompt_tokens: Number(cassette.prompt_tokens || 0),
            completion_tokens: Number(cassette.completion_tokens || 0),
            total_tokens: Number(cassette.prompt_tokens || 0) + Number(cassette.completion_tokens || 0),
            cost_usd: Number(cassette.cost_usd || 0),
          },
          replayed: true,
        };
      }
    }

    if (!result) {
      const {
        getActiveBudgetController,
        isBudgetOrPricingError,
      } = require('../evalCostBudget');
      const activeEvalBudget = getActiveBudgetController();
      const effectiveSpec = runner === runAgentHeadless
        ? { ...(spec || {}), maxOutputTokens: resolvedOutputReserve, skipLlmCallLog: true }
        : { ...(spec || {}), maxOutputTokens: resolvedOutputReserve };
      // When runner === runAgentHeadless, createAgentFetch / runAgentHeadless already
      // reserves and settles on activeEvalBudget; avoid double-counting here.
      let customRunnerReservation = null;
      if (activeEvalBudget && runner !== runAgentHeadless) {
        const customModel = spec?.modelOverride?.model
          || (typeof spec?.modelOverride === 'string' ? spec.modelOverride : '')
          || (activeEvalBudget.strictPricing ? (llm.llmConfig().model || '') : 'mock-deterministic');
        customRunnerReservation = activeEvalBudget.reserve({
          model: customModel,
          promptTokens: estimatedPromptTokens,
          maxOutputTokens: resolvedOutputReserve,
          scope: `sim:${spec?.role || 'simulation'}`,
        });
      }
      try {
        result = await runner(messages, effectiveSpec, ctx);
        if (activeEvalBudget && customRunnerReservation) {
          const settled = activeEvalBudget.settle(
            customRunnerReservation,
            result?.usage || {},
            { recordedCostUsd: Number(result?.usage?.cost_usd || 0) }
          );
          if (result && typeof result === 'object') {
            if (!result.usage || typeof result.usage !== 'object') result.usage = {};
            if (!(Number(result.usage.cost_usd) > 0) && settled > 0) {
              result.usage.cost_usd = settled;
            }
          }
        }
      } catch (err) {
        if (activeEvalBudget && customRunnerReservation) {
          activeEvalBudget.release(customRunnerReservation);
        }
        if (isBudgetOrPricingError(err)) {
          throw err;
        }
        throw err;
      } finally {
        if (activeEvalBudget && customRunnerReservation) {
          activeEvalBudget.release(customRunnerReservation);
        }
      }
    }

    const durationMs = Date.now() - callStart;
    const { promptTokens, completionTokens, reasoningTokens, totalTokens, costUsd } = extractUsageAndCost(result);
    const modelName = result?.modelName || spec?.modelOverride?.model || (typeof spec?.modelOverride === 'string' ? spec.modelOverride : '') || 'default';
    const finishReason = extractFinishReason(result);
    const truncated = Boolean(result?.truncated || finishReason === 'length');
    const errorCode = String(
      result?.errorCode
      ?? result?.error_code
      ?? result?.outcome?.errorCode
      ?? (result?.outcome?.status === 'failed' ? (result?.outcome?.reason || 'simulation_call_failed') : '')
    );
    const errorText = String(result?.error ?? result?.outcome?.error ?? '');

    if (wave4Ready && (totalTokens > 0 || costUsd > 0)) {
      const postBudget = simulationControl.checkAndConsumeBudget(db, session.id, {
        llmCalls: 0,
        tokens: totalTokens,
        costUsd,
      });
      if (!postBudget.allowed) {
        // Still record actual usage on in-memory session and pause safely
        session.usedTokens = Number(session.usedTokens || 0) + totalTokens;
        session.usedCostUsd = Math.round((Number(session.usedCostUsd || 0) + costUsd) * 1000000) / 1000000;
        session.budgets = { ...session.budgets, ...buildSessionBudgetPayload(session) };
        pauseForBudget(turn, postBudget);
        return { budgetExhausted: true, result };
      }
      session.usedLlmCalls = Number(postBudget.used.llm_calls ?? session.usedLlmCalls);
      session.usedTokens = Number(postBudget.used.tokens ?? session.usedTokens);
      session.usedCostUsd = Number(postBudget.used.cost_usd ?? session.usedCostUsd);
      session.budgets = { ...session.budgets, ...buildSessionBudgetPayload(session) };
    }

    if (wave4Ready && session.replayMode === 'record' && !replayed) {
      try {
        simulationControl.recordLlmCassette(db, {
          sessionId: session.id,
          bookId: book.id,
          turnIndex: turn,
          stepKey,
          model: modelName,
          prompt: { role: spec?.role || '', messages },
          response: {
            finalContent: result?.finalContent ?? result?.text ?? '',
            text: result?.text ?? result?.finalContent ?? '',
            modelName,
            finishReason,
            toolEvents: Array.isArray(result?.toolEvents) ? result.toolEvents : [],
            outcome: result?.outcome || { status: 'completed' },
            usage: result?.usage || { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: totalTokens, cost_usd: costUsd },
          },
          promptTokens,
          completionTokens,
          costUsd,
        });
      } catch (_) {
        // Best-effort cassette recording
      }
    }

    if (!replayed) {
      recordSimulationLlmCall({
        bookId: book.id,
        simId: session.id,
        role: spec?.role || 'simulation',
        modelName,
        promptTokens,
        completionTokens,
        reasoningTokens,
        outputReserve: resolvedOutputReserve,
        finishReason,
        truncated,
        errorCode,
        error: errorText,
        costUsd,
        durationMs,
        status: result?.outcome?.status === 'failed' ? 'error' : 'ok',
      });
    }

    return { budgetExhausted: false, result, replayed };
  };

  const checkPauseBoundary = (turn, { midTurn = false } = {}) => {
    if (!session.pauseRequested) return false;
    if (midTurn) {
      session.scratchpad.rollbackTurn(turn);
      session.currentTurn = Math.min(session.currentTurn, Math.max(0, turn - 1));
    }
    session.status = 'paused';
    session.reason = session.pauseReason || 'user_paused';
    session.pauseReason = session.reason;
    session.pauseRequested = false;
    session.budgets.elapsedDurationMs = elapsedMs();
    session.emit('simulation_paused', {
      turn: session.currentTurn,
      ...(midTurn ? { pausedAtTurn: turn } : {}),
      reason: session.reason,
    });
    persistSession(session);
    return true;
  };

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

      // Per-character attended history summary (#74 presence gate):
      // Characters only ever see summaries of turns in which they were actually present.
      const historyByCharId = new Map();
      for (const c of characters) {
        historyByCharId.set(Number(c.id), []);
      }
      const historySummary = [];
      for (const t of session.transcript) {
        const line = `第 ${t.turn} 回合：${String(t.resolution || '').slice(0, 300)}`;
        historySummary.push(line);
        const presentInPastTurn = Array.isArray(t.presentCharacterIds) && t.presentCharacterIds.length
          ? new Set(t.presentCharacterIds.map(Number))
          : (Array.isArray(t.actions) && t.actions.length
            ? new Set(t.actions.map(a => Number(a.characterId)))
            : new Set(characters.map(c => Number(c.id))));
        for (const cid of presentInPastTurn) {
          if (!historyByCharId.has(cid)) historyByCharId.set(cid, []);
          historyByCharId.get(cid).push(line);
        }
      }

      for (let turn = startTurn; turn <= session.turns; turn += 1) {
        if (session.controller.signal.aborted) {
          session.status = 'cancelled';
          session.reason = 'user_cancelled';
          session.emit('simulation_cancelled', { turn, reason: session.reason });
          return session.toJSON();
        }
        if (checkPauseBoundary(turn, { midTurn: false })) {
          return session.toJSON();
        }
        if (isTimedOut()) {
          session.status = 'paused';
          session.reason = 'time_budget';
          session.pauseReason = 'time_budget';
          session.budgets.elapsedDurationMs = elapsedMs();
          session.emit('simulation_paused', { turn, reason: session.reason });
          return session.toJSON();
        }

        // Defer advancing session.currentTurn until turn commits so interrupted turns are never skipped on resume (#78).
        session.currentTurnIndex = turn;
        session.currentPhase = 'observing';
        session.emit('turn_started', {
          turn,
          storyTimeOrder,
          storyTimeLabel,
          worldClockDay: session.worldClockDay,
          worldClockMinute: session.worldClockMinute,
        });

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

        // Freeze a read-only pinned tick snapshot barrier before Step 1 and Step 2 (Concordia same-tick isolation).
        const pinnedTickSnapshot = buildPinnedTickSnapshot(book.id, {
          turn,
          branchId,
          numericBranchId,
          chapterId,
          sceneId,
          storyTimeOrder,
          storyTimeLabel,
        });

        const turnContext = {
          bookId: book.id,
          chapterId,
          branchId: numericBranchId,
          sceneId,
          storyTimeOrder,
          storyTimeLabel,
          narrativeScope: chapterScope,
          tickSnapshot: pinnedTickSnapshot,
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

          // Presence gate (#74): filter to only characters present on this turn.
          const presentSet = resolvePresentCharacterIdsForTurn(session, characters, turn);
          const presentCharacters = characters.filter(c => presentSet.has(Number(c.id)));
          const effectivePool = presentCharacters.length > 0 ? presentCharacters : characters;

          // Proactive mode dynamic character scheduling (#70 AC1)
          const scheduled = scheduleCharactersForTurn(session, effectivePool, {
            chapterScope,
            chapterId,
            numericBranchId,
            storyTimeOrder: scopeStoryTimeOrder,
          });
          let turnCharacters = scheduled.ordered;
          if (scheduled.schedule && turnRetry === 0) {
            session.emit('proactive_schedule', {
              turn,
              order: scheduled.schedule,
            });
          }

          // Check if resuming a turn that was interrupted AFTER 'decided' and BEFORE commit (#78 AC2).
          const resumingDecidedTurn = Boolean(
            activeResumeCheckpoint
            && activeResumeCheckpoint.phase === 'decided'
            && Number(activeResumeCheckpoint.turn_index) === turn
            && turnRetry === 0
          );

          let observations = [];
          let gmObsToolEvents = [];
          let canonicalObservations = [];
          let observationText = '';
          let actions = [];
          let pendingBdiRows = [];
          let stagedRepetitionGuards = [];
          let stagedPlanTransitions = [];
          let stagedMentalMutations = [];
          let canonicalActions = [];
          let actionIntents = [];
          let adjudicationVerdicts = [];
          let stateDeltas = [];

          if (resumingDecidedTurn) {
            const snap = activeResumeCheckpoint.state_snapshot || {};
            if (Array.isArray(snap.present_character_ids) && snap.present_character_ids.length) {
              const snapPresent = new Set(snap.present_character_ids.map(Number));
              const matched = characters.filter(c => snapPresent.has(Number(c.id)));
              if (matched.length) turnCharacters = matched;
            }
            canonicalObservations = Array.isArray(snap.observations) ? snap.observations : [];
            observations = canonicalObservations;
            observationText = typeof snap.observation_text === 'string'
              ? snap.observation_text
              : (canonicalObservations.length === 1
                ? canonicalObservations[0].text
                : canonicalObservations.map(o => `${o.characterName}：${o.text}`).join('\n'));
            canonicalActions = Array.isArray(snap.actions) ? snap.actions : [];
            actions = canonicalActions;
            actionIntents = Array.isArray(snap.action_intents) ? snap.action_intents : [];
            adjudicationVerdicts = Array.isArray(snap.adjudication_verdicts) ? snap.adjudication_verdicts : [];
            stateDeltas = Array.isArray(snap.state_deltas) ? snap.state_deltas : [];
            pendingBdiRows = Array.isArray(snap.pending_bdi_rows) ? snap.pending_bdi_rows : [];
            stagedPlanTransitions = Array.isArray(snap.staged_plan_transitions) ? snap.staged_plan_transitions : [];
            stagedRepetitionGuards = Array.isArray(snap.staged_repetition_guards) ? snap.staged_repetition_guards : [];
            gmObsToolEvents = Array.isArray(snap.gm_obs_tool_events) ? snap.gm_obs_tool_events : [];
            session.currentPhase = 'decided';
            activeResumeCheckpoint = null;
          } else {
          // Step 1: Game Master frames private per-character observations for this turn,
          // followed by deterministic GM secret interception before delivering to character (#67 AC3).
          const observationsByCharId = new Map();
          const gatedSecretsByCharId = new Map();
          const canonicalParticipantLabel = [...turnCharacters]
            .sort((a, b) => Number(a.id) - Number(b.id))
            .map(c => `${c.name}(id=${c.id})`)
            .join('、');
          for (const char of turnCharacters) {
            if (session.controller.signal.aborted) {
              session.status = 'cancelled';
              session.reason = 'user_cancelled';
              session.emit('simulation_cancelled', { turn, reason: session.reason });
              return session.toJSON();
            }
            if (checkPauseBoundary(turn, { midTurn: true })) {
              return session.toJSON();
            }
            if (isTimedOut()) {
              session.status = 'paused';
              session.reason = 'time_budget';
              session.pauseReason = 'time_budget';
              session.budgets.elapsedDurationMs = elapsedMs();
              session.emit('simulation_paused', { turn, reason: session.reason });
              return session.toJSON();
            }

            const gmObsEpistemicCues = buildGmEpistemicCues(book.id, turnCharacters, {
              chapterId,
              branchId: numericBranchId,
              storyTimeOrder: scopeStoryTimeOrder,
              targetCharacterId: char.id,
            });
            const charAttendedHistory = historyByCharId.get(Number(char.id)) || [];
            const boundedHistory = buildBoundedCharacterHistory(charAttendedHistory, {
              model: resolveEffectiveModelName(modelOverrides.game_master),
              recentWindow: CHAR_HISTORY_RECENT_TURNS,
            });
            const obsPrompt = [
              premise
                ? `【场景前提】${premise}`
                : '【主动议程模式】当前无固定前提，请客观描述角色所处环境与公开线索，让角色基于自身目标主动决策。',
              `【目标视角角色】${char.name}(id=${char.id})`,
              `【参与角色】${canonicalParticipantLabel}`,
              beatPromptBlock,
              steeringBlock,
              gmObsEpistemicCues,
              boundedHistory.text ? `【前序回合摘要】\n${boundedHistory.text}` : '【前序回合摘要】本回合为该角色首次在场回合。',
              `请作为主持人（Game Master），基于上方已提供的场景前提、认知提示与前序回合摘要，直接用简洁中文仅从「${char.name}」的视角描述第 ${turn} 回合该角色能够观察到的当前局面与线索（无需调用读取类工具）；不得向其泄露其他角色的私密认知或未见证的秘密。`,
            ].filter(Boolean).join('\n\n');

            const gmObsCall = await invokeModelWithControl({
              turn,
              stepKey: `gm_obs:c${char.id}:r${turnRetry}`,
              messages: [{ role: 'user', content: obsPrompt }],
              spec: {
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
                storyTimeLabel,
                narrativeScope: chapterScope,
                tickSnapshot: pinnedTickSnapshot,
                scratchpad: session.scratchpad,
                maxSteps: budgets.maxSteps,
                maxResultChars: budgets.maxResultChars,
                watchdogMs: Math.min(budgets.turnMaxDurationMs, remainingMs()),
                signal: session.controller.signal,
                turn,
                onEvent: (evt) => session.emit('agent_event', { turn, phase: 'observation', characterId: char.id, ...evt }),
              },
              ctx: turnContext,
            });
            if (gmObsCall.budgetExhausted) {
              return session.toJSON();
            }
            const gmObsResult = gmObsCall.result;

            if (handleRunnerOutcome(gmObsResult, turn)) {
              return session.toJSON();
            }

            let charObsText = gmObsResult.finalContent || gmObsResult.text || '';
            const prevCharFeedback = getLatestCharacterPendingFeedback(session, char.id);
            const adjudicationFeedbackLines = prevCharFeedback
              .filter(f => f && f.source === 'adjudication')
              .map(f => `[系统裁决反馈] 上回合行动未通过规则校验（${f.reason_code || f.world_constraint || f.status}）：${f.blocker_reason || '行动被拒绝'}`);
            if (adjudicationFeedbackLines.length > 0) {
              charObsText = charObsText
                ? `${charObsText}\n${adjudicationFeedbackLines.join('\n')}`
                : adjudicationFeedbackLines.join('\n');
            }
            let obsRedacted = false;
            let obsGatedSecrets = [];
            try {
              obsGatedSecrets = disclosureGate.collectGatedSecrets(book.id, char.id, {
                chapterId,
                storyTimeOrder: scopeStoryTimeOrder ?? undefined,
                branchId: numericBranchId,
                allowedIdSet: chapterScope ? chapterScope.allowedIdSet : undefined,
              });
              const obsDet = disclosureGate.checkDeterministic(charObsText, obsGatedSecrets);
              if (obsDet.blocked) {
                obsRedacted = true;
                charObsText = REDACTED_OBSERVATION_TEXT;
                const violationTypes = [...new Set((obsDet.violations || []).map(v => v.violationType || 'first_order_leak'))];
                session.emit('disclosure_gate', {
                  turn,
                  phase: 'gm_observation',
                  characterId: char.id,
                  characterName: char.name,
                  attempt: 1,
                  blocked: true,
                  outcome: 'observation_redacted',
                  stage: 'deterministic',
                  leakedFactIds: obsDet.leakedFactIds,
                  violationTypes,
                  violations: obsDet.violations,
                });
              }
            } catch (_) {
              // Best-effort observation gating
            }
            gatedSecretsByCharId.set(char.id, obsGatedSecrets);
            observationsByCharId.set(char.id, charObsText);
            observations.push({
              characterId: char.id,
              characterName: char.name,
              visibility: 'private',
              text: charObsText,
              ...(obsRedacted ? { redacted: true } : {}),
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
              ...(obsRedacted ? { redacted: true } : {}),
              modelName: gmObsResult.modelName,
              outcome: gmObsResult.outcome,
            });
          }

          canonicalObservations = [...observations].sort((a, b) => Number(a.characterId || 0) - Number(b.characterId || 0));
          observationText = canonicalObservations.length === 1
            ? canonicalObservations[0].text
            : canonicalObservations.map(o => `${o.characterName}：${o.text}`).join('\n');

          // Step 2: Each participating character queries canon via read-only 'character' profile (NO scratchpad access)
          // against the pinned pre-tick snapshot and proposes dual-channel output based ONLY on their compiled
          // decision input, private GM observation, own latest persisted BDI/plan state, and own private feedback.
          for (const char of turnCharacters) {
            if (session.controller.signal.aborted) {
              session.status = 'cancelled';
              session.reason = 'user_cancelled';
              session.emit('simulation_cancelled', { turn, reason: session.reason });
              return session.toJSON();
            }
            if (checkPauseBoundary(turn, { midTurn: true })) {
              return session.toJSON();
            }
            if (isTimedOut()) {
              session.status = 'paused';
              session.reason = 'time_budget';
              session.emit('simulation_paused', { turn, reason: session.reason });
              return session.toJSON();
            }

            const prevBdi = getLatestCharacterBdi(session, char.id);
            const prevPlanState = getLatestCharacterPlanState(session, char.id);
            const prevPendingFeedback = getLatestCharacterPendingFeedback(session, char.id);

            const compiled = compileCharacterDecisionInput(db, book.id, char, {
              premise,
              branchId: numericBranchId,
              asOfChapter: chapterId,
              storyTimeOrder: scopeStoryTimeOrder,
              allowedIdSet: chapterScope ? chapterScope.allowedIdSet : undefined,
              bdiState: prevBdi,
              planState: prevPlanState,
              proactiveMode: session.proactiveMode,
            });

            const charBdiBlock = formatBdiBlock(prevBdi, {
              activePlans: compiled.compiledInput.plans,
              commitments: compiled.compiledInput.commitments,
              resources: compiled.compiledInput.resources,
              newEvidence: prevPendingFeedback.map(f => `第${f.turn}回合受阻(${f.status})：${f.blocker_reason || '未说明'}${f.world_constraint ? ` [约束:${f.world_constraint}]` : ''}`),
              planState: prevPlanState,
            });
            const charObservation = observationsByCharId.get(char.id) || '';
            const feedbackBlock = prevPendingFeedback.length
              ? [
                '【上回合受阻反馈与世界约束（仅你本人可见，请据此调整计划，勿盲目重复相同受阻动作）】',
                ...prevPendingFeedback.map(f => `- 回合 ${f.turn}（${f.status}）：${f.blocker_reason || '行动受阻'}${f.world_constraint ? `；世界约束：${f.world_constraint}` : ''}`),
              ].join('\n')
              : '';
            const charPrompt = [
              charBdiBlock,
              feedbackBlock,
              `【第 ${turn} 回合·你的私人观察】\n${charObservation}`,
              `请以「${char.name}」的身份思考并输出你的内心独白（inner_monologue）、公开行动与台词（public_action）、行动类型（action_type: act|wait|abandon|replan）、决策溯源（provenance）及心智与计划更新（bdi_update，含 plan_revisions）。`,
            ].filter(Boolean).join('\n\n');

            const basePromptMessage = { role: 'user', content: charPrompt };
            let promptMessages = [basePromptMessage];
            let charResult = null;
            let parsedDual = null;
            let candidateAction = '';
            let innerMonologue = '';
            let actionType = 'act';
            let rawActionIntent = null;
            let rawProvenance = normalizeProvenance(null);
            let planRevisions = [];
            let mentalStateUpdates = [];
            let charTransmissions = [];
            let updatedBdi = cloneBdi(prevBdi);
            let verification = null;
            let monologueAudit = null;
            let attempts = 0;
            let redacted = false;
            let replanPrompted = false;
            let repetitionGuardInfo = null;
            let actionSignature = '';
            const deterministicActionId = `act_t${turn}_c${Number(char.id)}`;

            const charScopeInfo = buildSimulationScope(book.id, {
              chapterId,
              branchId: numericBranchId,
              sceneId,
              storyTimeOrder: chapterScope?.storyTimeOrder ?? null,
              viewerCharacterId: char.id,
              epistemicMode: 'pov',
            });
            const charTurnContext = {
              ...turnContext,
              chapterId: charScopeInfo.chapterId,
              branchId: charScopeInfo.numericBranchId,
              sceneId: charScopeInfo.sceneId,
              storyTimeOrder: storyTimeOrder ?? charScopeInfo.storyTimeOrder,
              storyTimeLabel,
              viewerCharacterId: char.id,
              epistemicMode: 'pov',
              narrativeScope: charScopeInfo.scope,
              tickSnapshot: pinnedTickSnapshot,
              scratchpad: null,
            };

            const maxLoopAttempts = maxDisclosureRetries + MAX_CHAR_PARSE_RETRIES + 2; // room for bounded parse + replan retries without starving disclosure gate
            let disclosureAttemptsUsed = 0;
            let parseRetriesUsed = 0;
            let charMaxOutputTokens = resolveStepOutputBudget(modelOverrides.character);
            const setBoundedRetryMessages = (failureSummary, correctionFeedback) => {
              promptMessages = [
                basePromptMessage,
                { role: 'assistant', content: failureSummary },
                { role: 'user', content: correctionFeedback },
              ];
            };
            for (let loopIdx = 0; loopIdx <= maxLoopAttempts; loopIdx += 1) {
              attempts = loopIdx + 1;
              const charCall = await invokeModelWithControl({
                turn,
                stepKey: `char_act:c${char.id}:r${turnRetry}:a${attempts}`,
                messages: promptMessages,
                spec: {
                  role: 'character',
                  systemPrompt: compiled.systemPrompt,
                  modelOverride: modelOverrides.character,
                  toolProfile: 'character',
                  autonomyMode: 'sandbox',
                  chapterId: charScopeInfo.chapterId,
                  branchId: charScopeInfo.numericBranchId,
                  sceneId: charScopeInfo.sceneId,
                  storyTimeOrder: storyTimeOrder ?? charScopeInfo.storyTimeOrder,
                  storyTimeLabel,
                  viewerCharacterId: char.id,
                  epistemicMode: 'pov',
                  narrativeScope: charScopeInfo.scope,
                  tickSnapshot: pinnedTickSnapshot,
                  scratchpad: null,
                  maxOutputTokens: charMaxOutputTokens,
                  maxSteps: budgets.maxSteps,
                  maxResultChars: budgets.maxResultChars,
                  watchdogMs: Math.min(budgets.turnMaxDurationMs, remainingMs()),
                  signal: session.controller.signal,
                  turn,
                  actor: `character:${char.id}`,
                  onEvent: (evt) => session.emit('agent_event', { turn, phase: 'character_action', characterId: char.id, ...evt }),
                },
                ctx: charTurnContext,
              });
              if (charCall.budgetExhausted) {
                return session.toJSON();
              }
              charResult = charCall.result;

              if (handleRunnerOutcome(charResult, turn)) {
                return session.toJSON();
              }

              const rawContent = charResult.finalContent || charResult.text || '';
              const charFinishReason = extractFinishReason(charResult);
              parsedDual = parseCharacterDualChannelOutput(rawContent, prevBdi, {
                finishReason: charFinishReason,
                truncated: Boolean(charResult.truncated || charFinishReason === 'length'),
              });

              if (!parsedDual.structured || parsedDual.truncated) {
                const canRetryParse = parseRetriesUsed < MAX_CHAR_PARSE_RETRIES
                  && !session.controller.signal.aborted
                  && !isTimedOut();
                if (canRetryParse) {
                  parseRetriesUsed += 1;
                  charMaxOutputTokens = bumpOutputTokens(charMaxOutputTokens, parseRetriesUsed);
                  const failureSummary = parsedDual.truncated
                    ? '[上次输出因达到最大输出长度被截断，内容已脱敏]'
                    : '[上次输出未返回合法双通道 JSON，内容已脱敏]';
                  const parseFeedback = parsedDual.truncated
                    ? '上次输出因篇幅过长被截断。请极度精简内容，严格输出单个完整 JSON 对象（包含简短的 inner_monologue、public_action、action_type、provenance 与 bdi_update），不要输出多余解释或长篇铺垫。'
                    : '上次输出未按双通道 JSON 格式输出。请精简并严格输出单个完整 JSON 对象（包含 inner_monologue、public_action、action_type: act|wait|abandon|replan、provenance 与 bdi_update），不要输出纯文本或多余解释。';
                  setBoundedRetryMessages(failureSummary, parseFeedback);
                  continue;
                }
                redacted = true;
                candidateAction = REDACTED_ACTION_TEXT;
                innerMonologue = '';
                actionType = 'wait';
                rawActionIntent = null;
                rawProvenance = normalizeProvenance({
                  wait_condition: parsedDual.truncated
                    ? '角色输出被截断，已按安全策略脱敏等待'
                    : '角色输出格式解析失败，已按安全策略脱敏等待',
                });
                planRevisions = [];
                mentalStateUpdates = [];
                charTransmissions = [];
                updatedBdi = cloneBdi(prevBdi);
                verification = {
                  passed: false,
                  blocked: true,
                  stage: 'parse_fail_closed',
                  leakedFactIds: [],
                  violations: [],
                  parseError: true,
                  truncated: Boolean(parsedDual.truncated),
                };
                actionSignature = normalizeActionSignature(candidateAction, rawProvenance);
                break;
              }

              candidateAction = parsedDual.publicAction;
              innerMonologue = parsedDual.innerMonologue;
              actionType = parsedDual.actionType || 'act';
              rawActionIntent = parsedDual.actionIntent || null;
              rawProvenance = parsedDual.provenance;
              planRevisions = parsedDual.planRevisions || [];
              mentalStateUpdates = parsedDual.mentalStateUpdates || [];
              charTransmissions = parsedDual.transmissions || [];
              updatedBdi = parsedDual.bdi;

              const peerListenerIds = turnCharacters
                .filter(c => Number(c.id) !== Number(char.id))
                .map(c => Number(c.id))
                .sort((a, b) => a - b);
              // Strict epistemic isolation: blocking disclosure gate ALWAYS validates public_action (never bypassed).
              verification = await disclosureGate.verifyDisclosure(book.id, char.id, candidateAction, {
                chapterId,
                storyTimeOrder: scopeStoryTimeOrder ?? undefined,
                branchId: numericBranchId,
                allowedIdSet: chapterScope ? chapterScope.allowedIdSet : undefined,
                listenerCharacterIds: peerListenerIds,
                enableLlmCheck: Boolean(gateConfig.enableLlmCheck),
                llmVerifier: typeof gateConfig.llmVerifier === 'function' ? gateConfig.llmVerifier : undefined,
              });

              if (!verification.passed) {
                const canRetryDisclosure = disclosureAttemptsUsed < maxDisclosureRetries
                  && !session.controller.signal.aborted
                  && !isTimedOut();
                const violationTypes = [...new Set((verification.violations || []).map(v => v.violationType || 'first_order_leak'))];
                session.emit('disclosure_gate', {
                  turn,
                  characterId: char.id,
                  characterName: char.name,
                  attempt: attempts,
                  blocked: true,
                  outcome: canRetryDisclosure ? 'retry' : 'redacted',
                  stage: verification.stage,
                  leakedFactIds: verification.leakedFactIds,
                  violationTypes,
                  violations: verification.violations,
                });

                if (canRetryDisclosure) {
                  disclosureAttemptsUsed += 1;
                  const violationSummary = (verification.violations || []).length
                    ? verification.violations.map(v => `${v.factId} (${v.violationType || 'first_order_leak'})`).join(', ')
                    : verification.leakedFactIds.join(', ');
                  const feedback = `上次输出触发了视角保密门禁（违规项：${violationSummary}）。请仅依据「${char.name}」亲历或已知的信息并遵守对在场听众的隐瞒边界重写本回合的行动与台词，不要提及、暗示或预设未见证的事件与保密关系。`;
                  setBoundedRetryMessages('[上次输出触发视角保密门禁，原内容已脱敏]', feedback);
                  continue;
                }
                redacted = true;
                candidateAction = REDACTED_ACTION_TEXT;
                actionSignature = normalizeActionSignature(candidateAction, rawProvenance);
                break;
              }

              if (disclosureAttemptsUsed > 0) {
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

              // Repetition guard for blocked actions (#70 AC2): runs AFTER disclosureGate passes.
              actionSignature = normalizeActionSignature(candidateAction, rawProvenance);
              const priorBlockedCount = Number(prevPlanState.blocked_action_counts?.[actionSignature] || 0);
              const maxBlocked = session.maxBlockedRetries ?? DEFAULT_MAX_BLOCKED_RETRIES;
              if (actionType === 'act' && priorBlockedCount >= maxBlocked) {
                if (!replanPrompted && !session.controller.signal.aborted && !isTimedOut()) {
                  replanPrompted = true;
                  repetitionGuardInfo = {
                    turn,
                    characterId: char.id,
                    characterName: char.name,
                    signature: actionSignature,
                    blockedCount: priorBlockedCount,
                    outcome: 'replan_prompted',
                  };
                  const replanFeedback = `你试图重复执行此前已连续受阻 ${priorBlockedCount} 次的相同动作（受阻原因：${prevPlanState.last_blocker || '条件不允许'}${prevPlanState.last_world_constraint ? `；世界约束：${prevPlanState.last_world_constraint}` : ''}）。请立即重新规划替代方案（action_type="replan" 或新的行动路线），或者选择等待（action_type="wait"）或放弃当前计划（action_type="abandon"），不得重复相同受阻动作。`;
                  setBoundedRetryMessages('[上次输出重复了已受阻的行动，原内容已脱敏]', replanFeedback);
                  continue;
                }
                // Bounded replanning still repeated the same blocked action -> force wait or abandon
                const topGoal = compiled.compiledInput.goals?.[0] || null;
                const shouldAbandon = Boolean(topGoal && topGoal.abandon_condition);
                actionType = shouldAbandon ? 'abandon' : 'wait';
                const forcedPlanStatus = shouldAbandon ? 'abandoned' : 'waiting';
                candidateAction = shouldAbandon
                  ? `${char.name}意识到原有路线持续受阻（${prevPlanState.last_blocker || '约束未解除'}），决定暂时放弃当前行动计划。`
                  : `${char.name}意识到原有路线持续受阻（${prevPlanState.last_blocker || '约束未解除'}），停止盲目重复尝试，改为原地等待条件变化或新线索。`;
                rawProvenance = {
                  ...rawProvenance,
                  ...(shouldAbandon
                    ? { abandon_reason: rawProvenance.abandon_reason || `受阻动作重复达到上限(${maxBlocked})` }
                    : { wait_condition: rawProvenance.wait_condition || `等待受阻约束解除（${prevPlanState.last_world_constraint || prevPlanState.last_blocker || '条件变化'}）` }),
                };
                repetitionGuardInfo = {
                  turn,
                  characterId: char.id,
                  characterName: char.name,
                  signature: actionSignature,
                  blockedCount: priorBlockedCount,
                  maxBlockedRetries: maxBlocked,
                  forcedActionType: actionType,
                  forcedPlanStatus,
                };
                // Re-verify disclosure on forced action text as a defense-in-depth guarantee
                verification = await disclosureGate.verifyDisclosure(book.id, char.id, candidateAction, {
                  chapterId,
                  storyTimeOrder: scopeStoryTimeOrder ?? undefined,
                  branchId: numericBranchId,
                  allowedIdSet: chapterScope ? chapterScope.allowedIdSet : undefined,
                  listenerCharacterIds: peerListenerIds,
                });
              }

              break;
            }

            if (session.controller.signal.aborted) {
              session.status = 'cancelled';
              session.reason = 'user_cancelled';
              session.emit('simulation_cancelled', { turn, reason: session.reason });
              return session.toJSON();
            }

            // Validate provenance against active goals and POV epistemic refs (#70 AC1)
            const obsGatedSecrets = gatedSecretsByCharId.get(char.id) || [];
            const provResult = validateActionProvenance(rawProvenance, compiled.compiledInput, obsGatedSecrets);
            const validatedProvenance = {
              ...provResult.provenance,
              action_type: actionType,
              action_signature: actionSignature || normalizeActionSignature(candidateAction, provResult.provenance),
              validation: provResult.validation,
            };

            // Stage plan state transitions locally (only committed AFTER Critic approves!)
            const nextPlanState = clonePlanState(prevPlanState);
            if (validatedProvenance.goal_id) {
              nextPlanState.active_goal_id = validatedProvenance.goal_id;
            }
            if (actionType === 'wait') {
              nextPlanState.status = 'waiting';
              nextPlanState.wait_condition = validatedProvenance.wait_condition || '等待条件变化';
              stagedPlanTransitions.push({
                turn,
                characterId: char.id,
                characterName: char.name,
                fromStatus: prevPlanState.status,
                toStatus: 'waiting',
                actionType: 'wait',
                reason: nextPlanState.wait_condition,
              });
            } else if (actionType === 'abandon') {
              nextPlanState.status = 'abandoned';
              nextPlanState.abandon_reason = validatedProvenance.abandon_reason || '主动放弃当前计划';
              stagedPlanTransitions.push({
                turn,
                characterId: char.id,
                characterName: char.name,
                fromStatus: prevPlanState.status,
                toStatus: 'abandoned',
                actionType: 'abandon',
                reason: nextPlanState.abandon_reason,
              });
            } else if (actionType === 'replan' || planRevisions.some(r => r.decision === 'adjust')) {
              nextPlanState.status = 'replanning';
              nextPlanState.revision_count += 1;
              stagedPlanTransitions.push({
                turn,
                characterId: char.id,
                characterName: char.name,
                fromStatus: prevPlanState.status,
                toStatus: 'replanning',
                actionType,
                reason: planRevisions[0]?.rationale || '依据反馈调整计划',
              });
            }
            if (repetitionGuardInfo) {
              stagedRepetitionGuards.push(repetitionGuardInfo);
            }

            // Stage plan_revisions & mental_state_updates into scratchpad (rolled back on Critic retry_turn!)
            const charMentalChanges = [];
            for (const rev of planRevisions) {
              charMentalChanges.push({
                target_type: 'plan_revision',
                character_id: char.id,
                plan_id: rev.plan_id,
                decision: rev.decision,
                rationale: rev.rationale,
                evidence_refs: rev.evidence_refs,
                resource_snapshot: { resources: compiled.compiledInput.resources },
                source_session_id: simId,
                source_turn: turn,
                source_branch_id: numericBranchId,
                story_time_order: storyTimeOrder,
              });
              if (rev.decision === 'abandon' || rev.decision === 'complete') {
                charMentalChanges.push({
                  target_type: 'mental_state',
                  character_id: char.id,
                  kind: 'plan',
                  item_id: rev.plan_id,
                  title: rev.plan_id,
                  status: rev.decision === 'complete' ? 'completed' : 'abandoned',
                  description: rev.rationale,
                  source_session_id: simId,
                  source_turn: turn,
                  source_branch_id: numericBranchId,
                  story_time_order: storyTimeOrder,
                });
              }
            }
            for (const mu of mentalStateUpdates) {
              if (!mu || typeof mu !== 'object') continue;
              charMentalChanges.push({
                ...mu,
                character_id: mu.character_id ?? char.id,
                source_session_id: simId,
                source_turn: turn,
                source_branch_id: numericBranchId,
                story_time_order: storyTimeOrder,
              });
            }
            if (charMentalChanges.length > 0) {
              stagedMentalMutations.push({
                actionId: deterministicActionId,
                tool: 'propose_mental_state_update',
                title: `第 ${turn} 回合「${char.name}」心智与计划修订`,
                role: 'character',
                actor: `character:${char.id}`,
                turn,
                storyTimeOrder,
                storyTimeLabel,
                args: {
                  title: `第 ${turn} 回合「${char.name}」心智与计划修订`,
                  summary: planRevisions.map(r => `${r.plan_id}:${r.decision}(${r.rationale})`).join('；') || '角色心智更新',
                  chapter_id: chapterId,
                  story_time_order: storyTimeOrder,
                  story_time_label: storyTimeLabel,
                  mental_state_updates: charMentalChanges,
                },
              });
            }

            // Non-blocking disclosure audit on inner_monologue (1st-order only; no peer listeners).
            if (innerMonologue && innerMonologue.trim()) {
              try {
                const audit = await disclosureGate.verifyDisclosure(book.id, char.id, innerMonologue, {
                  chapterId,
                  storyTimeOrder: scopeStoryTimeOrder ?? undefined,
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

            const decisionInputSnapshot = capDecisionInputSnapshot({
              compiledInput: compiled.compiledInput,
              systemPrompt: compiled.systemPrompt,
              charPrompt,
              secretLeakCheck: compiled.secretLeakCheck,
            });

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
              decisionInput: decisionInputSnapshot,
              planState: nextPlanState,
              pendingFeedback: [], // populated below from GM action_outcomes before commit
              provenance: validatedProvenance,
              actionType,
              actionSignature: validatedProvenance.action_signature,
              planRevisions,
              createdAt: new Date().toISOString(),
            };
            pendingBdiRows.push(bdiRecord);

            const actionRecord = {
              action_id: deterministicActionId,
              actionId: deterministicActionId,
              characterId: char.id,
              characterName: char.name,
              action: candidateAction,
              actionType,
              action_type: actionType,
              rawActionIntent,
              provenance: validatedProvenance,
              planRevisions,
              transmissions: charTransmissions,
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
              ...(repetitionGuardInfo ? { repetitionGuardTriggered: true } : {}),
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
              actionId: deterministicActionId,
              action_id: deterministicActionId,
              characterId: char.id,
              characterName: char.name,
              action: actionRecord.action,
              actionType: actionRecord.actionType,
              provenance: actionRecord.provenance,
              planRevisions: actionRecord.planRevisions,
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
          if (checkPauseBoundary(turn, { midTurn: true })) {
            return session.toJSON();
          }

          // Flush buffered Step 2 mental state mutations in canonical order AFTER all characters finish Step 2.
          stagedMentalMutations
            .sort((a, b) => String(a.actionId || '').localeCompare(String(b.actionId || '')))
            .forEach(m => session.scratchpad.recordMutation(m));

          // Canonicalize Step 2 actions by (character_id, action_id) before adjudication and Step 3 resolvePrompt
          // to guarantee swap-order invariance regardless of input characterIds order (#69).
          canonicalActions = [...actions].sort((a, b) => {
            const cidDiff = Number(a.characterId) - Number(b.characterId);
            if (cidDiff !== 0) return cidDiff;
            return String(a.action_id || '').localeCompare(String(b.action_id || ''));
          });

          // Pre-GM Deterministic Adjudication Stage (#72):
          // Evaluates structured action_intents (resource claims, state changes, travel) inside a sandbox savepoint
          // before Step 3 GM narration so rule-verified deltas and rejection verdicts are authoritative.
          const canonicalActionIntents = canonicalActions.map(a => buildCanonicalActionIntent(a, {
            chapterId,
            sceneId,
            storyTimeOrder,
            storyTimeLabel,
          }));
          const adjudicationOutcome = runSandboxAdjudication(book.id, numericBranchId, {
            intents: canonicalActionIntents,
            priorSandboxDeltas: session.sandboxDeltas,
            chapterId,
            sceneId,
            storyTimeOrder,
            storyTimeLabel,
          });
          actionIntents = adjudicationOutcome.action_intents;
          adjudicationVerdicts = adjudicationOutcome.adjudication_verdicts;
          stateDeltas = adjudicationOutcome.state_deltas;

          if (stateDeltas.length > 0) {
            session.scratchpad.registerAdjudicatedTurn(turn, stateDeltas, adjudicationVerdicts, {
              chapterId,
              storyTimeOrder,
              storyTimeLabel,
            });
          }
          if (adjudicationVerdicts.length > 0 || stateDeltas.length > 0) {
            session.emit('turn_adjudicated', {
              turn,
              storyTimeOrder,
              storyTimeLabel,
              action_intents: actionIntents,
              adjudication_verdicts: adjudicationVerdicts,
              state_deltas: stateDeltas,
              approvedCount: adjudicationOutcome.approved_count,
              rejectedCount: adjudicationOutcome.rejected_count,
            });
          }

          // Phase Checkpoint 1 ('decided'): persisted AFTER character decisions & adjudication, BEFORE world commit (#78 AC2).
          session.currentPhase = 'decided';
          saveCheckpointForSession(session, {
            turnIndex: turn,
            phase: 'decided',
            stateSnapshot: {
              turn,
              world_day: session.worldClockDay,
              world_minute: session.worldClockMinute,
              present_character_ids: turnCharacters.map(c => Number(c.id)),
              observations: canonicalObservations,
              observation_text: observationText,
              actions: canonicalActions,
              action_intents: actionIntents,
              adjudication_verdicts: adjudicationVerdicts,
              state_deltas: stateDeltas,
              pending_bdi_rows: pendingBdiRows,
              staged_plan_transitions: stagedPlanTransitions,
              staged_repetition_guards: stagedRepetitionGuards,
              gm_obs_tool_events: gmObsToolEvents,
              deltas: buildCheckpointDeltas(session, stateDeltas, turn),
              rejected_delta_ids: session.scratchpad.snapshot().rejectedDeltaIds || [],
            },
          });
          if (typeof onPhaseCheckpoint === 'function') {
            await onPhaseCheckpoint({ phase: 'decided', turn, session });
          }
          const shouldInterruptDecided = (
            interruptAfterPhase === 'decided'
            && (interruptAtTurn == null || Number(interruptAtTurn) === turn)
          );
          if (shouldInterruptDecided || session.pauseRequested) {
            session.status = 'paused';
            session.reason = shouldInterruptDecided ? 'interrupted_after_decided' : (session.pauseReason || 'user_paused');
            session.pauseReason = session.reason;
            session.pauseRequested = false;
            session.budgets.elapsedDurationMs = elapsedMs();
            session.emit('simulation_paused', {
              turn: session.currentTurn,
              pausedAtTurn: turn,
              phase: 'decided',
              reason: session.reason,
            });
            persistSession(session);
            return session.toJSON();
          }
          } // end if (!resumingDecidedTurn)

          // Step 3: Game Master resolves the turn outcome and emits any sandboxed state deltas.
          // STRICT EPISTEMIC ISOLATION: resolvePrompt receives ONLY public action (a.action)
          // and authoritative adjudication verdicts/deltas, NEVER any character's innerMonologue or private BDI.
          const gmResolveEpistemicCues = buildGmEpistemicCues(book.id, turnCharacters, {
            chapterId,
            branchId: numericBranchId,
            storyTimeOrder: scopeStoryTimeOrder,
          });
          const adjudicationPromptBlock = formatAdjudicationPromptBlock(adjudicationVerdicts, stateDeltas);
          const resolvePrompt = [
            `【第 ${turn} 回合·初始观察】\n${observationText}`,
            `【角色行动提案】\n${canonicalActions.map(a => `- [${a.action_id}] ${a.characterName}(id=${a.characterId}, type=${a.actionType})：${a.action}`).join('\n')}`,
            adjudicationPromptBlock,
            beatPromptBlock,
            gmResolveEpistemicCues,
            activeBeat
              ? '请作为主持人（Game Master）裁决本回合的结果与局势变化。必须先在回复最开头输出一行严格结构化 JSON 裁决头（再续写公开裁决正文，避免长正文截断结构化字段）：{"beat_status":"completed"|"in_progress","reason":"简明原因","action_outcomes":[{"character_id":1,"status":"succeeded|partial|blocked|failed","blocker_reason":"","world_constraint":""}]}\n随后输出简明公开裁决正文（仅描述公开可见结果，不要复述未公开的私人观察；若存在前置确定性裁决结果，必须严格以裁决结果为准，不得宣称已被拒绝的行动成功）；如有需要沉淀的人物状态、关系或心智变化，请通过 propose_story_event / propose_relation_change / propose_belief_update 暂存到沙盒（严禁直接修改正典）。'
              : '请作为主持人（Game Master）裁决本回合的结果与局势变化。必须先在回复最开头输出一行严格结构化 JSON 裁决头（再续写公开裁决正文，避免长正文截断结构化字段）：{"action_outcomes":[{"character_id":1,"status":"succeeded|partial|blocked|failed","blocker_reason":"","world_constraint":""}]}\n随后输出简明公开裁决正文（仅描述公开可见结果，不要复述未公开的私人观察；若存在前置确定性裁决结果，必须严格以裁决结果为准，不得宣称已被拒绝的行动成功）；如有需要沉淀的人物状态或关系变化，请通过 propose_story_event / propose_relation_change 记录到沙盒暂存区；如本回合出现秘密揭示、误信形成或欺骗导致角色一阶/二阶认知变化，请调用 propose_belief_update 暂存认知更新提案（严禁直接修改正典）。',
          ].filter(Boolean).join('\n\n');

          const gmResolveCall = await invokeModelWithControl({
            turn,
            stepKey: `gm_resolve:r${turnRetry}`,
            messages: [{ role: 'user', content: resolvePrompt }],
            spec: {
              role: 'game_master',
              systemPrompt: GM_SYSTEM_PROMPT,
              modelOverride: modelOverrides.game_master,
              toolProfile: 'agent',
              autonomyMode: 'sandbox',
              chapterId,
              branchId: numericBranchId,
              sceneId,
              storyTimeOrder,
              storyTimeLabel,
              narrativeScope: chapterScope,
              tickSnapshot: pinnedTickSnapshot,
              scratchpad: session.scratchpad,
              maxSteps: budgets.maxSteps,
              maxResultChars: budgets.maxResultChars,
              watchdogMs: Math.min(budgets.turnMaxDurationMs, remainingMs()),
              signal: session.controller.signal,
              turn,
              onEvent: (evt) => session.emit('agent_event', { turn, phase: 'resolution', ...evt }),
            },
            ctx: turnContext,
          });
          if (gmResolveCall.budgetExhausted) {
            return session.toJSON();
          }
          const gmResolveResult = gmResolveCall.result;

          if (handleRunnerOutcome(gmResolveResult, turn)) {
            return session.toJSON();
          }

          const resolutionText = gmResolveResult.finalContent || gmResolveResult.text || '';
          const gmResolveFinishReason = extractFinishReason(gmResolveResult);
          const gmResolveTruncated = Boolean(gmResolveResult.truncated || gmResolveFinishReason === 'length');
          let parsedGmOutcomes = parseGmActionOutcomes(resolutionText, turnCharacters, {
            finishReason: gmResolveFinishReason,
            truncated: gmResolveTruncated,
          });
          let parsedBeatVerdict = activeBeat
            ? parseBeatVerdict(resolutionText, { finishReason: gmResolveFinishReason, truncated: gmResolveTruncated })
            : { structured: true, truncated: false, beat_status: 'in_progress', reason: '' };

          const needsGmRepair = !parsedGmOutcomes.structured
            || parsedGmOutcomes.truncated
            || (activeBeat && (!parsedBeatVerdict.structured || parsedBeatVerdict.truncated));
          if (needsGmRepair && !session.controller.signal.aborted && !isTimedOut()) {
            const charListHint = turnCharacters.map(c => `${c.name}(id=${c.id})`).join('、');
            const repairSchema = activeBeat
              ? '{"beat_status":"completed"|"in_progress","reason":"简明原因","action_outcomes":[{"character_id":1,"status":"succeeded|partial|blocked|failed","blocker_reason":"","world_constraint":""}]}'
              : '{"action_outcomes":[{"character_id":1,"status":"succeeded|partial|blocked|failed","blocker_reason":"","world_constraint":""}]}';
            const repairPrompt = [
              `【结构化裁决修复】第 ${turn} 回合主持人输出缺少合法结构化 JSON 或已被长度截断。`,
              `【在场角色】${charListHint}`,
              `【裁决草稿片段】\n${resolutionText.slice(0, 1200)}`,
              `请仅输出严格合法的单个 JSON 对象（不要任何正文或多余说明）：${repairSchema}`,
            ].join('\n\n');
            const gmRepairCall = await invokeModelWithControl({
              turn,
              stepKey: `gm_resolve_repair:r${turnRetry}`,
              messages: [{ role: 'user', content: repairPrompt }],
              spec: {
                role: 'game_master',
                systemPrompt: '你是故事推演结构化裁决修复器。请只输出严格合法的单个 JSON 对象，不要输出任何正文、解释或额外文字。',
                modelOverride: modelOverrides.game_master,
                toolProfile: 'agent-discuss',
                autonomyMode: 'sandbox',
                chapterId,
                branchId: numericBranchId,
                sceneId,
                storyTimeOrder,
                storyTimeLabel,
                narrativeScope: chapterScope,
                tickSnapshot: pinnedTickSnapshot,
                scratchpad: session.scratchpad,
                maxOutputTokens: Math.max(SIM_REPAIR_MIN_OUTPUT_TOKENS, resolveStepOutputBudget(modelOverrides.game_master)),
                maxSteps: 1,
                maxResultChars: budgets.maxResultChars,
                watchdogMs: Math.min(budgets.turnMaxDurationMs, remainingMs()),
                signal: session.controller.signal,
                turn,
              },
              ctx: turnContext,
            });
            if (gmRepairCall.budgetExhausted) {
              return session.toJSON();
            }
            if (handleRunnerOutcome(gmRepairCall.result, turn)) {
              return session.toJSON();
            }
            const repairText = gmRepairCall.result?.finalContent || gmRepairCall.result?.text || '';
            const repairFinishReason = extractFinishReason(gmRepairCall.result);
            const repairTruncated = Boolean(gmRepairCall.result?.truncated || repairFinishReason === 'length');
            if (!parsedGmOutcomes.structured || parsedGmOutcomes.truncated) {
              parsedGmOutcomes = parseGmActionOutcomes(repairText, turnCharacters, {
                finishReason: repairFinishReason,
                truncated: repairTruncated,
              });
            }
            if (activeBeat && (!parsedBeatVerdict.structured || parsedBeatVerdict.truncated)) {
              parsedBeatVerdict = parseBeatVerdict(repairText, {
                finishReason: repairFinishReason,
                truncated: repairTruncated,
              });
            }
          }

          const stillMissingGmStructure = !parsedGmOutcomes.structured
            || parsedGmOutcomes.truncated
            || (activeBeat && (!parsedBeatVerdict.structured || parsedBeatVerdict.truncated));
          if (stillMissingGmStructure) {
            session.scratchpad.rollbackTurn(turn);
            const canRetryGmTurn = turnRetry < maxTurnRetries
              && !session.controller.signal.aborted
              && !isTimedOut();
            if (canRetryGmTurn) {
              retryDirective = '上次主持人裁决缺少完整结构化 JSON 裁决头或被长度截断。请在回复最开头直接输出合法 JSON（含 action_outcomes'
                + (activeBeat ? ' 与 beat_status' : '')
                + '），再写简明裁决正文。';
              continue;
            }
            session.status = 'paused';
            session.reason = 'gm_resolution_unstructured';
            session.pauseReason = 'gm_resolution_unstructured';
            session.budgets.elapsedDurationMs = elapsedMs();
            session.emit('simulation_paused', {
              turn: session.currentTurn,
              pausedAtTurn: turn,
              reason: 'gm_resolution_unstructured',
              pauseReason: 'gm_resolution_unstructured',
              truncated: Boolean(parsedGmOutcomes.truncated || parsedBeatVerdict.truncated),
            });
            persistSession(session);
            return session.toJSON();
          }

          const actionOutcomes = parsedGmOutcomes.outcomes;
          const outcomeByCharId = new Map(actionOutcomes.map(o => [Number(o.character_id), o]));

          // Authoritative adjudication override: even if GM prose claims a rejected action succeeded,
          // the rejected verdict strictly overrides action_outcomes and injects rejection feedback for next turn (#72).
          const rejectedVerdictByCharId = new Map();
          for (const v of adjudicationVerdicts) {
            if (v && v.status === 'rejected' && v.character_id != null) {
              rejectedVerdictByCharId.set(Number(v.character_id), v);
              outcomeByCharId.set(Number(v.character_id), {
                character_id: Number(v.character_id),
                status: 'failed',
                blocker_reason: v.message || `行动未通过规则校验 (${v.reason_code || 'REJECTED'})`,
                world_constraint: v.rule_key || v.reason_code || 'adjudication_rejected',
                reason_code: v.reason_code || 'ACTION_REJECTED',
                conflict_with: v.conflict_with || null,
                source: 'adjudication',
              });
            }
          }

          // Apply GM + authoritative adjudication action_outcomes ONLY to staged pendingBdiRows
          // (NOT committed until Critic approves!)
          for (const bdiRow of pendingBdiRows) {
            const out = outcomeByCharId.get(Number(bdiRow.characterId));
            const rejVerdict = rejectedVerdictByCharId.get(Number(bdiRow.characterId)) || null;
            if (out && (out.status === 'blocked' || out.status === 'failed')) {
              const prevStatus = bdiRow.planState.status;
              if (bdiRow.actionType !== 'wait' && bdiRow.actionType !== 'abandon') {
                bdiRow.planState.status = 'blocked';
              }
              bdiRow.planState.failed_attempts = Number(bdiRow.planState.failed_attempts || 0) + 1;
              const sig = bdiRow.actionSignature || normalizeActionSignature(bdiRow.publicAction, bdiRow.provenance);
              bdiRow.planState.blocked_action_counts[sig] = Number(bdiRow.planState.blocked_action_counts[sig] || 0) + 1;
              bdiRow.planState.last_blocker = out.blocker_reason || '行动受阻';
              bdiRow.planState.last_world_constraint = out.world_constraint || '';
              bdiRow.pendingFeedback = [{
                turn,
                status: out.status,
                blocker_reason: out.blocker_reason || '行动受阻',
                world_constraint: out.world_constraint || '',
                action_signature: sig,
                ...(rejVerdict ? {
                  source: 'adjudication',
                  action_id: rejVerdict.action_id,
                  reason_code: rejVerdict.reason_code,
                  rule_key: rejVerdict.rule_key,
                  conflict_with: rejVerdict.conflict_with,
                } : {}),
              }];
              stagedPlanTransitions.push({
                turn,
                characterId: bdiRow.characterId,
                characterName: bdiRow.characterName,
                fromStatus: prevStatus,
                toStatus: bdiRow.planState.status,
                actionType: bdiRow.actionType,
                outcomeStatus: out.status,
                reason: out.blocker_reason || '行动受阻',
                worldConstraint: out.world_constraint || '',
              });
            } else {
              // Cleared after turn commits
              bdiRow.pendingFeedback = [];
              if (bdiRow.actionType === 'act' && (bdiRow.planState.status === 'blocked' || bdiRow.planState.status === 'replanning')) {
                bdiRow.planState.status = 'active';
                bdiRow.planState.last_blocker = '';
                bdiRow.planState.last_world_constraint = '';
              }
            }
          }

          session.scratchpad.addNote({ turn, role: 'game_master', text: resolutionText });

          // Step 4: Per-turn Structured Critic Gate when includeCritic is enabled.
          let shouldPauseForAuthor = false;
          let pauseMeta = null;
          if (session.includeCritic && !session.controller.signal.aborted && !isTimedOut()) {
            const criticPrompt = [
              `【场景前提】${premise || '主动议程模式'}`,
              beatPromptBlock,
              historySummary.length ? `【前序回合摘要】\n${historySummary.slice(-4).join('\n')}` : '',
              `【第 ${turn} 回合记录】\n观察：${observationText}\n行动：${actions.map(a => `${a.characterName}:${a.action}`).join(' | ')}\n裁决：${resolutionText}`,
              '请输出 JSON 裁决：{"action":"approve"|"steer_next_turn"|"retry_turn"|"pause_for_author","reason":"理由","directive":"导演指令"}',
            ].filter(Boolean).join('\n\n');

            const criticCall = await invokeModelWithControl({
              turn,
              stepKey: `critic:r${turnRetry}`,
              messages: [{ role: 'user', content: criticPrompt }],
              spec: {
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
              ctx: turnContext,
            });
            if (criticCall.budgetExhausted) {
              return session.toJSON();
            }
            const criticResult = criticCall.result;

            if (handleRunnerOutcome(criticResult, turn)) {
              return session.toJSON();
            }

            const criticText = criticResult.finalContent || criticResult.text || '';
            const criticFinishReason = extractFinishReason(criticResult);
            const criticTruncated = Boolean(criticResult.truncated || criticFinishReason === 'length');
            let verdict = parseCriticVerdict(criticText, {
              finishReason: criticFinishReason,
              truncated: criticTruncated,
            });
            if ((!verdict.structured || verdict.truncated) && !session.controller.signal.aborted && !isTimedOut()) {
              const criticRepairPrompt = [
                `【评论员裁决修复】第 ${turn} 回合评论员输出缺少有效 JSON 或已被长度截断。`,
                `【原输出片段】\n${criticText.slice(0, 800)}`,
                '请仅输出严格合法的单个 JSON 对象（不要多余文字）：{"action":"approve"|"steer_next_turn"|"retry_turn"|"pause_for_author","reason":"理由","directive":"导演指令"}',
              ].join('\n\n');
              const criticRepairCall = await invokeModelWithControl({
                turn,
                stepKey: `critic_repair:r${turnRetry}`,
                messages: [{ role: 'user', content: criticRepairPrompt }],
                spec: {
                  role: 'critic',
                  systemPrompt: '你是评论员裁决修复器。请只输出严格合法的单个 JSON 对象，不要输出任何正文或解释。',
                  modelOverride: modelOverrides.critic,
                  toolProfile: 'agent-discuss',
                  autonomyMode: 'sandbox',
                  chapterId,
                  branchId: numericBranchId,
                  sceneId,
                  storyTimeOrder,
                  narrativeScope: chapterScope,
                  scratchpad: session.scratchpad,
                  maxOutputTokens: Math.max(SIM_REPAIR_MIN_OUTPUT_TOKENS, resolveStepOutputBudget(modelOverrides.critic)),
                  maxSteps: 1,
                  maxResultChars: budgets.maxResultChars,
                  watchdogMs: Math.min(budgets.turnMaxDurationMs, remainingMs()),
                  signal: session.controller.signal,
                  turn,
                },
                ctx: turnContext,
              });
              if (criticRepairCall.budgetExhausted) {
                return session.toJSON();
              }
              if (handleRunnerOutcome(criticRepairCall.result, turn)) {
                return session.toJSON();
              }
              const repairCriticText = criticRepairCall.result?.finalContent || criticRepairCall.result?.text || '';
              const repairCriticFinishReason = extractFinishReason(criticRepairCall.result);
              verdict = parseCriticVerdict(repairCriticText, {
                finishReason: repairCriticFinishReason,
                truncated: Boolean(criticRepairCall.result?.truncated || repairCriticFinishReason === 'length'),
              });
            }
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
                // Rollback scratchpad; staged pendingBdiRows (planState, failed_attempts, pendingFeedback)
                // were NEVER committed, so retry starts cleanly without double-counting (#70 AC2).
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

          // Commit turn: persist BDI + decisionInput + planState + pendingFeedback + provenance,
          // emit committed events, evaluate beat advancement, persist turn & session.
          for (const rg of stagedRepetitionGuards) {
            session.emit('repetition_guard_triggered', rg);
          }
          for (const tr of stagedPlanTransitions) {
            session.emit('character_plan_transition', tr);
          }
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
              planState: bdiRow.planState,
              provenance: bdiRow.provenance,
            });
          }

          if (activeBeat && session.beatState) {
            const beatVerdict = parsedBeatVerdict && parsedBeatVerdict.structured
              ? parsedBeatVerdict
              : parseBeatVerdict(resolutionText, { finishReason: gmResolveFinishReason, truncated: gmResolveTruncated });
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

          // Idempotent action ledger protection (#78 AC2): state deltas, epistemic transmissions & turn event commit.
          const wave4ReadyForCommit = hasWave4LongRunColumns();
          const appliedStateDeltas = [];
          for (let dIdx = 0; dIdx < stateDeltas.length; dIdx += 1) {
            const sd = stateDeltas[dIdx];
            if (!sd || typeof sd !== 'object') continue;
            if (wave4ReadyForCommit) {
              const rec = simulationControl.recordActionOnce(db, {
                sessionId: session.id,
                bookId: book.id,
                turnIndex: turn,
                phase: 'commit',
                idempotencyKey: `${session.id}:t${turn}:delta:${dIdx}:${sd.change_kind || ''}:${sd.subject_ref || ''}:${sd.field_key || ''}`,
                actionType: sd.change_kind || 'state_delta',
                resourceDeducted: 1,
                eventDelivered: 0,
                payload: {
                  change_kind: sd.change_kind || '',
                  subject_ref: String(sd.subject_ref ?? ''),
                  field_key: String(sd.field_key ?? ''),
                  old_value: sd.old_value ?? null,
                  new_value: sd.new_value ?? null,
                },
              });
              if (rec.duplicate) continue;
            }
            appliedStateDeltas.push(sd);
          }

          // Record structured epistemic transmissions from present speakers to present listeners (#74 AC1/AC2).
          const recordedTransmissions = [];
          const presentIdSetForTurn = new Set(turnCharacters.map(c => Number(c.id)));
          for (const act of canonicalActions) {
            const txList = Array.isArray(act.transmissions) ? act.transmissions : [];
            for (let txIdx = 0; txIdx < txList.length; txIdx += 1) {
              const tx = txList[txIdx];
              if (!tx || !tx.fact_key) continue;
              const targetListeners = tx.listener_id
                ? (presentIdSetForTurn.has(Number(tx.listener_id)) && Number(tx.listener_id) !== Number(act.characterId)
                  ? [Number(tx.listener_id)]
                  : [])
                : [...presentIdSetForTurn].filter(id => id !== Number(act.characterId)).sort((a, b) => a - b);
              for (const listenerId of targetListeners) {
                if (wave4ReadyForCommit) {
                  const txLedger = simulationControl.recordActionOnce(db, {
                    sessionId: session.id,
                    bookId: book.id,
                    turnIndex: turn,
                    phase: 'commit',
                    idempotencyKey: `${session.id}:t${turn}:tx:${act.characterId}:${listenerId}:${tx.fact_key}:${txIdx}`,
                    actionType: 'epistemic_transmission',
                    resourceDeducted: 0,
                    eventDelivered: 1,
                    payload: {
                      speaker_id: Number(act.characterId),
                      listener_id: listenerId,
                      fact_key: tx.fact_key,
                      distortion_type: tx.distortion_type || 'truthful',
                    },
                  });
                  if (txLedger.duplicate) continue;
                }
                try {
                  const txRes = epistemic.recordTransmission(db, book.id, {
                    branch_id: numericBranchId,
                    speaker_id: Number(act.characterId),
                    listener_id: listenerId,
                    fact_id: tx.fact_id,
                    fact_key: tx.fact_key,
                    source_transmission_id: tx.source_transmission_id,
                    source_type: tx.source_type || 'hearsay',
                    source_event_id: tx.source_event_id,
                    world_day: session.worldClockDay,
                    world_minute: session.worldClockMinute,
                    chapter_id: chapterId,
                    story_time_order: storyTimeOrder ?? session.worldClockDay,
                    speaker_believed_content: tx.speaker_believed_content,
                    stated_content: tx.stated_content || act.action,
                    distortion_type: tx.distortion_type || 'truthful',
                    deception_motive: tx.deception_motive || '',
                  }, 'simulation');
                  recordedTransmissions.push(txRes);
                  session.emit('epistemic_transmission_recorded', {
                    turn,
                    speakerId: Number(act.characterId),
                    listenerId,
                    factKey: tx.fact_key,
                    distortionType: tx.distortion_type || 'truthful',
                    transmissionId: txRes.transmission?.id ?? null,
                    adoptionOutcome: txRes.adoption?.adoption_outcome ?? txRes.transmission?.adoption_outcome ?? null,
                  });
                } catch (_) {
                  // Best-effort transmission recording
                }
              }
            }
          }

          let turnCommitRecorded = true;
          if (wave4ReadyForCommit) {
            const commitRec = simulationControl.recordActionOnce(db, {
              sessionId: session.id,
              bookId: book.id,
              turnIndex: turn,
              phase: 'commit',
              idempotencyKey: `${session.id}:t${turn}:turn_commit`,
              actionType: 'turn_commit',
              resourceDeducted: 0,
              eventDelivered: 1,
              payload: {
                turn,
                world_day: Number(session.worldClockDay ?? 1),
                world_minute: Number(session.worldClockMinute ?? 0),
                action_ids: canonicalActions.map(a => a.action_id),
                resolution_preview: resolutionText.slice(0, 200),
              },
            });
            turnCommitRecorded = commitRec.recorded;
          }

          // Multi-day world clock progression + offscreen evolution (#71) + memory salience decay (#74).
          let offscreenSummary = null;
          let discoveredCluesForTurn = [];
          const prevWorldDay = Number(session.worldClockDay ?? 1);
          const dayStep = Number(session.daysPerTurn || 0);
          if (dayStep > 0) {
            const nextWorldDay = prevWorldDay + dayStep;
            if (session.offscreenEnabled !== false && wave4ReadyForCommit) {
              try {
                const offRes = offscreenEngine.runOffscreenEvolution(db, {
                  bookId: book.id,
                  branchId: numericBranchId,
                  fromDay: prevWorldDay,
                  toDay: nextWorldDay,
                  offscreenEnabled: true,
                  scopeKey: `sim:${session.id}`,
                });
                offscreenSummary = {
                  from_day: prevWorldDay,
                  to_day: nextWorldDay,
                  executed: Boolean(offRes.executed),
                  skipped_by_watermark: Boolean(offRes.skipped_by_watermark),
                  event_count: Array.isArray(offRes.events) ? offRes.events.length : 0,
                  clue_count: Array.isArray(offRes.clues) ? offRes.clues.length : 0,
                  llm_calls: Number(offRes.llm_calls || 0),
                  estimated_cost_usd: Number(offRes.estimated_cost_usd || 0),
                  tier_breakdown: offRes.tier_breakdown || {},
                };
                if (Array.isArray(offRes.events) && offRes.events.length) {
                  session.offscreenEvents.push(...offRes.events);
                }
                session.emit('offscreen_evolution_tick', {
                  turn,
                  ...offscreenSummary,
                });
                if (session.protagonistId && session.protagonistLocationId) {
                  const disc = offscreenEngine.discoverOffscreenClues(db, {
                    bookId: book.id,
                    branchId: numericBranchId,
                    characterId: session.protagonistId,
                    locationId: session.protagonistLocationId,
                    currentDay: nextWorldDay,
                  });
                  if (Array.isArray(disc.clues) && disc.clues.length) {
                    discoveredCluesForTurn = disc.clues;
                    session.discoveredClues.push(...disc.clues);
                    session.emit('offscreen_clues_discovered', {
                      turn,
                      characterId: session.protagonistId,
                      locationId: session.protagonistLocationId,
                      discoveredCount: disc.discovered_count,
                      clues: disc.clues,
                    });
                  }
                }
              } catch (_) {
                // Best-effort offscreen evolution
              }
            }
            if (wave4ReadyForCommit) {
              try {
                epistemic.decayBeliefSalience(db, book.id, {
                  branchId: numericBranchId,
                  currentDay: nextWorldDay,
                  persist: true,
                });
              } catch (_) {
                // Non-destructive salience decay
              }
            }
            session.worldClockDay = nextWorldDay;
            if (wave4ReadyForCommit) {
              try {
                worldClock.setWorldClock(db, book.id, {
                  branchId: numericBranchId,
                  current_story_time: nextWorldDay,
                  calendar_unit: 'day',
                });
              } catch (_) {
                // Best-effort world clock persistence
              }
            }
          }

          // Persist branch-scoped causal edges linking previously discovered offscreen clues
          // to the protagonist's subsequent turn response (Issue #108, idempotent across resume).
          if (wave4ReadyForCommit && session.protagonistId && session.offscreenEnabled !== false) {
            const protagonistAction = canonicalActions.find(
              a => Number(a.characterId) === Number(session.protagonistId)
            );
            if (protagonistAction) {
              try {
                const discoveryEdges = db.all(
                  `SELECT e.target_event_id AS discovery_event_id, e.precondition_key,
                          se.story_time_order AS discovered_day
                   FROM event_causal_edges e
                   JOIN story_events se ON se.id = e.target_event_id
                   WHERE e.book_id = ?
                     AND COALESCE(e.branch_id, 0) = COALESCE(?, 0)
                     AND e.edge_type = 'enables'
                     AND e.precondition_key LIKE 'offscreen_event:%'
                     AND COALESCE(se.story_time_order, 0) <= ?
                     AND NOT EXISTS (
                       SELECT 1 FROM event_causal_edges out_e
                       WHERE out_e.book_id = e.book_id
                         AND COALESCE(out_e.branch_id, 0) = COALESCE(e.branch_id, 0)
                         AND out_e.source_event_id = e.target_event_id
                         AND out_e.edge_type = 'caused_by'
                         AND out_e.actor_character_id = ?
                     )
                   ORDER BY e.id ASC`,
                  [book.id, numericBranchId, prevWorldDay, Number(session.protagonistId)]
                );
                if (discoveryEdges.length > 0) {
                  const titlePrefix = `[sim_turn:${session.id}:t${turn}:c${Number(session.protagonistId)}]`;
                  let responseEvent = db.get(
                    `SELECT id FROM story_events
                     WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0)
                       AND origin = 'cascade' AND title LIKE ?
                     ORDER BY id ASC LIMIT 1`,
                    [book.id, numericBranchId, `${titlePrefix}%`]
                  );
                  if (!responseEvent) {
                    const actionSummary = String(protagonistAction.action || resolutionText || '').trim().slice(0, 400);
                    const respTitle = `${titlePrefix} ${actionSummary || '主角回应离场线索'}`.slice(0, 180);
                    const respInserted = db.run(
                      `INSERT INTO story_events
                       (book_id, branch_id, title, summary, chapter_id, story_time_order, narrative_sequence,
                        importance, origin, created_by, created_at)
                       VALUES (?, ?, ?, ?, NULL, ?, ?, 'normal', 'cascade', 'simulation', ?)`,
                      [
                        book.id,
                        numericBranchId,
                        respTitle,
                        actionSummary || resolutionText.slice(0, 400),
                        Number(session.worldClockDay ?? prevWorldDay),
                        turn,
                        new Date().toISOString(),
                      ]
                    );
                    responseEvent = { id: Number(respInserted.lastInsertRowid) };
                  }
                  const responseEventId = Number(responseEvent.id);
                  for (const de of discoveryEdges) {
                    try {
                      causalGraph.createCausalEdge(book.id, {
                        source_event_id: Number(de.discovery_event_id),
                        target_event_id: responseEventId,
                        edge_type: 'caused_by',
                        branch_id: numericBranchId,
                        actor_character_id: Number(session.protagonistId),
                        precondition_key: String(de.precondition_key || ''),
                        note: `第${turn}回合主角基于线索（${de.precondition_key}）作出回应`,
                      });
                    } catch (edgeErr) {
                      if (edgeErr?.code !== 'CAUSAL_EDGE_EXISTS') {
                        throw edgeErr;
                      }
                    }
                  }
                }
              } catch (_) {
                // Best-effort causal edge persistence
              }
            }
          }

          const turnEntry = {
            turn,
            storyTimeOrder,
            story_time_order: storyTimeOrder,
            storyTimeLabel,
            story_time_label: storyTimeLabel,
            worldClockDay: session.worldClockDay,
            worldClockMinute: session.worldClockMinute,
            presentCharacterIds: turnCharacters.map(c => Number(c.id)),
            observation: observationText,
            observations: canonicalObservations,
            actions: canonicalActions.map(({ rawActionIntent: _raw, ...cleanAction }) => cleanAction),
            action_intents: actionIntents,
            adjudication_verdicts: adjudicationVerdicts,
            state_deltas: appliedStateDeltas,
            transmissions: recordedTransmissions.map(r => r.transmission).filter(Boolean),
            ...(offscreenSummary ? { offscreen: offscreenSummary } : {}),
            ...(discoveredCluesForTurn.length ? { discoveredClues: discoveredCluesForTurn } : {}),
            actionOutcomes: [...outcomeByCharId.values()],
            resolution: resolutionText,
            gmModelName: gmResolveResult.modelName,
            gmToolEvents: [...gmObsToolEvents, ...(gmResolveResult.toolEvents || [])],
            outcome: gmResolveResult.outcome,
          };
          if (appliedStateDeltas.length > 0) {
            session.sandboxDeltas.push(...appliedStateDeltas);
          }
          session.transcript.push(turnEntry);
          const turnSummaryLine = `第 ${turn} 回合：${resolutionText.slice(0, 300)}`;
          historySummary.push(turnSummaryLine);
          for (const c of turnCharacters) {
            const cid = Number(c.id);
            if (!historyByCharId.has(cid)) historyByCharId.set(cid, []);
            historyByCharId.get(cid).push(turnSummaryLine);
          }

          // Update durable long-run state (completedActions, actorPlans, currentTurn, currentPhase)
          for (const a of canonicalActions) {
            const key = `t${turn}:${a.action_id}`;
            if (!session.completedActions.includes(key)) {
              session.completedActions.push(key);
            }
          }
          session.actorPlans = pendingBdiRows.map(r => ({
            actor_id: Number(r.characterId),
            name: r.characterName,
            plan_status: r.planState?.status || 'active',
            active_goal_id: r.planState?.active_goal_id ?? null,
            intentions: Array.isArray(r.intentions) ? [...r.intentions] : [],
          }));
          session.currentTurn = turn;
          session.currentTurnIndex = turn;
          session.currentPhase = 'committed';
          session.budgets.elapsedDurationMs = elapsedMs();

          if (turnCommitRecorded) {
            session.emit('gm_resolution', {
              turn,
              storyTimeOrder,
              storyTimeLabel,
              text: resolutionText,
              actionOutcomes: turnEntry.actionOutcomes,
              adjudicationVerdicts,
              stateDeltas: appliedStateDeltas,
              modelName: gmResolveResult.modelName,
              proposalCount: session.scratchpad.snapshot().proposals.length,
            });
            session.emit('turn_finished', {
              turn,
              storyTimeOrder,
              storyTimeLabel,
              worldClockDay: session.worldClockDay,
              worldClockMinute: session.worldClockMinute,
            });
          }
          persistTurn(simId, turnEntry);
          persistSession(session);

          // Phase Checkpoint 2 ('committed'): deterministic snapshot for replay equivalence verification (#78 AC2).
          saveCheckpointForSession(session, {
            turnIndex: turn,
            phase: 'committed',
            stateSnapshot: {
              turn,
              world_day: Number(session.worldClockDay ?? 1),
              world_minute: Number(session.worldClockMinute ?? 0),
              resolution: resolutionText,
              actions: canonicalActions.map(a => ({
                action_id: a.action_id,
                character_id: Number(a.characterId),
                action_type: a.actionType,
                action: a.action,
              })),
              state_deltas: appliedStateDeltas,
              deltas: buildCheckpointDeltas(session, appliedStateDeltas, turn),
              rejected_delta_ids: session.scratchpad.snapshot().rejectedDeltaIds || [],
            },
          });
          if (typeof onPhaseCheckpoint === 'function') {
            await onPhaseCheckpoint({ phase: 'committed', turn, session });
          }

          if (checkPauseBoundary(turn, { midTurn: false })) {
            return session.toJSON();
          }

          if (shouldPauseForAuthor) {
            session.status = 'paused';
            session.reason = 'critic_pause';
            session.pauseReason = 'critic_pause';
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
        if (session.horizonDays != null && session.worldClockDay >= session.startWorldDay + session.horizonDays) {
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
      session.budgets.elapsedDurationMs = elapsedMs();
      session.finishedAt = new Date().toISOString();
      session.lastAccessedAt = Date.now();
      persistSession(session);
      runSvc.releaseScopes(scopes, ownerId);
    }
  })();
}

function startSimulation(options = {}) {
  const rawCharIds = options.characterIds ?? options.character_ids ?? options.participantIds ?? options.participant_ids;
  const { book, characters } = loadBookAndCharacters(options.bookId, rawCharIds, { skipLifecycleGuard: true });
  const premise = String(options.premise || '').trim();
  const proactiveMode = Boolean(options.proactiveMode ?? options.proactive_mode);
  const rawHorizonDays = options.horizonDays ?? options.horizon_days;
  const horizonDaysNum = rawHorizonDays !== undefined && rawHorizonDays !== null && rawHorizonDays !== ''
    ? Number(rawHorizonDays)
    : null;
  const horizonDays = horizonDaysNum !== null && Number.isFinite(horizonDaysNum) && horizonDaysNum >= 1
    ? Math.min(MAX_HORIZON_DAYS, Math.floor(horizonDaysNum))
    : null;
  const rawDaysPerTurn = options.daysPerTurn ?? options.days_per_turn;
  const daysPerTurnNum = rawDaysPerTurn !== undefined && rawDaysPerTurn !== null && rawDaysPerTurn !== ''
    ? Number(rawDaysPerTurn)
    : null;
  const daysPerTurn = daysPerTurnNum !== null && Number.isFinite(daysPerTurnNum) && daysPerTurnNum >= 0
    ? daysPerTurnNum
    : (horizonDays != null ? 1 : 0);
  const turnsInput = options.maxTurns ?? options.max_turns ?? options.turns;
  const turnsRaw = turnsInput === undefined || turnsInput === null || turnsInput === ''
    ? (horizonDays != null ? Math.ceil(horizonDays / Math.max(1, daysPerTurn || 1)) : DEFAULT_TURNS)
    : Number(turnsInput);
  const turns = Number.isInteger(turnsRaw) && turnsRaw >= 1 ? Math.min(MAX_TURNS, turnsRaw) : DEFAULT_TURNS;
  const worldClockDayRaw = options.worldClockDay ?? options.world_clock_day;
  const worldClockDay = Number.isFinite(Number(worldClockDayRaw)) && Number(worldClockDayRaw) >= 1
    ? Math.floor(Number(worldClockDayRaw))
    : 1;
  const worldClockMinuteRaw = options.worldClockMinute ?? options.world_clock_minute;
  const worldClockMinute = Number.isFinite(Number(worldClockMinuteRaw)) && Number(worldClockMinuteRaw) >= 0
    ? Math.floor(Number(worldClockMinuteRaw))
    : 0;
  const rawReplayMode = String(options.replayMode ?? options.replay_mode ?? 'live').trim().toLowerCase();
  const replayMode = VALID_REPLAY_MODES.has(rawReplayMode) ? rawReplayMode : 'live';
  const replaySourceSessionId = String(options.replaySourceSessionId ?? options.replay_source_session_id ?? '').trim() || null;
  const rawOffscreenEnabled =
    options.offscreenEnabled !== undefined && options.offscreenEnabled !== null
      ? options.offscreenEnabled
      : (options.offscreen_enabled !== undefined && options.offscreen_enabled !== null
        ? options.offscreen_enabled
        : undefined);
  const offscreenEnabled = rawOffscreenEnabled !== undefined ? Boolean(rawOffscreenEnabled) : true;
  const protagonistId = parsePositiveInt(options.protagonistId ?? options.protagonist_id);
  const protagonistLocationId = parsePositiveInt(options.protagonistLocationId ?? options.protagonist_location_id);
  const presentCharacterIds = options.presentCharacterIds ?? options.present_character_ids ?? null;
  const rawChapterId = parsePositiveInt(options.chapterId ?? options.chapter_id);
  const rawBranchId = parseBranchId(options.branchId ?? options.branch_id);
  const rawSceneId = parsePositiveInt(options.sceneId ?? options.scene_id);
  const rawStoryTimeOrder = parseOptionalFiniteNumber(options.storyTimeOrder ?? options.story_time_order);
  const rawStoryTimeLabel = String(options.storyTimeLabel ?? options.story_time_label ?? '').trim();
  const numericBranchIdPre = parseNumericBranchId(rawBranchId);
  const initialClockInfo = resolveSimulationClock(book.id, numericBranchIdPre, {
    explicitStoryTimeOrder: rawStoryTimeOrder,
    explicitStoryTimeLabel: rawStoryTimeLabel,
  });
  const resolvedScopeInfo = buildSimulationScope(book.id, {
    chapterId: rawChapterId,
    branchId: rawBranchId,
    sceneId: rawSceneId,
    storyTimeOrder: initialClockInfo.scopeTimeForQuery,
    epistemicMode: 'omniscient',
  });
  const finalClockInfo = resolveSimulationClock(book.id, resolvedScopeInfo.numericBranchId, {
    explicitStoryTimeOrder: rawStoryTimeOrder ?? (resolvedScopeInfo.sceneRow?.story_time_order != null ? parseOptionalFiniteNumber(resolvedScopeInfo.sceneRow.story_time_order) : null),
    explicitStoryTimeLabel: rawStoryTimeLabel || String(resolvedScopeInfo.sceneRow?.story_time_label || '').trim(),
    scopeStoryTimeOrder: resolvedScopeInfo.storyTimeOrder,
  });
  const chapterId = resolvedScopeInfo.chapterId;
  const branchId = resolvedScopeInfo.branchId;
  const sceneId = resolvedScopeInfo.sceneId;
  const storyTimeOrder = finalClockInfo.storyTimeOrder;
  const storyTimeLabel = finalClockInfo.storyTimeLabel;
  const scopeStoryTimeOrder = resolvedScopeInfo.storyTimeOrder ?? finalClockInfo.scopeTimeForQuery;
  const numericBranchId = branchId != null && /^\d+$/.test(String(branchId)) ? Number(branchId) : null;

  // Pre-flight worldbuilding validation (#67 AC2) BEFORE lock acquisition or any LLM call.
  const validation = validateWorldbuildingSetup(db, book.id, {
    participantIds: characters.map(c => Number(c.id)),
    branchId: numericBranchId,
    asOfChapter: chapterId,
    storyTimeOrder: scopeStoryTimeOrder,
  });
  if (!validation.valid) {
    throw new DomainError(
      'WORLDBUILDING_VALIDATION_FAILED',
      `世界观与角色设定预检未通过（发现 ${validation.errors.length} 项阻断错误）`,
      422,
      { validation }
    );
  }

  if (!premise) {
    if (!proactiveMode) {
      throw new DomainError('VALIDATION_ERROR', '推演场景前提 premise 不能为空', 400, { field: 'premise' });
    }
    const hasAnyActiveGoal = characters.some(c => {
      const compiled = compileCharacterDecisionInput(db, book.id, c, {
        premise: '',
        chapterId,
        branchId: numericBranchId,
        storyTimeOrder: scopeStoryTimeOrder,
        proactiveMode: true,
      });
      return (Array.isArray(compiled.compiledInput.goals) && compiled.compiledInput.goals.length > 0)
        || Boolean(compiled.compiledInput.states && compiled.compiledInput.states.goal);
    });
    if (!hasAnyActiveGoal) {
      throw new DomainError(
        'VALIDATION_ERROR',
        '主动议程模式下 premise 为空时，至少需要一名参与角色拥有活跃目标',
        400,
        { field: 'premise' }
      );
    }
  }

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
  const rawMaxBlocked = options.maxBlockedRetries !== undefined ? options.maxBlockedRetries : options.max_blocked_retries;
  const maxBlockedRetries = Number.isInteger(Number(rawMaxBlocked)) && Number(rawMaxBlocked) >= 1 && rawMaxBlocked !== undefined && rawMaxBlocked !== null && rawMaxBlocked !== ''
    ? Math.min(MAX_BLOCKED_RETRIES_CAP, Number(rawMaxBlocked))
    : DEFAULT_MAX_BLOCKED_RETRIES;

  const simId = typeof options.simId === 'string' && options.simId.trim() ? options.simId.trim() : newSimId();
  const modelOverrides = options.modelOverrides && typeof options.modelOverrides === 'object' ? options.modelOverrides : {};
  const rawBudgets = options.budgets && typeof options.budgets === 'object' ? options.budgets : {};
  const parseOptionalBudgetInt = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
  };
  const parseOptionalBudgetNum = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const maxLlmCalls = parseOptionalBudgetInt(
    options.maxLlmCalls ?? options.max_llm_calls ?? rawBudgets.maxLlmCalls ?? rawBudgets.max_llm_calls
  );
  const maxTokens = parseOptionalBudgetInt(
    options.maxTokens ?? options.max_tokens ?? rawBudgets.maxTokens ?? rawBudgets.max_tokens
  );
  const maxCostUsd = parseOptionalBudgetNum(
    options.maxCostUsd ?? options.max_cost_usd ?? rawBudgets.maxCostUsd ?? rawBudgets.max_cost_usd
  );
  const budgets = {
    maxSteps: rawBudgets.maxSteps ?? runPolicy.DEFAULT_MAX_STEPS,
    maxResultChars: rawBudgets.maxResultChars ?? DEFAULT_SIM_MAX_RESULT_CHARS,
    maxDurationMs: rawBudgets.maxDurationMs ?? computeDefaultSimMaxDurationMs(turns),
    turnMaxDurationMs: rawBudgets.turnMaxDurationMs ?? rawBudgets.maxDurationMs ?? DEFAULT_SIM_TURN_DURATION_MS,
    elapsedDurationMs: 0,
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
    sceneId, storyTimeOrder, storyTimeLabel, beatSheet, beatState,
    modelOverrides, budgets, includeCritic: options.includeCritic, maxTurnRetries,
    proactiveMode, maxBlockedRetries,
    horizonDays, daysPerTurn, worldClockDay, worldClockMinute,
    maxLlmCalls, maxTokens, maxCostUsd,
    replayMode, replaySourceSessionId,
    offscreenEnabled, protagonistId, protagonistLocationId, presentCharacterIds,
  });
  sessions.set(simId, session);
  persistSession(session);
  if (daysPerTurn != null || horizonDays != null || offscreenEnabled || worldClockDayRaw !== undefined) {
    try {
      worldClock.setWorldClock(db, book.id, {
        branchId: numericBranchId,
        current_story_time: session.worldClockDay,
        calendar_unit: 'day',
      });
    } catch (_) {
      // Best-effort world clock initialization
    }
  }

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
    onPhaseCheckpoint: options.onPhaseCheckpoint,
    interruptAfterPhase: options.interruptAfterPhase ?? options.interrupt_after_phase ?? null,
    interruptAtTurn: options.interruptAtTurn ?? options.interrupt_at_turn ?? null,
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

function getSimulationDecisionInputs(simId, { characterId = null, turn = null } = {}) {
  const session = getSessionRecord(simId);
  const states = getSimulationCharacterStates(session.id, characterId);
  let targetTurn = null;
  if (turn !== undefined && turn !== null && turn !== '') {
    const n = Number(turn);
    if (!Number.isInteger(n) || n < 0) {
      throw new DomainError('VALIDATION_ERROR', 'turn 必须是非负整数', 400, { field: 'turn' });
    }
    targetTurn = n;
  }
  const filtered = targetTurn !== null
    ? states.filter(s => Number(s.turn) === targetTurn)
    : states;
  return {
    simId: session.id,
    bookId: session.bookId,
    items: filtered.map(s => ({
      characterId: s.characterId,
      turn: s.turn,
      decisionInput: s.decisionInput || null,
      planState: s.planState || null,
      pendingFeedback: Array.isArray(s.pendingFeedback) ? s.pendingFeedback : [],
      provenance: s.provenance || null,
      createdAt: s.createdAt || null,
    })),
  };
}

function previewSimulationInputs(bookId, options = {}) {
  const rawCharIds = options.participantIds ?? options.participant_ids ?? options.characterIds ?? options.character_ids;
  const { book, characters } = loadBookAndCharacters(bookId, rawCharIds, { skipLifecycleGuard: true });
  const premise = String(options.premise || '').trim();
  const proactiveMode = Boolean(options.proactiveMode ?? options.proactive_mode);
  const chapterId = parsePositiveInt(options.asOfChapter ?? options.as_of_chapter ?? options.chapterId ?? options.chapter_id);
  const rawBranchId = parseBranchId(options.branchId ?? options.branch_id);
  const numericBranchId = rawBranchId != null && /^\d+$/.test(String(rawBranchId)) ? Number(rawBranchId) : null;
  const storyTimeOrder = parseOptionalFiniteNumber(options.storyTimeOrder ?? options.story_time_order);
  const rawOverrides = options.overrides && typeof options.overrides === 'object' ? options.overrides : null;

  const entries = characters.map(char => {
    let charOverrides = null;
    if (rawOverrides) {
      if (rawOverrides[String(char.id)] && typeof rawOverrides[String(char.id)] === 'object') {
        charOverrides = rawOverrides[String(char.id)];
      } else if (characters.length === 1) {
        charOverrides = rawOverrides;
      }
    }
    const compiled = compileCharacterDecisionInput(db, book.id, char, {
      premise,
      chapterId,
      branchId: numericBranchId,
      storyTimeOrder,
      proactiveMode,
      overrides: charOverrides,
    });
    const ci = compiled.compiledInput;
    return {
      characterId: Number(char.id),
      characterName: char.name,
      compiledInput: ci,
      systemPrompt: compiled.systemPrompt,
      secretLeakCheck: compiled.secretLeakCheck,
      visibleInfo: compiled.visibleInfo,
      secretBoundaries: compiled.secretBoundaries,
      motivations: compiled.motivations,
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    bookId: book.id,
    branchId: numericBranchId,
    asOfChapter: chapterId,
    storyTimeOrder,
    proactiveMode,
    characters: entries,
  };
}

function diffSimulationInputs(bookId, options = {}) {
  const bid = parsePositiveInt(bookId);
  if (!bid) throw new DomainError('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  if (!db.get('SELECT id FROM books WHERE id = ?', [bid])) {
    throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404, { bookId: bid });
  }
  const rawA = options.snapshotA ?? options.snapshot_a;
  const rawB = options.snapshotB ?? options.snapshot_b;
  if (!rawA || typeof rawA !== 'object') {
    throw new DomainError('VALIDATION_ERROR', 'snapshotA 不能为空', 400, { field: 'snapshotA' });
  }
  if (!rawB || typeof rawB !== 'object') {
    throw new DomainError('VALIDATION_ERROR', 'snapshotB 不能为空', 400, { field: 'snapshotB' });
  }

  const resolveSnapshot = (ref, label) => {
    const refSimId = ref.simId ?? ref.sim_id;
    if (refSimId) {
      const sess = getSessionRecord(refSimId);
      if (Number(sess.bookId) !== bid) {
        throw new DomainError('SIMULATION_NOT_FOUND', `${label} 对应的推演会话不属于当前书籍`, 404, { bookId: bid, simId: refSimId });
      }
      const refCharId = parsePositiveInt(ref.characterId ?? ref.character_id);
      if (!refCharId) {
        throw new DomainError('VALIDATION_ERROR', `${label}.characterId 必须是正整数`, 400, { field: `${label}.characterId` });
      }
      const refTurn = ref.turn !== undefined && ref.turn !== null ? Number(ref.turn) : 0;
      const states = getSimulationCharacterStates(sess.id, refCharId);
      const matched = states.find(s => Number(s.turn) === refTurn);
      if (!matched || !matched.decisionInput) {
        throw new DomainError('DECISION_INPUT_NOT_FOUND', `未找到 ${label} 对应的决策输入快照`, 404, { simId: refSimId, characterId: refCharId, turn: refTurn });
      }
      return matched.decisionInput.compiledInput || matched.decisionInput;
    }
    return ref.compiledInput || ref;
  };

  const snapA = resolveSnapshot(rawA, 'snapshotA');
  const snapB = resolveSnapshot(rawB, 'snapshotB');
  return diffDecisionInputs(snapA, snapB);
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

  const latestCp = hasWave4LongRunColumns()
    ? simulationControl.getLatestCheckpoint(db, session.id)
    : null;
  const resumeCheckpoint = latestCp
    && latestCp.phase === 'decided'
    && Number(latestCp.turn_index) > Number(session.currentTurn)
    ? latestCp
    : null;
  const startTurn = resumeCheckpoint ? Number(resumeCheckpoint.turn_index) : (Number(session.currentTurn) + 1);

  const addRaw = parsePositiveInt(options.additionalTurns ?? options.additional_turns);
  const explicitTurns = parsePositiveInt(options.maxTurns ?? options.max_turns ?? options.turns);
  if (addRaw) {
    session.turns = Math.min(MAX_TURNS, Math.max(session.turns, session.currentTurn) + addRaw);
  } else if (explicitTurns) {
    session.turns = Math.min(MAX_TURNS, Math.max(startTurn, explicitTurns));
  } else if (startTurn > session.turns) {
    session.turns = Math.min(MAX_TURNS, startTurn);
  }

  const rawStartWorldDay = options.startWorldDay ?? options.start_world_day;
  if (rawStartWorldDay !== undefined && rawStartWorldDay !== null && rawStartWorldDay !== '') {
    const sn = Number(rawStartWorldDay);
    if (Number.isFinite(sn) && sn >= 1) {
      session.startWorldDay = Math.floor(sn);
    }
  }
  const rawHorizonDays = options.horizonDays ?? options.horizon_days;
  if (rawHorizonDays !== undefined && rawHorizonDays !== null && rawHorizonDays !== '') {
    const hn = Number(rawHorizonDays);
    if (Number.isFinite(hn) && hn >= 1) {
      session.horizonDays = Math.min(MAX_HORIZON_DAYS, Math.floor(hn));
    }
  }
  const rawDaysPerTurn = options.daysPerTurn ?? options.days_per_turn;
  if (rawDaysPerTurn !== undefined && rawDaysPerTurn !== null && rawDaysPerTurn !== '') {
    const dn = Number(rawDaysPerTurn);
    if (Number.isFinite(dn) && dn >= 0) {
      session.daysPerTurn = dn;
    }
  }

  if (options.budgets && typeof options.budgets === 'object') {
    const prevElapsed = Math.max(0, Number(session.budgets?.elapsedDurationMs || 0));
    session.budgets = {
      ...session.budgets,
      ...options.budgets,
      elapsedDurationMs: options.budgets.elapsedDurationMs !== undefined
        ? Math.max(prevElapsed, Number(options.budgets.elapsedDurationMs) || 0)
        : prevElapsed,
    };
  }
  const optMaxCalls = options.maxLlmCalls ?? options.max_llm_calls ?? options.budgets?.maxLlmCalls ?? options.budgets?.max_llm_calls;
  if (optMaxCalls !== undefined && optMaxCalls !== null && optMaxCalls !== '' && Number.isFinite(Number(optMaxCalls)) && Number(optMaxCalls) >= 0) {
    session.maxLlmCalls = Math.floor(Number(optMaxCalls));
  }
  const optMaxTokens = options.maxTokens ?? options.max_tokens ?? options.budgets?.maxTokens ?? options.budgets?.max_tokens;
  if (optMaxTokens !== undefined && optMaxTokens !== null && optMaxTokens !== '' && Number.isFinite(Number(optMaxTokens)) && Number(optMaxTokens) >= 0) {
    session.maxTokens = Math.floor(Number(optMaxTokens));
  }
  const optMaxCost = options.maxCostUsd ?? options.max_cost_usd ?? options.budgets?.maxCostUsd ?? options.budgets?.max_cost_usd;
  if (optMaxCost !== undefined && optMaxCost !== null && optMaxCost !== '' && Number.isFinite(Number(optMaxCost)) && Number(optMaxCost) >= 0) {
    session.maxCostUsd = Number(optMaxCost);
  }
  const optReplayMode = options.replayMode ?? options.replay_mode;
  if (optReplayMode !== undefined && optReplayMode !== null && VALID_REPLAY_MODES.has(String(optReplayMode).trim().toLowerCase())) {
    session.replayMode = String(optReplayMode).trim().toLowerCase();
  }
  const optReplaySource = options.replaySourceSessionId ?? options.replay_source_session_id;
  if (optReplaySource !== undefined) {
    session.replaySourceSessionId = String(optReplaySource || '').trim() || null;
  }
  const optOffscreenEnabled =
    options.offscreenEnabled !== undefined && options.offscreenEnabled !== null
      ? options.offscreenEnabled
      : (options.offscreen_enabled !== undefined && options.offscreen_enabled !== null
        ? options.offscreen_enabled
        : undefined);
  if (optOffscreenEnabled !== undefined) {
    session.offscreenEnabled = Boolean(optOffscreenEnabled);
  }
  if (options.protagonistId !== undefined || options.protagonist_id !== undefined) {
    session.protagonistId = parsePositiveInt(options.protagonistId ?? options.protagonist_id);
  }
  if (options.protagonistLocationId !== undefined || options.protagonist_location_id !== undefined) {
    session.protagonistLocationId = parsePositiveInt(options.protagonistLocationId ?? options.protagonist_location_id);
  }
  if (options.presentCharacterIds !== undefined || options.present_character_ids !== undefined) {
    session.presentCharacterIds = options.presentCharacterIds ?? options.present_character_ids ?? null;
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
  session.pauseRequested = false;
  session.pauseReason = null;
  session.finishedAt = null;
  session.lastAccessedAt = Date.now();
  persistSession(session);

  const gateConfig = options.disclosureGate && typeof options.disclosureGate === 'object'
    ? options.disclosureGate
    : {};
  const explicitResumeOrder = parseOptionalFiniteNumber(options.storyTimeOrder ?? options.story_time_order);
  const explicitResumeLabel = String(options.storyTimeLabel ?? options.story_time_label ?? '').trim();
  const resumeNumericBranchId = parseNumericBranchId(session.branchId);
  const resumeClockInfo = resolveSimulationClock(book.id, resumeNumericBranchId, {
    explicitStoryTimeOrder: explicitResumeOrder ?? session.storyTimeOrder,
    explicitStoryTimeLabel: explicitResumeLabel || session.storyTimeLabel,
  });
  const resolvedScopeInfo = buildSimulationScope(book.id, {
    chapterId: session.chapterId,
    branchId: session.branchId,
    sceneId: session.sceneId,
    storyTimeOrder: resumeClockInfo.scopeTimeForQuery,
    epistemicMode: 'omniscient',
  });
  session.chapterId = resolvedScopeInfo.chapterId;
  session.sceneId = resolvedScopeInfo.sceneId;
  session.storyTimeOrder = resumeClockInfo.storyTimeOrder;
  session.storyTimeLabel = resumeClockInfo.storyTimeLabel;
  persistSession(session);
  const chapterScope = resolvedScopeInfo.scope;
  const runner = typeof options.headlessRunner === 'function' ? options.headlessRunner : runAgentHeadless;

  session.promise = executeSimulationLoop(session, {
    book,
    characters,
    runner,
    scopes,
    ownerId,
    startTurn,
    gateConfig,
    chapterScope,
    maxTurnRetries,
    isResume: true,
    resumeCheckpoint,
    onPhaseCheckpoint: options.onPhaseCheckpoint,
    interruptAfterPhase: options.interruptAfterPhase ?? options.interrupt_after_phase ?? null,
    interruptAtTurn: options.interruptAtTurn ?? options.interrupt_at_turn ?? null,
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
  if (session.adoptionStatus === 'proposed' && hasSimulationTables()) {
    try {
      syncAdoptedSimulationSessions(db, session.bookId);
      const row = db.get('SELECT adoption_status FROM simulation_sessions WHERE id = ?', [session.id]);
      if (row && row.adoption_status) {
        session.adoptionStatus = row.adoption_status;
      }
    } catch (_) {
      // Ignore sync failures
    }
  }
  session.lastAccessedAt = Date.now();
  return session;
}

function getSimulation(simId) {
  return getSessionRecord(simId).toJSON();
}

function listSimulations(bookId) {
  evictExpiredSessions();
  const bid = bookId != null ? parsePositiveInt(bookId) : null;
  if (bid && hasSimulationTables()) {
    try {
      syncAdoptedSimulationSessions(db, bid);
    } catch (_) {
      // Ignore sync failures
    }
  }
  const byId = new Map();
  for (const session of sessions.values()) {
    if (bid && session.bookId !== bid) continue;
    if (session.adoptionStatus === 'proposed' && hasSimulationTables()) {
      try {
        const row = db.get('SELECT adoption_status FROM simulation_sessions WHERE id = ?', [session.id]);
        if (row && row.adoption_status) session.adoptionStatus = row.adoption_status;
      } catch (_) { /* ignore */ }
    }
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

function pauseSimulation(bookIdOrSimId, maybeSimId = undefined) {
  const hasBookArg = maybeSimId !== undefined && maybeSimId !== null;
  const simId = hasBookArg ? maybeSimId : bookIdOrSimId;
  const expectedBookId = hasBookArg ? parsePositiveInt(bookIdOrSimId) : null;
  const session = getSessionRecord(simId);
  if (expectedBookId !== null && Number(session.bookId) !== expectedBookId) {
    throw new DomainError('SIMULATION_NOT_FOUND', '推演会话不属于当前书籍', 404, {
      bookId: expectedBookId,
      simId: session.id,
    });
  }
  if (session.status === 'paused') {
    return session.toJSON();
  }
  if (session.status !== 'running') {
    throw new DomainError(
      'SIMULATION_NOT_ACTIVE',
      `仅允许暂停 running 状态的推演会话（当前状态：${session.status}）`,
      409,
      { simId: session.id, status: session.status }
    );
  }
  session.pauseRequested = true;
  session.pauseReason = 'user_paused';
  return {
    ...session.toJSON(),
    pauseRequested: true,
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
  if (result.promoted.length > 0 && session.adoptionStatus !== 'adopted') {
    session.adoptionStatus = 'proposed';
  }
  session.emit('proposals_promoted', {
    promotedCount: result.promoted.length,
    skippedCount: result.skipped.length,
    errorCount: result.errors.length,
  });
  persistSession(session);
  return result;
}

function listSimulationCheckpoints(simId) {
  const session = getSessionRecord(simId);
  return simulationControl.listSimulationCheckpoints(db, session.id);
}

function getSimulationDiff(simId, options = {}) {
  const session = getSessionRecord(simId);
  return simulationControl.buildSimulationDiff(db, session.id, {
    checkpointId: options.checkpointId ?? options.checkpoint_id,
  });
}

function rejectSimulationDeltas(simId, options = {}) {
  const session = getSessionRecord(simId);
  const reason = String(options.reason || '').trim();
  const rawList = Array.isArray(options.deltaIds ?? options.delta_ids)
    ? (options.deltaIds ?? options.delta_ids)
    : [options.deltaId ?? options.delta_id ?? options.id];
  const ids = [...new Set(rawList.map(v => String(v ?? '').trim()).filter(Boolean))];
  if (!ids.length) {
    throw new DomainError('VALIDATION_ERROR', 'deltaId / delta_id 不能为空', 400, { field: 'deltaId' });
  }
  let lastResult = null;
  for (const id of ids) {
    lastResult = simulationControl.rejectSimulationDelta(db, session.id, id, reason);
    if (session.scratchpad && typeof session.scratchpad.rejectDelta === 'function') {
      session.scratchpad.rejectDelta(id, reason);
    }
  }
  return {
    session_id: session.id,
    rejected_delta_id: ids[0],
    rejected_delta_ids: ids,
    reason,
    diff: lastResult ? lastResult.diff : simulationControl.buildSimulationDiff(db, session.id),
  };
}

function branchSimulationFromCheckpoint(simId, options = {}) {
  const session = getSessionRecord(simId);
  return branches.createBranchFromCheckpoint(
    db,
    session.bookId,
    {
      sessionId: session.id,
      checkpointId: options.checkpointId ?? options.checkpoint_id,
      name: options.name,
      description: options.description,
      fork_chapter_id: options.forkChapterId ?? options.fork_chapter_id ?? session.chapterId,
      fork_scene_id: options.forkSceneId ?? options.fork_scene_id ?? session.sceneId,
      fork_story_time_order: options.forkStoryTimeOrder ?? options.fork_story_time_order,
      fork_event_id: options.forkEventId ?? options.fork_event_id,
      created_by: options.createdBy ?? options.created_by ?? options.actor,
    },
    options.actor || 'author'
  );
}

async function replaySimulationFromCassette(simId, options = {}) {
  const source = getSessionRecord(simId);
  const sourceCheckpoints = hasWave4LongRunColumns()
    ? simulationControl.listSimulationCheckpoints(db, source.id)
    : [];
  const rawReplayWorldDay = options.worldClockDay ?? options.world_clock_day ?? options.startWorldDay ?? options.start_world_day;
  const initialWorldDay = rawReplayWorldDay !== undefined && rawReplayWorldDay !== null && rawReplayWorldDay !== '' && Number.isFinite(Number(rawReplayWorldDay))
    ? Math.floor(Number(rawReplayWorldDay))
    : (source.startWorldDay != null && Number.isFinite(Number(source.startWorldDay))
      ? Number(source.startWorldDay)
      : (sourceCheckpoints.length > 0 ? Number(sourceCheckpoints[0].world_day ?? 1) : 1));
  const replayProtagonistId = (options.protagonistId !== undefined || options.protagonist_id !== undefined)
    ? parsePositiveInt(options.protagonistId ?? options.protagonist_id)
    : source.protagonistId;
  const replayProtagonistLocationId = (options.protagonistLocationId !== undefined || options.protagonist_location_id !== undefined)
    ? parsePositiveInt(options.protagonistLocationId ?? options.protagonist_location_id)
    : source.protagonistLocationId;
  const replayPresentCharacterIds = (options.presentCharacterIds !== undefined || options.present_character_ids !== undefined)
    ? (options.presentCharacterIds ?? options.present_character_ids ?? null)
    : source.presentCharacterIds;
  const started = startSimulation({
    bookId: source.bookId,
    premise: source.premise,
    characterIds: (source.characters || []).map(c => c.id),
    turns: options.turns ?? options.maxTurns ?? options.max_turns ?? source.turns,
    horizonDays: options.horizonDays ?? options.horizon_days ?? source.horizonDays,
    daysPerTurn: options.daysPerTurn ?? options.days_per_turn ?? source.daysPerTurn,
    worldClockDay: initialWorldDay,
    worldClockMinute: 0,
    chapterId: source.chapterId,
    branchId: source.branchId,
    sceneId: source.sceneId,
    storyTimeOrder: source.storyTimeOrder,
    storyTimeLabel: source.storyTimeLabel,
    beatSheet: source.beatSheet,
    proactiveMode: source.proactiveMode,
    maxTurnRetries: source.maxTurnRetries,
    maxBlockedRetries: source.maxBlockedRetries,
    modelOverrides: source.modelOverrides,
    budgets: options.budgets ?? source.budgets,
    includeCritic: source.includeCritic,
    offscreenEnabled: options.offscreenEnabled ?? options.offscreen_enabled ?? (source.offscreenEnabled != null ? source.offscreenEnabled : true),
    protagonistId: replayProtagonistId,
    protagonistLocationId: replayProtagonistLocationId,
    presentCharacterIds: replayPresentCharacterIds,
    replayMode: 'replay',
    replaySourceSessionId: source.id,
    headlessRunner: options.headlessRunner,
  });
  if (options.wait === false) {
    return {
      simulation: started.session,
      promise: started.promise,
      sourceSessionId: source.id,
    };
  }
  const completed = await started.promise;
  const comparison = simulationControl.compareReplayTrajectories(db, source.id, completed.id);
  return {
    simulation: completed,
    sourceSessionId: source.id,
    comparison,
  };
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
  pauseSimulation,
  cancelSimulation,
  interveneSimulation,
  resumeSimulation,
  saveTurnToDb: persistTurn,
  loadTurnsFromDb,
  getSimulationCharacterStates,
  getSimulationDecisionInputs,
  previewSimulationInputs,
  diffSimulationInputs,
  runCounterfactualDiff,
  promoteSimulationProposals,
  listSimulationCheckpoints,
  getSimulationDiff,
  rejectSimulationDeltas,
  branchSimulationFromCheckpoint,
  replaySimulationFromCassette,
  clearSessions,
  evictExpiredSessions,
  setSessionTtlMs,
  setMaxCachedSessions,
  hasInMemorySession,
  parseCharacterDualChannelOutput,
  parseGmActionOutcomes,
  normalizeActionSignature,
  parseBeatVerdict,
  parseCriticVerdict,
  buildBoundedCharacterHistory,
  recordSimulationLlmCall,
  MAX_CHAR_PARSE_RETRIES,
  CHAR_HISTORY_RECENT_TURNS,
  REDACTED_ACTION_TEXT,
  REDACTED_OBSERVATION_TEXT,
  GM_SYSTEM_PROMPT,
  CRITIC_SYSTEM_PROMPT,
  DEFAULT_SIM_TURN_DURATION_MS,
  MAX_SIM_DURATION_CAP_MS,
  computeDefaultSimMaxDurationMs,
};
