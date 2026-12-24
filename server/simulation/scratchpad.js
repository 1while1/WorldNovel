// Isolated in-memory scratchpad for headless multi-agent simulations.
// Captures sandboxed write tool calls and GM state deltas without mutating canonical tables,
// then promotes selected/all deltas into standard pending event_proposals for author review.
const proposals = require('../domain/proposals');
const relations = require('../domain/relations');
const worldRules = require('../domain/worldRules');
const { DomainError } = require('../domain/errors');
const db = require('../db');

function makeAdjudicatedFieldKey(changeKind, subjectRef, fieldKey) {
  return `${String(changeKind || '').trim()}:${String(subjectRef ?? '').trim()}:${String(fieldKey || '').trim()}`;
}

function createScratchpad({
  simId,
  bookId,
  branchId = null,
  chapterId = null,
  sceneId = null,
  storyTimeOrder = null,
  storyTimeLabel = '',
  initialState = null,
} = {}) {
  const effectiveSceneId = sceneId ?? initialState?.sceneId ?? null;
  const effectiveStoryTimeOrder = storyTimeOrder ?? initialState?.storyTimeOrder ?? null;
  const effectiveStoryTimeLabel = String(storyTimeLabel || initialState?.storyTimeLabel || '').trim();
  const mutations = Array.isArray(initialState?.mutations)
    ? initialState.mutations.map(m => ({ ...m }))
    : [];
  const proposalDeltas = Array.isArray(initialState?.proposals)
    ? initialState.proposals.map(p => ({ ...p }))
    : [];
  const notes = Array.isArray(initialState?.notes)
    ? initialState.notes.map(n => ({ ...n }))
    : [];
  const adjudicatedLocks = Array.isArray(initialState?.adjudicatedLocks)
    ? initialState.adjudicatedLocks.map(l => ({ ...l }))
    : [];
  const rejectedDeltaIds = new Set(
    Array.isArray(initialState?.rejectedDeltaIds)
      ? initialState.rejectedDeltaIds.map(String)
      : []
  );
  const rejectionReasons = initialState?.rejectionReasons && typeof initialState.rejectionReasons === 'object'
    ? { ...initialState.rejectionReasons }
    : {};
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

  function toMentalStateUpdateChange(item, meta = {}) {
    if (!item || typeof item !== 'object') return null;
    const numericBranchId = meta.branchId != null && /^\d+$/.test(String(meta.branchId))
      ? Number(meta.branchId)
      : (branchId != null && /^\d+$/.test(String(branchId)) ? Number(branchId) : null);
    const turnVal = meta.turn ?? item.source_turn ?? null;
    const stoVal = meta.storyTimeOrder ?? effectiveStoryTimeOrder ?? item.story_time_order ?? null;
    const provenance = {
      ...(simId ? { source_session_id: String(simId) } : {}),
      ...(turnVal != null ? { source_turn: Number(turnVal) } : {}),
      ...(numericBranchId != null ? { source_branch_id: numericBranchId } : {}),
      ...(stoVal != null ? { story_time_order: Number(stoVal) } : {}),
    };
    if (item.change_kind === 'mental_state_update') {
      const inner = item.new_value && typeof item.new_value === 'object' ? item.new_value : {};
      return {
        ...item,
        new_value: {
          ...provenance,
          ...inner,
        },
      };
    }
    const targetType = item.target_type
      || (item.commitment_id !== undefined || item.due_condition !== undefined ? 'commitment'
        : (item.decision !== undefined && item.plan_id !== undefined ? 'plan_revision' : 'mental_state'));
    const charId = item.character_id ?? item.characterId ?? item.subject_ref;
    const fieldKey = item.field_key
      || (targetType === 'commitment'
        ? `commitment:${item.commitment_id || item.item_id || 'c'}`
        : (targetType === 'plan_revision'
          ? `plan_revision:${item.plan_id || item.item_id || 'p'}`
          : `${item.kind || 'goal'}:${item.item_id || item.id || 'g'}`));
    return {
      change_kind: 'mental_state_update',
      subject_ref: String(charId || ''),
      field_key: fieldKey,
      new_value: {
        ...provenance,
        ...item,
        target_type: targetType,
        ...(charId != null ? { character_id: Number(charId) } : {}),
      },
    };
  }

  function registerAdjudicatedTurn(turn, deltas = [], verdicts = [], meta = {}) {
    const targetTurn = turn !== undefined && turn !== null ? Number(turn) : null;
    const lockedKeys = [];
    for (const d of (Array.isArray(deltas) ? deltas : [])) {
      if (!d || typeof d !== 'object') continue;
      const key = makeAdjudicatedFieldKey(d.change_kind, d.subject_ref, d.field_key);
      if (!key || key === '::') continue;
      const lockEntry = {
        turn: targetTurn,
        actionId: d.action_id || null,
        key,
        change_kind: d.change_kind,
        subject_ref: String(d.subject_ref ?? ''),
        field_key: String(d.field_key ?? ''),
        old_value: d.old_value ?? null,
        new_value: d.new_value ?? null,
      };
      adjudicatedLocks.push(lockEntry);
      lockedKeys.push(key);
    }
    if (Array.isArray(deltas) && deltas.length > 0 && meta.stageProposal !== false) {
      const storyOrder = meta.storyTimeOrder ?? meta.story_time_order ?? effectiveStoryTimeOrder ?? null;
      const storyLabel = String(meta.storyTimeLabel ?? meta.story_time_label ?? effectiveStoryTimeLabel ?? '').trim();
      addProposalDelta({
        turn: targetTurn,
        actionId: meta.actionId || (deltas.length === 1 ? (deltas[0].action_id || null) : null),
        tool: 'adjudicate_turn_actions',
        adjudicated: true,
        title: meta.title || `第 ${targetTurn ?? 0} 回合确定性裁决状态变更`,
        summary: meta.summary || (Array.isArray(verdicts) && verdicts.length
          ? verdicts.map(v => `${v.action_id}:${v.status}`).join('；')
          : '前置确定性规则裁决通过的状态差量'),
        chapter_id: meta.chapterId ?? chapterId ?? null,
        story_time_order: storyOrder,
        story_time_label: storyLabel,
        changes: deltas.map(d => ({
          change_kind: d.change_kind,
          subject_ref: String(d.subject_ref ?? ''),
          field_key: String(d.field_key ?? ''),
          old_value: d.old_value ?? null,
          new_value: d.new_value ?? null,
        })),
      });
    }
    return lockedKeys;
  }

  function findAdjudicatedLock(turn, changeKind, subjectRef, fieldKey) {
    const key = makeAdjudicatedFieldKey(changeKind, subjectRef, fieldKey);
    const targetTurn = turn !== undefined && turn !== null ? Number(turn) : null;
    return adjudicatedLocks.find(lock => (
      lock.key === key && (targetTurn === null || lock.turn === null || Number(lock.turn) === targetTurn)
    )) || null;
  }

  function validateRecordAgainstGuards(entry) {
    if (entry.tool !== 'propose_story_event') return;
    if (entry.adjudicated || entry.skipWorldRules) return;
    const rawChanges = Array.isArray(entry.args.changes) ? entry.args.changes : [];
    if (!rawChanges.length) return;

    // 1) Block unauthorized/duplicate mutations to fields already adjudicated in this turn
    for (const ch of rawChanges) {
      if (!ch || typeof ch !== 'object') continue;
      if (ch.change_kind !== 'world_entity_state' && ch.change_kind !== 'character_state') continue;
      const lock = findAdjudicatedLock(entry.turn, ch.change_kind, ch.subject_ref, ch.field_key);
      if (lock) {
        throw new DomainError(
          'ADJUDICATED_FIELD_LOCKED',
          `字段「${ch.field_key}」(${ch.change_kind}:${ch.subject_ref}) 已在本回合完成前置确定性裁决，禁止主持人工具越权或重复扣减`,
          409,
          {
            turn: entry.turn,
            change_kind: ch.change_kind,
            subject_ref: String(ch.subject_ref ?? ''),
            field_key: String(ch.field_key ?? ''),
            adjudicated_action_id: lock.actionId,
            adjudicated_new_value: lock.new_value,
          }
        );
      }
    }

    // 2) Enforce resource_non_negative on resource state fields (zero partial write on violation)
    const stateChanges = rawChanges.filter(
      ch => ch && (ch.change_kind === 'world_entity_state' || ch.change_kind === 'character_state')
    );
    if (!stateChanges.length || !entry.bookId) return;
    const bookExists = db.get('SELECT id FROM books WHERE id = ?', [entry.bookId]);
    if (!bookExists) return;

    for (const ch of stateChanges) {
      if (!ch.field_key || ch.new_value === null || ch.new_value === undefined) continue;
      if (ch.change_kind === 'world_entity_state') {
        require('../domain/worldEntities').normalizeEntityStateChange(entry.bookId, ch, {
          checkOld: false,
          branchId: entry.branchId != null && /^\d+$/.test(String(entry.branchId)) ? Number(entry.branchId) : null,
        });
        continue;
      }
      const def = db.get(
        'SELECT field_key, label, value_type FROM state_field_definitions WHERE book_id = ? AND field_key = ?',
        [entry.bookId, String(ch.field_key)]
      );
      if (def && def.value_type === 'resource') {
        const num = typeof ch.new_value === 'number'
          ? ch.new_value
          : (typeof ch.new_value === 'string' && ch.new_value.trim() !== '' ? Number(ch.new_value.trim()) : NaN);
        if (!Number.isFinite(num) || num < 0) {
          throw new DomainError(
            'WORLD_RULE_VIOLATION',
            `资源字段「${def.label || def.field_key}」的值不能为负数（${ch.new_value}）`,
            400,
            {
              rule_key: 'resource_non_negative',
              field_key: def.field_key,
              subject_ref: String(ch.subject_ref ?? ''),
              value: ch.new_value,
            }
          );
        }
      }
    }

    // 3) Enforce worldRules.validateEventRules on state changes (zero partial write on violation)
    const numericBranchId = entry.branchId != null && /^\d+$/.test(String(entry.branchId))
      ? Number(entry.branchId)
      : null;
    worldRules.validateEventRules(
      entry.bookId,
      {
        title: entry.args.title || entry.title || '模拟暂存事件',
        summary: entry.args.summary || '',
        chapter_id: entry.args.chapter_id ?? entry.chapterId ?? null,
        scene_id: entry.args.scene_id ?? entry.sceneId ?? null,
        story_time_order: entry.args.story_time_order ?? entry.storyTimeOrder ?? null,
        story_time_label: entry.args.story_time_label ?? entry.storyTimeLabel ?? '',
        branch_id: numericBranchId,
      },
      stateChanges,
      { branchId: numericBranchId }
    );
  }

  function normalizeParticipants(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
      if (item === undefined || item === null || item === '') continue;
      if (typeof item === 'object') {
        out.push({ ...item });
      } else {
        out.push(item);
      }
    }
    return out;
  }

  function addProposalDelta(delta = {}) {
    const occurredDayRaw = delta.occurred_day ?? delta.occurredDay ?? null;
    const occurredDay = occurredDayRaw !== null && occurredDayRaw !== undefined && occurredDayRaw !== '' && Number.isFinite(Number(occurredDayRaw))
      ? Number(occurredDayRaw)
      : null;
    const occurredMinuteRaw = delta.occurred_minute ?? delta.occurredMinute ?? null;
    const occurredMinute = occurredMinuteRaw !== null && occurredMinuteRaw !== undefined && occurredMinuteRaw !== '' && Number.isFinite(Number(occurredMinuteRaw))
      ? Number(occurredMinuteRaw)
      : null;
    const participants = normalizeParticipants(delta.participants);
    const origin = delta.origin ? String(delta.origin).trim() : null;
    const entry = {
      id: nextId('prop'),
      mutationId: delta.mutationId || null,
      actionId: delta.actionId ?? delta.action_id ?? null,
      adjudicated: Boolean(delta.adjudicated),
      turn: delta.turn ?? null,
      tool: delta.tool || 'propose_story_event',
      title: String(delta.title || '').trim(),
      summary: String(delta.summary || '').trim(),
      chapter_id: delta.chapter_id ?? chapterId ?? null,
      scene_id: delta.scene_id ?? delta.sceneId ?? effectiveSceneId ?? null,
      story_time_order: delta.story_time_order ?? (occurredDay !== null ? occurredDay : effectiveStoryTimeOrder) ?? null,
      story_time_label: String(
        delta.story_time_label
        ?? delta.storyTimeLabel
        ?? (occurredDay !== null ? `第${occurredDay}日` : effectiveStoryTimeLabel)
        ?? ''
      ).trim(),
      occurred_day: occurredDay,
      occurred_minute: occurredMinute,
      participants,
      origin,
      importance: delta.importance || 'normal',
      source_quote: String(delta.source_quote || '').trim(),
      changes: Array.isArray(delta.changes) ? delta.changes : [],
      belief_updates: Array.isArray(delta.belief_updates) ? delta.belief_updates : [],
      mental_state_updates: Array.isArray(delta.mental_state_updates) ? delta.mental_state_updates : [],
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
      actionId: record.actionId ?? record.action_id ?? null,
      adjudicated: Boolean(record.adjudicated),
      skipWorldRules: Boolean(record.skipWorldRules),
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
      storyTimeLabel: String(record.storyTimeLabel ?? record.story_time_label ?? effectiveStoryTimeLabel ?? '').trim(),
      occurredDay: record.occurredDay ?? record.occurred_day ?? record.args?.occurred_day ?? record.args?.occurredDay ?? null,
      occurredMinute: record.occurredMinute ?? record.occurred_minute ?? record.args?.occurred_minute ?? record.args?.occurredMinute ?? null,
      participants: normalizeParticipants(record.participants ?? record.args?.participants),
      origin: record.origin ?? record.args?.origin ?? null,
      actor: record.actor || 'agent',
      source: record.source || 'simulation',
      sessionId: record.sessionId || (simId ? `sim:${simId}` : 'sim:anonymous'),
      role: record.role || null,
      turn: record.turn ?? null,
      model: record.model || '',
      createdAt: new Date().toISOString(),
    };
    validateRecordAgainstGuards(entry);
    mutations.push(entry);

    if (entry.tool === 'propose_story_event') {
      const rawChanges = Array.isArray(entry.args.changes) ? entry.args.changes : [];
      const rawMental = Array.isArray(entry.args.mental_state_updates) ? entry.args.mental_state_updates : [];
      const enrichedChanges = rawChanges.map(ch => (
        ch && ch.change_kind === 'mental_state_update'
          ? toMentalStateUpdateChange(ch, { turn: entry.turn, branchId: entry.branchId, storyTimeOrder: entry.storyTimeOrder })
          : ch
      ));
      const extraMentalChanges = rawMental
        .map(m => toMentalStateUpdateChange(m, { turn: entry.turn, branchId: entry.branchId, storyTimeOrder: entry.storyTimeOrder }))
        .filter(Boolean);
      addProposalDelta({
        mutationId: entry.id,
        actionId: entry.actionId,
        adjudicated: entry.adjudicated,
        turn: entry.turn,
        tool: entry.tool,
        title: entry.args.title,
        summary: entry.args.summary,
        chapter_id: entry.args.chapter_id,
        scene_id: entry.args.scene_id ?? entry.sceneId,
        story_time_order: entry.args.story_time_order ?? entry.storyTimeOrder,
        story_time_label: entry.args.story_time_label ?? entry.storyTimeLabel,
        occurred_day: entry.args.occurred_day ?? entry.args.occurredDay ?? entry.occurredDay,
        occurred_minute: entry.args.occurred_minute ?? entry.args.occurredMinute ?? entry.occurredMinute,
        participants: normalizeParticipants(entry.args.participants ?? entry.participants),
        origin: entry.args.origin ?? entry.origin ?? 'simulation',
        importance: entry.args.importance,
        source_quote: entry.args.source_quote,
        changes: [...enrichedChanges, ...extraMentalChanges],
        belief_updates: entry.args.belief_updates,
        mental_state_updates: rawMental,
        witnesses: entry.args.witnesses,
        model: entry.model,
      });
    } else if (entry.tool === 'propose_relation_change' && entry.args.relation) {
      addProposalDelta({
        mutationId: entry.id,
        actionId: entry.actionId,
        turn: entry.turn,
        tool: entry.tool,
        title: entry.args.title,
        summary: entry.args.summary,
        story_time_order: entry.args.story_time_order ?? entry.storyTimeOrder,
        story_time_label: entry.args.story_time_label ?? entry.storyTimeLabel,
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
        actionId: entry.actionId,
        turn: entry.turn,
        tool: entry.tool,
        title: entry.args.title || '模拟回合认知更新提案',
        summary: entry.args.summary || '',
        chapter_id: entry.args.chapter_id,
        story_time_order: entry.args.story_time_order ?? entry.storyTimeOrder,
        story_time_label: entry.args.story_time_label ?? entry.storyTimeLabel,
        importance: entry.args.importance,
        source_quote: entry.args.source_quote,
        changes: stagedChanges,
        belief_updates: rawUpdates,
        witnesses: entry.args.witnesses,
        model: entry.model,
      });
    } else if (entry.tool === 'propose_mental_state_update' || entry.tool === 'mental_state_update') {
      const rawUpdates = Array.isArray(entry.args.mental_state_updates)
        ? entry.args.mental_state_updates
        : (Array.isArray(entry.args.updates)
          ? entry.args.updates
          : (entry.args.character_id != null || entry.args.subject_ref != null ? [entry.args] : []));
      const stagedChanges = Array.isArray(entry.args.changes) && entry.args.changes.length
        ? entry.args.changes.map(c => toMentalStateUpdateChange(c, { turn: entry.turn, branchId: entry.branchId, storyTimeOrder: entry.storyTimeOrder })).filter(Boolean)
        : rawUpdates.map(u => toMentalStateUpdateChange(u, { turn: entry.turn, branchId: entry.branchId, storyTimeOrder: entry.storyTimeOrder })).filter(Boolean);
      if (stagedChanges.length > 0) {
        addProposalDelta({
          mutationId: entry.id,
          actionId: entry.actionId,
          turn: entry.turn,
          tool: 'propose_mental_state_update',
          title: entry.args.title || `模拟第 ${entry.turn ?? 0} 回合心智与计划更新提案`,
          summary: entry.args.summary || '',
          chapter_id: entry.args.chapter_id,
          story_time_order: entry.args.story_time_order ?? entry.storyTimeOrder,
          story_time_label: entry.args.story_time_label ?? entry.storyTimeLabel,
          importance: entry.args.importance,
          source_quote: entry.args.source_quote,
          changes: stagedChanges,
          mental_state_updates: rawUpdates,
          model: entry.model,
        });
      }
    }

    return entry;
  }

  function addNote({ turn = null, actionId = null, role = 'game_master', text = '' } = {}) {
    const note = {
      id: nextId('note'),
      turn,
      actionId: actionId ?? null,
      role,
      text: String(text || ''),
      createdAt: new Date().toISOString(),
    };
    notes.push(note);
    return note;
  }

  function rejectDelta(deltaId, reason = '') {
    const id = String(deltaId || '').trim();
    if (!id) {
      throw new DomainError('VALIDATION_ERROR', 'deltaId 不能为空', 400, { field: 'deltaId' });
    }
    const target = proposalDeltas.find(p => String(p.id) === id);
    if (target && target.promotedProposalId) {
      throw new DomainError(
        'DELTA_ALREADY_PROMOTED',
        `增量 ${id} 已晋升为提案 #${target.promotedProposalId}，请在提案箱中拒绝`,
        409,
        { deltaId: id, promotedProposalId: target.promotedProposalId }
      );
    }
    rejectedDeltaIds.add(id);
    if (reason && String(reason).trim()) {
      rejectionReasons[id] = String(reason).trim();
    }
    return {
      deltaId: id,
      rejected: true,
      reason: rejectionReasons[id] || '',
      rejectedDeltaIds: [...rejectedDeltaIds],
    };
  }

  function isDeltaRejected(deltaId) {
    return rejectedDeltaIds.has(String(deltaId || ''));
  }

  function collectRejectedDeltaIds() {
    const merged = new Set([...rejectedDeltaIds].map(String));
    if (simId) {
      try {
        const row = db.get('SELECT scratchpad_json FROM simulation_sessions WHERE id = ?', [String(simId)]);
        if (row && row.scratchpad_json) {
          const parsed = JSON.parse(row.scratchpad_json);
          if (Array.isArray(parsed?.rejectedDeltaIds)) {
            for (const id of parsed.rejectedDeltaIds) {
              merged.add(String(id));
              rejectedDeltaIds.add(String(id));
            }
          }
          if (parsed?.rejectionReasons && typeof parsed.rejectionReasons === 'object') {
            for (const [k, v] of Object.entries(parsed.rejectionReasons)) {
              if (!rejectionReasons[k] && v) rejectionReasons[k] = String(v);
            }
          }
        }
      } catch (_) {
        // Best-effort sync with DB
      }
    }
    return merged;
  }

  function promoteToEventProposals(options = {}) {
    const targetBookId = Number(options.bookId || bookId);
    const filterIds = Array.isArray(options.proposalIds) && options.proposalIds.length
      ? new Set(options.proposalIds.map(String))
      : null;
    const sessionId = options.sessionId || (simId ? `sim:${simId}` : 'sim:anonymous');
    const rejectedSet = collectRejectedDeltaIds();
    const promoted = [];
    const skipped = [];
    const errors = [];

    for (const delta of proposalDeltas) {
      if (filterIds && !filterIds.has(delta.id)) continue;
      if (rejectedSet.has(String(delta.id))) {
        skipped.push({
          scratchpadId: delta.id,
          skipped: true,
          reason: 'rejected',
          rejectionReason: rejectionReasons[String(delta.id)] || '',
        });
        continue;
      }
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
        } else if (Array.isArray(delta.mental_state_updates) && delta.mental_state_updates.length > 0 && changes.length === 0) {
          changes = delta.mental_state_updates
            .map(u => toMentalStateUpdateChange(u, { turn: delta.turn, branchId, storyTimeOrder: delta.story_time_order ?? effectiveStoryTimeOrder }))
            .filter(Boolean);
        }
        changes = changes.map(ch => (
          ch && ch.change_kind === 'mental_state_update'
            ? toMentalStateUpdateChange(ch, { turn: delta.turn, branchId, storyTimeOrder: delta.story_time_order ?? effectiveStoryTimeOrder })
            : ch
        ));
        const numericBranchId = branchId != null && /^\d+$/.test(String(branchId)) ? Number(branchId) : null;
        const occurredDay = delta.occurred_day !== undefined && delta.occurred_day !== null && Number.isFinite(Number(delta.occurred_day))
          ? Number(delta.occurred_day)
          : null;
        const occurredMinute = delta.occurred_minute !== undefined && delta.occurred_minute !== null && Number.isFinite(Number(delta.occurred_minute))
          ? Number(delta.occurred_minute)
          : null;
        const deltaStoryTime = delta.story_time_order !== undefined && delta.story_time_order !== null
          ? Number(delta.story_time_order)
          : (occurredDay !== null
            ? occurredDay
            : (effectiveStoryTimeOrder !== null && effectiveStoryTimeOrder !== undefined ? Number(effectiveStoryTimeOrder) : null));
        const deltaStoryTimeLabel = String(
          delta.story_time_label
          || (occurredDay !== null
            ? (occurredMinute !== null ? `第${occurredDay}日 ${String(Math.floor(occurredMinute / 60)).padStart(2, '0')}:${String(occurredMinute % 60).padStart(2, '0')}` : `第${occurredDay}日`)
            : effectiveStoryTimeLabel)
          || ''
        ).trim();
        const participants = normalizeParticipants(delta.participants);
        const origin = delta.origin ? String(delta.origin).trim() : 'simulation';
        const baseQuote = delta.source_quote || `simulation:${simId || 'headless'}:turn:${delta.turn ?? 0}`;
        const metaParts = [];
        if (occurredDay !== null) metaParts.push(`day=${occurredDay}`);
        if (occurredMinute !== null) metaParts.push(`minute=${occurredMinute}`);
        if (origin) metaParts.push(`origin=${origin}`);
        if (participants.length) {
          metaParts.push(`participants=${participants.map(p => (typeof p === 'object' ? (p.name || p.id || JSON.stringify(p)) : String(p))).join(',')}`);
        }
        const enrichedQuote = metaParts.length && !baseQuote.includes('origin=')
          ? `${baseQuote} [${metaParts.join('; ')}]`
          : baseQuote;
        const explicitWitnesses = Array.isArray(delta.witnesses) ? delta.witnesses : [];
        const derivedWitnesses = explicitWitnesses.length > 0
          ? explicitWitnesses
          : participants
            .map(p => {
              const cid = typeof p === 'object' ? Number(p.character_id ?? p.characterId ?? p.id) : Number(p);
              return Number.isInteger(cid) && cid > 0 ? { character_id: cid, witness_role: 'direct' } : null;
            })
            .filter(Boolean);
        const created = proposals.createProposal(targetBookId, {
          title: delta.title,
          summary: delta.summary,
          chapter_id: delta.chapter_id,
          ...(delta.scene_id != null ? { scene_id: delta.scene_id } : {}),
          ...(deltaStoryTime !== null && Number.isFinite(deltaStoryTime) ? { story_time_order: deltaStoryTime } : {}),
          ...(deltaStoryTimeLabel ? { story_time_label: deltaStoryTimeLabel } : {}),
          importance: delta.importance || 'normal',
          source_type: 'advisor',
          source_quote: enrichedQuote,
          source_branch_id: numericBranchId,
          changes,
          witnesses: derivedWitnesses,
          created_by: 'agent',
          created_via: origin === 'offscreen' ? 'offscreen_simulation_promote' : 'simulation_promote',
          created_session_id: sessionId,
          created_model: options.model || delta.model || '',
        });
        delta.promotedProposalId = created.id;
        promoted.push({
          scratchpadId: delta.id,
          proposalId: created.id,
          occurred_day: occurredDay,
          occurred_minute: occurredMinute,
          participants,
          origin,
          proposal: {
            ...created,
            occurred_day: occurredDay,
            occurred_minute: occurredMinute,
            participants,
            origin,
          },
        });
      } catch (err) {
        errors.push({
          scratchpadId: delta.id,
          code: err && err.code ? err.code : 'PROMOTE_FAILED',
          message: err && err.message ? err.message : String(err),
        });
      }
    }

    if (promoted.length > 0 && simId) {
      try {
        const hasCol = db.all('PRAGMA table_info(simulation_sessions)').some(c => c.name === 'adoption_status');
        if (hasCol) {
          db.run(
            `UPDATE simulation_sessions
             SET adoption_status = CASE WHEN adoption_status = 'adopted' THEN 'adopted' ELSE 'proposed' END,
                 updated_at = ?
             WHERE id = ?`,
            [new Date().toISOString(), String(simId)]
          );
        }
      } catch (_) {
        // Best-effort metadata update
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

    let locksRemoved = 0;
    for (let i = adjudicatedLocks.length - 1; i >= 0; i -= 1) {
      if (isTargetTurn(adjudicatedLocks[i])) {
        adjudicatedLocks.splice(i, 1);
        locksRemoved += 1;
      }
    }

    return { mutationsRemoved, proposalsRemoved, notesRemoved, locksRemoved };
  }

  function rollbackAction(actionId) {
    const targetActionId = String(actionId || '').trim();
    if (!targetActionId) {
      return { mutationsRemoved: 0, proposalsRemoved: 0, notesRemoved: 0, locksRemoved: 0 };
    }
    const isTargetAction = (item) => item && String(item.actionId || '') === targetActionId;

    let mutationsRemoved = 0;
    for (let i = mutations.length - 1; i >= 0; i -= 1) {
      if (isTargetAction(mutations[i])) {
        mutations.splice(i, 1);
        mutationsRemoved += 1;
      }
    }

    let proposalsRemoved = 0;
    for (let i = proposalDeltas.length - 1; i >= 0; i -= 1) {
      if (isTargetAction(proposalDeltas[i]) && !proposalDeltas[i].promotedProposalId) {
        proposalDeltas.splice(i, 1);
        proposalsRemoved += 1;
      }
    }

    let notesRemoved = 0;
    for (let i = notes.length - 1; i >= 0; i -= 1) {
      if (isTargetAction(notes[i])) {
        notes.splice(i, 1);
        notesRemoved += 1;
      }
    }

    let locksRemoved = 0;
    for (let i = adjudicatedLocks.length - 1; i >= 0; i -= 1) {
      if (isTargetAction(adjudicatedLocks[i])) {
        adjudicatedLocks.splice(i, 1);
        locksRemoved += 1;
      }
    }

    return { mutationsRemoved, proposalsRemoved, notesRemoved, locksRemoved };
  }

  function stageAction(actionId, fn) {
    try {
      return fn();
    } catch (err) {
      rollbackAction(actionId);
      throw err;
    }
  }

  function snapshot() {
    return {
      simId: simId || null,
      bookId: Number(bookId) || null,
      branchId: branchId ?? null,
      chapterId: chapterId ?? null,
      sceneId: effectiveSceneId ?? null,
      storyTimeOrder: effectiveStoryTimeOrder ?? null,
      storyTimeLabel: effectiveStoryTimeLabel || '',
      mutations: mutations.map(m => ({ ...m })),
      proposals: proposalDeltas.map(p => ({ ...p })),
      notes: notes.map(n => ({ ...n })),
      adjudicatedLocks: adjudicatedLocks.map(l => ({ ...l })),
      rejectedDeltaIds: [...rejectedDeltaIds],
      rejectionReasons: { ...rejectionReasons },
    };
  }

  return {
    recordMutation,
    addProposalDelta,
    addNote,
    registerAdjudicatedTurn,
    rejectDelta,
    isDeltaRejected,
    rollbackTurn,
    rollbackAction,
    stageAction,
    promoteToEventProposals,
    snapshot,
  };
}

module.exports = { createScratchpad };
