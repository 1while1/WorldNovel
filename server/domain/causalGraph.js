const db = require('../db');
const { DomainError } = require('./errors');
const graphIndex = require('../evidence/graphIndex');

const EDGE_TYPES = new Set(['caused_by', 'enables', 'prevents', 'resolves']);

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function positiveId(value, field, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是正整数`, 400, { field });
  }
  return id;
}

function ensureBook(bookId) {
  const id = positiveId(bookId, 'book_id');
  if (!db.get('SELECT id FROM books WHERE id = ?', [id])) {
    throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404);
  }
  return id;
}

function ensureEventInBook(bookId, eventId, field) {
  const eid = positiveId(eventId, field);
  const row = db.get('SELECT id, book_id, branch_id FROM story_events WHERE id = ? AND book_id = ?', [eid, bookId]);
  if (!row) {
    throw new DomainError('EVENT_NOT_FOUND', `${field} 对应的故事事件不存在或不属于当前书籍`, 404, { field });
  }
  return row;
}

function loadScopedCausalEdges(bookId, branchId = null) {
  if (branchId === null || branchId === undefined) {
    return db.all(
      `SELECT id, source_event_id, target_event_id, edge_type, branch_id, note
       FROM event_causal_edges
       WHERE book_id = ? AND branch_id IS NULL
       ORDER BY id`,
      [bookId]
    );
  }
  return db.all(
    `SELECT id, source_event_id, target_event_id, edge_type, branch_id, note
     FROM event_causal_edges
     WHERE book_id = ?
       AND (branch_id IS NULL OR branch_id = ?)
       AND source_event_id NOT IN (
         SELECT canonical_event_id FROM branch_event_tombstones WHERE book_id = ? AND branch_id = ?
       )
       AND target_event_id NOT IN (
         SELECT canonical_event_id FROM branch_event_tombstones WHERE book_id = ? AND branch_id = ?
       )
     ORDER BY id`,
    [bookId, branchId, bookId, branchId, bookId, branchId]
  );
}

function resolveBranchScope(rootEvent, options = {}) {
  if (options && options.branchId !== undefined) {
    return positiveId(options.branchId, 'branch_id', true);
  }
  if (options && options.branch_id !== undefined) {
    return positiveId(options.branch_id, 'branch_id', true);
  }
  return rootEvent && rootEvent.branch_id !== null && rootEvent.branch_id !== undefined
    ? Number(rootEvent.branch_id)
    : null;
}

function createsCycle(bookId, sourceEventId, targetEventId, branchId = null) {
  // Adding edge source -> target creates a cycle iff source is reachable from target.
  const allEdges = loadScopedCausalEdges(bookId, branchId);
  const adj = new Map();
  for (const edge of allEdges) {
    const s = Number(edge.source_event_id);
    const t = Number(edge.target_event_id);
    if (!adj.has(s)) adj.set(s, []);
    adj.get(s).push(t);
  }
  const visited = new Set([targetEventId]);
  const queue = [targetEventId];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === sourceEventId) return true;
    for (const next of (adj.get(cur) || [])) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

function createCausalEdgeInTransaction(bookId, input = {}) {
  const bid = ensureBook(bookId);
  const source = ensureEventInBook(bid, input.source_event_id, 'source_event_id');
  const target = ensureEventInBook(bid, input.target_event_id, 'target_event_id');
  if (source.id === target.id) {
    throw new DomainError('VALIDATION_ERROR', '因果边的源事件与目标事件不能相同', 400, { field: 'target_event_id' });
  }
  const edgeType = text(input.edge_type);
  if (!EDGE_TYPES.has(edgeType)) {
    throw new DomainError('VALIDATION_ERROR', 'edge_type 无效（仅支持 caused_by, enables, prevents, resolves）', 400, {
      field: 'edge_type',
    });
  }
  const branchId = positiveId(input.branch_id, 'branch_id', true);
  if (branchId !== null && !db.get('SELECT id FROM timeline_branches WHERE id = ? AND book_id = ?', [branchId, bid])) {
    throw new DomainError('BRANCH_NOT_FOUND', '所属分支不存在', 404, { field: 'branch_id' });
  }
  if (createsCycle(bid, source.id, target.id, branchId)) {
    throw new DomainError('CAUSAL_CYCLE_DETECTED', '添加该因果边会形成循环依赖', 409, {
      source_event_id: source.id,
      target_event_id: target.id,
    });
  }
  const createdAt = new Date().toISOString();
  try {
    const res = db.run(
      `INSERT INTO event_causal_edges
       (book_id, source_event_id, target_event_id, edge_type, branch_id, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [bid, source.id, target.id, edgeType, branchId, text(input.note), createdAt]
    );
    graphIndex.syncCausalEdge(bid, source.id, target.id, branchId);
    return db.get('SELECT * FROM event_causal_edges WHERE id = ?', [res.lastInsertRowid]);
  } catch (err) {
    if (/UNIQUE/.test(err.message)) {
      throw new DomainError('CAUSAL_EDGE_EXISTS', '相同的因果边已存在', 409);
    }
    throw err;
  }
}

function createCausalEdge(bookId, input = {}) {
  return db.transaction(() => createCausalEdgeInTransaction(bookId, input));
}

function listCausalEdges(bookId, filters = {}) {
  const bid = ensureBook(bookId);
  const clauses = ['e.book_id = ?'];
  const params = [bid];
  if (filters.event_id !== undefined && filters.event_id !== '') {
    const eid = positiveId(filters.event_id, 'event_id');
    clauses.push('(e.source_event_id = ? OR e.target_event_id = ?)');
    params.push(eid, eid);
  }
  if (filters.source_event_id !== undefined && filters.source_event_id !== '') {
    clauses.push('e.source_event_id = ?');
    params.push(positiveId(filters.source_event_id, 'source_event_id'));
  }
  if (filters.target_event_id !== undefined && filters.target_event_id !== '') {
    clauses.push('e.target_event_id = ?');
    params.push(positiveId(filters.target_event_id, 'target_event_id'));
  }
  if (filters.edge_type) {
    const et = text(filters.edge_type);
    if (!EDGE_TYPES.has(et)) {
      throw new DomainError('VALIDATION_ERROR', 'edge_type 无效', 400, { field: 'edge_type' });
    }
    clauses.push('e.edge_type = ?');
    params.push(et);
  }
  if (filters.branch_id !== undefined && filters.branch_id !== '') {
    const br = positiveId(filters.branch_id, 'branch_id');
    clauses.push('(e.branch_id IS NULL OR e.branch_id = ?)');
    params.push(br);
  } else if (filters.include_branches !== true && filters.include_branches !== 'true') {
    clauses.push('e.branch_id IS NULL');
  }
  return db.all(
    `SELECT e.*,
       src.title AS source_event_title,
       tgt.title AS target_event_title
     FROM event_causal_edges e
     JOIN story_events src ON src.id = e.source_event_id
     JOIN story_events tgt ON tgt.id = e.target_event_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY e.id`,
    params
  );
}

function deleteCausalEdge(bookId, edgeId) {
  const bid = ensureBook(bookId);
  const id = positiveId(edgeId, 'edge_id');
  const existing = db.get('SELECT id, source_event_id, target_event_id FROM event_causal_edges WHERE id = ? AND book_id = ?', [id, bid]);
  if (!existing) throw new DomainError('CAUSAL_EDGE_NOT_FOUND', '因果边不存在', 404);
  const deleteWork = () => {
    db.run('DELETE FROM event_causal_edges WHERE id = ? AND book_id = ?', [id, bid]);
    graphIndex.deleteCausalEdge(bid, existing.source_event_id, existing.target_event_id);
  };
  if (db.inTransaction()) deleteWork();
  else db.transaction(deleteWork);
  return { deleted: true, edge_id: id };
}

function getDownstreamImpact(bookId, eventId, options = {}) {
  const bid = ensureBook(bookId);
  const root = ensureEventInBook(bid, eventId, 'event_id');
  const rootId = root.id;
  const branchId = resolveBranchScope(root, options);
  const allEdges = loadScopedCausalEdges(bid, branchId);
  const adj = new Map();
  for (const edge of allEdges) {
    const s = Number(edge.source_event_id);
    if (!adj.has(s)) adj.set(s, []);
    adj.get(s).push(edge);
  }
  const visited = new Set([rootId]);
  const queue = [{ id: rootId, depth: 0 }];
  const downstreamIds = [];
  const depthById = new Map();
  const traversedEdges = [];

  while (queue.length > 0) {
    const { id: cur, depth } = queue.shift();
    for (const edge of (adj.get(cur) || [])) {
      traversedEdges.push(edge);
      const next = Number(edge.target_event_id);
      if (!visited.has(next)) {
        visited.add(next);
        downstreamIds.push(next);
        depthById.set(next, depth + 1);
        queue.push({ id: next, depth: depth + 1 });
      }
    }
  }
  let events = [];
  if (downstreamIds.length > 0) {
    const placeholders = downstreamIds.map(() => '?').join(',');
    events = db.all(
      `SELECT id, title, chapter_id, scene_id, story_time_order, story_time_label,
         branch_id, causal_review_needed, causal_review_reason
       FROM story_events
       WHERE book_id = ? AND id IN (${placeholders})
       ORDER BY id`,
      [bid, ...downstreamIds]
    ).map(ev => ({ ...ev, depth: depthById.get(Number(ev.id)) || 1 }));
  }
  return {
    root_event_id: rootId,
    branch_id: branchId,
    downstream_event_ids: downstreamIds,
    events,
    edges: traversedEdges,
  };
}

function flagDownstreamEvents(bookId, parentEventId, reason, options = {}) {
  const bid = ensureBook(bookId);
  const root = ensureEventInBook(bid, parentEventId, 'event_id');
  const branchId = resolveBranchScope(root, options);
  const impact = getDownstreamImpact(bid, parentEventId, { branchId });
  const targetIds = branchId !== null
    ? impact.events.filter(ev => Number(ev.branch_id) === branchId).map(ev => Number(ev.id))
    : impact.events.filter(ev => ev.branch_id === null || ev.branch_id === undefined).map(ev => Number(ev.id));
  if (!targetIds.length) return [];
  const placeholders = targetIds.map(() => '?').join(',');
  const note = text(reason) || `因果前置事件 #${parentEventId} 已被修改或撤销`;
  if (branchId !== null) {
    db.run(
      `UPDATE story_events
       SET causal_review_needed = 1,
           causal_review_reason = CASE
             WHEN causal_review_reason = '' THEN ?
             WHEN instr(causal_review_reason, ?) > 0 THEN causal_review_reason
             ELSE causal_review_reason || '; ' || ?
           END
       WHERE book_id = ?
         AND branch_id = ?
         AND id IN (${placeholders})
         AND NOT EXISTS (
           SELECT 1 FROM story_events s
           WHERE s.supersedes_event_id = story_events.id
             AND (s.branch_id IS NULL OR s.branch_id = ?)
         )`,
      [note, note, note, bid, branchId, ...targetIds, branchId]
    );
  } else {
    db.run(
      `UPDATE story_events
       SET causal_review_needed = 1,
           causal_review_reason = CASE
             WHEN causal_review_reason = '' THEN ?
             WHEN instr(causal_review_reason, ?) > 0 THEN causal_review_reason
             ELSE causal_review_reason || '; ' || ?
           END
       WHERE book_id = ?
         AND branch_id IS NULL
         AND id IN (${placeholders})
         AND NOT EXISTS (
           SELECT 1 FROM story_events s
           WHERE s.supersedes_event_id = story_events.id AND s.branch_id IS NULL
         )`,
      [note, note, note, bid, ...targetIds]
    );
  }
  return targetIds;
}

function clearCausalReviewFlag(bookId, eventId) {
  const bid = ensureBook(bookId);
  const ev = ensureEventInBook(bid, eventId, 'event_id');
  db.run(
    "UPDATE story_events SET causal_review_needed = 0, causal_review_reason = '' WHERE id = ? AND book_id = ?",
    [ev.id, bid]
  );
  return { event_id: ev.id, causal_review_needed: 0 };
}

module.exports = {
  EDGE_TYPES,
  createCausalEdge,
  createCausalEdgeInTransaction,
  listCausalEdges,
  deleteCausalEdge,
  getDownstreamImpact,
  flagDownstreamEvents,
  clearCausalReviewFlag,
};
