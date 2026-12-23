const express = require('express');
const scenes = require('../domain/scenes');
const { sendDomainError } = require('../domain/errors');

const router = express.Router({ mergeParams: true });

function handle(res, next, work, status = 200) {
  try {
    const value = work();
    res.status(status).json(value);
  } catch (err) {
    if (!sendDomainError(res, err)) next(err);
  }
}

router.get('/:bookId/scenes', (req, res, next) => {
  handle(res, next, () => ({
    items: scenes.listScenes(req.params.bookId, req.query),
  }));
});

router.post('/:bookId/scenes', (req, res, next) => {
  handle(
    res,
    next,
    () => ({ scene: scenes.createScene(req.params.bookId, req.body || {}) }),
    201
  );
});

router.get('/:bookId/scenes/:sceneId', (req, res, next) => {
  handle(res, next, () => ({
    scene: scenes.getScene(req.params.bookId, req.params.sceneId),
  }));
});

router.patch('/:bookId/scenes/:sceneId', (req, res, next) => {
  handle(res, next, () => ({
    scene: scenes.updateScene(req.params.bookId, req.params.sceneId, req.body || {}),
  }));
});

router.delete('/:bookId/scenes/:sceneId', (req, res, next) => {
  handle(res, next, () => scenes.deleteScene(req.params.bookId, req.params.sceneId));
});

router.get('/:bookId/chapters/:chapterId/scenes', (req, res, next) => {
  handle(res, next, () => ({
    items: scenes.listScenes(req.params.bookId, { ...req.query, chapter_id: req.params.chapterId }),
  }));
});

router.post('/:bookId/chapters/:chapterId/scenes', (req, res, next) => {
  handle(
    res,
    next,
    () => ({
      scene: scenes.createScene(req.params.bookId, {
        ...(req.body || {}),
        chapter_id: req.params.chapterId,
      }),
    }),
    201
  );
});

module.exports = router;
