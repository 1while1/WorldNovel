const express = require('express');
const relations = require('../domain/relations');
const { sendDomainError } = require('../domain/errors');

const router = express.Router({ mergeParams: true });

function handle(res, next, work, status = 200) {
  try {
    res.status(status).json(work());
  } catch (err) {
    if (!sendDomainError(res, err)) next(err);
  }
}

router.get('/:bookId/relation-types', (req, res, next) => {
  handle(res, next, () => ({ items: relations.listRelationTypes(req.params.bookId) }));
});

router.post('/:bookId/relation-types', (req, res, next) => {
  handle(
    res,
    next,
    () => ({ relation_type: relations.createRelationType(req.params.bookId, req.body || {}) }),
    201
  );
});

router.patch('/:bookId/relation-types/:typeId', (req, res, next) => {
  handle(res, next, () => ({
    relation_type: relations.updateRelationType(
      req.params.bookId,
      req.params.typeId,
      req.body || {}
    ),
  }));
});

router.get('/:bookId/relations', (req, res, next) => {
  handle(res, next, () => ({
    items: relations.listBookRelations(req.params.bookId, {
      ...req.query,
      lifecycle: req.query.lifecycle || 'active',
      secrecy: req.query.secrecy || 'public',
    }),
  }));
});

router.get('/:bookId/characters/:characterId/relations', (req, res, next) => {
  handle(res, next, () => ({
    items: relations.getRelations(req.params.bookId, req.params.characterId, {
      ...req.query,
      lifecycle: req.query.lifecycle || 'active',
      secrecy: req.query.secrecy || 'public',
    }),
  }));
});

router.post('/:bookId/relations/changes', (req, res, next) => {
  handle(
    res,
    next,
    () => relations.recordRelationChange(req.params.bookId, req.body || {}, 'author'),
    201
  );
});

router.get('/:bookId/relations/trust', (req, res, next) => {
  handle(res, next, () => relations.getDirectionalTrust(
    req.params.bookId,
    req.query.from_character_id ?? req.query.fromCharacterId,
    req.query.to_character_id ?? req.query.toCharacterId
  ));
});

router.put('/:bookId/relations/trust', (req, res, next) => {
  handle(res, next, () => {
    const body = req.body || {};
    return relations.setDirectionalTrust(
      req.params.bookId,
      body.from_character_id ?? body.fromCharacterId,
      body.to_character_id ?? body.toCharacterId,
      body.trust_score ?? body.trust ?? body.score,
      body
    );
  });
});

module.exports = router;
