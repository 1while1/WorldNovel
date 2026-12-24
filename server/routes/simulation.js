// Headless multi-agent simulation routes (mounted under /api/books):
// - POST   /:bookId/simulations                Start a headless simulation (non-blocking by default; ?wait=true optional)
// - GET    /:bookId/simulations                List simulations for a book
// - GET    /:bookId/simulations/:simId         Poll simulation state, transcript, scratchpad, and events (?afterSeq=0)
// - GET    /:bookId/simulations/:simId/stream  Optional SSE progress stream (client disconnect NEVER aborts simulation)
// - POST   /:bookId/simulations/:simId/pause   Explicitly pause an active simulation at next safe boundary
// - POST   /:bookId/simulations/:simId/cancel  Explicitly cancel an active simulation
// - POST   /:bookId/simulations/:simId/promote Promote scratchpad deltas into pending event_proposals
const express = require('express');
const db = require('../db');
const sim = require('../simulation/orchestrator');
const proseRenderer = require('../simulation/proseRenderer');
const storylinePlanner = require('../simulation/storylinePlanner');
const proseFactVerifier = require('../simulation/proseFactVerifier');
const { validateWorldbuildingSetup } = require('../domain/worldbuildingValidator');
const { DomainError } = require('../domain/errors');

const router = express.Router({ mergeParams: true });

const ALLOWED_SIMULATION_OVERRIDE_ROLES = ['game_master', 'character', 'critic'];

// 仅保留安全的模型名选择，剥离未鉴权 HTTP 请求中夹带的 baseUrl/apiKey，防止重定向目标主机或外带存储密钥。
function sanitizeModelOverride(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed || undefined;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const model = typeof raw.model === 'string' ? raw.model.trim() : '';
    return model ? { model } : undefined;
  }
  return undefined;
}

function sanitizeModelOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const sanitized = {};
  for (const role of ALLOWED_SIMULATION_OVERRIDE_ROLES) {
    if (!Object.hasOwn(raw, role)) continue;
    const entry = sanitizeModelOverride(raw[role]);
    if (entry !== undefined) {
      sanitized[role] = entry;
    }
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function assertSimulationBook(bookId, simId) {
  const state = sim.getSimulation(simId);
  if (Number(state.bookId) !== Number(bookId)) {
    throw new DomainError('SIMULATION_NOT_FOUND', '推演会话不属于当前书籍', 404, { bookId: Number(bookId), simId });
  }
  return state;
}

// Static simulation pre-flight & inspection endpoints (MUST be registered before /:simId)
router.post('/:bookId/simulations/validate-setup', (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = validateWorldbuildingSetup(db, bookId, {
      participantIds: body.participantIds ?? body.participant_ids ?? body.characterIds ?? body.character_ids,
      branchId: body.branchId ?? body.branch_id,
      asOfChapter: body.asOfChapter ?? body.as_of_chapter ?? body.chapterId ?? body.chapter_id,
      storyTimeOrder: body.storyTimeOrder ?? body.story_time_order,
    });
    return res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/simulations/preview-input', (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const preview = sim.previewSimulationInputs(bookId, {
      participantIds: body.participantIds ?? body.participant_ids ?? body.characterIds ?? body.character_ids,
      premise: body.premise,
      branchId: body.branchId ?? body.branch_id,
      asOfChapter: body.asOfChapter ?? body.as_of_chapter ?? body.chapterId ?? body.chapter_id,
      storyTimeOrder: body.storyTimeOrder ?? body.story_time_order,
      proactiveMode: Boolean(body.proactiveMode ?? body.proactive_mode),
      overrides: body.overrides,
    });
    return res.json(preview);
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/simulations/diff-inputs', (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const diff = sim.diffSimulationInputs(bookId, {
      snapshotA: body.snapshotA ?? body.snapshot_a,
      snapshotB: body.snapshotB ?? body.snapshot_b,
    });
    return res.json(diff);
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/simulations/counterfactual-diff', async (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = await sim.runCounterfactualDiff({
      db,
      bookId,
      targetCharacterId: body.targetCharacterId ?? body.target_character_id ?? body.characterId ?? body.character_id,
      participantIds: body.participantIds ?? body.participant_ids ?? body.characterIds ?? body.character_ids,
      premise: body.premise,
      branchId: body.branchId ?? body.branch_id,
      asOfChapter: body.asOfChapter ?? body.as_of_chapter ?? body.chapterId ?? body.chapter_id,
      storyTimeOrder: body.storyTimeOrder ?? body.story_time_order,
      proactiveMode: Boolean(body.proactiveMode ?? body.proactive_mode),
      perturbation: body.perturbation,
      overrides: body.overrides,
      modelOverrides: sanitizeModelOverrides(body.modelOverrides || body.model_overrides),
      useLlm: Boolean(body.useLlm ?? body.use_llm),
    });
    return res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/simulations', async (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { session, promise } = sim.startSimulation({
      bookId,
      premise: body.premise,
      characterIds: body.characterIds || body.character_ids || body.participantIds || body.participant_ids,
      turns: body.turns,
      maxTurns: body.maxTurns ?? body.max_turns,
      horizonDays: body.horizonDays ?? body.horizon_days,
      daysPerTurn: body.daysPerTurn ?? body.days_per_turn,
      worldClockDay: body.worldClockDay ?? body.world_clock_day,
      worldClockMinute: body.worldClockMinute ?? body.world_clock_minute,
      maxLlmCalls: body.maxLlmCalls ?? body.max_llm_calls,
      maxTokens: body.maxTokens ?? body.max_tokens,
      maxCostUsd: body.maxCostUsd ?? body.max_cost_usd,
      replayMode: body.replayMode ?? body.replay_mode,
      replaySourceSessionId: body.replaySourceSessionId ?? body.replay_source_session_id,
      offscreenEnabled: body.offscreenEnabled !== undefined
        ? body.offscreenEnabled
        : body.offscreen_enabled,
      protagonistId: body.protagonistId ?? body.protagonist_id,
      protagonistLocationId: body.protagonistLocationId ?? body.protagonist_location_id,
      presentCharacterIds: body.presentCharacterIds ?? body.present_character_ids,
      chapterId: body.chapterId ?? body.chapter_id,
      branchId: body.branchId ?? body.branch_id,
      sceneId: body.sceneId ?? body.scene_id,
      storyTimeOrder: body.storyTimeOrder ?? body.story_time_order,
      storyTimeLabel: body.storyTimeLabel ?? body.story_time_label,
      beatSheet: body.beatSheet ?? body.beat_sheet ?? body.beats,
      maxTurnRetries: body.maxTurnRetries ?? body.max_turn_retries,
      maxBlockedRetries: body.maxBlockedRetries ?? body.max_blocked_retries,
      proactiveMode: Boolean(body.proactiveMode ?? body.proactive_mode),
      modelOverrides: sanitizeModelOverrides(body.modelOverrides || body.model_overrides),
      budgets: body.budgets,
      includeCritic: Boolean(body.includeCritic ?? body.include_critic),
    });
    if (body.wait === true || req.query.wait === 'true') {
      const completed = await promise;
      return res.status(200).json({ simulation: completed });
    }
    return res.status(202).json({ simulation: session });
  } catch (err) {
    if (err && err.code === 'WORLDBUILDING_VALIDATION_FAILED' && err.status === 422) {
      return res.status(422).json({
        error: {
          code: err.code,
          message: err.message,
          details: err.details || null,
        },
        validation: err.details?.validation || null,
      });
    }
    next(err);
  }
});

router.get('/:bookId/simulations', (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    return res.json({ simulations: sim.listSimulations(bookId) });
  } catch (err) {
    next(err);
  }
});

router.get('/:bookId/simulations/:simId', (req, res, next) => {
  try {
    const simulation = assertSimulationBook(req.params.bookId, req.params.simId);
    const afterSeq = Number(req.query.afterSeq || 0);
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    const events = sim.listSimulationEvents(req.params.simId, { afterSeq, limit });
    return res.json({ simulation, events });
  } catch (err) {
    next(err);
  }
});

router.get('/:bookId/simulations/:simId/decision-inputs', (req, res, next) => {
  try {
    assertSimulationBook(req.params.bookId, req.params.simId);
    const result = sim.getSimulationDecisionInputs(req.params.simId, {
      characterId: req.query.characterId ?? req.query.character_id,
      turn: req.query.turn,
    });
    return res.json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/:bookId/simulations/:simId/stream', (req, res, next) => {
  try {
    const simulation = assertSimulationBook(req.params.bookId, req.params.simId);
    const afterSeq = Number(req.query.afterSeq || 0);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const writeEvent = (evt) => {
      if (res.writableEnded) return;
      res.write(`id: ${evt.seq}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
    };

    const terminalTypes = new Set(['simulation_finished', 'simulation_error', 'simulation_cancelled', 'simulation_paused']);
    let cursor = afterSeq;
    let sawTerminal = false;
    const PAGE_SIZE = 500;
    while (true) {
      const batch = sim.listSimulationEvents(req.params.simId, { afterSeq: cursor, limit: PAGE_SIZE });
      if (!batch.length) break;
      for (const evt of batch) {
        writeEvent(evt);
        if (evt.type === 'simulation_resumed') sawTerminal = false;
        else if (terminalTypes.has(evt.type)) sawTerminal = true;
      }
      cursor = batch[batch.length - 1].seq;
      if (batch.length < PAGE_SIZE) break;
    }

    if (simulation.status !== 'running' || sawTerminal) {
      res.end();
      return;
    }

    const unsubscribe = sim.subscribeSimulation(req.params.simId, (evt) => {
      writeEvent(evt);
      if (terminalTypes.has(evt.type) && !res.writableEnded) {
        unsubscribe();
        res.end();
      }
    });

    // Disconnect only detaches this SSE observer; the headless simulation keeps running.
    req.once('close', () => {
      unsubscribe();
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/simulations/:simId/pause', (req, res, next) => {
  try {
    assertSimulationBook(req.params.bookId, req.params.simId);
    const simulation = sim.pauseSimulation(Number(req.params.bookId), req.params.simId);
    return res.json({ simulation });
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/simulations/:simId/cancel', (req, res, next) => {
  try {
    assertSimulationBook(req.params.bookId, req.params.simId);
    const simulation = sim.cancelSimulation(req.params.simId);
    return res.json({ simulation });
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/simulations/:simId/promote', (req, res, next) => {
  try {
    assertSimulationBook(req.params.bookId, req.params.simId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = sim.promoteSimulationProposals(req.params.simId, {
      proposalIds: body.proposalIds || body.proposal_ids,
      model: body.model,
    });
    return res.json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/:bookId/simulations/:simId/checkpoints', (req, res, next) => {
  try {
    assertSimulationBook(req.params.bookId, req.params.simId);
    const checkpoints = sim.listSimulationCheckpoints(req.params.simId);
    return res.json({ checkpoints });
  } catch (err) {
    next(err);
  }
});

router.get('/:bookId/simulations/:simId/diff', (req, res, next) => {
  try {
    assertSimulationBook(req.params.bookId, req.params.simId);
    const diff = sim.getSimulationDiff(req.params.simId, {
      checkpointId: req.query.checkpointId ?? req.query.checkpoint_id,
    });
    return res.json({ diff, ...diff });
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/simulations/:simId/reject', (req, res, next) => {
  try {
    assertSimulationBook(req.params.bookId, req.params.simId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = sim.rejectSimulationDeltas(req.params.simId, {
      deltaId: body.deltaId ?? body.delta_id ?? body.id,
      deltaIds: body.deltaIds ?? body.delta_ids,
      reason: body.reason,
    });
    return res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/simulations/:simId/branch', (req, res, next) => {
  try {
    assertSimulationBook(req.params.bookId, req.params.simId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = sim.branchSimulationFromCheckpoint(req.params.simId, {
      checkpointId: body.checkpointId ?? body.checkpoint_id,
      name: body.name,
      description: body.description,
      forkChapterId: body.forkChapterId ?? body.fork_chapter_id,
      forkSceneId: body.forkSceneId ?? body.fork_scene_id,
      forkStoryTimeOrder: body.forkStoryTimeOrder ?? body.fork_story_time_order,
      forkEventId: body.forkEventId ?? body.fork_event_id,
      createdBy: body.createdBy ?? body.created_by ?? body.actor,
    });
    return res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/simulations/:simId/replay', async (req, res, next) => {
  try {
    assertSimulationBook(req.params.bookId, req.params.simId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const waitFlag = body.wait === false || req.query.wait === 'false' ? false : true;
    const result = await sim.replaySimulationFromCassette(req.params.simId, {
      turns: body.turns,
      maxTurns: body.maxTurns ?? body.max_turns,
      horizonDays: body.horizonDays ?? body.horizon_days,
      daysPerTurn: body.daysPerTurn ?? body.days_per_turn,
      budgets: body.budgets,
      offscreenEnabled: body.offscreenEnabled !== undefined
        ? body.offscreenEnabled
        : body.offscreen_enabled,
      wait: waitFlag,
    });
    if (!waitFlag) {
      return res.status(202).json({
        simulation: result.simulation,
        sourceSessionId: result.sourceSessionId,
      });
    }
    return res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/:bookId/simulations/:simId/characters/:characterId/states', (req, res, next) => {
  try {
    assertSimulationBook(req.params.bookId, req.params.simId);
    const states = sim.getSimulationCharacterStates(req.params.simId, req.params.characterId);
    return res.json({ states });
  } catch (err) {
    next(err);
  }
});

function handleIntervene(req, res, next) {
  try {
    assertSimulationBook(req.params.bookId, req.params.simId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = sim.interveneSimulation(req.params.simId, {
      note: body.note,
      directorNote: body.directorNote ?? body.director_note,
      turn: body.turn,
    });
    return res.json(result);
  } catch (err) {
    next(err);
  }
}

router.post('/:bookId/simulations/:simId/intervene', handleIntervene);
router.post('/:bookId/simulations/:simId/director-note', handleIntervene);

router.post('/:bookId/simulations/:simId/resume', async (req, res, next) => {
  try {
    assertSimulationBook(req.params.bookId, req.params.simId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { session, promise } = sim.resumeSimulation(req.params.simId, {
      note: body.note,
      directorNote: body.directorNote ?? body.director_note,
      additionalTurns: body.additionalTurns ?? body.additional_turns,
      turns: body.turns,
      maxTurns: body.maxTurns ?? body.max_turns,
      horizonDays: body.horizonDays ?? body.horizon_days,
      daysPerTurn: body.daysPerTurn ?? body.days_per_turn,
      maxLlmCalls: body.maxLlmCalls ?? body.max_llm_calls,
      maxTokens: body.maxTokens ?? body.max_tokens,
      maxCostUsd: body.maxCostUsd ?? body.max_cost_usd,
      replayMode: body.replayMode ?? body.replay_mode,
      replaySourceSessionId: body.replaySourceSessionId ?? body.replay_source_session_id,
      offscreenEnabled: body.offscreenEnabled !== undefined
        ? body.offscreenEnabled
        : body.offscreen_enabled,
      protagonistId: body.protagonistId ?? body.protagonist_id,
      protagonistLocationId: body.protagonistLocationId ?? body.protagonist_location_id,
      presentCharacterIds: body.presentCharacterIds ?? body.present_character_ids,
      storyTimeOrder: body.storyTimeOrder ?? body.story_time_order,
      storyTimeLabel: body.storyTimeLabel ?? body.story_time_label,
      maxTurnRetries: body.maxTurnRetries ?? body.max_turn_retries,
      modelOverrides: sanitizeModelOverrides(body.modelOverrides || body.model_overrides),
      budgets: body.budgets,
      includeCritic: body.includeCritic !== undefined
        ? Boolean(body.includeCritic)
        : (body.include_critic !== undefined ? Boolean(body.include_critic) : undefined),
    });
    if (body.wait === true || req.query.wait === 'true') {
      const completed = await promise;
      return res.status(200).json({ simulation: completed });
    }
    return res.status(202).json({ simulation: session });
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/simulations/:simId/storylines', async (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    assertSimulationBook(bookId, req.params.simId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const storyline = await storylinePlanner.planSimulationStoryline(req.params.simId, {
      bookId,
      turnStart: body.turnStart ?? body.turn_start,
      turnEnd: body.turnEnd ?? body.turn_end,
      modelOverride: sanitizeModelOverride(body.modelOverride ?? body.model_override),
      useLlm: body.useLlm ?? body.use_llm,
    });
    return res.status(201).json({ storyline });
  } catch (err) {
    next(err);
  }
});

router.get('/:bookId/simulations/:simId/storylines', (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    assertSimulationBook(bookId, req.params.simId);
    const storylines = storylinePlanner.listSimulationStorylines(bookId, req.params.simId);
    return res.json({ storylines });
  } catch (err) {
    next(err);
  }
});

router.patch('/:bookId/simulations/:simId/storylines/:storylineId', (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    assertSimulationBook(bookId, req.params.simId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const storyline = storylinePlanner.updateSimulationStoryline(
      bookId,
      req.params.simId,
      req.params.storylineId,
      {
        selectedCandidateId: body.selectedCandidateId ?? body.selected_candidate_id,
        beatOrder: body.beatOrder ?? body.beat_order,
        beats: body.beats,
      }
    );
    return res.json({ storyline });
  } catch (err) {
    next(err);
  }
});

async function handleRenderProse(req, res, next) {
  try {
    const bookId = Number(req.params.bookId);
    assertSimulationBook(bookId, req.params.simId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const render = await proseRenderer.renderSimulationProse(req.params.simId, {
      bookId,
      povCharacterId: body.povCharacterId ?? body.pov_character_id ?? body.viewerCharacterId ?? body.viewer_character_id,
      storylineId: body.storylineId ?? body.storyline_id,
      turnStart: body.turnStart ?? body.turn_start,
      turnEnd: body.turnEnd ?? body.turn_end,
      modelOverride: sanitizeModelOverride(body.modelOverride ?? body.model_override),
      styleEnabled: body.styleEnabled !== undefined ? body.styleEnabled : body.style_enabled,
    });
    return res.status(201).json({ render });
  } catch (err) {
    next(err);
  }
}

router.post('/:bookId/simulations/:simId/render', handleRenderProse);
router.post('/:bookId/simulations/:simId/render-prose', handleRenderProse);

router.get('/:bookId/simulations/:simId/renders', (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    assertSimulationBook(bookId, req.params.simId);
    const renders = proseRenderer.listSimulationRenders(bookId, req.params.simId);
    return res.json({ renders });
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/simulations/:simId/renders/:renderId/verify', async (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    assertSimulationBook(bookId, req.params.simId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const verification = await proseFactVerifier.verifySimulationRenderProse(
      bookId,
      req.params.simId,
      req.params.renderId,
      {
        content: body.content ?? body.proseContent ?? body.prose_content,
        modelOverride: sanitizeModelOverride(body.modelOverride ?? body.model_override),
        useLlm: body.useLlm ?? body.use_llm,
      }
    );
    const render = proseRenderer.getSimulationRender(bookId, req.params.simId, req.params.renderId);
    return res.status(201).json({ verification, render });
  } catch (err) {
    next(err);
  }
});

router.get('/:bookId/simulations/:simId/renders/:renderId/verifications', (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    assertSimulationBook(bookId, req.params.simId);
    const verifications = proseFactVerifier.listRenderVerifications(
      bookId,
      req.params.simId,
      req.params.renderId
    );
    return res.json({ verifications });
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/simulations/:simId/renders/:renderId/export', (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    assertSimulationBook(bookId, req.params.simId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = proseRenderer.exportSimulationRender(bookId, req.params.simId, req.params.renderId, {
      mode: body.mode,
      chapterId: body.chapterId ?? body.chapter_id,
      volumeId: body.volumeId ?? body.volume_id,
      expectedRevision: body.expectedRevision !== undefined ? body.expectedRevision : body.expected_revision,
      title: body.title,
      content: body.content,
      createScene: body.createScene ?? body.create_scene,
      sceneMetadata: body.sceneMetadata ?? body.scene_metadata,
      allowRetcon: body.allowRetcon ?? body.allow_retcon,
      retconReason: body.retconReason ?? body.retcon_reason,
      confirmedDisputes: body.confirmedDisputes ?? body.confirmed_disputes,
    });
    return res.json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
