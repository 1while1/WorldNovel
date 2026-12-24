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
const { narrativeScope } = require('../domain/narrativeScope');
const { createScratchpad } = require('./scratchpad');

const DEFAULT_TURNS = 3;
const MAX_TURNS = 20;
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_CACHED_SESSIONS = 100;
const REDACTED_ACTION_TEXT = '[已由视角保密门禁拦截：输出包含该角色未知的受控秘密]';

let sessionTtlMs = DEFAULT_SESSION_TTL_MS;
let maxCachedSessions = DEFAULT_MAX_CACHED_SESSIONS;

const GM_SYSTEM_PROMPT = `你是故事推演沙盒的「主持人（Game Master）」。
你的职责：
1. 在每回合开始时，根据场景前提与前序回合结果，向参与角色客观描述当前环境、局势与观察到的线索；严格隔离各角色的私人认知，绝不向角色泄露他人私密认知或未见证秘密。
2. 收集各角色的行动与台词提案后，结合世界观、既有正典与二阶心智理论（角色对他人知情/误信/不知情的判断）裁决本回合的合理结果，保持叙事一致。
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
请审阅本场推演的完整回合记录，指出人物动机一致性、台词张力、世界观细节与潜在冲突，给出简明修改建议（只读分析，不做写操作）。`;

const sessions = new Map(); // simId -> session record

function newSimId() {
  return `sim_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function parsePositiveInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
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

function buildCharacterSystemPrompt(character, premise) {
  const lines = [
    `你正在故事推演沙盒中扮演角色「${character.name}」（character_id=${character.id}）。`,
    character.role ? `角色定位：${character.role}` : '',
    character.intro ? `人物简介：${character.intro}` : '',
    character.personality ? `性格特征：${character.personality}` : '',
    character.background ? `背景设定：${character.background}` : '',
    premise ? `当前场景前提：${premise}` : '',
    '行为规则：',
    '1. 始终以该角色的视角、性格和已知信息思考并提出本回合的行动与台词。',
    '2. 需要查证背景、关系、时间线或线索时，使用你可用的只读角色工具（character profile）；不得尝试直接修改正典。',
    '3. 回复简洁有力，给出你的行动意图与对话。',
  ].filter(Boolean);
  return lines.join('\n');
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

function persistSession(session) {
  if (!session || !hasSimulationTables()) return;
  try {
    const now = new Date().toISOString();
    db.run(
      `INSERT INTO simulation_sessions (
         id, book_id, book_title, premise, characters_json, turns, current_turn,
         chapter_id, branch_id, model_overrides_json, budgets_json, include_critic,
         status, reason, error, critic_notes, scratchpad_json, events_json,
         created_at, updated_at, finished_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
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

function loadTurnsFromDb(simId) {
  if (!hasSimulationTables()) return [];
  try {
    const rows = db.all(
      'SELECT * FROM simulation_turns WHERE sim_id = ? ORDER BY turn ASC',
      [simId]
    );
    return rows.map(row => ({
      turn: Number(row.turn),
      observation: row.observation || '',
      actions: parseJsonSafe(row.actions_json, []),
      resolution: row.resolution || '',
      gmModelName: row.gm_model_name ?? undefined,
      gmToolEvents: parseJsonSafe(row.gm_tool_events_json, []),
      outcome: parseJsonSafe(row.outcome_json, null),
    }));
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
  const transcript = loadTurnsFromDb(row.id);

  const session = createSessionObject({
    simId: row.id,
    book: { id: Number(row.book_id), title: row.book_title || '' },
    characters,
    premise: row.premise || '',
    turns: Number(row.turns) || DEFAULT_TURNS,
    chapterId: row.chapter_id != null ? Number(row.chapter_id) : null,
    branchId: row.branch_id ?? null,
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
  const transcript = loadTurnsFromDb(row.id);
  const events = parseJsonSafe(row.events_json, []);
  const scratchpad = parseJsonSafe(row.scratchpad_json, {
    simId: row.id,
    bookId: Number(row.book_id),
    branchId: row.branch_id ?? null,
    chapterId: row.chapter_id != null ? Number(row.chapter_id) : null,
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
    branchId: row.branch_id ?? null,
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
  modelOverrides, budgets, includeCritic, initialScratchpad = null,
}) {
  const controller = new AbortController();
  const scratchpad = createScratchpad({
    simId,
    bookId: book.id,
    branchId,
    chapterId,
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
    branchId,
    modelOverrides: modelOverrides || {},
    budgets,
    includeCritic: Boolean(includeCritic),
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

function startSimulation(options = {}) {
  const { book, characters } = loadBookAndCharacters(options.bookId, options.characterIds);
  const premise = String(options.premise || '').trim();
  if (!premise) {
    throw new DomainError('VALIDATION_ERROR', '推演场景前提 premise 不能为空', 400, { field: 'premise' });
  }
  const turnsRaw = options.turns === undefined ? DEFAULT_TURNS : Number(options.turns);
  const turns = Number.isInteger(turnsRaw) && turnsRaw >= 1 ? Math.min(MAX_TURNS, turnsRaw) : DEFAULT_TURNS;
  const chapterId = parsePositiveInt(options.chapterId);
  const branchId = options.branchId !== undefined && options.branchId !== null && options.branchId !== ''
    ? String(options.branchId).trim()
    : null;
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
    modelOverrides, budgets, includeCritic: options.includeCritic,
  });
  sessions.set(simId, session);
  persistSession(session);

  const gateConfig = options.disclosureGate && typeof options.disclosureGate === 'object'
    ? options.disclosureGate
    : {};
  const maxDisclosureRetries = Number.isInteger(gateConfig.maxRetries) && gateConfig.maxRetries >= 0
    ? gateConfig.maxRetries
    : 1;
  const chapterScope = chapterId != null ? narrativeScope(book.id, chapterId) : null;

  const runner = typeof options.headlessRunner === 'function' ? options.headlessRunner : runAgentHeadless;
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

  const runLoop = async () => {
    session.emit('simulation_started', {
      bookId: book.id,
      turns,
      characters: session.characters,
      scopes,
    });

    try {
      const historySummary = [];

      for (let turn = 1; turn <= turns; turn += 1) {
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

        const turnWatchdogMs = Math.min(budgets.turnMaxDurationMs, remainingMs());
        const turnContext = {
          bookId: book.id,
          chapterId,
          sessionId: `sim:${simId}`,
          turn,
        };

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
            chapterId: chapterScope ? chapterScope.chapterId : chapterId,
            branchId,
            storyTimeOrder: chapterScope ? chapterScope.storyTimeOrder : null,
            targetCharacterId: char.id,
          });
          const obsPrompt = [
            `【场景前提】${premise}`,
            `【目标视角角色】${char.name}(id=${char.id})`,
            `【参与角色】${characters.map(c => `${c.name}(id=${c.id})`).join('、')}`,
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
            text: charObsText,
            modelName: gmObsResult.modelName,
            outcome: gmObsResult.outcome,
          });
          if (Array.isArray(gmObsResult.toolEvents)) {
            gmObsToolEvents.push(...gmObsResult.toolEvents);
          }
          session.emit('gm_observation', {
            turn,
            characterId: char.id,
            characterName: char.name,
            text: charObsText,
            modelName: gmObsResult.modelName,
            outcome: gmObsResult.outcome,
          });
        }

        const observationText = observations.length === 1
          ? observations[0].text
          : observations.map(o => `${o.characterName}：${o.text}`).join('\n');

        // Step 2: Each participating character queries canon via 'character' profile and proposes an action
        // based solely on their own private GM observation (never raw unadjudicated peer actions).
        const actions = [];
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

          const charObservation = observationsByCharId.get(char.id) || '';
          const charPrompt = [
            `【第 ${turn} 回合·你的私人观察】\n${charObservation}`,
            `请以「${char.name}」的身份提出你在本回合的行动与台词。`,
          ].filter(Boolean).join('\n\n');

          const promptMessages = [{ role: 'user', content: charPrompt }];
          let charResult = null;
          let candidateAction = '';
          let verification = null;
          let attempts = 0;
          let redacted = false;

          for (let attempt = 0; attempt <= maxDisclosureRetries; attempt += 1) {
            attempts = attempt + 1;
            charResult = await runner(
              promptMessages,
              {
                role: 'character',
                systemPrompt: buildCharacterSystemPrompt(char, premise),
                modelOverride: modelOverrides.character,
                toolProfile: 'character',
                autonomyMode: 'sandbox',
                viewerCharacterId: char.id,
                epistemicMode: 'pov',
                scratchpad: session.scratchpad,
                maxSteps: budgets.maxSteps,
                maxResultChars: budgets.maxResultChars,
                watchdogMs: Math.min(budgets.turnMaxDurationMs, remainingMs()),
                signal: session.controller.signal,
                turn,
                actor: `character:${char.id}`,
                onEvent: (evt) => session.emit('agent_event', { turn, phase: 'character_action', characterId: char.id, ...evt }),
              },
              turnContext
            );

            if (handleRunnerOutcome(charResult, turn)) {
              return session.toJSON();
            }

            candidateAction = charResult.finalContent || charResult.text || '';

            const peerListenerIds = characters
              .filter(c => Number(c.id) !== Number(char.id))
              .map(c => Number(c.id));
            verification = await disclosureGate.verifyDisclosure(book.id, char.id, candidateAction, {
              chapterId: chapterScope ? chapterScope.chapterId : chapterId,
              storyTimeOrder: chapterScope ? chapterScope.storyTimeOrder : undefined,
              branchId,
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
                { role: 'assistant', content: candidateAction },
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

          const actionRecord = {
            characterId: char.id,
            characterName: char.name,
            action: candidateAction,
            modelName: charResult.modelName,
            toolEvents: charResult.toolEvents || [],
            outcome: charResult.outcome,
            disclosure: {
              passed: Boolean(verification && verification.passed),
              redacted,
              attempts,
              leakedFactIds: verification && verification.blocked ? verification.leakedFactIds : [],
            },
          };
          actions.push(actionRecord);
          session.emit('character_action', {
            turn,
            characterId: char.id,
            characterName: char.name,
            action: actionRecord.action,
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
        const gmResolveEpistemicCues = buildGmEpistemicCues(book.id, characters, {
          chapterId: chapterScope ? chapterScope.chapterId : chapterId,
          branchId,
          storyTimeOrder: chapterScope ? chapterScope.storyTimeOrder : null,
        });
        const resolvePrompt = [
          `【第 ${turn} 回合·初始观察】\n${observationText}`,
          `【角色行动提案】\n${actions.map(a => `- ${a.characterName}(id=${a.characterId})：${a.action}`).join('\n')}`,
          gmResolveEpistemicCues,
          '请作为主持人（Game Master）裁决本回合的结果与局势变化；如有需要沉淀的人物状态或关系变化，请通过 propose_story_event / propose_relation_change 记录到沙盒暂存区；如本回合出现秘密揭示、误信形成或欺骗导致角色一阶/二阶认知变化，请调用 propose_belief_update 暂存认知更新提案（严禁直接修改正典）。',
        ].filter(Boolean).join('\n\n');

        const gmResolveResult = await runner(
          [{ role: 'user', content: resolvePrompt }],
          {
            role: 'game_master',
            systemPrompt: GM_SYSTEM_PROMPT,
            modelOverride: modelOverrides.game_master,
            toolProfile: 'agent',
            autonomyMode: 'sandbox',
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
      }

      // Optional Critic pass (HoLLMwood / Agents' Room)
      if (session.includeCritic && !session.controller.signal.aborted && !isTimedOut()) {
        const criticPrompt = [
          `【场景前提】${premise}`,
          `【推演记录】\n${session.transcript.map(t => `第${t.turn}回合\n观察：${t.observation}\n行动：${t.actions.map(a => `${a.characterName}:${a.action}`).join(' | ')}\n裁决：${t.resolution}`).join('\n\n')}`,
        ].join('\n\n');
        const criticResult = await runner(
          [{ role: 'user', content: criticPrompt }],
          {
            role: 'critic',
            systemPrompt: CRITIC_SYSTEM_PROMPT,
            modelOverride: modelOverrides.critic,
            toolProfile: 'agent-discuss',
            autonomyMode: 'sandbox',
            scratchpad: session.scratchpad,
            maxSteps: budgets.maxSteps,
            maxResultChars: budgets.maxResultChars,
            watchdogMs: Math.min(budgets.turnMaxDurationMs, remainingMs()),
            signal: session.controller.signal,
          },
          { bookId: book.id, chapterId, sessionId: `sim:${simId}` }
        );
        if (handleRunnerOutcome(criticResult, session.currentTurn)) {
          return session.toJSON();
        }
        session.criticNotes = criticResult.finalContent || criticResult.text || '';
        session.emit('critic_review', { text: session.criticNotes, modelName: criticResult.modelName });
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
  };

  session.promise = runLoop();
  // Prevent unhandled rejection when caller uses fire-and-forget mode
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
  promoteSimulationProposals,
  clearSessions,
  evictExpiredSessions,
  setSessionTtlMs,
  setMaxCachedSessions,
  hasInMemorySession,
  REDACTED_ACTION_TEXT,
  GM_SYSTEM_PROMPT,
  CRITIC_SYSTEM_PROMPT,
};
