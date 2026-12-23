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
const { createScratchpad } = require('./scratchpad');

const DEFAULT_TURNS = 3;
const MAX_TURNS = 20;

const GM_SYSTEM_PROMPT = `你是故事推演沙盒的「主持人（Game Master）」。
你的职责：
1. 在每回合开始时，根据场景前提与前序回合结果，向参与角色客观描述当前环境、局势与观察到的线索。
2. 收集各角色的行动与台词提案后，结合世界观与既有正典裁决本回合的合理结果，保持叙事一致。
3. 如本回合产生了值得沉淀到故事台账的人物状态变化或关系变化，可调用 propose_story_event 或 propose_relation_change 工具记录到沙盒暂存区（不会直接修改正典，也不会中断推演）。
4. 回答简洁清晰，使用中文。`;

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

function createSessionObject({
  simId, book, characters, premise, turns, chapterId, branchId,
  modelOverrides, budgets, includeCritic,
}) {
  const controller = new AbortController();
  const scratchpad = createScratchpad({ simId, bookId: book.id, branchId, chapterId });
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
    transcript,
    events,
    scratchpad,
    controller,
    subscribers,
    promise: null,
  };

  session.emit = (type, payload = {}) => {
    const evt = {
      seq: events.length + 1,
      simId,
      type,
      payload,
      createdAt: new Date().toISOString(),
    };
    events.push(evt);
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

  const session = createSessionObject({
    simId, book, characters, premise, turns, chapterId, branchId,
    modelOverrides, budgets, includeCritic: options.includeCritic,
  });
  sessions.set(simId, session);

  const runner = typeof options.headlessRunner === 'function' ? options.headlessRunner : runAgentHeadless;
  const sessionStartedAt = Date.now();

  const isTimedOut = () => (Date.now() - sessionStartedAt) >= budgets.maxDurationMs;
  const remainingMs = () => Math.max(1, budgets.maxDurationMs - (Date.now() - sessionStartedAt));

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

        // Step 1: Game Master frames the scene observation for this turn.
        const obsPrompt = [
          `【场景前提】${premise}`,
          `【参与角色】${characters.map(c => `${c.name}(id=${c.id})`).join('、')}`,
          historySummary.length ? `【前序回合摘要】\n${historySummary.join('\n')}` : '【前序回合摘要】本回合为第 1 回合。',
          `请作为主持人（Game Master）描述第 ${turn} 回合的当前局面与各角色观察到的情境。`,
        ].join('\n\n');

        const gmObsResult = await runner(
          [{ role: 'user', content: obsPrompt }],
          {
            role: 'game_master',
            systemPrompt: GM_SYSTEM_PROMPT,
            modelOverride: modelOverrides.game_master,
            toolProfile: 'agent',
            autonomyMode: 'sandbox',
            scratchpad: session.scratchpad,
            maxSteps: budgets.maxSteps,
            maxResultChars: budgets.maxResultChars,
            watchdogMs: turnWatchdogMs,
            signal: session.controller.signal,
            turn,
            onEvent: (evt) => session.emit('agent_event', { turn, phase: 'observation', ...evt }),
          },
          turnContext
        );

        if (session.controller.signal.aborted) {
          session.status = 'cancelled';
          session.reason = 'user_cancelled';
          session.emit('simulation_cancelled', { turn, reason: session.reason });
          return session.toJSON();
        }

        const observationText = gmObsResult.finalContent || gmObsResult.text || '';
        session.emit('gm_observation', {
          turn,
          text: observationText,
          modelName: gmObsResult.modelName,
          outcome: gmObsResult.outcome,
        });

        // Step 2: Each participating character queries canon via 'character' profile and proposes an action.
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

          const charPrompt = [
            `【第 ${turn} 回合·主持人观察】\n${observationText}`,
            actions.length
              ? `【本回合已有角色行动】\n${actions.map(a => `${a.characterName}：${a.action}`).join('\n')}`
              : '',
            `请以「${char.name}」的身份提出你在本回合的行动与台词。`,
          ].filter(Boolean).join('\n\n');

          const charResult = await runner(
            [{ role: 'user', content: charPrompt }],
            {
              role: 'character',
              systemPrompt: buildCharacterSystemPrompt(char, premise),
              modelOverride: modelOverrides.character,
              toolProfile: 'character',
              autonomyMode: 'sandbox',
              viewerCharacterId: char.id,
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

          const actionRecord = {
            characterId: char.id,
            characterName: char.name,
            action: charResult.finalContent || charResult.text || '',
            modelName: charResult.modelName,
            toolEvents: charResult.toolEvents || [],
            outcome: charResult.outcome,
          };
          actions.push(actionRecord);
          session.emit('character_action', {
            turn,
            characterId: char.id,
            characterName: char.name,
            action: actionRecord.action,
            modelName: actionRecord.modelName,
            toolCount: actionRecord.toolEvents.length,
          });
        }

        if (session.controller.signal.aborted) {
          session.status = 'cancelled';
          session.reason = 'user_cancelled';
          session.emit('simulation_cancelled', { turn, reason: session.reason });
          return session.toJSON();
        }

        // Step 3: Game Master resolves the turn outcome and emits any sandboxed state deltas.
        const resolvePrompt = [
          `【第 ${turn} 回合·初始观察】\n${observationText}`,
          `【角色行动提案】\n${actions.map(a => `- ${a.characterName}(id=${a.characterId})：${a.action}`).join('\n')}`,
          '请作为主持人（Game Master）裁决本回合的结果与局势变化；如有需要沉淀的人物状态或关系变化，请通过提案工具记录到沙盒暂存区。',
        ].join('\n\n');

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

        const resolutionText = gmResolveResult.finalContent || gmResolveResult.text || '';
        session.scratchpad.addNote({ turn, role: 'game_master', text: resolutionText });

        const turnEntry = {
          turn,
          observation: observationText,
          actions,
          resolution: resolutionText,
          gmModelName: gmResolveResult.modelName,
          gmToolEvents: [...(gmObsResult.toolEvents || []), ...(gmResolveResult.toolEvents || [])],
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
  const session = sessions.get(String(simId || ''));
  if (!session) throw new DomainError('SIMULATION_NOT_FOUND', '推演会话不存在', 404, { simId });
  return session;
}

function getSimulation(simId) {
  return getSessionRecord(simId).toJSON();
}

function listSimulations(bookId) {
  const bid = bookId != null ? parsePositiveInt(bookId) : null;
  const out = [];
  for (const session of sessions.values()) {
    if (bid && session.bookId !== bid) continue;
    out.push(session.toJSON());
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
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
  GM_SYSTEM_PROMPT,
  CRITIC_SYSTEM_PROMPT,
};
