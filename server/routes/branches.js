const express = require('express');
const branches = require('../domain/branches');
const worldClock = require('../domain/worldClock');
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

router.get('/:bookId/branches', (req, res, next) => {
  handle(res, next, () => ({
    items: branches.listBranches(req.params.bookId, req.query),
  }));
});

router.post('/:bookId/branches', (req, res, next) => {
  handle(
    res,
    next,
    () => ({ branch: branches.createBranch(req.params.bookId, req.body || {}, 'author') }),
    201
  );
});

router.get('/:bookId/branches/:branchId', (req, res, next) => {
  handle(res, next, () => ({
    branch: branches.getBranch(req.params.bookId, req.params.branchId),
  }));
});

router.patch('/:bookId/branches/:branchId', (req, res, next) => {
  handle(res, next, () => ({
    branch: branches.updateBranch(req.params.bookId, req.params.branchId, req.body || {}),
  }));
});

router.post('/:bookId/branches/:branchId/archive', (req, res, next) => {
  handle(res, next, () => ({
    branch: branches.archiveBranch(req.params.bookId, req.params.branchId),
  }));
});

router.get('/:bookId/branches/:branchId/events', (req, res, next) => {
  handle(res, next, () => {
    const page = branches.listBranchEvents(req.params.bookId, req.params.branchId, req.query);
    return {
      items: page.items,
      page: {
        cursor: Number(req.query.offset) || 0,
        next_cursor: page.next_cursor,
        total: page.total,
        truncated: page.truncated,
      },
    };
  });
});

router.post('/:bookId/branches/:branchId/events', (req, res, next) => {
  handle(
    res,
    next,
    () => branches.commitBranchEvent(req.params.bookId, req.params.branchId, req.body || {}, 'author'),
    201
  );
});

router.post('/:bookId/branches/:branchId/tombstones', (req, res, next) => {
  handle(
    res,
    next,
    () => ({
      tombstone: branches.tombstoneCanonicalEvent(
        req.params.bookId,
        req.params.branchId,
        req.body && req.body.canonical_event_id,
        req.body && req.body.reason
      ),
    }),
    201
  );
});

router.get('/:bookId/branches/:branchId/state', (req, res, next) => {
  handle(res, next, () => ({
    state: branches.getBranchState(req.params.bookId, req.params.branchId, req.query),
  }));
});

router.get('/:bookId/branches/:branchId/diff', (req, res, next) => {
  handle(res, next, () => ({
    diff: branches.diffBranchAgainstCanon(req.params.bookId, req.params.branchId, req.query),
  }));
});

router.post('/:bookId/branches/:branchId/promote', (req, res, next) => {
  handle(
    res,
    next,
    () => branches.promoteBranchEvents(req.params.bookId, req.params.branchId, req.body || {}, 'author'),
    201
  );
});

router.get('/:bookId/branches/:branchId/causal-invalidations', (req, res, next) => {
  handle(res, next, () => ({
    items: branches.listBranchCausalInvalidations(req.params.bookId, req.params.branchId, req.query || {}),
  }));
});

router.post('/:bookId/branches/:branchId/causal-invalidations/:eventId/resolve', (req, res, next) => {
  handle(res, next, () => ({
    invalidation: branches.resolveBranchCausalInvalidation(
      req.params.bookId,
      req.params.branchId,
      req.params.eventId,
      req.body || {}
    ),
  }));
});

router.post('/:bookId/branches/:branchId/preview-skip', (req, res, next) => {
  handle(res, next, () => worldClock.previewTimeSkip(req.params.bookId, {
    ...(req.body || {}),
    branch_id: Number(req.params.branchId),
  }));
});

module.exports = router;
