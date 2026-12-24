const defaultDb = require('../db');
const { DomainError } = require('./errors');
const ledger = require('./storyLedger');
const relations = require('./relations');
const epistemic = require('./epistemic');
const graphIndex = require('../evidence/graphIndex');
const { seedBookSetup } = require('../migrations/046-character-setup-mental-state-proactive');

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

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (_) {
    return fallback;
  }
}

function ensureBookAndCharacter(db, bookId, characterId) {
  const bid = positiveId(bookId, 'book_id');
  const cid = positiveId(characterId, 'character_id');
  if (!db.get('SELECT id FROM books WHERE id = ?', [bid])) {
    throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404);
  }
  const character = db.get('SELECT * FROM characters WHERE id = ? AND book_id = ?', [cid, bid]);
  if (!character) {
    throw new DomainError('CHARACTER_NOT_FOUND', '人物不存在', 404);
  }
  return { bid, cid, character };
}

function normalizeStringList(raw, field) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是数组`, 400, { field });
  }
  return raw
    .map(item => (typeof item === 'string' ? item.trim() : item))
    .filter(item => item !== '' && item !== null && item !== undefined);
}

function normalizeGoals(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new DomainError('VALIDATION_ERROR', 'goals 必须是数组', 400, { field: 'goals' });
  }
  return raw.map((item, idx) => {
    if (typeof item === 'string') {
      const title = item.trim();
      if (!title) {
        throw new DomainError('VALIDATION_ERROR', '目标标题不能为空', 400, { field: `goals[${idx}].title` });
      }
      return {
        item_id: `goal_${idx + 1}`,
        title,
        description: '',
        priority: 50,
        status: 'active',
        progress: 0,
        target_ref: '',
        abandon_condition: '',
      };
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new DomainError('VALIDATION_ERROR', 'goals 项必须是对象或字符串', 400, { field: `goals[${idx}]` });
    }
    const title = text(item.title);
    if (!title) {
      throw new DomainError('VALIDATION_ERROR', '目标标题不能为空', 400, { field: `goals[${idx}].title` });
    }
    const priority = item.priority === undefined || item.priority === null || item.priority === ''
      ? 50
      : Math.round(Number(item.priority));
    if (!Number.isFinite(priority)) {
      throw new DomainError('VALIDATION_ERROR', '目标优先级必须是有效数字', 400, { field: `goals[${idx}].priority` });
    }
    const progress = item.progress === undefined || item.progress === null || item.progress === ''
      ? 0
      : Number(item.progress);
    if (!Number.isFinite(progress) || progress < 0) {
      throw new DomainError('VALIDATION_ERROR', '目标进度必须是非负数字', 400, { field: `goals[${idx}].progress` });
    }
    const itemId = text(item.item_id || item.id) || `goal_${idx + 1}`;
    return {
      item_id: itemId,
      title,
      description: text(item.description),
      priority,
      status: text(item.status) || 'active',
      progress,
      target_ref: text(item.target_ref),
      abandon_condition: text(item.abandon_condition),
    };
  });
}

function resolveRelationTypeId(db, bookId, item) {
  if (item.relation_type_id !== undefined && item.relation_type_id !== null && item.relation_type_id !== '') {
    return positiveId(item.relation_type_id, 'relation_type_id');
  }
  const typeKey = text(item.type_key || item.relation_type);
  if (!typeKey) {
    throw new DomainError('VALIDATION_ERROR', '关系必须提供 relation_type_id 或 type_key', 400, {
      field: 'relation_type_id',
    });
  }
  if (typeKey === 'loyalty') {
    seedBookSetup(db, bookId);
  }
  const row = db.get(
    'SELECT id FROM relation_type_definitions WHERE book_id = ? AND type_key = ?',
    [bookId, typeKey]
  );
  if (!row) {
    throw new DomainError('VALIDATION_ERROR', `未知关系类型：${typeKey}`, 400, { field: 'type_key' });
  }
  return Number(row.id);
}

function getCharacterWorldbuildingSetup(first, ...rest) {
  const { db, args } = resolveDbAndArgs(first, rest);
  const [bookId, characterId] = args;
  const { bid, cid, character } = ensureBookAndCharacter(db, bookId, characterId);

  const profileRow = db.get(
    'SELECT * FROM character_worldbuilding_profiles WHERE book_id = ? AND character_id = ?',
    [bid, cid]
  );

  const stateRows = db.all(
    `SELECT field_key, value_json FROM character_state_values
     WHERE book_id = ? AND character_id = ? AND field_key IN ('camp', 'goal', 'possession', 'life_status', 'location')`,
    [bid, cid]
  );
  const stateMap = new Map(stateRows.map(r => [r.field_key, parseJson(r.value_json, null)]));

  const profileGoals = profileRow ? parseJson(profileRow.goals_json, []) : [];
  const profileResources = profileRow ? parseJson(profileRow.resources_json, []) : [];
  const statePossession = stateMap.get('possession');
  const resources = profileResources.length > 0
    ? profileResources
    : (Array.isArray(statePossession) ? statePossession : []);

  const allBeliefs = epistemic.listBeliefs(bid, { character_id: cid, latest_only: true });
  const known = allBeliefs.filter(b => b.belief_order === 1 && b.status === 'known');
  const misbeliefs = allBeliefs.filter(b => b.belief_order === 1 && b.status === 'false_belief');
  const suspected = allBeliefs.filter(b => b.belief_order === 1 && b.status === 'suspected');
  const secondOrderBeliefs = allBeliefs.filter(b => b.belief_order === 2);

  // Author view: secrecy='all' does NOT hide secret relations
  const allRelations = relations.getRelations(bid, cid, { secrecy: 'all', lifecycle: 'all' });

  let loyaltyTargetId = profileRow && profileRow.loyalty_target_id != null
    ? Number(profileRow.loyalty_target_id)
    : null;
  if (loyaltyTargetId === null) {
    const activeLoyalty = allRelations.find(r =>
      r.lifecycle === 'active' && r.relation_type && r.relation_type.key === 'loyalty'
    );
    if (activeLoyalty) {
      const other = Number(activeLoyalty.endpoint_a.id) === cid
        ? Number(activeLoyalty.endpoint_b.id)
        : Number(activeLoyalty.endpoint_a.id);
      loyaltyTargetId = other;
    }
  }

  return {
    book_id: bid,
    character_id: cid,
    character_name: character.name,
    personality: character.personality || '',
    traits: profileRow ? parseJson(profileRow.traits_json, []) : [],
    values: profileRow ? parseJson(profileRow.values_json, []) : [],
    camp: stateMap.has('camp') ? stateMap.get('camp') : null,
    loyalty_target_id: loyaltyTargetId,
    goals: profileGoals,
    goal_summary: stateMap.has('goal') ? stateMap.get('goal') : null,
    resources,
    possession: Array.isArray(statePossession) ? statePossession : resources,
    capabilities: profileRow ? parseJson(profileRow.capabilities_json, []) : [],
    constraints: profileRow ? parseJson(profileRow.constraints_json, []) : [],
    beliefs: allBeliefs,
    known,
    misbeliefs,
    suspected,
    second_order_beliefs: secondOrderBeliefs,
    relations: allRelations,
    updated_at: profileRow ? profileRow.updated_at : (character.updated_at || null),
  };
}

function upsertCharacterWorldbuildingSetup(first, ...rest) {
  const { db, args } = resolveDbAndArgs(first, rest);
  const [bookId, characterId, payload = {}] = args;
  const { bid, cid, character } = ensureBookAndCharacter(db, bookId, characterId);

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new DomainError('VALIDATION_ERROR', '建世配置 payload 必须是对象', 400);
  }

  return db.transaction(() => {
    const ts = new Date().toISOString();
    const existingProfile = db.get(
      'SELECT * FROM character_worldbuilding_profiles WHERE book_id = ? AND character_id = ?',
      [bid, cid]
    );

    const nextTraits = payload.traits !== undefined
      ? normalizeStringList(payload.traits, 'traits')
      : (existingProfile ? parseJson(existingProfile.traits_json, []) : []);
    const nextValues = payload.values !== undefined
      ? normalizeStringList(payload.values, 'values')
      : (existingProfile ? parseJson(existingProfile.values_json, []) : []);
    const nextGoals = payload.goals !== undefined
      ? normalizeGoals(payload.goals)
      : (existingProfile ? parseJson(existingProfile.goals_json, []) : []);
    const nextResources = payload.resources !== undefined
      ? normalizeStringList(payload.resources, 'resources')
      : (payload.possession !== undefined
        ? normalizeStringList(payload.possession, 'possession')
        : (existingProfile ? parseJson(existingProfile.resources_json, []) : []));
    const nextCapabilities = payload.capabilities !== undefined
      ? normalizeStringList(payload.capabilities, 'capabilities')
      : (existingProfile ? parseJson(existingProfile.capabilities_json, []) : []);
    const nextConstraints = payload.constraints !== undefined
      ? normalizeStringList(payload.constraints, 'constraints')
      : (existingProfile ? parseJson(existingProfile.constraints_json, []) : []);

    let nextLoyaltyTargetId = existingProfile && existingProfile.loyalty_target_id != null
      ? Number(existingProfile.loyalty_target_id)
      : null;
    const loyaltyProvided = Object.hasOwn(payload, 'loyalty_target_id');
    if (loyaltyProvided) {
      if (payload.loyalty_target_id === null || payload.loyalty_target_id === '') {
        nextLoyaltyTargetId = null;
      } else {
        const targetId = positiveId(payload.loyalty_target_id, 'loyalty_target_id');
        if (targetId === cid) {
          throw new DomainError('VALIDATION_ERROR', 'loyalty_target_id 不能指向角色自身', 400, {
            field: 'loyalty_target_id',
          });
        }
        if (!db.get('SELECT id FROM characters WHERE id = ? AND book_id = ?', [targetId, bid])) {
          throw new DomainError('VALIDATION_ERROR', `loyalty_target_id 指向的角色不存在：${targetId}`, 400, {
            field: 'loyalty_target_id',
          });
        }
        nextLoyaltyTargetId = targetId;
      }
    }

    // 1. Update characters.personality if provided
    if (payload.personality !== undefined) {
      db.run(
        'UPDATE characters SET personality = ?, updated_at = ? WHERE id = ? AND book_id = ?',
        [text(payload.personality), ts, cid, bid]
      );
      graphIndex.syncCharacter(bid, cid);
    }

    // 2. Upsert character_worldbuilding_profiles
    db.run(
      `INSERT INTO character_worldbuilding_profiles
       (book_id, character_id, traits_json, values_json, loyalty_target_id,
        goals_json, resources_json, capabilities_json, constraints_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(book_id, character_id) DO UPDATE SET
         traits_json = excluded.traits_json,
         values_json = excluded.values_json,
         loyalty_target_id = excluded.loyalty_target_id,
         goals_json = excluded.goals_json,
         resources_json = excluded.resources_json,
         capabilities_json = excluded.capabilities_json,
         constraints_json = excluded.constraints_json,
         updated_at = excluded.updated_at`,
      [
        bid,
        cid,
        JSON.stringify(nextTraits),
        JSON.stringify(nextValues),
        nextLoyaltyTargetId,
        JSON.stringify(nextGoals),
        JSON.stringify(nextResources),
        JSON.stringify(nextCapabilities),
        JSON.stringify(nextConstraints),
        ts,
      ]
    );

    // 3. Collect canonical ledger changes for states, relations, beliefs, and mental states
    const changes = [];

    if (payload.camp !== undefined) {
      changes.push({
        change_kind: 'character_state',
        subject_ref: String(cid),
        field_key: 'camp',
        new_value: payload.camp === null || payload.camp === '' ? null : text(payload.camp),
      });
    }

    if (payload.goals !== undefined) {
      const activeTitles = nextGoals
        .filter(g => g.status === 'active')
        .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0))
        .map(g => g.title);
      changes.push({
        change_kind: 'character_state',
        subject_ref: String(cid),
        field_key: 'goal',
        new_value: activeTitles.length ? activeTitles.join('；') : null,
      });
      for (const g of nextGoals) {
        changes.push({
          change_kind: 'mental_state_update',
          subject_ref: String(cid),
          field_key: `goal:${g.item_id}`,
          new_value: {
            target_type: 'mental_state',
            op: 'upsert',
            character_id: cid,
            item_id: g.item_id,
            kind: 'goal',
            title: g.title,
            description: g.description,
            priority: g.priority,
            status: g.status,
            progress: g.progress,
            target_ref: g.target_ref,
            abandon_condition: g.abandon_condition,
          },
        });
      }
    }

    if (payload.resources !== undefined || payload.possession !== undefined) {
      changes.push({
        change_kind: 'character_state',
        subject_ref: String(cid),
        field_key: 'possession',
        new_value: nextResources,
      });
    }

    // 4. Sync loyalty relation when loyalty_target_id is provided
    if (loyaltyProvided) {
      seedBookSetup(db, bid);
      const loyaltyType = db.get(
        "SELECT id FROM relation_type_definitions WHERE book_id = ? AND type_key = 'loyalty'",
        [bid]
      );
      if (loyaltyType) {
        const existingLoyalties = db.all(
          `SELECT * FROM character_relations
           WHERE book_id = ? AND relation_type_id = ?
             AND ((endpoint_a = ? AND direction IN ('a_to_b', 'both'))
               OR (endpoint_b = ? AND direction IN ('b_to_a', 'both')))`,
          [bid, loyaltyType.id, cid, cid]
        );
        for (const rel of existingLoyalties) {
          const otherId = Number(rel.endpoint_a) === cid ? Number(rel.endpoint_b) : Number(rel.endpoint_a);
          if (otherId !== nextLoyaltyTargetId && rel.lifecycle === 'active') {
            changes.push({
              change_kind: 'relation',
              subject_ref: rel.public_id,
              field_key: 'lifecycle',
              new_value: 'ended',
            });
          }
        }
        if (nextLoyaltyTargetId !== null) {
          const endpointA = Math.min(cid, nextLoyaltyTargetId);
          const endpointB = Math.max(cid, nextLoyaltyTargetId);
          const direction = cid === endpointA ? 'a_to_b' : 'b_to_a';
          const existingRel = db.get(
            `SELECT public_id FROM character_relations
             WHERE book_id = ? AND endpoint_a = ? AND endpoint_b = ? AND relation_type_id = ?`,
            [bid, endpointA, endpointB, loyaltyType.id]
          );
          changes.push({
            change_kind: 'relation',
            subject_ref: existingRel ? existingRel.public_id : relations.generatePublicId(),
            field_key: 'snapshot',
            new_value: {
              endpoint_a: endpointA,
              endpoint_b: endpointB,
              relation_type_id: loyaltyType.id,
              direction,
              strength: 4,
              polarity: 'positive',
              lifecycle: 'active',
              secrecy: 'public',
              note: '建世设定忠诚对象',
            },
          });
        }
      }
    }

    // 5. Sync explicit social relations if provided
    if (payload.relations !== undefined) {
      if (!Array.isArray(payload.relations)) {
        throw new DomainError('VALIDATION_ERROR', 'relations 必须是数组', 400, { field: 'relations' });
      }
      for (const relInput of payload.relations) {
        if (!relInput || typeof relInput !== 'object' || Array.isArray(relInput)) {
          throw new DomainError('VALIDATION_ERROR', 'relations 项必须是对象', 400, { field: 'relations' });
        }
        const otherId = positiveId(
          relInput.target_character_id ?? relInput.character_b_id ?? relInput.other_character_id,
          'target_character_id'
        );
        const typeId = resolveRelationTypeId(db, bid, relInput);
        const endpointA = Math.min(cid, otherId);
        const endpointB = Math.max(cid, otherId);
        const existingRel = relInput.public_id
          ? { public_id: text(relInput.public_id) }
          : db.get(
            `SELECT public_id FROM character_relations
             WHERE book_id = ? AND endpoint_a = ? AND endpoint_b = ? AND relation_type_id = ?`,
            [bid, endpointA, endpointB, typeId]
          );
        changes.push({
          change_kind: 'relation',
          subject_ref: existingRel ? existingRel.public_id : relations.generatePublicId(),
          field_key: 'snapshot',
          new_value: {
            character_a_id: cid,
            character_b_id: otherId,
            relation_type_id: typeId,
            ...(relInput.direction !== undefined ? { direction: relInput.direction } : {}),
            ...(relInput.strength !== undefined ? { strength: relInput.strength } : {}),
            ...(relInput.polarity !== undefined ? { polarity: relInput.polarity } : {}),
            ...(relInput.lifecycle !== undefined ? { lifecycle: relInput.lifecycle } : {}),
            ...(relInput.secrecy !== undefined ? { secrecy: relInput.secrecy } : {}),
            ...(relInput.note !== undefined ? { note: relInput.note } : {}),
          },
        });
      }
    }

    // 6. Sync initial beliefs (known / misbeliefs / beliefs)
    const beliefInputs = [];
    if (Array.isArray(payload.known)) {
      for (const item of payload.known) {
        if (typeof item === 'string') {
          beliefInputs.push({ fact_key: item.trim(), belief_claim: item.trim(), status: 'known' });
        } else if (item && typeof item === 'object') {
          beliefInputs.push({ ...item, status: 'known' });
        }
      }
    }
    if (Array.isArray(payload.misbeliefs)) {
      for (const item of payload.misbeliefs) {
        if (typeof item === 'string') {
          beliefInputs.push({ fact_key: item.trim(), belief_claim: item.trim(), status: 'false_belief' });
        } else if (item && typeof item === 'object') {
          beliefInputs.push({ ...item, status: 'false_belief' });
        }
      }
    }
    if (Array.isArray(payload.beliefs)) {
      for (const item of payload.beliefs) {
        if (item && typeof item === 'object') {
          beliefInputs.push(item);
        }
      }
    }
    for (const b of beliefInputs) {
      changes.push({
        change_kind: 'belief_update',
        subject_ref: String(cid),
        field_key: text(b.fact_key) || (b.subject_ref ? `${text(b.subject_kind) || 'fact'}:${text(b.subject_ref)}` : ''),
        new_value: {
          ...b,
          character_id: cid,
          op: text(b.op) || 'upsert',
        },
      });
    }

    if (changes.length > 0) {
      ledger.commitEventInTransaction(
        bid,
        {
          title: `建世角色设定：${character.name}`,
          summary: `作者在建世阶段更新「${character.name}」的初始设定`,
          chapter_id: payload.chapter_id ?? null,
          story_time_order: payload.story_time_order ?? null,
          origin: 'manual',
          changes,
        },
        'author',
        { checkOld: false }
      );
    }

    return getCharacterWorldbuildingSetup(db, bid, cid);
  });
}

module.exports = {
  getCharacterWorldbuildingSetup,
  upsertCharacterWorldbuildingSetup,
};
