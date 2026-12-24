const express = require('express');
const epistemic = require('../domain/epistemic');
const proposals = require('../domain/proposals');
const { verifyDisclosure } = require('../domain/disclosureGate');
const { DomainError, sendDomainError } = require('../domain/errors');
const db = require('../db');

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

function isProposalMode(req) {
  const body = req.body || {};
  const query = req.query || {};
  return body.mode === 'proposal'
    || body.stage_proposal === true
    || query.mode === 'proposal'
    || query.stage_proposal === 'true';
}

function parseOptionalPositiveId(value, field) {
  if (value === undefined || value === null || value === '') return undefined;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是正整数`, 400, { field });
  }
  return id;
}

function parseOptionalFiniteNumber(value, field) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是有限数字`, 400, { field });
  }
  return n;
}

function parseOptionalIdList(raw, field) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是数组`, 400, { field });
  }
  return [...new Set(raw.map(item => {
    const id = Number(item);
    if (!Number.isInteger(id) || id <= 0) {
      throw new DomainError('VALIDATION_ERROR', `${field} 每项必须是正整数`, 400, { field });
    }
    return id;
  }))];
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
  handle(res, next, () => {
    const body = req.body || {};
    if (isProposalMode(req)) {
      const proposal = proposals.createProposal(req.params.bookId, {
        title: body.title || `记录事件见证（角色 #${body.character_id}）`,
        summary: body.note || body.summary || '暂存事件见证记录提案',
        chapter_id: body.chapter_id || null,
        source_type: 'manual',
        created_by: body.created_by || 'author',
        witnesses: [{
          character_id: body.character_id,
          witness_role: body.witness_role || 'direct',
          visibility: body.visibility || 'public',
          chapter_id: body.chapter_id || null,
          note: body.note || '',
        }],
        changes: [],
      });
      return { proposal, staged: true };
    }
    const result = epistemic.recordWitnessViaLedger(req.params.bookId, body, body.actor || 'author');
    return { witness: result.witness, event_id: result.event_id };
  }, 201);
});

router.delete('/:bookId/epistemic/witnesses/:witnessId', (req, res, next) => {
  handle(res, next, () => {
    const actor = (req.body && req.body.actor) || 'author';
    return epistemic.deleteWitnessViaLedger(req.params.bookId, req.params.witnessId, actor);
  });
});

router.get('/:bookId/epistemic/beliefs', (req, res, next) => {
  handle(res, next, () => ({
    items: epistemic.listBeliefs(req.params.bookId, req.query),
  }));
});

router.get('/:bookId/epistemic/beliefs/history', (req, res, next) => {
  handle(res, next, () => ({
    items: epistemic.listBeliefHistory(req.params.bookId, req.query),
  }));
});

function handleBeliefWrite(req) {
  const body = req.body || {};
  if (isProposalMode(req)) {
    const proposal = proposals.createProposal(req.params.bookId, {
      title: body.title || `角色认知更新：${body.fact_key || body.subject_ref || 'belief'}`,
      summary: body.belief_claim || body.note || body.summary || '暂存角色认知更新提案',
      chapter_id: body.effective_chapter_id || body.updated_chapter_id || body.chapter_id || null,
      story_time_order: body.story_time_order,
      source_type: 'manual',
      created_by: body.created_by || 'author',
      changes: [{
        change_kind: 'belief_update',
        ...body,
      }],
    });
    return { proposal, staged: true };
  }
  const result = epistemic.commitBeliefViaLedger(req.params.bookId, body, body.actor || 'author');
  return { belief: result.belief, event_id: result.event_id };
}

router.post('/:bookId/epistemic/beliefs', (req, res, next) => {
  handle(res, next, () => handleBeliefWrite(req), 201);
});

router.put('/:bookId/epistemic/beliefs', (req, res, next) => {
  handle(res, next, () => handleBeliefWrite(req), 200);
});

router.delete('/:bookId/epistemic/beliefs/:beliefId', (req, res, next) => {
  handle(res, next, () => {
    const body = req.body || {};
    if (isProposalMode(req)) {
      const existing = epistemic.getBelief(req.params.bookId, req.params.beliefId);
      const proposal = proposals.createProposal(req.params.bookId, {
        title: body.title || `删除角色认知：${existing.fact_key}`,
        summary: body.note || `暂存删除角色 #${existing.character_id} 对 ${existing.fact_key} 的认知提案`,
        chapter_id: existing.effective_chapter_id || null,
        story_time_order: existing.story_time_order,
        source_type: 'manual',
        created_by: body.created_by || 'author',
        changes: [{
          change_kind: 'belief_update',
          op: 'delete',
          belief_id: existing.id,
          character_id: existing.character_id,
          fact_key: existing.fact_key,
          belief_order: existing.belief_order,
          about_character_id: existing.about_character_id,
        }],
      });
      return { proposal, staged: true };
    }
    return epistemic.deleteBeliefViaLedger(req.params.bookId, req.params.beliefId, body.actor || 'author');
  });
});

router.get('/:bookId/epistemic/second-order', (req, res, next) => {
  handle(res, next, () => ({
    items: epistemic.getSecondOrderBeliefs(req.params.bookId, req.query),
  }));
});

router.post('/:bookId/epistemic/second-order', (req, res, next) => {
  handle(res, next, () => {
    const body = req.body || {};
    const payload = {
      ...body,
      belief_order: 2,
      about_character_id: body.about_character_id !== undefined ? body.about_character_id : body.target_character_id,
      status: body.status || 'known',
    };
    if (isProposalMode(req)) {
      const proposal = proposals.createProposal(req.params.bookId, {
        title: body.title || `二阶认知更新：${payload.fact_key || payload.subject_ref || 'belief'}`,
        summary: body.belief_claim || body.note || '暂存二阶心智理论认知提案',
        chapter_id: body.effective_chapter_id || body.updated_chapter_id || body.chapter_id || null,
        story_time_order: body.story_time_order,
        source_type: 'manual',
        created_by: body.created_by || 'author',
        changes: [{
          change_kind: 'belief_update',
          ...payload,
        }],
      });
      return { proposal, staged: true };
    }
    const result = epistemic.upsertSecondOrderBelief(req.params.bookId, payload);
    return { belief: result.belief, event_id: result.event_id };
  }, 201);
});

router.get('/:bookId/epistemic/gaps', (req, res, next) => {
  handle(res, next, () => epistemic.computeEpistemicGap(req.params.bookId, req.query));
});

router.get('/:bookId/epistemic/dramatic-irony', (req, res, next) => {
  handle(res, next, () => epistemic.computeDramaticIrony(req.params.bookId, req.query));
});

router.post('/:bookId/epistemic/reveal', (req, res, next) => {
  handle(res, next, () => {
    const body = req.body || {};
    if (isProposalMode(req)) {
      const factKey = body.fact_key || (body.event_id ? `event:${body.event_id}` : (body.subject_ref ? `${body.subject_kind || 'fact'}:${body.subject_ref}` : ''));
      const changes = [{
        change_kind: 'belief_update',
        op: 'reveal',
        character_id: body.character_id,
        subject_kind: body.subject_kind || (body.event_id ? 'event' : 'fact'),
        subject_ref: body.subject_ref || (body.event_id ? String(body.event_id) : ''),
        fact_key: factKey,
        status: 'known',
        belief_order: 1,
        belief_claim: body.belief_claim || '',
        secret_keywords: body.secret_keywords,
        source_event_id: body.source_event_id || body.event_id || null,
        effective_chapter_id: body.chapter_id || null,
        story_time_order: body.story_time_order,
        confidence: body.confidence,
        note: body.note || '',
        revision_reason: 'revealed',
        source_character_id: body.revealer_character_id || null,
      }];
      if (body.revealer_character_id && body.mutual_knowledge !== false && Number(body.revealer_character_id) !== Number(body.character_id)) {
        changes.push({
          change_kind: 'belief_update',
          op: 'upsert',
          character_id: body.revealer_character_id,
          about_character_id: body.character_id,
          attributed_status: 'known',
          belief_order: 2,
          fact_key: factKey,
          status: 'known',
          revision_reason: 'revealed',
          source_character_id: body.revealer_character_id,
        });
        changes.push({
          change_kind: 'belief_update',
          op: 'upsert',
          character_id: body.character_id,
          about_character_id: body.revealer_character_id,
          attributed_status: 'known',
          belief_order: 2,
          fact_key: factKey,
          status: 'known',
          revision_reason: 'revealed',
          source_character_id: body.revealer_character_id,
        });
      }
      const proposal = proposals.createProposal(req.params.bookId, {
        title: body.title || `揭示事实：${factKey || 'secret'}`,
        summary: body.belief_claim || body.note || '暂存事实揭示提案',
        chapter_id: body.chapter_id || null,
        story_time_order: body.story_time_order,
        source_type: 'manual',
        created_by: body.created_by || 'author',
        witnesses: body.event_id
          ? [{
            character_id: body.character_id,
            witness_role: body.witness_role || 'reported',
            visibility: body.visibility || 'public',
            chapter_id: body.chapter_id || null,
            note: body.note || '',
          }]
          : [],
        changes,
      });
      return { proposal, staged: true };
    }
    return epistemic.revealFactToCharacter(req.params.bookId, body, body.actor || 'author');
  }, 201);
});

router.post('/:bookId/epistemic/disclosure-check', asyncRoute(async req => {
  const body = req.body || {};
  const bid = parseOptionalPositiveId(req.params.bookId, 'book_id');
  const viewerId = body.viewer_character_id !== undefined ? body.viewer_character_id : body.viewerCharacterId;
  if (viewerId === undefined || viewerId === null || viewerId === '') {
    throw new DomainError('VALIDATION_ERROR', 'viewer_character_id 必填', 400, { field: 'viewer_character_id' });
  }
  const parsedViewerId = parseOptionalPositiveId(viewerId, 'viewer_character_id');

  const rawChapterId = body.chapter_id !== undefined ? body.chapter_id : body.chapterId;
  const chapterId = parseOptionalPositiveId(rawChapterId, 'chapter_id');
  if (chapterId !== undefined && !db.get('SELECT id FROM chapters WHERE id = ? AND book_id = ?', [chapterId, bid])) {
    throw new DomainError('CHAPTER_NOT_FOUND', '章节不存在或不属于当前书籍', 404, { field: 'chapter_id' });
  }

  const rawStoryTimeOrder = body.story_time_order !== undefined ? body.story_time_order : body.storyTimeOrder;
  const storyTimeOrder = parseOptionalFiniteNumber(rawStoryTimeOrder, 'story_time_order');

  const rawBranchId = body.branch_id !== undefined ? body.branch_id : body.branchId;
  const branchId = parseOptionalPositiveId(rawBranchId, 'branch_id');
  if (branchId !== undefined && !db.get('SELECT id FROM timeline_branches WHERE id = ? AND book_id = ?', [branchId, bid])) {
    throw new DomainError('BRANCH_NOT_FOUND', '时间线分支不存在或不属于当前书籍', 404, { field: 'branch_id' });
  }

  const rawTargetCharId = body.target_character_id !== undefined ? body.target_character_id : body.targetCharacterId;
  const targetCharacterId = parseOptionalPositiveId(rawTargetCharId, 'target_character_id');
  if (targetCharacterId !== undefined && !db.get('SELECT id FROM characters WHERE id = ? AND book_id = ?', [targetCharacterId, bid])) {
    throw new DomainError('CHARACTER_NOT_FOUND', '目标人物不存在或不属于当前书籍', 404, { field: 'target_character_id' });
  }

  const rawListeners = body.audience_character_ids !== undefined
    ? body.audience_character_ids
    : (body.audienceCharacterIds !== undefined
      ? body.audienceCharacterIds
      : (body.listener_character_ids !== undefined ? body.listener_character_ids : body.listenerCharacterIds));
  const listenerCharacterIds = parseOptionalIdList(rawListeners, 'audience_character_ids');
  if (listenerCharacterIds) {
    for (const cid of listenerCharacterIds) {
      if (!db.get('SELECT id FROM characters WHERE id = ? AND book_id = ?', [cid, bid])) {
        throw new DomainError('CHARACTER_NOT_FOUND', `听众人物 #${cid} 不存在或不属于当前书籍`, 404, {
          field: 'audience_character_ids',
          character_id: cid,
        });
      }
    }
  }

  const rawConcealed = body.concealed_fact_ids !== undefined ? body.concealed_fact_ids : body.concealedFactIds;
  const concealedFactIds = Array.isArray(rawConcealed) ? rawConcealed.map(String).filter(Boolean) : undefined;

  const responseText = body.text !== undefined ? body.text : body.response;
  return verifyDisclosure(bid, parsedViewerId, responseText || '', {
    enableLlmCheck: Boolean(body.enable_llm_check || body.enableLlmCheck),
    includeUnwitnessedEvents: body.include_unwitnessed_events !== false,
    gatedFacts: Array.isArray(body.gated_facts) ? body.gated_facts : undefined,
    chapterId,
    storyTimeOrder,
    branchId,
    targetCharacterId,
    listenerCharacterIds,
    concealedFactIds,
    secondOrderBeliefs: Array.isArray(body.second_order_beliefs) ? body.second_order_beliefs : body.secondOrderBeliefs,
  });
}));

router.post('/:bookId/epistemic/transmissions', (req, res, next) => {
  handle(res, next, () => {
    const body = req.body || {};
    return epistemic.recordTransmission(req.params.bookId, body, body.actor || 'author');
  }, 201);
});

router.get('/:bookId/epistemic/transmissions', (req, res, next) => {
  handle(res, next, () => ({
    items: epistemic.listTransmissions(req.params.bookId, req.query || {}),
  }));
});

router.get('/:bookId/epistemic/transmissions/:transmissionId/chain', (req, res, next) => {
  handle(res, next, () => epistemic.getTransmissionChain(req.params.bookId, req.params.transmissionId));
});

router.post('/:bookId/epistemic/transmissions/ablation', (req, res, next) => {
  handle(res, next, () => epistemic.compareTransmissionAblation(req.params.bookId, req.body || {}));
});

router.post('/:bookId/epistemic/beliefs/correct', (req, res, next) => {
  handle(res, next, () => {
    const body = req.body || {};
    return epistemic.correctBelief(req.params.bookId, body, body.actor || 'author');
  }, 201);
});

router.get('/:bookId/epistemic/beliefs/salience', (req, res, next) => {
  handle(res, next, () => epistemic.decayBeliefSalience(req.params.bookId, {
    ...(req.query || {}),
    persist: false,
  }));
});

router.post('/:bookId/epistemic/beliefs/decay', (req, res, next) => {
  handle(res, next, () => epistemic.decayBeliefSalience(req.params.bookId, req.body || {}));
});

module.exports = router;
