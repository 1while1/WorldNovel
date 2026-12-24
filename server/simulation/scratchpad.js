// Isolated in-memory scratchpad for headless multi-agent simulations.
// Captures sandboxed write tool calls and GM state deltas without mutating canonical tables,
// then promotes selected/all deltas into standard pending event_proposals for author review.
const proposals = require('../domain/proposals');
const relations = require('../domain/relations');

function createScratchpad({ simId, bookId, branchId = null, chapterId = null, sceneId = null, storyTimeOrder = null, initialState = null } = {}) {
  const effectiveSceneId = sceneId ?? initialState?.sceneId ?? null;
  const effectiveStoryTimeOrder = storyTimeOrder ?? initialState?.storyTimeOrder ?? null;
  const mutations = Array.isArray(initialState?.mutations)
    ? initialState.mutations.map(m => ({ ...m }))
    : [];
  const proposalDeltas = Array.isArray(initialState?.proposals)
    ? initialState.proposals.map(p => ({ ...p }))
    : [];
  const notes = Array.isArray(initialState?.notes)
    ? initialState.notes.map(n => ({ ...n }))
    : [];
  let seq = 0;
  for (const list of [mutations, proposalDeltas, notes]) {
    for (const item of list) {
      const m = typeof item?.id === 'string' ? /_(\d+)$/.exec(item.id) : null;
      if (m) seq = Math.max(seq, Number(m[1]) || 0);
    }
  }

  function nextId(prefix) {
    seq += 1;
    return `${prefix}_${seq}`;
  }

  function toBeliefUpdateChange(item) {
    if (!item || typeof item !== 'object') return null;
    if (item.change_kind === 'belief_update') return item;
    return {
      change_kind: 'belief_update',
      subject_ref: item.character_id != null ? String(item.character_id) : String(item.subject_ref || ''),
      field_key: String(item.fact_key || item.field_key || ''),
      new_value: { ...item },
    };
  }

  function addProposalDelta(delta = {}) {
    const entry = {
      id: nextId('prop'),
      mutationId: delta.mutationId || null,
      turn: delta.turn ?? null,
      tool: delta.tool || 'propose_story_event',
      title: String(delta.title || '').trim(),
      summary: String(delta.summary || '').trim(),
      chapter_id: delta.chapter_id ?? chapterId ?? null,
      importance: delta.importance || 'normal',
      source_quote: String(delta.source_quote || '').trim(),
      changes: Array.isArray(delta.changes) ? delta.changes : [],
      belief_updates: Array.isArray(delta.belief_updates) ? delta.belief_updates : [],
      witnesses: Array.isArray(delta.witnesses) ? delta.witnesses : [],
      relation: delta.relation || null,
      model: delta.model || '',
      createdAt: new Date().toISOString(),
      promotedProposalId: null,
    };
    proposalDeltas.push(entry);
    return entry;
  }

  function recordMutation(record = {}) {
    const entry = {
      id: nextId('mut'),
      tool: record.tool || '',
      title: record.title || record.tool || '',
      capability: record.capability || '',
      mutation: record.mutation || 'write',
      args: record.args && typeof record.args === 'object' ? JSON.parse(JSON.stringify(record.args)) : {},
      bookId: Number(record.bookId || bookId) || null,
      branchId: record.branchId ?? branchId ?? null,
      chapterId: record.chapterId ?? chapterId ?? null,
      sceneId: record.sceneId ?? effectiveSceneId ?? null,
      storyTimeOrder: record.storyTimeOrder ?? effectiveStoryTimeOrder ?? null,
      actor: record.actor || 'agent',
      source: record.source || 'simulation',
      sessionId: record.sessionId || (simId ? `sim:${simId}` : 'sim:anonymous'),
      role: record.role || null,
      turn: record.turn ?? null,
      model: record.model || '',
      createdAt: new Date().toISOString(),
    };
    mutations.push(entry);

    if (entry.tool === 'propose_story_event') {
      addProposalDelta({
        mutationId: entry.id,
        turn: entry.turn,
        tool: entry.tool,
        title: entry.args.title,
        summary: entry.args.summary,
        chapter_id: entry.args.chapter_id,
        importance: entry.args.importance,
        source_quote: entry.args.source_quote,
        changes: entry.args.changes,
        belief_updates: entry.args.belief_updates,
        witnesses: entry.args.witnesses,
        model: entry.model,
      });
    } else if (entry.tool === 'propose_relation_change' && entry.args.relation) {
      addProposalDelta({
        mutationId: entry.id,
        turn: entry.turn,
        tool: entry.tool,
        title: entry.args.title,
        summary: entry.args.summary,
        relation: entry.args.relation,
        model: entry.model,
      });
    } else if (entry.tool === 'propose_belief_update') {
      const rawUpdates = Array.isArray(entry.args.belief_updates)
        ? entry.args.belief_updates
        : (entry.args.character_id != null ? [entry.args] : []);
      const stagedChanges = Array.isArray(entry.args.changes) && entry.args.changes.length
        ? entry.args.changes
        : rawUpdates.map(toBeliefUpdateChange).filter(Boolean);
      addProposalDelta({
        mutationId: entry.id,
        turn: entry.turn,
        tool: entry.tool,
        title: entry.args.title || '模拟回合认知更新提案',
        summary: entry.args.summary || '',
        chapter_id: entry.args.chapter_id,
        importance: entry.args.importance,
        source_quote: entry.args.source_quote,
        changes: stagedChanges,
        belief_updates: rawUpdates,
        witnesses: entry.args.witnesses,
        model: entry.model,
      });
    }

    return entry;
  }

  function addNote({ turn = null, role = 'game_master', text = '' } = {}) {
    const note = {
      id: nextId('note'),
      turn,
      role,
      text: String(text || ''),
      createdAt: new Date().toISOString(),
    };
    notes.push(note);
    return note;
  }

  function promoteToEventProposals(options = {}) {
    const targetBookId = Number(options.bookId || bookId);
    const filterIds = Array.isArray(options.proposalIds) && options.proposalIds.length
      ? new Set(options.proposalIds.map(String))
      : null;
    const sessionId = options.sessionId || (simId ? `sim:${simId}` : 'sim:anonymous');
    const promoted = [];
    const skipped = [];
    const errors = [];

    for (const delta of proposalDeltas) {
      if (filterIds && !filterIds.has(delta.id)) continue;
      if (delta.promotedProposalId) {
        try {
          const existing = proposals.getProposal(targetBookId, delta.promotedProposalId);
          skipped.push({ scratchpadId: delta.id, proposalId: existing.id, proposal: existing });
          continue;
        } catch (_) {
          delta.promotedProposalId = null;
        }
      }
      try {
        let changes = Array.isArray(delta.changes) ? [...delta.changes] : [];
        if (delta.tool === 'propose_relation_change' && delta.relation) {
          const publicId = delta.relation.public_id || relations.generatePublicId();
          changes = [relations.normalizeRelationChange(targetBookId, {
            change_kind: 'relation',
            subject_ref: publicId,
            field_key: 'snapshot',
            old_value: null,
            new_value: delta.relation,
          }, { checkOld: false })];
        } else if (Array.isArray(delta.belief_updates) && delta.belief_updates.length > 0 && changes.length === 0) {
          changes = delta.belief_updates.map(toBeliefUpdateChange).filter(Boolean);
        }
        const created = proposals.createProposal(targetBookId, {
          title: delta.title,
          summary: delta.summary,
          chapter_id: delta.chapter_id,
          importance: delta.importance || 'normal',
          source_type: 'advisor',
          source_quote: delta.source_quote || `simulation:${simId || 'headless'}:turn:${delta.turn ?? 0}`,
          source_branch_id: branchId || null,
          changes,
          witnesses: Array.isArray(delta.witnesses) ? delta.witnesses : [],
          created_by: 'agent',
          created_via: 'simulation_promote',
          created_session_id: sessionId,
          created_model: options.model || delta.model || '',
        });
        delta.promotedProposalId = created.id;
        promoted.push({ scratchpadId: delta.id, proposalId: created.id, proposal: created });
      } catch (err) {
        errors.push({
          scratchpadId: delta.id,
          code: err && err.code ? err.code : 'PROMOTE_FAILED',
          message: err && err.message ? err.message : String(err),
        });
      }
    }

    return { promoted, skipped, errors };
  }

  function rollbackTurn(turn) {
    const targetTurn = Number(turn);
    if (!Number.isFinite(targetTurn)) {
      return { mutationsRemoved: 0, proposalsRemoved: 0, notesRemoved: 0 };
    }
    const isTargetTurn = (item) => item && item.turn !== null && item.turn !== undefined && Number(item.turn) === targetTurn;

    let mutationsRemoved = 0;
    for (let i = mutations.length - 1; i >= 0; i -= 1) {
      if (isTargetTurn(mutations[i])) {
        mutations.splice(i, 1);
        mutationsRemoved += 1;
      }
    }

    let proposalsRemoved = 0;
    for (let i = proposalDeltas.length - 1; i >= 0; i -= 1) {
      if (isTargetTurn(proposalDeltas[i]) && !proposalDeltas[i].promotedProposalId) {
        proposalDeltas.splice(i, 1);
        proposalsRemoved += 1;
      }
    }

    let notesRemoved = 0;
    for (let i = notes.length - 1; i >= 0; i -= 1) {
      if (isTargetTurn(notes[i])) {
        notes.splice(i, 1);
        notesRemoved += 1;
      }
    }

    return { mutationsRemoved, proposalsRemoved, notesRemoved };
  }

  function snapshot() {
    return {
      simId: simId || null,
      bookId: Number(bookId) || null,
      branchId: branchId ?? null,
      chapterId: chapterId ?? null,
      sceneId: effectiveSceneId ?? null,
      storyTimeOrder: effectiveStoryTimeOrder ?? null,
      mutations: mutations.map(m => ({ ...m })),
      proposals: proposalDeltas.map(p => ({ ...p })),
      notes: notes.map(n => ({ ...n })),
    };
  }

  return {
    recordMutation,
    addProposalDelta,
    addNote,
    rollbackTurn,
    promoteToEventProposals,
    snapshot,
  };
}

module.exports = { createScratchpad };
