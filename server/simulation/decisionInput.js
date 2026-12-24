// Pure deterministic decision-input compilation, prompt rendering, field-level diffing,
// action signature normalization, and Zero-Auto-Canon counterfactual comparison (#67, #68, #70).
const defaultDb = require('../db');
const { DomainError } = require('../domain/errors');

function loadErrors() {
  return { DomainError };
}

const epistemic = require('../domain/epistemic');
const disclosureGate = require('../domain/disclosureGate');
const relations = require('../domain/relations');
const mentalState = require('../domain/mentalState');
const temporalState = require('../domain/temporalState');

const MAX_DECISION_INPUT_BYTES = 32 * 1024;

const ATTRIBUTED_STATUS_LABELS = {
  known: '已知晓',
  suspected: '怀疑',
  false_belief: '误信',
  unknown: '不知情',
};

function parseJsonSafe(raw, fallback) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    const s = typeof item === 'string'
      ? item.trim()
      : (item && typeof item === 'object'
        ? String(item.claim || item.title || item.name || item.text || item.label || JSON.stringify(item)).trim()
        : '');
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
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

function parseNumericBranchId(branchId) {
  if (branchId === undefined || branchId === null || branchId === '' || typeof branchId === 'boolean') return null;
  const n = Number(branchId);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parsePositiveInt(val) {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseOptionalFiniteNumber(val) {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Reconciles simulation_sessions.adoption_status from 'proposed' to 'adopted'
 * whenever an author has explicitly accepted a promoted event_proposal from that session.
 * Never mutates canonical story tables; only updates simulation session metadata.
 */
function syncAdoptedSimulationSessions(db, bookId) {
  const conn = db || defaultDb;
  const bid = parsePositiveInt(bookId);
  if (!bid) return 0;
  try {
    const hasCol = conn.all('PRAGMA table_info(simulation_sessions)').some(c => c.name === 'adoption_status');
    if (!hasCol) return 0;
    const now = new Date().toISOString();
    const res = conn.run(
      `UPDATE simulation_sessions
       SET adoption_status = 'adopted', updated_at = ?
       WHERE book_id = ?
         AND adoption_status = 'proposed'
         AND EXISTS (
           SELECT 1 FROM event_proposals ep
           WHERE ep.book_id = simulation_sessions.book_id
             AND ep.created_session_id = ('sim:' || simulation_sessions.id)
             AND ep.status = 'accepted'
         )`,
      [now, bid]
    );
    return Number(res?.changes || 0);
  } catch (_) {
    return 0;
  }
}

function resolveCharacterOverride(overrides, characterId) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return null;
  const cidKey = String(characterId);
  if (overrides[cidKey] && typeof overrides[cidKey] === 'object' && !Array.isArray(overrides[cidKey])) {
    return overrides[cidKey];
  }
  if (overrides[characterId] && typeof overrides[characterId] === 'object' && !Array.isArray(overrides[characterId])) {
    return overrides[characterId];
  }
  if (overrides.characters && typeof overrides.characters === 'object') {
    const nested = overrides.characters[cidKey] || overrides.characters[characterId];
    if (nested && typeof nested === 'object') return nested;
  }
  // Flat override object (when targeting a single character or global perturbation)
  const flatKeys = [
    'personality', 'traits', 'values', 'loyalty_target_id', 'loyaltyTargetId',
    'goals', 'goalPriorities', 'resources', 'possession', 'capabilities',
    'constraints', 'known', 'misbeliefs', 'beliefs', 'addKnown', 'removeKnown',
    'relations', 'note', 'camp', 'location', 'health',
  ];
  if (flatKeys.some(k => Object.hasOwn(overrides, k))) {
    return overrides;
  }
  return null;
}

function formatBdiBlock(bdi, extra = {}) {
  if (!bdi || typeof bdi !== 'object') return '';
  const beliefs = Array.isArray(bdi.beliefs) ? bdi.beliefs : [];
  const desires = Array.isArray(bdi.desires) ? bdi.desires : [];
  const intentions = Array.isArray(bdi.intentions) ? bdi.intentions : [];
  const emotionalState = String(bdi.emotionalState ?? bdi.emotional_state ?? '').trim();
  const activePlans = Array.isArray(extra.activePlans) ? extra.activePlans : [];
  const commitments = Array.isArray(extra.commitments) ? extra.commitments : [];
  const resources = Array.isArray(extra.resources) ? extra.resources : [];
  const newEvidence = Array.isArray(extra.newEvidence) ? extra.newEvidence : [];
  const planState = extra.planState && typeof extra.planState === 'object' ? extra.planState : null;

  if (
    !beliefs.length && !desires.length && !intentions.length && !emotionalState
    && !activePlans.length && !commitments.length && !newEvidence.length && !planState
  ) {
    return '';
  }
  const lines = ['【你的当前心智状态（BDI，仅你本人可见）】'];
  if (beliefs.length) lines.push(`- 认知(Beliefs)：${beliefs.join('；')}`);
  if (desires.length) lines.push(`- 愿望(Desires)：${desires.join('；')}`);
  if (intentions.length) lines.push(`- 意图(Intentions)：${intentions.join('；')}`);
  if (emotionalState) lines.push(`- 情绪(Emotional State)：${emotionalState}`);
  if (activePlans.length) {
    lines.push(`- 继承计划(Plans)：${activePlans.map(p => `${p.item_id || p.plan_id || 'plan'}:${p.title || p.summary || ''}(进度${Math.round(Number(p.progress || 0) * 100)}%)`).join('；')}`);
  }
  if (commitments.length) {
    lines.push(`- 未完成承诺(Commitments)：${commitments.map(c => `${c.commitment_id}:${c.summary}${c.due_condition ? `[期限:${c.due_condition}]` : ''}`).join('；')}`);
  }
  if (resources.length) {
    lines.push(`- 当前可用资源：${resources.join('、')}`);
  }
  if (newEvidence.length) {
    lines.push(`- 新近证据与反馈：${newEvidence.join('；')}`);
  }
  if (planState && planState.status && planState.status !== 'active') {
    lines.push(`- 当前计划状态：${planState.status}${planState.last_blocker ? `（受阻原因：${planState.last_blocker}）` : ''}`);
  }
  return lines.join('\n');
}

function buildCharacterSystemPrompt(character, premise, bdiState = null, compiledInput = null, opts = {}) {
  if (!compiledInput) {
    const lines = [
      `你正在故事推演沙盒中扮演角色「${character.name}」（character_id=${character.id}）。`,
      character.role ? `角色定位：${character.role}` : '',
      character.intro ? `人物简介：${character.intro}` : '',
      character.personality ? `性格特征：${character.personality}` : '',
      character.background ? `背景设定：${character.background}` : '',
      premise ? `当前场景前提：${premise}` : '',
      bdiState ? formatBdiBlock(bdiState) : '',
      '行为规则：',
      '1. 始终以该角色的视角、性格和已知信息思考并提出本回合的行动与台词。',
      '2. 需要查证背景、关系、时间线或线索时，使用你可用的只读角色工具（character profile）；不得尝试直接修改正典。',
      '3. 请以结构化 JSON 输出本回合双通道响应（inner_monologue 仅自己与导演可见，public_action 为在场可见的行动与台词）：',
      '{"inner_monologue":"你的私密内心独白与算计","public_action":"你公开说出的台词与可见动作","bdi_update":{"beliefs":["更新后的认知要点"],"desires":["当前愿望"],"intentions":["下一步意图"],"emotional_state":"当前情绪"}}',
    ].filter(Boolean);
    return lines.join('\n');
  }

  const lines = [
    `你正在故事推演沙盒中扮演角色「${compiledInput.characterName || character.name}」（character_id=${compiledInput.characterId || character.id}）。`,
    compiledInput.role ? `角色定位：${compiledInput.role}` : '',
    compiledInput.intro ? `人物简介：${compiledInput.intro}` : '',
    compiledInput.background ? `背景设定：${compiledInput.background}` : '',
    premise ? `当前场景前提：${premise}` : (opts.proactiveMode ? '当前为主动议程模式（无固定前提）：请依据你的有效目标、已知信息、能力与约束主动发起行动、等待或放弃。' : ''),
  ].filter(Boolean);

  // 1. 性格与特质
  const personaLines = [];
  if (compiledInput.personality) personaLines.push(`- 性格：${compiledInput.personality}`);
  if (compiledInput.traits && compiledInput.traits.length) personaLines.push(`- 特质：${compiledInput.traits.join('、')}`);
  if (compiledInput.values && compiledInput.values.length) personaLines.push(`- 价值观：${compiledInput.values.join('、')}`);
  if (personaLines.length) {
    lines.push('【性格与特质】');
    lines.push(...personaLines);
  }

  // 2. 已知认知与误解 (STRICTLY NO unknownBeliefs or secretKeywords)
  const beliefLines = [];
  for (const b of (compiledInput.beliefs?.known || [])) {
    beliefLines.push(`- [已知] ${b.fact_key ? `${b.fact_key}: ` : ''}${b.belief_claim || b.fact_key}`);
  }
  for (const b of (compiledInput.beliefs?.suspected || [])) {
    beliefLines.push(`- [怀疑] ${b.fact_key ? `${b.fact_key}: ` : ''}${b.belief_claim || b.fact_key}`);
  }
  for (const b of (compiledInput.beliefs?.falseBeliefs || [])) {
    beliefLines.push(`- [确信] ${b.fact_key ? `${b.fact_key}: ` : ''}${b.belief_claim || b.fact_key}`);
  }
  for (const b of (compiledInput.beliefs?.secondOrder || [])) {
    const about = b.about_character_name || (b.about_character_id ? `#${b.about_character_id}` : '');
    const attrLabel = ATTRIBUTED_STATUS_LABELS[b.attributed_status] || b.attributed_status || '认知';
    beliefLines.push(`- [他人认知] 认为${about}${attrLabel}(${b.fact_key || ''}): ${b.belief_claim || b.fact_key}`);
  }
  if (beliefLines.length) {
    lines.push('【已知认知与误解】');
    lines.push(...beliefLines);
  }

  // 3. 长期目标与未完成承诺
  const goalLines = [];
  for (const g of (compiledInput.goals || [])) {
    const src = g.source_session_id ? ` [来源:${g.source_session_id}]` : '';
    const prog = g.progress != null ? ` 进度:${Math.round(Number(g.progress) * 100)}%` : '';
    const abandon = g.abandon_condition ? ` 放弃条件:${g.abandon_condition}` : '';
    goalLines.push(`- [目标 ${g.item_id} | 优先级 ${g.priority}] ${g.title}${g.description ? `：${g.description}` : ''}${prog}${abandon}${src}`);
  }
  for (const p of (compiledInput.plans || [])) {
    const src = p.source_session_id ? ` [来源:${p.source_session_id}]` : '';
    const prog = p.progress != null ? ` 进度:${Math.round(Number(p.progress) * 100)}%` : '';
    goalLines.push(`- [计划 ${p.item_id} | 优先级 ${p.priority}] ${p.title}${p.description ? `：${p.description}` : ''}${prog}${src}`);
  }
  for (const c of (compiledInput.commitments || [])) {
    const due = c.due_condition ? `（期限：${c.due_condition}）` : '';
    const cp = c.counterparty_name ? ` [对象:${c.counterparty_name}]` : (c.counterparty_id ? ` [对象:#${c.counterparty_id}]` : '');
    goalLines.push(`- [承诺 ${c.commitment_id}] ${c.summary}${due}${cp}`);
  }
  if (compiledInput.recentRevisions && compiledInput.recentRevisions.length) {
    for (const r of compiledInput.recentRevisions.slice(0, 3)) {
      goalLines.push(`- [历史计划修订 ${r.plan_id}] ${r.decision}：${r.rationale}`);
    }
  }
  if (goalLines.length) {
    lines.push('【长期目标与未完成承诺】');
    lines.push(...goalLines);
  }

  // 4. 社会关系与忠诚对象
  const relLines = [];
  if (compiledInput.loyaltyTarget && compiledInput.loyaltyTarget.id) {
    relLines.push(`- 忠诚对象：${compiledInput.loyaltyTarget.name || `#${compiledInput.loyaltyTarget.id}`} (id=${compiledInput.loyaltyTarget.id})`);
  }
  if (compiledInput.states?.camp) {
    relLines.push(`- 所属阵营：${compiledInput.states.camp}`);
  }
  for (const r of (compiledInput.relations || [])) {
    const otherName = r.other_name || `#${r.other_id}`;
    const label = r.label || r.type_key || '关系';
    relLines.push(`- 与「${otherName}」(${label}, 强度${r.strength ?? 3}${r.secrecy === 'secret' ? ', 保密' : ''})${r.note ? `：${r.note}` : ''}`);
  }
  if (relLines.length) {
    lines.push('【社会关系与忠诚对象】');
    lines.push(...relLines);
  }

  // 5. 资源、能力与约束
  const capLines = [];
  if (compiledInput.resources && compiledInput.resources.length) {
    capLines.push(`- 持有资源与物品：${compiledInput.resources.join('、')}`);
  }
  if (compiledInput.heldEntities && compiledInput.heldEntities.length) {
    capLines.push(`- 关联实体：${compiledInput.heldEntities.map(e => `${e.name}(${e.entity_type})`).join('、')}`);
  }
  if (compiledInput.capabilities && compiledInput.capabilities.length) {
    capLines.push(`- 能力：${compiledInput.capabilities.join('、')}`);
  }
  if (compiledInput.constraints && compiledInput.constraints.length) {
    capLines.push(`- 约束：${compiledInput.constraints.join('、')}`);
  }
  if (compiledInput.states?.location) {
    capLines.push(`- 当前位置：${compiledInput.states.location}`);
  }
  if (compiledInput.states?.health) {
    capLines.push(`- 健康状态：${compiledInput.states.health}`);
  }
  if (capLines.length) {
    lines.push('【资源、能力与约束】');
    lines.push(...capLines);
  }

  // 6. 备注
  if (compiledInput.note) {
    lines.push(`【备注】\n${compiledInput.note}`);
  }

  // 7. 当前 BDI 状态
  const bdiBlock = formatBdiBlock(bdiState, {
    activePlans: compiledInput.plans,
    commitments: compiledInput.commitments,
    resources: compiledInput.resources,
    planState: opts.planState,
  });
  if (bdiBlock) lines.push(bdiBlock);

  lines.push('行为规则：');
  lines.push('1. 始终以该角色的视角、性格、忠诚对象、已知信息、能力与约束思考并决策，绝不引用未知秘密。');
  lines.push('2. 需要查证背景、关系、时间线或线索时，使用你可用的只读角色工具（character profile）；不得尝试直接修改正典。');
  lines.push('3. 若当前资源或新证据影响既有计划，请审议并输出 plan_revisions（continue/adjust/abandon/complete 及理由）；若条件不足可选择 wait 或 abandon。');
  lines.push('4. 请以结构化 JSON 输出本回合双通道响应（inner_monologue 仅自己与导演可见，public_action 为在场可见的行动与台词）：');
  lines.push('{"inner_monologue":"私密内心独白","public_action":"公开行动与台词","action_type":"act|wait|abandon|replan","provenance":{"goal_id":"目标ID","epistemic_refs":["引用的已知事实key"],"capabilities_used":["动用的能力"],"constraints_respected":["遵守的约束"],"wait_condition":"等待条件(可选)","abandon_reason":"放弃原因(可选)"},"bdi_update":{"beliefs":["认知要点"],"desires":["当前愿望"],"intentions":["下一步意图"],"emotional_state":"当前情绪","plan_revisions":[{"plan_id":"计划ID","decision":"continue|adjust|abandon|complete","rationale":"理由","evidence_refs":["证据引用"]}]}}');

  return lines.join('\n');
}

function compileCharacterDecisionInput(db, bookId, character, opts = {}) {
  const conn = db || defaultDb;
  const bid = parsePositiveInt(bookId);
  const cid = parsePositiveInt(character && character.id !== undefined ? character.id : character);
  const { DomainError: DE } = loadErrors();
  if (!bid) throw new DE('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  if (!cid) throw new DE('VALIDATION_ERROR', 'characterId 必须是正整数', 400, { field: 'characterId' });

  const charRow = (character && typeof character === 'object' && character.name)
    ? character
    : conn.get(
      'SELECT id, book_id, name, role, intro, personality, background, note, archived_at FROM characters WHERE id = ? AND book_id = ?',
      [cid, bid]
    );
  if (!charRow) {
    throw new DE('CHARACTER_NOT_FOUND', `人物 ${cid} 不存在或不属于书籍 ${bid}`, 404, { characterId: cid, bookId: bid });
  }

  // Reconcile any newly accepted simulation proposals so replayCharacterMentalState sees them
  syncAdoptedSimulationSessions(conn, bid);

  const numericBranchId = parseNumericBranchId(opts.branchId ?? opts.branch_id);
  const asOfChapter = parsePositiveInt(opts.asOfChapter ?? opts.as_of_chapter ?? opts.chapterId ?? opts.chapter_id);
  const storyTimeOrder = parseOptionalFiniteNumber(opts.storyTimeOrder ?? opts.story_time_order);
  const allowedIdSet = opts.allowedIdSet instanceof Set ? opts.allowedIdSet : undefined;
  const premise = text(opts.premise);
  const proactiveMode = Boolean(opts.proactiveMode ?? opts.proactive_mode);
  const charOverride = resolveCharacterOverride(opts.overrides, cid);

  // 1. Worldbuilding profile
  const profileRow = conn.get(
    'SELECT * FROM character_worldbuilding_profiles WHERE book_id = ? AND character_id = ?',
    [bid, cid]
  );
  let traits = profileRow ? parseJsonSafe(profileRow.traits_json, []) : [];
  let values = profileRow ? parseJsonSafe(profileRow.values_json, []) : [];
  let profileGoals = profileRow ? parseJsonSafe(profileRow.goals_json, []) : [];
  let profileResources = profileRow ? parseJsonSafe(profileRow.resources_json, []) : [];
  let capabilities = profileRow ? parseJsonSafe(profileRow.capabilities_json, []) : [];
  let constraints = profileRow ? parseJsonSafe(profileRow.constraints_json, []) : [];
  let loyaltyTargetId = profileRow && profileRow.loyalty_target_id != null
    ? Number(profileRow.loyalty_target_id)
    : null;

  // 2. Character states (temporal snapshot when branch/chapter/storyTime specified, else current table)
  const stateFields = ['goal', 'camp', 'possession', 'location', 'health', 'life_status'];
  const states = {};
  const useTemporal = numericBranchId !== null || asOfChapter !== null || storyTimeOrder !== null;
  let asOfSnapshot = null;
  if (useTemporal) {
    try {
      asOfSnapshot = temporalState.getAsOfState(bid, {
        ...(numericBranchId !== null ? { branch_id: numericBranchId } : {}),
        ...(asOfChapter !== null ? { as_of_chapter: asOfChapter } : {}),
        ...(storyTimeOrder !== null ? { as_of_story_time: storyTimeOrder, mode: 'story_time' } : {}),
      });
      const charSnap = (asOfSnapshot.characters || []).find(c => Number(c.character_id) === cid);
      if (charSnap && charSnap.states) {
        for (const f of stateFields) {
          if (charSnap.states[f] !== undefined) {
            states[f] = charSnap.states[f].value;
          }
        }
      }
    } catch (_) {
      asOfSnapshot = null;
    }
  }
  if (!asOfSnapshot) {
    const stateRows = conn.all(
      `SELECT field_key, value_json FROM character_state_values
       WHERE book_id = ? AND character_id = ? AND field_key IN ('goal', 'camp', 'possession', 'location', 'health', 'life_status')`,
      [bid, cid]
    );
    for (const r of stateRows) {
      states[r.field_key] = parseJsonSafe(r.value_json, null);
    }
  }

  // 3. Epistemic state (STRICTLY POV: known, suspected, falseBeliefs, secondOrder; NEVER unknownBeliefs/secretKeywords)
  let viewerState = null;
  try {
    viewerState = epistemic.getViewerEpistemicState(bid, cid, {
      chapterId: asOfChapter ?? undefined,
      storyTimeOrder: storyTimeOrder ?? undefined,
      branchId: numericBranchId ?? undefined,
      allowedIdSet,
    });
  } catch (_) {
    viewerState = {
      knownBeliefs: [],
      suspectedBeliefs: [],
      falseBeliefs: [],
      secondOrderBeliefs: [],
      unknownBeliefs: [],
      knownRelationIds: new Set(),
      witnessedEventIds: new Set(),
    };
  }

  const sanitizeBelief = (b) => ({
    id: b.id != null ? Number(b.id) : null,
    fact_key: text(b.fact_key),
    belief_claim: text(b.belief_claim || b.fact_key),
    status: text(b.status),
    subject_kind: text(b.subject_kind),
    subject_ref: text(b.subject_ref),
    ...(b.about_character_id != null ? { about_character_id: Number(b.about_character_id) } : {}),
    ...(b.about_character_name ? { about_character_name: text(b.about_character_name) } : {}),
    ...(b.attributed_status ? { attributed_status: text(b.attributed_status) } : {}),
  });

  let knownBeliefs = (viewerState.knownBeliefs || []).map(sanitizeBelief);
  const suspectedBeliefs = (viewerState.suspectedBeliefs || []).map(sanitizeBelief);
  let falseBeliefs = (viewerState.falseBeliefs || []).map(sanitizeBelief);
  const secondOrderBeliefs = (viewerState.secondOrderBeliefs || []).map(sanitizeBelief);

  // 4. POV-scoped character_relations (including loyalty)
  const knownRelIds = viewerState.knownRelationIds instanceof Set ? viewerState.knownRelationIds : new Set();
  let povRelations = [];
  try {
    const relFilters = {
      secrecy: 'all',
      lifecycle: 'active',
      ...(numericBranchId !== null ? { branch_id: numericBranchId } : {}),
      ...(asOfChapter !== null ? { as_of_chapter: asOfChapter } : {}),
      ...(storyTimeOrder !== null ? { as_of_story_time: storyTimeOrder } : {}),
    };
    const rawRels = relations.getRelations(bid, cid, relFilters);
    povRelations = rawRels
      .filter(r => r.secrecy !== 'secret' || knownRelIds.has(r.public_id))
      .map(r => {
        const isA = Number(r.endpoint_a?.id) === cid;
        const other = isA ? r.endpoint_b : r.endpoint_a;
        return {
          public_id: r.public_id,
          other_id: other ? Number(other.id) : null,
          other_name: other ? text(other.name) : '',
          type_key: r.relation_type ? text(r.relation_type.key) : '',
          label: r.relation_type
            ? text(isA ? r.relation_type.forward_label : r.relation_type.reverse_label)
            : '',
          direction: text(r.direction),
          strength: Number(r.strength ?? 3),
          polarity: text(r.polarity),
          secrecy: text(r.secrecy),
          note: text(r.note),
        };
      });
  } catch (_) {
    povRelations = [];
  }

  // Fallback loyaltyTargetId from active loyalty relation if profile didn't specify one
  if (loyaltyTargetId === null) {
    const activeLoyalty = povRelations.find(r => r.type_key === 'loyalty');
    if (activeLoyalty && activeLoyalty.other_id) {
      loyaltyTargetId = Number(activeLoyalty.other_id);
    }
  }

  // 5. Held world_entities
  const heldEntities = [];
  try {
    const allEntities = conn.all(
      'SELECT id, entity_type, name, summary FROM world_entities WHERE book_id = ? AND archived_at IS NULL',
      [bid]
    );
    const entityById = new Map(allEntities.map(e => [Number(e.id), e]));
    if (asOfSnapshot && Array.isArray(asOfSnapshot.world_entities)) {
      for (const ent of asOfSnapshot.world_entities) {
        const hid = parseHolderCharId(ent.states?.holder?.value);
        if (hid === cid) {
          const meta = entityById.get(Number(ent.entity_id));
          if (meta) {
            heldEntities.push({ id: Number(meta.id), entity_type: meta.entity_type, name: meta.name, summary: meta.summary || '' });
          }
        }
      }
    } else {
      const holderRows = conn.all(
        "SELECT entity_id, value_json FROM entity_state_values WHERE book_id = ? AND field_key = 'holder'",
        [bid]
      );
      for (const row of holderRows) {
        const hid = parseHolderCharId(parseJsonSafe(row.value_json, null));
        if (hid === cid) {
          const meta = entityById.get(Number(row.entity_id));
          if (meta) {
            heldEntities.push({ id: Number(meta.id), entity_type: meta.entity_type, name: meta.name, summary: meta.summary || '' });
          }
        }
      }
    }
  } catch (_) {
    // Best-effort
  }

  // Merge resources from profile, state possession, and held entities
  const possessionList = Array.isArray(states.possession)
    ? states.possession
    : (states.possession ? [states.possession] : []);
  let resources = normalizeStringList([
    ...(Array.isArray(profileResources) ? profileResources : []),
    ...possessionList,
    ...heldEntities.map(e => e.name),
  ]);

  // 6. Mental state replay (active goals, plans, commitments, emotions, recent revisions)
  let replayedMental = null;
  try {
    replayedMental = mentalState.replayCharacterMentalState(conn, bid, cid, {
      branchId: numericBranchId,
      asOfChapter,
      storyTimeOrder,
    });
  } catch (_) {
    replayedMental = {
      active_goals: [],
      active_plans: [],
      commitments: [],
      emotions: [],
      inactive_items: [],
      recent_revisions: [],
    };
  }

  const inactiveIds = new Set(
    (replayedMental.inactive_items || [])
      .filter(i => i.kind === 'goal' || i.entity_type === 'goal')
      .map(i => String(i.item_id))
  );
  const goalMap = new Map();
  for (const g of (replayedMental.active_goals || [])) {
    goalMap.set(String(g.item_id), {
      item_id: String(g.item_id),
      title: text(g.title),
      description: text(g.description),
      priority: Number(g.priority ?? 50),
      status: text(g.status) || 'active',
      progress: Number(g.progress ?? 0),
      target_ref: text(g.target_ref),
      abandon_condition: text(g.abandon_condition),
      source_session_id: g.source_session_id || null,
      source_turn: g.source_turn != null ? Number(g.source_turn) : null,
      source_event_id: g.source_event_id != null ? Number(g.source_event_id) : null,
    });
  }
  for (const pg of (Array.isArray(profileGoals) ? profileGoals : [])) {
    const itemId = text(pg && (pg.item_id || pg.id));
    const title = typeof pg === 'string' ? pg.trim() : text(pg && pg.title);
    if (!title) continue;
    const key = itemId || title;
    if (goalMap.has(key) || inactiveIds.has(key)) continue;
    const status = typeof pg === 'object' && pg.status ? text(pg.status) : 'active';
    if (status !== 'active') continue;
    goalMap.set(key, {
      item_id: key,
      title,
      description: typeof pg === 'object' ? text(pg.description) : '',
      priority: typeof pg === 'object' && pg.priority != null ? Number(pg.priority) : 50,
      status: 'active',
      progress: typeof pg === 'object' && pg.progress != null ? Number(pg.progress) : 0,
      target_ref: typeof pg === 'object' ? text(pg.target_ref) : '',
      abandon_condition: typeof pg === 'object' ? text(pg.abandon_condition) : '',
      source_session_id: null,
      source_turn: null,
      source_event_id: null,
    });
  }
  let goals = [...goalMap.values()].sort(
    (a, b) => Number(b.priority || 0) - Number(a.priority || 0) || String(a.item_id).localeCompare(String(b.item_id))
  );

  const plans = (replayedMental.active_plans || []).map(p => ({
    item_id: String(p.item_id),
    title: text(p.title),
    description: text(p.description),
    priority: Number(p.priority ?? 50),
    status: text(p.status) || 'active',
    progress: Number(p.progress ?? 0),
    target_ref: text(p.target_ref),
    abandon_condition: text(p.abandon_condition),
    source_session_id: p.source_session_id || null,
    source_turn: p.source_turn != null ? Number(p.source_turn) : null,
  }));

  const charNameMap = new Map(
    conn.all('SELECT id, name FROM characters WHERE book_id = ?', [bid]).map(c => [Number(c.id), c.name])
  );
  const commitments = (replayedMental.commitments || []).map(c => ({
    commitment_id: String(c.commitment_id),
    counterparty_id: c.counterparty_id != null ? Number(c.counterparty_id) : null,
    counterparty_name: c.counterparty_id != null ? (charNameMap.get(Number(c.counterparty_id)) || '') : '',
    summary: text(c.summary),
    status: text(c.status) || 'active',
    progress: Number(c.progress ?? 0),
    due_condition: text(c.due_condition),
    source_session_id: c.source_session_id || null,
    source_turn: c.source_turn != null ? Number(c.source_turn) : null,
  }));

  const emotions = (replayedMental.emotions || []).map(e => ({
    item_id: String(e.item_id),
    title: text(e.title),
    emotional_state: text(e.emotional_state || e.title),
    source_session_id: e.source_session_id || null,
  }));

  const recentRevisions = (replayedMental.recent_revisions || []).map(r => ({
    plan_id: text(r.plan_id),
    decision: text(r.decision),
    rationale: text(r.rationale),
    evidence_refs: Array.isArray(r.evidence_refs) ? r.evidence_refs : parseJsonSafe(r.evidence_refs_json, []),
    source_session_id: r.source_session_id || null,
    source_turn: r.source_turn != null ? Number(r.source_turn) : null,
  }));

  let personality = text(charRow.personality);
  let note = text(charRow.note);

  // 7. Apply in-memory overrides / perturbations (Zero-Auto-Canon)
  if (charOverride) {
    if (charOverride.personality !== undefined) personality = text(charOverride.personality);
    if (charOverride.note !== undefined) note = text(charOverride.note);
    if (Array.isArray(charOverride.traits)) traits = normalizeStringList(charOverride.traits);
    if (Array.isArray(charOverride.values)) values = normalizeStringList(charOverride.values);
    if (Array.isArray(charOverride.resources)) resources = normalizeStringList(charOverride.resources);
    if (Array.isArray(charOverride.possession)) resources = normalizeStringList(charOverride.possession);
    if (Array.isArray(charOverride.capabilities)) capabilities = normalizeStringList(charOverride.capabilities);
    if (Array.isArray(charOverride.constraints)) constraints = normalizeStringList(charOverride.constraints);
    if (charOverride.camp !== undefined) states.camp = charOverride.camp;
    if (charOverride.location !== undefined) states.location = charOverride.location;
    if (charOverride.health !== undefined) states.health = charOverride.health;

    const overrideLoyalty = Object.hasOwn(charOverride, 'loyalty_target_id')
      ? charOverride.loyalty_target_id
      : (Object.hasOwn(charOverride, 'loyaltyTargetId') ? charOverride.loyaltyTargetId : undefined);
    if (overrideLoyalty !== undefined) {
      loyaltyTargetId = overrideLoyalty === null || overrideLoyalty === '' ? null : parsePositiveInt(overrideLoyalty);
      // Reflect loyalty override in povRelations copy as well
      povRelations = povRelations.filter(r => r.type_key !== 'loyalty');
      if (loyaltyTargetId !== null) {
        povRelations.unshift({
          public_id: `override_loyalty_${cid}_${loyaltyTargetId}`,
          other_id: loyaltyTargetId,
          other_name: charNameMap.get(loyaltyTargetId) || `#${loyaltyTargetId}`,
          type_key: 'loyalty',
          label: '效忠',
          direction: 'a_to_b',
          strength: 4,
          polarity: 'positive',
          secrecy: 'public',
          note: '预览/反事实忠诚覆盖',
        });
      }
    }

    if (Array.isArray(charOverride.goals)) {
      goals = charOverride.goals
        .map((g, idx) => (typeof g === 'string'
          ? { item_id: `goal_${idx + 1}`, title: g.trim(), description: '', priority: 50, status: 'active', progress: 0, target_ref: '', abandon_condition: '' }
          : {
            item_id: text(g.item_id || g.id) || `goal_${idx + 1}`,
            title: text(g.title),
            description: text(g.description),
            priority: g.priority != null ? Number(g.priority) : 50,
            status: text(g.status) || 'active',
            progress: g.progress != null ? Number(g.progress) : 0,
            target_ref: text(g.target_ref),
            abandon_condition: text(g.abandon_condition),
          }))
        .filter(g => g.title && g.status === 'active')
        .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0));
    }

    if (charOverride.goalPriorities && typeof charOverride.goalPriorities === 'object') {
      goals = goals
        .map(g => (
          Object.hasOwn(charOverride.goalPriorities, g.item_id)
            ? { ...g, priority: Number(charOverride.goalPriorities[g.item_id]) }
            : g
        ))
        .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0));
    }

    if (Array.isArray(charOverride.known)) {
      knownBeliefs = charOverride.known.map(b => (typeof b === 'string'
        ? { id: null, fact_key: b.trim(), belief_claim: b.trim(), status: 'known', subject_kind: 'fact', subject_ref: '' }
        : sanitizeBelief({ ...b, status: 'known' })));
    }
    if (Array.isArray(charOverride.addKnown)) {
      for (const b of charOverride.addKnown) {
        const entry = typeof b === 'string'
          ? { id: null, fact_key: b.trim(), belief_claim: b.trim(), status: 'known', subject_kind: 'fact', subject_ref: '' }
          : sanitizeBelief({ ...b, status: 'known' });
        if (!knownBeliefs.some(k => k.fact_key === entry.fact_key && k.belief_claim === entry.belief_claim)) {
          knownBeliefs.push(entry);
        }
      }
    }
    if (Array.isArray(charOverride.removeKnown)) {
      const removeSet = new Set(charOverride.removeKnown.map(String));
      knownBeliefs = knownBeliefs.filter(b => !removeSet.has(b.fact_key) && !removeSet.has(b.belief_claim));
    }
    if (Array.isArray(charOverride.misbeliefs)) {
      falseBeliefs = charOverride.misbeliefs.map(b => (typeof b === 'string'
        ? { id: null, fact_key: b.trim(), belief_claim: b.trim(), status: 'false_belief', subject_kind: 'fact', subject_ref: '' }
        : sanitizeBelief({ ...b, status: 'false_belief' })));
    }
    if (Array.isArray(charOverride.relations)) {
      povRelations = charOverride.relations.map((r, idx) => ({
        public_id: text(r.public_id) || `override_rel_${idx + 1}`,
        other_id: parsePositiveInt(r.other_id ?? r.target_character_id),
        other_name: text(r.other_name) || (charNameMap.get(parsePositiveInt(r.other_id ?? r.target_character_id)) || ''),
        type_key: text(r.type_key || r.relation_type),
        label: text(r.label || r.type_key || r.relation_type),
        direction: text(r.direction || 'both'),
        strength: Number(r.strength ?? 3),
        polarity: text(r.polarity || 'neutral'),
        secrecy: text(r.secrecy || 'public'),
        note: text(r.note),
      }));
    }
  }

  const loyaltyTarget = loyaltyTargetId !== null
    ? { id: loyaltyTargetId, name: charNameMap.get(loyaltyTargetId) || `#${loyaltyTargetId}` }
    : null;

  const compiledInput = {
    characterId: cid,
    characterName: text(charRow.name),
    role: text(charRow.role),
    intro: text(charRow.intro),
    background: text(charRow.background),
    personality,
    traits: normalizeStringList(traits),
    values: normalizeStringList(values),
    loyaltyTarget,
    states,
    goals,
    plans,
    commitments,
    emotions,
    recentRevisions,
    relations: povRelations,
    resources: normalizeStringList(resources),
    heldEntities,
    capabilities: normalizeStringList(capabilities),
    constraints: normalizeStringList(constraints),
    note,
    beliefs: {
      known: knownBeliefs,
      suspected: suspectedBeliefs,
      falseBeliefs,
      secondOrder: secondOrderBeliefs,
    },
    scope: {
      branchId: numericBranchId,
      asOfChapter,
      storyTimeOrder,
    },
  };

  const systemPrompt = buildCharacterSystemPrompt(charRow, premise, opts.bdiState || null, compiledInput, {
    proactiveMode,
    planState: opts.planState || null,
  });

  // Deterministic secret-leak check against gated secrets for this character
  let gatedSecrets = [];
  let leakCheck = { passed: true, blocked: false, stage: 'deterministic', leakedFactIds: [], violations: [] };
  try {
    gatedSecrets = disclosureGate.collectGatedSecrets(bid, cid, {
      viewerState,
      chapterId: asOfChapter ?? undefined,
      storyTimeOrder: storyTimeOrder ?? undefined,
      branchId: numericBranchId ?? undefined,
      allowedIdSet,
    });
    leakCheck = disclosureGate.checkDeterministic(systemPrompt, gatedSecrets);
  } catch (_) {
    // Best-effort
  }

  const secretLeakCheck = {
    passed: Boolean(leakCheck.passed),
    blocked: Boolean(leakCheck.blocked),
    checkedCount: gatedSecrets.length,
    leakedFactIds: Array.isArray(leakCheck.leakedFactIds) ? leakCheck.leakedFactIds : [],
    violations: Array.isArray(leakCheck.violations) ? leakCheck.violations : [],
  };

  // Author preview helpers (visibleInfo, secretBoundaries, motivations)
  const visibleInfo = {
    known: knownBeliefs,
    suspected: suspectedBeliefs,
    falseBeliefs,
    secondOrder: secondOrderBeliefs,
    relations: povRelations,
    resources: compiledInput.resources,
    heldEntities,
    states,
  };
  const secretBoundaries = {
    gatedSecretCount: gatedSecrets.length,
    gatedFactIds: gatedSecrets.map(s => s.factId),
    unknownBeliefCount: (viewerState.unknownBeliefs || []).length,
    secretLeakPassed: secretLeakCheck.passed,
  };
  const motivations = {
    loyaltyTarget,
    goals,
    plans,
    commitments,
    emotions,
    capabilities: compiledInput.capabilities,
    constraints: compiledInput.constraints,
  };

  return {
    characterId: cid,
    characterName: compiledInput.characterName,
    compiledInput,
    systemPrompt,
    secretLeakCheck,
    visibleInfo,
    secretBoundaries,
    motivations,
  };
}

function unwrapCompiledSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.compiledInput && typeof raw.compiledInput === 'object') {
    return {
      compiledInput: raw.compiledInput,
      secretLeakCheck: raw.secretLeakCheck || null,
    };
  }
  return {
    compiledInput: raw,
    secretLeakCheck: raw.secretLeakCheck || null,
  };
}

function diffStringArray(beforeList, afterList) {
  const a = normalizeStringList(beforeList);
  const b = normalizeStringList(afterList);
  const setA = new Set(a);
  const setB = new Set(b);
  const added = b.filter(x => !setA.has(x));
  const removed = a.filter(x => !setB.has(x));
  return {
    changed: added.length > 0 || removed.length > 0,
    before: a,
    after: b,
    added,
    removed,
  };
}

function diffKeyedObjects(beforeList, afterList, keyFn, compareFn) {
  const mapA = new Map((beforeList || []).map(item => [keyFn(item), item]));
  const mapB = new Map((afterList || []).map(item => [keyFn(item), item]));
  const added = [];
  const removed = [];
  const modified = [];
  for (const [k, itemB] of mapB.entries()) {
    if (!mapA.has(k)) {
      added.push(itemB);
    } else {
      const itemA = mapA.get(k);
      if (!compareFn(itemA, itemB)) {
        modified.push({ key: k, before: itemA, after: itemB });
      }
    }
  }
  for (const [k, itemA] of mapA.entries()) {
    if (!mapB.has(k)) removed.push(itemA);
  }
  return {
    changed: added.length > 0 || removed.length > 0 || modified.length > 0,
    before: beforeList || [],
    after: afterList || [],
    added,
    removed,
    modified,
  };
}

function diffDecisionInputs(snapshotA, snapshotB) {
  const aWrap = unwrapCompiledSnapshot(snapshotA);
  const bWrap = unwrapCompiledSnapshot(snapshotB);
  const a = aWrap?.compiledInput || {};
  const b = bWrap?.compiledInput || {};

  // 1. personality (personality text + traits + values)
  const traitsDiff = diffStringArray(a.traits, b.traits);
  const valuesDiff = diffStringArray(a.values, b.values);
  const personalityTextChanged = text(a.personality) !== text(b.personality);
  const personalityDiff = {
    changed: personalityTextChanged || traitsDiff.changed || valuesDiff.changed,
    before: { personality: text(a.personality), traits: traitsDiff.before, values: valuesDiff.before },
    after: { personality: text(b.personality), traits: traitsDiff.after, values: valuesDiff.after },
    textChanged: personalityTextChanged,
    traits: traitsDiff,
    values: valuesDiff,
  };

  // 2. loyalty (loyaltyTarget + camp)
  const loyA = a.loyaltyTarget || null;
  const loyB = b.loyaltyTarget || null;
  const campA = text(a.states && a.states.camp);
  const campB = text(b.states && b.states.camp);
  const loyaltyChanged = (loyA?.id ?? null) !== (loyB?.id ?? null) || campA !== campB;
  const loyaltyDiff = {
    changed: loyaltyChanged,
    before: { loyaltyTarget: loyA, camp: campA || null },
    after: { loyaltyTarget: loyB, camp: campB || null },
  };

  // 3. goals
  const goalsDiff = diffKeyedObjects(
    a.goals || [],
    b.goals || [],
    g => String(g.item_id || g.title),
    (x, y) => text(x.title) === text(y.title)
      && Number(x.priority ?? 50) === Number(y.priority ?? 50)
      && text(x.status) === text(y.status)
      && Number(x.progress ?? 0) === Number(y.progress ?? 0)
  );

  // 4. relations
  const relationsDiff = diffKeyedObjects(
    a.relations || [],
    b.relations || [],
    r => `${r.other_id}:${r.type_key}`,
    (x, y) => Number(x.strength ?? 3) === Number(y.strength ?? 3)
      && text(x.polarity) === text(y.polarity)
      && text(x.note) === text(y.note)
      && text(x.secrecy) === text(y.secrecy)
  );

  // 5. resources
  const resourcesDiff = diffStringArray(a.resources, b.resources);

  // 6. beliefs
  const flattenBeliefs = (beliefsObj) => {
    if (!beliefsObj || typeof beliefsObj !== 'object') return [];
    const list = [];
    for (const group of ['known', 'suspected', 'falseBeliefs', 'secondOrder']) {
      for (const item of (beliefsObj[group] || [])) {
        list.push({ group, ...item });
      }
    }
    return list;
  };
  const beliefsDiff = diffKeyedObjects(
    flattenBeliefs(a.beliefs),
    flattenBeliefs(b.beliefs),
    x => `${x.group}:${x.fact_key || x.belief_claim}:${x.about_character_id ?? ''}`,
    (x, y) => text(x.belief_claim) === text(y.belief_claim)
      && text(x.status) === text(y.status)
      && text(x.attributed_status) === text(y.attributed_status)
  );

  // 7. capabilities
  const capabilitiesDiff = diffStringArray(a.capabilities, b.capabilities);

  // 8. constraints
  const constraintsDiff = diffStringArray(a.constraints, b.constraints);

  const diffs = {
    personality: personalityDiff,
    loyalty: loyaltyDiff,
    goals: goalsDiff,
    relations: relationsDiff,
    resources: resourcesDiff,
    beliefs: beliefsDiff,
    capabilities: capabilitiesDiff,
    constraints: constraintsDiff,
  };

  const changedFields = Object.keys(diffs).filter(k => diffs[k].changed);

  const summaryParts = [];
  if (diffs.personality.changed) summaryParts.push('性格/特质/价值观发生变化');
  if (diffs.loyalty.changed) {
    summaryParts.push(`忠诚对象由「${loyA ? (loyA.name || `#${loyA.id}`) : '无'}」变更为「${loyB ? (loyB.name || `#${loyB.id}`) : '无'}」`);
  }
  if (diffs.goals.changed) {
    summaryParts.push(`目标变化（新增${diffs.goals.added.length}、移除${diffs.goals.removed.length}、调整${diffs.goals.modified.length}）`);
  }
  if (diffs.relations.changed) {
    summaryParts.push(`社会关系变化（新增${diffs.relations.added.length}、移除${diffs.relations.removed.length}、调整${diffs.relations.modified.length}）`);
  }
  if (diffs.resources.changed) summaryParts.push(`资源变化（+${diffs.resources.added.length}/-${diffs.resources.removed.length}）`);
  if (diffs.beliefs.changed) {
    summaryParts.push(`已知认知变化（新增${diffs.beliefs.added.length}、移除${diffs.beliefs.removed.length}、调整${diffs.beliefs.modified.length}）`);
  }
  if (diffs.capabilities.changed) summaryParts.push(`能力变化（+${diffs.capabilities.added.length}/-${diffs.capabilities.removed.length}）`);
  if (diffs.constraints.changed) summaryParts.push(`约束变化（+${diffs.constraints.added.length}/-${diffs.constraints.removed.length}）`);

  const leakA = aWrap?.secretLeakCheck || { passed: true, blocked: false, leakedFactIds: [] };
  const leakB = bWrap?.secretLeakCheck || { passed: true, blocked: false, leakedFactIds: [] };
  const secretLeakCheck = {
    passed: Boolean(leakA.passed) && Boolean(leakB.passed),
    blocked: Boolean(leakA.blocked) || Boolean(leakB.blocked),
    snapshotA: leakA,
    snapshotB: leakB,
  };

  return {
    characterId: a.characterId ?? b.characterId ?? null,
    diffs,
    changedFields,
    summary: summaryParts.length ? summaryParts.join('；') : '两次决策输入无实质字段差异',
    secretLeakCheck,
  };
}

/**
 * Deterministic CJK + English action signature normalizer for repetition guard (#70 AC2).
 * Maps semantically equivalent repeated attempts (ignoring punctuation, filler words,
 * politeness particles, and whitespace) to the same canonical signature.
 */
function normalizeActionSignature(actionText, provenance = null) {
  const goalPart = provenance && provenance.goal_id ? `goal:${String(provenance.goal_id).trim().toLowerCase()}` : '';
  let raw = String(actionText || '')
    .toLowerCase()
    .replace(/[，。！？；：、,.!?;:'"“”‘’「」『』（）()【】\[\]\-—…\s]+/g, ' ')
    .trim();

  // Strip common filler words in Chinese and English
  const zhFillers = /(再次|继续|试图|尝试|决定|立刻|马上|强行|悄悄|仍然|还是|准备|打算|想要|去|把|将|给|向|对|的|了|着|过|一下|一番)/g;
  const enFillers = /\b(again|still|try|tries|trying|attempt|attempts|attempting|decide|decides|to|the|a|an|at|in|on|for|with|and|then|immediately)\b/g;
  raw = raw
    .replace(zhFillers, ' ')
    .replace(enFillers, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Normalize common synonyms for crossing/ferry/entering/attacking/asking
  const synonymPairs = [
    [/(强渡|横渡|乘船渡|坐船过|渡过|过河|过江|乘渡船|走渡口|经渡口|闯渡口)/g, '渡口通行'],
    [/(cross ferry|board ferry|use ferry|take ferry|force ferry)/g, 'ferry_cross'],
    [/(闯入|强闯|冲进|硬闯|潜入)/g, '强行进入'],
    [/(借钱|借款|筹钱|筹银|讨钱)/g, '筹款'],
  ];
  for (const [pattern, replacement] of synonymPairs) {
    raw = raw.replace(pattern, replacement);
  }

  const compact = raw.replace(/\s+/g, '').slice(0, 64);
  if (!compact && !goalPart) return 'empty_action';
  return [goalPart, compact].filter(Boolean).join('|');
}

function capDecisionInputSnapshot(snapshot, maxBytes = MAX_DECISION_INPUT_BYTES) {
  if (!snapshot || typeof snapshot !== 'object') return {};
  const serialized = JSON.stringify(snapshot);
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
    return snapshot;
  }
  const trimmed = {
    compiledInput: snapshot.compiledInput || null,
    systemPrompt: typeof snapshot.systemPrompt === 'string'
      ? `${snapshot.systemPrompt.slice(0, 4000)}...(truncated)`
      : '',
    charPrompt: typeof snapshot.charPrompt === 'string'
      ? `${snapshot.charPrompt.slice(0, 2000)}...(truncated)`
      : '',
    secretLeakCheck: snapshot.secretLeakCheck || null,
    truncated: true,
  };
  if (Buffer.byteLength(JSON.stringify(trimmed), 'utf8') <= maxBytes) {
    return trimmed;
  }
  return {
    compiledInput: {
      characterId: snapshot.compiledInput?.characterId ?? null,
      characterName: snapshot.compiledInput?.characterName ?? '',
      personality: text(snapshot.compiledInput?.personality).slice(0, 300),
      loyaltyTarget: snapshot.compiledInput?.loyaltyTarget ?? null,
      goals: (snapshot.compiledInput?.goals || []).slice(0, 10),
      resources: (snapshot.compiledInput?.resources || []).slice(0, 20),
      capabilities: (snapshot.compiledInput?.capabilities || []).slice(0, 10),
      constraints: (snapshot.compiledInput?.constraints || []).slice(0, 10),
    },
    secretLeakCheck: snapshot.secretLeakCheck || null,
    truncated: true,
  };
}

function synthesizeDeterministicDecision(compiledInput, premise) {
  const goals = Array.isArray(compiledInput.goals) ? compiledInput.goals : [];
  const topGoal = goals[0] || null;
  const known = compiledInput.beliefs?.known || [];
  const capabilities = compiledInput.capabilities || [];
  const constraints = compiledInput.constraints || [];
  const loyalty = compiledInput.loyaltyTarget;

  if (!topGoal) {
    return {
      action_type: 'wait',
      public_action: `${compiledInput.characterName}暂未明确紧急目标，决定先观察局势并等待时机。`,
      inner_monologue: '当前没有高优先级有效目标，先保持观望。',
      provenance: {
        goal_id: null,
        epistemic_refs: known.slice(0, 2).map(b => b.fact_key).filter(Boolean),
        capabilities_used: [],
        constraints_respected: constraints.slice(0, 2),
        wait_condition: '等待局势明朗或新线索出现',
        abandon_reason: '',
      },
    };
  }

  const factHint = known.length ? `结合已知信息「${known[0].belief_claim || known[0].fact_key}」` : '结合当前局势';
  const loyaltyHint = loyalty ? `，顾及对「${loyalty.name}」的忠诚` : '';
  const capHint = capabilities.length ? `，运用「${capabilities[0]}」` : '';
  return {
    action_type: 'act',
    public_action: `${compiledInput.characterName}${factHint}${loyaltyHint}${capHint}，优先推进目标「${topGoal.title}」${premise ? `（情境：${premise.slice(0, 40)}）` : ''}。`,
    inner_monologue: `最高优先级目标是「${topGoal.title}」(priority=${topGoal.priority})，必须围绕它行动。`,
    provenance: {
      goal_id: topGoal.item_id,
      epistemic_refs: known.slice(0, 3).map(b => b.fact_key).filter(Boolean),
      capabilities_used: capabilities.slice(0, 2),
      constraints_respected: constraints.slice(0, 2),
      wait_condition: '',
      abandon_reason: '',
    },
  };
}

/**
 * Counterfactual decision comparison runner (#70 AC3).
 * Compiles baseline and perturbed variant inputs on the same read-only world snapshot,
 * obtains decisions (via injected headlessRunner or deterministic offline synthesizer),
 * verifies disclosure safety, persists to simulation_counterfactual_diffs, and returns
 * an explainable diff report. Zero-Auto-Canon: never mutates canonical tables.
 */
async function runCounterfactualDiff(options = {}) {
  const conn = options.db || defaultDb;
  const { DomainError: DE } = loadErrors();
  const bid = parsePositiveInt(options.bookId ?? options.book_id);
  const targetCharacterId = parsePositiveInt(options.targetCharacterId ?? options.target_character_id);
  if (!bid) throw new DE('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  if (!targetCharacterId) throw new DE('VALIDATION_ERROR', 'targetCharacterId 必须是正整数', 400, { field: 'targetCharacterId' });

  const charRow = conn.get(
    'SELECT id, book_id, name, role, intro, personality, background, note, archived_at FROM characters WHERE id = ? AND book_id = ?',
    [targetCharacterId, bid]
  );
  if (!charRow) {
    throw new DE('CHARACTER_NOT_FOUND', `目标人物 ${targetCharacterId} 不存在或不属于书籍 ${bid}`, 404);
  }

  const branchId = parseNumericBranchId(options.branchId ?? options.branch_id);
  const asOfChapter = parsePositiveInt(options.asOfChapter ?? options.as_of_chapter ?? options.chapterId);
  const storyTimeOrder = parseOptionalFiniteNumber(options.storyTimeOrder ?? options.story_time_order);
  const premise = text(options.premise);
  const perturbation = options.perturbation && typeof options.perturbation === 'object' ? options.perturbation : {};
  const participantIds = Array.isArray(options.participantIds ?? options.participant_ids)
    ? (options.participantIds ?? options.participant_ids).map(parsePositiveInt).filter(Boolean)
    : [targetCharacterId];

  const baselineCompiled = compileCharacterDecisionInput(conn, bid, charRow, {
    premise,
    branchId,
    asOfChapter,
    storyTimeOrder,
    proactiveMode: true,
  });

  const variantCompiled = compileCharacterDecisionInput(conn, bid, charRow, {
    premise,
    branchId,
    asOfChapter,
    storyTimeOrder,
    proactiveMode: true,
    overrides: perturbation,
  });

  const inputDiff = diffDecisionInputs(baselineCompiled, variantCompiled);

  const runner = typeof options.headlessRunner === 'function' ? options.headlessRunner : null;
  const parseDecision = (rawText, compiled) => {
    const raw = String(rawText || '').trim();
    let parsed = null;
    try {
      const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const first = cleaned.indexOf('{');
      const last = cleaned.lastIndexOf('}');
      if (first >= 0 && last > first) parsed = JSON.parse(cleaned.slice(first, last + 1));
    } catch (_) {
      parsed = null;
    }
    if (parsed && typeof parsed === 'object') {
      const prov = parsed.provenance && typeof parsed.provenance === 'object' ? parsed.provenance : {};
      return {
        action_type: text(parsed.action_type || parsed.actionType) || 'act',
        public_action: text(parsed.public_action || parsed.publicAction || raw),
        inner_monologue: text(parsed.inner_monologue || parsed.innerMonologue),
        provenance: {
          goal_id: prov.goal_id ?? prov.goalId ?? null,
          epistemic_refs: Array.isArray(prov.epistemic_refs) ? prov.epistemic_refs : [],
          capabilities_used: Array.isArray(prov.capabilities_used) ? prov.capabilities_used : [],
          constraints_respected: Array.isArray(prov.constraints_respected) ? prov.constraints_respected : [],
          wait_condition: text(prov.wait_condition),
          abandon_reason: text(prov.abandon_reason),
        },
      };
    }
    return synthesizeDeterministicDecision(compiled.compiledInput, premise);
  };

  const evaluateDecision = async (label, compiled) => {
    let decision;
    if (runner) {
      const userPrompt = [
        premise ? `【当前场景前提】${premise}` : '【当前为主动议程场景】请依据你的有效目标、已知信息与约束作出本回合决策。',
        `【反事实对照分支】${label}`,
        `请以「${compiled.characterName}」的身份输出 JSON 决策（含 action_type、public_action、inner_monologue、provenance）。`,
      ].join('\n\n');
      const res = await runner(
        [{ role: 'user', content: userPrompt }],
        {
          role: 'character',
          systemPrompt: compiled.systemPrompt,
          toolProfile: 'character',
          autonomyMode: 'sandbox',
          viewerCharacterId: targetCharacterId,
          epistemicMode: 'pov',
          chapterId: asOfChapter,
          branchId,
          storyTimeOrder,
          counterfactualVariant: label,
          compiledInput: compiled.compiledInput,
        },
        { bookId: bid, viewerCharacterId: targetCharacterId, counterfactualVariant: label }
      );
      decision = parseDecision(res?.finalContent || res?.text || '', compiled);
    } else {
      decision = synthesizeDeterministicDecision(compiled.compiledInput, premise);
    }

    const peerIds = participantIds.filter(id => id !== targetCharacterId);
    const gate = await disclosureGate.verifyDisclosure(bid, targetCharacterId, decision.public_action, {
      chapterId: asOfChapter ?? undefined,
      storyTimeOrder: storyTimeOrder ?? undefined,
      branchId: branchId ?? undefined,
      listenerCharacterIds: peerIds,
    });
    return {
      ...decision,
      action_signature: normalizeActionSignature(decision.public_action, decision.provenance),
      disclosure: {
        passed: Boolean(gate.passed),
        blocked: Boolean(gate.blocked),
        leakedFactIds: Array.isArray(gate.leakedFactIds) ? gate.leakedFactIds : [],
      },
    };
  };

  const baselineDecision = await evaluateDecision('baseline', baselineCompiled);
  const variantDecision = await evaluateDecision('variant', variantCompiled);

  const actionTypeChanged = baselineDecision.action_type !== variantDecision.action_type;
  const goalChanged = (baselineDecision.provenance?.goal_id ?? null) !== (variantDecision.provenance?.goal_id ?? null);
  const actionChanged = baselineDecision.action_signature !== variantDecision.action_signature
    || baselineDecision.public_action !== variantDecision.public_action;

  const decisionDiff = {
    changed: actionTypeChanged || goalChanged || actionChanged,
    actionTypeChanged,
    goalChanged,
    actionChanged,
    before: {
      action_type: baselineDecision.action_type,
      goal_id: baselineDecision.provenance?.goal_id ?? null,
      public_action: baselineDecision.public_action,
      action_signature: baselineDecision.action_signature,
    },
    after: {
      action_type: variantDecision.action_type,
      goal_id: variantDecision.provenance?.goal_id ?? null,
      public_action: variantDecision.public_action,
      action_signature: variantDecision.action_signature,
    },
  };

  const explanationParts = [];
  if (inputDiff.changedFields.length) {
    explanationParts.push(`输入扰动涉及：${inputDiff.summary}`);
  } else {
    explanationParts.push('输入扰动未引起显著决策输入变化');
  }
  if (decisionDiff.changed) {
    const details = [];
    if (goalChanged) details.push(`主导目标从 ${decisionDiff.before.goal_id || '无'} 变为 ${decisionDiff.after.goal_id || '无'}`);
    if (actionTypeChanged) details.push(`行动类型从 ${decisionDiff.before.action_type} 变为 ${decisionDiff.after.action_type}`);
    if (actionChanged) details.push('具体行动方案发生改变');
    explanationParts.push(`决策变化：${details.join('，')}`);
  } else {
    explanationParts.push('决策结果保持一致');
  }
  const explanation = explanationParts.join('；');

  const secretLeakCheck = {
    passed: Boolean(inputDiff.secretLeakCheck.passed)
      && Boolean(baselineDecision.disclosure.passed)
      && Boolean(variantDecision.disclosure.passed),
    blocked: Boolean(inputDiff.secretLeakCheck.blocked)
      || Boolean(baselineDecision.disclosure.blocked)
      || Boolean(variantDecision.disclosure.blocked),
    inputCheck: inputDiff.secretLeakCheck,
    baselineDisclosure: baselineDecision.disclosure,
    variantDisclosure: variantDecision.disclosure,
  };

  let diffId = null;
  try {
    const hasTable = Boolean(conn.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'simulation_counterfactual_diffs'"));
    if (hasTable) {
      const res = conn.run(
        `INSERT INTO simulation_counterfactual_diffs
         (book_id, base_snapshot_json, perturbation_json, baseline_decision_json, variant_decision_json, diff_json, explanation, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          bid,
          JSON.stringify(capDecisionInputSnapshot({
            compiledInput: baselineCompiled.compiledInput,
            secretLeakCheck: baselineCompiled.secretLeakCheck,
          })),
          JSON.stringify(perturbation),
          JSON.stringify(baselineDecision),
          JSON.stringify(variantDecision),
          JSON.stringify({ inputDiff, decisionDiff }),
          explanation,
          new Date().toISOString(),
        ]
      );
      diffId = Number(res.lastInsertRowid);
    }
  } catch (_) {
    // Best-effort persistence
  }

  return {
    diffId,
    targetCharacterId,
    baseline: {
      compiledInput: baselineCompiled.compiledInput,
      decision: baselineDecision,
    },
    variant: {
      compiledInput: variantCompiled.compiledInput,
      decision: variantDecision,
    },
    inputDiff,
    decisionDiff,
    explanation,
    secretLeakCheck,
  };
}

module.exports = {
  MAX_DECISION_INPUT_BYTES,
  ATTRIBUTED_STATUS_LABELS,
  syncAdoptedSimulationSessions,
  compileCharacterDecisionInput,
  buildCharacterSystemPrompt,
  formatBdiBlock,
  diffDecisionInputs,
  normalizeActionSignature,
  capDecisionInputSnapshot,
  runCounterfactualDiff,
};
