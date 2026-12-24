const express = require('express');
const offscreenEngine = require('../domain/offscreenEngine');
const { sendDomainError } = require('../domain/errors');

const router = express.Router({ mergeParams: true });

function handle(res, next, work, status = 200) {
  try {
    res.status(status).json(work());
  } catch (err) {
    if (!sendDomainError(res, err)) next(err);
  }
}

router.get('/:bookId/offscreen/profiles', (req, res, next) => {
  handle(res, next, () => ({
    items: offscreenEngine.listActorEvolutionProfiles(req.params.bookId, req.query || {}),
  }));
});

router.put('/:bookId/offscreen/profiles', (req, res, next) => {
  handle(res, next, () => ({
    profile: offscreenEngine.upsertActorEvolutionProfile(req.params.bookId, req.body || {}),
  }));
});

router.post('/:bookId/offscreen/run', (req, res, next) => {
  handle(res, next, () => offscreenEngine.runOffscreenEvolution({
    ...(req.body || {}),
    bookId: Number(req.params.bookId),
  }), 201);
});

router.post('/:bookId/offscreen/discover', (req, res, next) => {
  handle(res, next, () => offscreenEngine.discoverOffscreenClues({
    ...(req.body || {}),
    bookId: Number(req.params.bookId),
  }));
});

router.get('/:bookId/offscreen/watermarks', (req, res, next) => {
  handle(res, next, () => ({
    items: offscreenEngine.listOffscreenWatermarks(req.params.bookId, req.query || {}),
  }));
});

router.get('/:bookId/offscreen/events', (req, res, next) => {
  handle(res, next, () => ({
    items: offscreenEngine.listOffscreenEvents(req.params.bookId, req.query || {}),
  }));
});

router.get('/:bookId/offscreen/clues', (req, res, next) => {
  handle(res, next, () => ({
    items: offscreenEngine.listOffscreenClues(req.params.bookId, req.query || {}),
  }));
});

router.post('/:bookId/offscreen/compare', (req, res, next) => {
  handle(res, next, () => offscreenEngine.compareOffscreenEvolution({
    ...(req.body || {}),
    bookId: Number(req.params.bookId),
  }));
});

module.exports = router;
