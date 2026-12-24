// Headless multi-agent simulation routes (mounted under /api/books):
// - POST   /:bookId/simulations                Start a headless simulation (non-blocking by default; ?wait=true optional)
// - GET    /:bookId/simulations                List simulations for a book
// - GET    /:bookId/simulations/:simId         Poll simulation state, transcript, scratchpad, and events (?afterSeq=0)
// - GET    /:bookId/simulations/:simId/stream  Optional SSE progress stream (client disconnect NEVER aborts simulation)
// - POST   /:bookId/simulations/:simId/cancel  Explicitly cancel an active simulation
// - POST   /:bookId/simulations/:simId/promote Promote scratchpad deltas into pending event_proposals
const express = require('express');
const sim = require('../simulation/orchestrator');
const { DomainError } = require('../domain/errors');

const router = express.Router({ mergeParams: true });

function assertSimulationBook(bookId, simId) {
  const state = sim.getSimulation(simId);
  if (Number(state.bookId) !== Number(bookId)) {
    throw new DomainError('SIMULATION_NOT_FOUND', '推演会话不属于当前书籍', 404, { bookId: Number(bookId), simId });
  }
  return state;
}

router.post('/:bookId/simulations', async (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { session, promise } = sim.startSimulation({
      bookId,
      premise: body.premise,
      characterIds: body.characterIds || body.character_ids,
      turns: body.turns,
      chapterId: body.chapterId ?? body.chapter_id,
      branchId: body.branchId ?? body.branch_id,
      modelOverrides: body.modelOverrides || body.model_overrides,
      budgets: body.budgets,
      includeCritic: Boolean(body.includeCritic ?? body.include_critic),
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
        if (terminalTypes.has(evt.type)) sawTerminal = true;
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

module.exports = router;
