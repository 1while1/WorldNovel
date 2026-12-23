const express = require('express');
const epistemic = require('../domain/epistemic');
const { verifyDisclosure } = require('../domain/disclosureGate');
const { DomainError, sendDomainError } = require('../domain/errors');

const router = express.Router({ mergeParams: true });

function handle(res, next, work, status = 200) {
  try {
    const value = work();
    res.status(status).json(value);
  } catch (err) {
    if (!sendDomainError(res, err)) next(err);
  }
}

function asyncRoute(work, status = 200) {
  return async (req, res, next) => {
    try {
      res.status(status).json(await work(req));
    } catch (err) {
      if (!sendDomainError(res, err)) next(err);
    }
  };
}

router.get('/:bookId/epistemic/matrix', (req, res, next) => {
  handle(res, next, () => epistemic.getKnowledgeMatrix(req.params.bookId, req.query));
});

router.get('/:bookId/epistemic/witnesses', (req, res, next) => {
  handle(res, next, () => ({
    items: epistemic.listWitnesses(req.params.bookId, req.query),
  }));
});

router.post('/:bookId/epistemic/witnesses', (req, res, next) => {
  handle(
    res,
    next,
    () => ({ witness: epistemic.recordWitness(req.params.bookId, req.body || {}) }),
    201
  );
});

router.delete('/:bookId/epistemic/witnesses/:witnessId', (req, res, next) => {
  handle(res, next, () => epistemic.deleteWitness(req.params.bookId, req.params.witnessId));
});

router.get('/:bookId/epistemic/beliefs', (req, res, next) => {
  handle(res, next, () => ({
    items: epistemic.listBeliefs(req.params.bookId, req.query),
  }));
});

router.post('/:bookId/epistemic/beliefs', (req, res, next) => {
  handle(
    res,
    next,
    () => ({ belief: epistemic.upsertBelief(req.params.bookId, req.body || {}) }),
    201
  );
});

router.put('/:bookId/epistemic/beliefs', (req, res, next) => {
  handle(res, next, () => ({
    belief: epistemic.upsertBelief(req.params.bookId, req.body || {}),
  }));
});

router.delete('/:bookId/epistemic/beliefs/:beliefId', (req, res, next) => {
  handle(res, next, () => epistemic.deleteBelief(req.params.bookId, req.params.beliefId));
});

router.post('/:bookId/epistemic/reveal', (req, res, next) => {
  handle(
    res,
    next,
    () => epistemic.revealFactToCharacter(req.params.bookId, req.body || {}),
    201
  );
});

router.post('/:bookId/epistemic/disclosure-check', asyncRoute(async req => {
  const body = req.body || {};
  const viewerId = body.viewer_character_id !== undefined ? body.viewer_character_id : body.viewerCharacterId;
  if (viewerId === undefined || viewerId === null || viewerId === '') {
    throw new DomainError('VALIDATION_ERROR', 'viewer_character_id 必填', 400, { field: 'viewer_character_id' });
  }
  const responseText = body.text !== undefined ? body.text : body.response;
  return verifyDisclosure(req.params.bookId, viewerId, responseText || '', {
    enableLlmCheck: Boolean(body.enable_llm_check || body.enableLlmCheck),
    includeUnwitnessedEvents: body.include_unwitnessed_events !== false,
    gatedFacts: Array.isArray(body.gated_facts) ? body.gated_facts : undefined,
  });
}));

module.exports = router;
