const defaultDb = require('../db');
const { DomainError } = require('./errors');
const temporalState = require('./temporalState');

const DEAD_VALUES = new Set(['死亡', '已死', '身亡', '阵亡', '逝世', '殒命', 'dead', 'deceased']);

function resolveDbAndArgs(first, rest) {
  if (first && typeof first === 'object' && typeof first.get === 'function' && typeof first.all === 'function') {
    return { db: first, args: rest };
  }
  return { db: defaultDb, args: [first, ...rest] };
}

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

function parseJson(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (_) {
    return fallback;
  }
}

function isDeadValue(val) {
  if (val === null || val === undefined) return false;
  const s = String(val).trim();
  return DEAD_VALUES.has(s) || DEAD_VALUES.has(s.toLowerCase());
}

function itemMatchesPossession(item, entry) {
  if (entry === null || entry === undefined) return false;
  if (typeof entry === 'number') return entry === Number(item.id);
  const s = String(entry).trim();
  return s === item.name || s === String(item.id) || s === `item:${item.id}` || s === `entity:${item.id}`;
}

function parseHolderCharId(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const m = /^character:(\d+)$/.exec(trimmed);
    if (m) return Number(m[1]);
  }
  if (typeof value === 'object' && value.id != null) {
    const id = Number(value.id);
    if (Number.isInteger(id) && id > 0) return id;
  }
  return null;
}

function diagnostic(code, severity, entityType, entityId, field, message) {
  return {
    code,
    severity,
    entity_type: entityType,
    entity_id: entityId,
    field,
    message,
  };
}

/**
 * Pre-flight worldbuilding validator (#67 AC2).
 * Checks all 7 defect classes and returns { valid, errors, warnings }.
 */
function validateWorldbuildingSetup(first, ...rest) {
  const { db, args } = resolveDbAndArgs(first, rest);
  const [bookId, options = {}] = args;
  const bid = positiveId(bookId, 'book_id');
  if (!db.get('SELECT id FROM books WHERE id = ?', [bid])) {
    throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404);
  }

  const rawParticipants = options.participantIds ?? options.participant_ids ?? [];
  const participantIds = Array.isArray(rawParticipants)
    ? rawParticipants.map(id => Number(id)).filter(id => Number.isInteger(id) && id > 0)
    : [];
  const branchId = positiveId(options.branchId ?? options.branch_id, 'branch_id', true);
  const asOfChapter = positiveId(options.asOfChapter ?? options.as_of_chapter, 'as_of_chapter', true);
  const storyTimeOrder = options.storyTimeOrder ?? options.story_time_order ?? null;

  const errors = [];
  const warnings = [];
  const pushDiag = d => {
    if (d.severity === 'error') errors.push(d);
    else warnings.push(d);
  };

  // Load core book entities
  const allChars = db.all('SELECT id, name, archived_at FROM characters WHERE book_id = ?', [bid]);
  const charById = new Map(allChars.map(c => [Number(c.id), c]));
  const eventIds = new Set(db.all('SELECT id FROM story_events WHERE book_id = ?', [bid]).map(e => Number(e.id)));
  const relPublicIds = new Set(db.all('SELECT public_id FROM character_relations WHERE book_id = ?', [bid]).map(r => String(r.public_id)));

  // Optional temporal snapshot when branch/cutoff specified
  const useAsOf = branchId !== null || asOfChapter !== null || (storyTimeOrder !== null && storyTimeOrder !== '');
  const asOf = useAsOf
    ? temporalState.getAsOfState(bid, {
      ...(branchId !== null ? { branch_id: branchId } : {}),
      ...(asOfChapter !== null ? { as_of_chapter: asOfChapter } : {}),
      ...(storyTimeOrder !== null && storyTimeOrder !== '' ? { as_of_story_time: storyTimeOrder, mode: 'story_time' } : {}),
    })
    : null;

  // 1 & 2. Character beliefs: dangling subject_ref & 2nd-order self-reference
  const beliefRows = db.all(
    branchId !== null
      ? 'SELECT * FROM character_beliefs WHERE book_id = ? AND (branch_id IS NULL OR branch_id = ?)'
      : 'SELECT * FROM character_beliefs WHERE book_id = ? AND branch_id IS NULL',
    branchId !== null ? [bid, branchId] : [bid]
  );

  for (const b of beliefRows) {
    // Defect 2: 2nd-order self-reference
    if (Number(b.belief_order || 1) === 2 && b.about_character_id != null && Number(b.about_character_id) === Number(b.character_id)) {
      pushDiag(diagnostic(
        'BELIEF_SECOND_ORDER_SELF_REF',
        'error',
        'character_belief',
        Number(b.id),
        'about_character_id',
        `角色 #${b.character_id} 的二阶认知「${b.fact_key}」不能自指自身`
      ));
    }
    // Defect 1: Dangling subject_ref
    const ref = text(b.subject_ref);
    if (ref) {
      if (b.subject_kind === 'event') {
        const m = /^(?:event:)?(\d+)$/.exec(ref);
        const refId = m ? Number(m[1]) : null;
        if (!refId || !eventIds.has(refId)) {
          pushDiag(diagnostic(
            'BELIEF_DANGLING_SUBJECT_REF',
            'error',
            'character_belief',
            Number(b.id),
            'subject_ref',
            `认知「${b.fact_key}」引用了不存在的事件 subject_ref=${ref}`
          ));
        }
      } else if (b.subject_kind === 'relation') {
        const pubId = ref.startsWith('relation:') ? ref.slice('relation:'.length) : ref;
        if (!relPublicIds.has(pubId)) {
          pushDiag(diagnostic(
            'BELIEF_DANGLING_SUBJECT_REF',
            'error',
            'character_belief',
            Number(b.id),
            'subject_ref',
            `认知「${b.fact_key}」引用了不存在的关系 subject_ref=${ref}`
          ));
        }
      } else if (b.subject_kind === 'character_state') {
        const m = /^(?:character:)?(\d+)(?::.+)?$/.exec(ref);
        const refCharId = m ? Number(m[1]) : null;
        if (!refCharId || !charById.has(refCharId)) {
          pushDiag(diagnostic(
            'BELIEF_DANGLING_SUBJECT_REF',
            'error',
            'character_belief',
            Number(b.id),
            'subject_ref',
            `认知「${b.fact_key}」引用了不存在的角色状态 subject_ref=${ref}`
          ));
        }
      }
    }
  }

  // 3. Mutually exclusive active relations (ally/lover vs enemy on same pair)
  const activeRels = asOf
    ? (asOf.relations || []).filter(r => r.lifecycle === 'active')
    : db.all(
      `SELECT r.public_id, r.endpoint_a, r.endpoint_b, r.lifecycle, t.type_key
       FROM character_relations r
       JOIN relation_type_definitions t ON t.id = r.relation_type_id
       WHERE r.book_id = ? AND r.lifecycle = 'active'`,
      [bid]
    );
  const relsByPair = new Map();
  for (const r of activeRels) {
    const pairKey = `${Math.min(Number(r.endpoint_a), Number(r.endpoint_b))}:${Math.max(Number(r.endpoint_a), Number(r.endpoint_b))}`;
    if (!relsByPair.has(pairKey)) relsByPair.set(pairKey, []);
    relsByPair.get(pairKey).push(r);
  }
  for (const [pairKey, list] of relsByPair) {
    const positiveRel = list.find(r => r.type_key === 'ally' || r.type_key === 'lover');
    const enemyRel = list.find(r => r.type_key === 'enemy');
    if (positiveRel && enemyRel) {
      pushDiag(diagnostic(
        'MUTUALLY_EXCLUSIVE_ACTIVE_RELATIONS',
        'error',
        'character_relation',
        enemyRel.public_id,
        'relation_type_id',
        `角色对 (${pairKey}) 同时存在互斥的有效关系：${positiveRel.type_key} (${positiveRel.public_id}) 与 enemy (${enemyRel.public_id})`
      ));
    }
  }

  // 4. Direct witness contradiction (direct witness + unknown/false_belief on same event)
  const directWitnesses = db.all(
    branchId !== null
      ? `SELECT event_id, character_id FROM event_witnesses
         WHERE book_id = ? AND witness_role = 'direct' AND (branch_id IS NULL OR branch_id = ?)`
      : `SELECT event_id, character_id FROM event_witnesses
         WHERE book_id = ? AND witness_role = 'direct' AND branch_id IS NULL`,
    branchId !== null ? [bid, branchId] : [bid]
  );
  const directWitnessSet = new Set(directWitnesses.map(w => `${Number(w.character_id)}:${Number(w.event_id)}`));
  for (const b of beliefRows) {
    if (Number(b.belief_order || 1) !== 1) continue;
    if (b.status !== 'unknown' && b.status !== 'false_belief') continue;
    let targetEventId = null;
    if (b.subject_kind === 'event' && b.subject_ref) {
      const m = /^(?:event:)?(\d+)$/.exec(text(b.subject_ref));
      if (m) targetEventId = Number(m[1]);
    }
    if (targetEventId === null && b.source_event_id != null) {
      targetEventId = Number(b.source_event_id);
    }
    if (targetEventId !== null && directWitnessSet.has(`${Number(b.character_id)}:${targetEventId}`)) {
      pushDiag(diagnostic(
        'DIRECT_WITNESS_BELIEF_CONTRADICTION',
        'error',
        'character_belief',
        Number(b.id),
        'status',
        `角色 #${b.character_id} 是事件 #${targetEventId} 的直接目击者，但认知「${b.fact_key}」却标记为 ${b.status}`
      ));
    }
  }

  // 5. Cross-model unique item duplicate possession
  const uniqueItems = db.all(
    `SELECT id, name FROM world_entities
     WHERE book_id = ? AND entity_type = 'item' AND is_unique = 1 AND archived_at IS NULL`,
    [bid]
  );
  if (uniqueItems.length > 0) {
    const entityHolderMap = new Map();
    if (asOf) {
      for (const ent of (asOf.world_entities || [])) {
        if (ent.states && ent.states.holder) {
          const hid = parseHolderCharId(ent.states.holder.value);
          if (hid !== null) entityHolderMap.set(Number(ent.entity_id), hid);
        }
      }
    } else {
      const holderRows = db.all(
        `SELECT entity_id, value_json FROM entity_state_values
         WHERE book_id = ? AND field_key = 'holder'`,
        [bid]
      );
      for (const row of holderRows) {
        const hid = parseHolderCharId(parseJson(row.value_json, null));
        if (hid !== null) entityHolderMap.set(Number(row.entity_id), hid);
      }
    }

    const possessionRows = asOf
      ? (asOf.characters || [])
        .filter(c => c.states && c.states.possession)
        .map(c => ({ character_id: Number(c.character_id), value: c.states.possession.value }))
      : db.all(
        `SELECT character_id, value_json FROM character_state_values
         WHERE book_id = ? AND field_key = 'possession'`,
        [bid]
      ).map(r => ({ character_id: Number(r.character_id), value: parseJson(r.value_json, []) }));

    for (const item of uniqueItems) {
      const holders = new Set();
      const entityHolder = entityHolderMap.get(Number(item.id));
      if (entityHolder != null) holders.add(entityHolder);
      for (const row of possessionRows) {
        const list = Array.isArray(row.value) ? row.value : (row.value != null ? [row.value] : []);
        if (list.some(entry => itemMatchesPossession(item, entry))) {
          holders.add(row.character_id);
        }
      }
      if (holders.size > 1) {
        const holderList = [...holders].sort((a, b) => a - b);
        pushDiag(diagnostic(
          'UNIQUE_ITEM_DUPLICATE_POSSESSION',
          'error',
          'world_entity',
          Number(item.id),
          'possession',
          `唯一物品「${item.name}」(#${item.id}) 同时被多名角色持有：${holderList.map(id => `#${id}`).join('、')}`
        ));
      }
    }
  }

  // 6. Simulation participants archived or dead
  const lifeStatusByCharId = new Map();
  if (asOf) {
    for (const c of (asOf.characters || [])) {
      if (c.states && c.states.life_status) {
        lifeStatusByCharId.set(Number(c.character_id), c.states.life_status.value);
      }
    }
  } else {
    for (const row of db.all(
      "SELECT character_id, value_json FROM character_state_values WHERE book_id = ? AND field_key = 'life_status'",
      [bid]
    )) {
      lifeStatusByCharId.set(Number(row.character_id), parseJson(row.value_json, null));
    }
  }

  for (const pid of participantIds) {
    const ch = charById.get(pid);
    if (!ch) {
      pushDiag(diagnostic(
        'PARTICIPANT_NOT_FOUND',
        'error',
        'character',
        pid,
        'participantIds',
        `推演参与者 #${pid} 不存在或不属于当前书籍`
      ));
      continue;
    }
    if (ch.archived_at) {
      pushDiag(diagnostic(
        'PARTICIPANT_ARCHIVED',
        'error',
        'character',
        pid,
        'archived_at',
        `推演参与者「${ch.name}」(#${pid}) 已归档，不能参与推演`
      ));
    }
    const lifeStatus = lifeStatusByCharId.get(pid);
    if (isDeadValue(lifeStatus)) {
      pushDiag(diagnostic(
        'PARTICIPANT_DEAD',
        'error',
        'character',
        pid,
        'life_status',
        `推演参与者「${ch.name}」(#${pid}) 生存状态为「${lifeStatus}」，不能参与推演`
      ));
    }
  }

  // 7. Illegal initial conditions in character_worldbuilding_profiles
  const profiles = db.all(
    'SELECT * FROM character_worldbuilding_profiles WHERE book_id = ?',
    [bid]
  );
  for (const prof of profiles) {
    const cid = Number(prof.character_id);
    if (prof.loyalty_target_id != null) {
      const targetId = Number(prof.loyalty_target_id);
      if (targetId === cid) {
        pushDiag(diagnostic(
          'INVALID_LOYALTY_TARGET',
          'error',
          'character_worldbuilding_profile',
          cid,
          'loyalty_target_id',
          `角色 #${cid} 的忠诚对象 loyalty_target_id 不能指向自身`
        ));
      } else if (!charById.has(targetId)) {
        pushDiag(diagnostic(
          'INVALID_LOYALTY_TARGET',
          'error',
          'character_worldbuilding_profile',
          cid,
          'loyalty_target_id',
          `角色 #${cid} 的忠诚对象 loyalty_target_id=#${targetId} 不存在`
        ));
      }
    }
    const goals = parseJson(prof.goals_json, []);
    if (Array.isArray(goals)) {
      goals.forEach((g, idx) => {
        const title = typeof g === 'string' ? g.trim() : text(g && g.title);
        if (!title) {
          pushDiag(diagnostic(
            'INVALID_GOAL_EMPTY_TITLE',
            'error',
            'character_worldbuilding_profile',
            cid,
            `goals[${idx}].title`,
            `角色 #${cid} 的第 ${idx + 1} 条初始目标缺少标题`
          ));
        }
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

module.exports = {
  validateWorldbuildingSetup,
};
