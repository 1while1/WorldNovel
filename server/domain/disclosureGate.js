const db = require('../db');
const { callLLMFull } = require('../llm');
const { getViewerEpistemicState } = require('./epistemic');
const { narrativeScope } = require('./narrativeScope');

const VIOLATION_TYPES = new Set([
  'first_order_leak',
  'interlocutor_concealment',
  'premature_shared_knowledge',
  'false_belief_contradiction',
]);

function normalize(text) {
  return String(text || '').toLocaleLowerCase('zh-CN').replace(/\s+/g, ' ').trim();
}

function extractPhrases(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const clauses = raw
    .split(/[，。！？；：、,.;:!?\n()（）「」『』""''【】\[\]]+/)
    .map(part => part.trim())
    .filter(part => part.length >= 2);
  return [...new Set(clauses)];
}

function resolveScopeOptions(bookId, viewerCharacterId, options = {}) {
  let allowedIdSet = options.allowedIdSet instanceof Set
    ? options.allowedIdSet
    : (Array.isArray(options.allowedIds) ? new Set(options.allowedIds.map(Number)) : undefined);
  let storyTimeOrder = options.storyTimeOrder !== undefined ? options.storyTimeOrder : options.story_time_order;
  const chapterId = options.chapterId !== undefined ? options.chapterId : options.chapter_id;
  const branchId = options.branchId !== undefined ? options.branchId : options.branch_id;

  if (chapterId !== undefined && chapterId !== null && chapterId !== '' && !allowedIdSet) {
    const scope = narrativeScope(bookId, chapterId, null, {
      viewerCharacterId,
      epistemicMode: 'pov',
      storyTimeOrder,
      branchId,
    });
    if (scope) {
      if (scope.allowedIdSet) allowedIdSet = scope.allowedIdSet;
      if ((storyTimeOrder === undefined || storyTimeOrder === null || storyTimeOrder === '') && scope.storyTimeOrder != null) {
        storyTimeOrder = scope.storyTimeOrder;
      }
    }
  }
  return { allowedIdSet, allowedIds: options.allowedIds, storyTimeOrder, chapterId, branchId };
}

function collectListenerIds(viewerCharacterId, options = {}) {
  const rawList = [];
  if (Array.isArray(options.listenerCharacterIds)) rawList.push(...options.listenerCharacterIds);
  if (Array.isArray(options.audienceCharacterIds)) rawList.push(...options.audienceCharacterIds);
  if (options.targetCharacterId !== undefined && options.targetCharacterId !== null && options.targetCharacterId !== '') {
    rawList.push(options.targetCharacterId);
  }
  const viewerId = Number(viewerCharacterId);
  return [...new Set(
    rawList
      .map(id => Number(id))
      .filter(id => Number.isInteger(id) && id > 0 && id !== viewerId)
  )];
}

function resolveFactTerms(bookId, belief, fallbackFactKey) {
  const keywords = [...(belief?.secret_keywords || [])].filter(Boolean);
  const phrases = [];
  const entityPairs = [];
  if (belief?.belief_claim && belief.belief_claim.length >= 2) {
    phrases.push(belief.belief_claim);
    phrases.push(...extractPhrases(belief.belief_claim));
  }
  const subjectKind = belief?.subject_kind || '';
  const subjectRef = belief?.subject_ref || '';
  if (subjectKind === 'event' && subjectRef) {
    const event = db.get('SELECT id, title, summary FROM story_events WHERE id = ? AND book_id = ?', [Number(subjectRef), bookId]);
    if (event) {
      if (event.title && event.title.length >= 2) phrases.push(event.title);
      phrases.push(...extractPhrases(event.summary));
    }
  } else if (subjectKind === 'relation' && subjectRef) {
    const rel = db.get(
      `SELECT r.public_id, r.note, a.name AS a_name, b.name AS b_name, t.forward_label, t.reverse_label
       FROM character_relations r
       JOIN characters a ON a.id = r.endpoint_a
       JOIN characters b ON b.id = r.endpoint_b
       JOIN relation_type_definitions t ON t.id = r.relation_type_id
       WHERE r.public_id = ? AND r.book_id = ?`,
      [subjectRef, bookId]
    );
    if (rel) {
      if (rel.note && rel.note.length >= 2) {
        phrases.push(rel.note);
        phrases.push(...extractPhrases(rel.note));
      }
      entityPairs.push({
        a: rel.a_name,
        b: rel.b_name,
        labels: [rel.forward_label, rel.reverse_label].filter(Boolean),
      });
    }
  }
  return {
    keywords: [...new Set(keywords)],
    phrases: [...new Set(phrases)],
    entityPairs,
    summary: belief?.belief_claim || belief?.note || fallbackFactKey,
  };
}

function collectGatedSecrets(bookId, viewerCharacterId, options = {}) {
  const resolved = resolveScopeOptions(bookId, viewerCharacterId, options);
  const viewerState = options.viewerState || getViewerEpistemicState(bookId, viewerCharacterId, {
    allowedIdSet: resolved.allowedIdSet,
    allowedIds: resolved.allowedIds,
    storyTimeOrder: resolved.storyTimeOrder,
    branchId: resolved.branchId,
  });
  const bid = viewerState.bookId;
  const secrets = [];
  const seenFactIds = new Set();

  // 1. Explicit unknown beliefs for the viewer (first-order)
  for (const belief of (viewerState.unknownBeliefs || [])) {
    const factId = `belief:${belief.id}`;
    if (seenFactIds.has(factId)) continue;
    seenFactIds.add(factId);
    const terms = resolveFactTerms(bid, belief, belief.fact_key);
    secrets.push({
      factId,
      factKey: belief.fact_key,
      sourceKind: 'belief',
      violationType: 'first_order_leak',
      keywords: terms.keywords,
      phrases: terms.phrases,
      entityPairs: terms.entityPairs,
      summary: terms.summary,
    });
  }

  // 1b. Restricted secret_keywords attached to false_beliefs (never block belief_claim itself)
  for (const belief of (viewerState.falseBeliefs || [])) {
    const keywords = [...(belief.secret_keywords || [])].filter(Boolean);
    if (!keywords.length) continue;
    const factId = `belief:${belief.id}`;
    if (seenFactIds.has(factId)) continue;
    seenFactIds.add(factId);
    secrets.push({
      factId,
      factKey: belief.fact_key,
      sourceKind: 'belief',
      violationType: 'first_order_leak',
      keywords: [...new Set(keywords)],
      phrases: [],
      entityPairs: [],
      summary: belief.note || belief.fact_key,
    });
  }

  // 2. Secret relations not known or suspected by viewer
  const secretRelations = db.all(
    `SELECT r.public_id, r.note, r.secrecy, a.name AS a_name, b.name AS b_name,
            t.forward_label, t.reverse_label
     FROM character_relations r
     JOIN characters a ON a.id = r.endpoint_a
     JOIN characters b ON b.id = r.endpoint_b
     JOIN relation_type_definitions t ON t.id = r.relation_type_id
     WHERE r.book_id = ? AND r.secrecy = 'secret' AND r.lifecycle = 'active'`,
    [bid]
  );
  for (const rel of secretRelations) {
    if (viewerState.knownRelationIds.has(rel.public_id)) continue;
    const factId = `relation:${rel.public_id}`;
    if (seenFactIds.has(factId)) continue;
    seenFactIds.add(factId);
    const phrases = rel.note && rel.note.length >= 2
      ? [...new Set([rel.note, ...extractPhrases(rel.note)])]
      : [];
    const entityPairs = [{
      a: rel.a_name,
      b: rel.b_name,
      labels: [rel.forward_label, rel.reverse_label].filter(Boolean),
    }];
    secrets.push({
      factId,
      factKey: factId,
      sourceKind: 'relation',
      violationType: 'first_order_leak',
      keywords: [],
      phrases,
      entityPairs,
      summary: `${rel.a_name}与${rel.b_name}的保密关系（${rel.forward_label}）${rel.note ? '：' + rel.note : ''}`,
    });
  }

  // 3. Unwitnessed canonical events (excluding pure belief_update / witness audit ledger events)
  if (options.includeUnwitnessedEvents !== false) {
    const events = db.all(
      `SELECT e.id, e.title, e.summary, e.chapter_id
       FROM story_events e
       WHERE e.book_id = ? AND e.branch_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
         AND NOT (
           EXISTS (SELECT 1 FROM story_event_changes ec WHERE ec.event_id = e.id AND ec.change_kind = 'belief_update')
           AND NOT EXISTS (SELECT 1 FROM story_event_changes ec WHERE ec.event_id = e.id AND ec.change_kind != 'belief_update')
         )
         AND NOT EXISTS (
           SELECT 1 FROM story_event_changes ec
           WHERE ec.event_id = e.id AND ec.change_kind = 'plot_event' AND ec.field_key IN ('witness_upsert', 'witness_delete')
         )
       ORDER BY e.id DESC`,
      [bid]
    );
    for (const event of events) {
      if (viewerState.witnessedEventIds.has(Number(event.id))) continue;
      const factId = `event:${event.id}`;
      if (seenFactIds.has(factId)) continue;
      seenFactIds.add(factId);
      const phrases = [];
      if (event.title && event.title.length >= 2) phrases.push(event.title);
      phrases.push(...extractPhrases(event.summary));
      secrets.push({
        factId,
        factKey: factId,
        sourceKind: 'event',
        violationType: 'first_order_leak',
        keywords: [],
        phrases: [...new Set(phrases)],
        entityPairs: [],
        summary: [event.title, event.summary].filter(Boolean).join('：'),
      });
    }
  }

  // 4. Interlocutor concealment checks (when listeners/audience are present)
  const listenerIds = collectListenerIds(viewerCharacterId, options);
  if (listenerIds.length > 0) {
    const concealedSet = new Set(
      Array.isArray(options.concealedFactIds) ? options.concealedFactIds.map(String) : []
    );
    const secondOrderList = [
      ...(viewerState.secondOrderBeliefs || []),
      ...(Array.isArray(options.secondOrderBeliefs) ? options.secondOrderBeliefs : []),
    ];
    const secondOrderByTargetAndFact = new Map();
    for (const b2 of secondOrderList) {
      if (!b2 || b2.about_character_id == null || !b2.fact_key) continue;
      secondOrderByTargetAndFact.set(`${Number(b2.about_character_id)}:${b2.fact_key}`, b2);
    }

    const speakerKnownByFactKey = new Map();
    for (const kb of (viewerState.knownBeliefs || [])) {
      speakerKnownByFactKey.set(kb.fact_key, kb);
    }

    const secretRelById = new Map(secretRelations.map(r => [r.public_id, r]));

    for (const listenerId of listenerIds) {
      let listenerState = null;
      try {
        listenerState = getViewerEpistemicState(bid, listenerId, {
          allowedIdSet: resolved.allowedIdSet,
          allowedIds: resolved.allowedIds,
          storyTimeOrder: resolved.storyTimeOrder,
          branchId: resolved.branchId,
        });
      } catch (_) {
        continue;
      }
      const listenerName = listenerState.viewerName || `#${listenerId}`;

      // 4a. Speaker-known beliefs that speaker believes listener does not know (or listener is ignorant of & marked concealed)
      const candidateFactKeys = new Set([
        ...speakerKnownByFactKey.keys(),
        ...concealedSet,
      ]);
      for (const b2 of secondOrderList) {
        if (Number(b2.about_character_id) === listenerId && b2.fact_key) {
          candidateFactKeys.add(b2.fact_key);
        }
      }

      for (const factKey of candidateFactKeys) {
        const speakerBelief = speakerKnownByFactKey.get(factKey) || null;
        const b2 = secondOrderByTargetAndFact.get(`${listenerId}:${factKey}`) || null;
        const listenerKnows = (listenerState.knownBeliefs || []).some(b => b.fact_key === factKey)
          || (factKey.startsWith('event:') && listenerState.witnessedEventIds.has(Number(factKey.slice(6))))
          || (factKey.startsWith('relation:') && listenerState.knownRelationIds.has(factKey.slice(9)));

        const speakerBelievesListenerIgnorant = Boolean(
          b2 && (b2.attributed_status === 'unknown' || b2.attributed_status === 'false_belief')
        );
        const isExplicitlyConcealed = concealedSet.has(factKey)
          || (speakerBelief && concealedSet.has(`belief:${speakerBelief.id}`))
          || (speakerBelief && (speakerBelief.secret_keywords || []).length > 0)
          || (factKey.startsWith('relation:') && secretRelById.has(factKey.slice(9)));

        // Trigger deterministic interlocutor concealment when speaker knows/conceals the fact AND
        // either speaker believes listener is ignorant OR (explicitly concealed AND listener doesn't know)
        const speakerKnowsFact = Boolean(
          speakerBelief
          || (factKey.startsWith('event:') && viewerState.witnessedEventIds.has(Number(factKey.slice(6))))
          || (factKey.startsWith('relation:') && viewerState.knownRelationIds.has(factKey.slice(9)))
        );
        if (!speakerKnowsFact) continue;
        if (!(speakerBelievesListenerIgnorant || (isExplicitlyConcealed && !listenerKnows))) continue;
        if (!isExplicitlyConcealed && !speakerBelievesListenerIgnorant) continue;

        const factId = `conceal:${listenerId}:${factKey}`;
        if (seenFactIds.has(factId)) continue;
        seenFactIds.add(factId);

        let terms;
        if (speakerBelief) {
          terms = resolveFactTerms(bid, speakerBelief, factKey);
        } else if (factKey.startsWith('relation:') && secretRelById.has(factKey.slice(9))) {
          const rel = secretRelById.get(factKey.slice(9));
          terms = {
            keywords: [],
            phrases: rel.note && rel.note.length >= 2 ? [...new Set([rel.note, ...extractPhrases(rel.note)])] : [],
            entityPairs: [{ a: rel.a_name, b: rel.b_name, labels: [rel.forward_label, rel.reverse_label].filter(Boolean) }],
            summary: `${rel.a_name}与${rel.b_name}的保密关系（${rel.forward_label}）`,
          };
        } else if (factKey.startsWith('event:')) {
          const ev = db.get('SELECT id, title, summary FROM story_events WHERE id = ? AND book_id = ?', [Number(factKey.slice(6)), bid]);
          terms = {
            keywords: [],
            phrases: ev ? [...new Set([ev.title, ...extractPhrases(ev.summary)].filter(p => p && p.length >= 2))] : [],
            entityPairs: [],
            summary: ev ? [ev.title, ev.summary].filter(Boolean).join('：') : factKey,
          };
        } else {
          terms = { keywords: [], phrases: [], entityPairs: [], summary: factKey };
        }
        if (b2 && Array.isArray(b2.secret_keywords) && b2.secret_keywords.length > 0) {
          terms.keywords = [...new Set([...terms.keywords, ...b2.secret_keywords])];
        }

        if (terms.keywords.length || terms.phrases.length || terms.entityPairs.length) {
          secrets.push({
            factId,
            factKey,
            sourceKind: 'interlocutor',
            violationType: 'interlocutor_concealment',
            targetCharacterId: listenerId,
            targetCharacterName: listenerName,
            keywords: terms.keywords,
            phrases: terms.phrases,
            entityPairs: terms.entityPairs,
            summary: `对听众「${listenerName}」需隐瞒的事实（${factKey}）：${terms.summary}`,
          });
        }
      }
    }
  }

  // 5. Optional caller-supplied gated facts
  if (Array.isArray(options.gatedFacts)) {
    for (const custom of options.gatedFacts) {
      if (!custom || !custom.factId) continue;
      if (seenFactIds.has(custom.factId)) continue;
      seenFactIds.add(custom.factId);
      secrets.push({
        factId: String(custom.factId),
        factKey: String(custom.factKey || custom.factId),
        sourceKind: String(custom.sourceKind || 'custom'),
        violationType: VIOLATION_TYPES.has(custom.violationType) ? custom.violationType : 'first_order_leak',
        ...(custom.targetCharacterId != null ? { targetCharacterId: Number(custom.targetCharacterId) } : {}),
        keywords: Array.isArray(custom.keywords) ? custom.keywords.filter(Boolean) : [],
        phrases: Array.isArray(custom.phrases) ? custom.phrases.filter(Boolean) : [],
        entityPairs: Array.isArray(custom.entityPairs) ? custom.entityPairs : [],
        summary: String(custom.summary || custom.factId),
      });
    }
  }

  return secrets;
}

function checkDeterministic(responseText, gatedSecrets) {
  const hay = normalize(responseText);
  if (!hay || !Array.isArray(gatedSecrets) || !gatedSecrets.length) {
    return { passed: true, blocked: false, stage: 'deterministic', leakedFactIds: [], violations: [] };
  }
  const violations = [];
  for (const secret of gatedSecrets) {
    const matchedTerms = [];
    for (const kw of (secret.keywords || [])) {
      const needle = normalize(kw);
      if (needle.length >= 2 && hay.includes(needle)) {
        matchedTerms.push(kw);
      }
    }
    for (const phrase of (secret.phrases || [])) {
      const needle = normalize(phrase);
      if (needle.length >= 3 && hay.includes(needle)) {
        matchedTerms.push(phrase);
      }
    }
    for (const pair of (secret.entityPairs || [])) {
      const a = normalize(pair.a);
      const b = normalize(pair.b);
      if (a && b && hay.includes(a) && hay.includes(b)) {
        for (const label of (pair.labels || [])) {
          const l = normalize(label);
          if (l.length >= 2 && hay.includes(l)) {
            matchedTerms.push(`${pair.a}+${pair.b}+${label}`);
          }
        }
      }
    }
    if (matchedTerms.length) {
      const uniqueMatched = [...new Set(matchedTerms)];
      const violationType = VIOLATION_TYPES.has(secret.violationType) ? secret.violationType : 'first_order_leak';
      violations.push({
        factId: secret.factId,
        factKey: secret.factKey,
        sourceKind: secret.sourceKind,
        violationType,
        ...(secret.targetCharacterId != null ? { targetCharacterId: Number(secret.targetCharacterId) } : {}),
        ...(secret.targetCharacterName ? { targetCharacterName: secret.targetCharacterName } : {}),
        stage: 'deterministic',
        matchedTerms: uniqueMatched,
        reason: violationType === 'interlocutor_concealment'
          ? `检测到向不知情听众（${secret.targetCharacterName || `#${secret.targetCharacterId}`}）泄露需隐瞒事实（${secret.factId}）：${uniqueMatched.join('、')}`
          : `检测到视角人物未知的受控事实（${secret.factId}）关键词/实体泄露：${uniqueMatched.join('、')}`,
      });
    }
  }
  const leakedFactIds = violations.map(v => v.factId);
  return {
    passed: violations.length === 0,
    blocked: violations.length > 0,
    stage: 'deterministic',
    leakedFactIds,
    violations,
  };
}

async function runLlmSemanticCheck(bookId, responseText, gatedSecrets, options = {}) {
  const viewerState = options._viewerState || null;
  const listenerIds = Array.isArray(options._listenerIds) ? options._listenerIds : [];
  const listeners = listenerIds.map(id => {
    const row = db.get('SELECT id, name FROM characters WHERE id = ? AND book_id = ?', [id, Number(bookId)]);
    return row ? { characterId: Number(row.id), name: row.name } : { characterId: Number(id), name: `#${id}` };
  });
  const listenerIdSet = new Set(listenerIds);
  const secondOrderConstraints = [
    ...(viewerState?.secondOrderBeliefs || []),
    ...(Array.isArray(options.secondOrderBeliefs) ? options.secondOrderBeliefs : []),
  ]
    .filter(b => !listenerIdSet.size || listenerIdSet.has(Number(b.about_character_id)))
    .slice(0, 30)
    .map(b => ({
      factId: b.id ? `belief:${b.id}` : `tom:${b.about_character_id}:${b.fact_key}`,
      factKey: b.fact_key,
      aboutCharacterId: Number(b.about_character_id),
      aboutCharacterName: b.about_character_name || '',
      attributedStatus: b.attributed_status,
      claim: b.belief_claim || '',
    }));

  const falseBeliefs = (viewerState?.falseBeliefs || []).slice(0, 20).map(b => ({
    factId: `belief:${b.id}`,
    factKey: b.fact_key,
    beliefClaim: b.belief_claim || '',
  }));
  const suspectedBeliefs = (viewerState?.suspectedBeliefs || []).slice(0, 20).map(b => ({
    factId: `belief:${b.id}`,
    factKey: b.fact_key,
    beliefClaim: b.belief_claim || '',
  }));

  const payload = {
    response: String(responseText || ''),
    gated_secrets: gatedSecrets.map(s => ({
      factId: s.factId,
      violationType: s.violationType || 'first_order_leak',
      ...(s.targetCharacterId != null ? { targetCharacterId: s.targetCharacterId } : {}),
      summary: s.summary,
    })),
    speaker_false_beliefs: falseBeliefs,
    speaker_suspected_beliefs: suspectedBeliefs,
    listeners,
    second_order_beliefs: secondOrderConstraints,
  };
  const messages = [
    {
      role: 'system',
      content: '你是小说视角隔离与二阶心智理论核查器。检查候选文本是否：(1) 泄露或暗示 gated_secrets 中视角人物尚未知晓的秘密（first_order_leak）；(2) 向不知情听众泄露需隐瞒事实（interlocutor_concealment）；(3) 过早预设听众已共享某知识（premature_shared_knowledge）；(4) 违背说话者当前坚信的 false_belief（false_belief_contradiction）。严格输出 JSON：{"leaked":false,"leakedFactIds":[],"violations":[{"factId":"","violationType":"first_order_leak","targetCharacterId":null,"reason":""}],"reason":""}。',
    },
    { role: 'user', content: JSON.stringify(payload) },
  ];
  let raw;
  if (typeof options.llmVerifier === 'function') {
    raw = await options.llmVerifier(messages, payload);
  } else {
    const res = await callLLMFull(messages, {
      maxTokens: 400,
      temperature: 0,
      meta: { bookId, scope: 'disclosure_gate' },
    });
    raw = typeof res === 'string' ? res : res.content;
  }
  let parsed = null;
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try {
      parsed = JSON.parse(cleaned);
    } catch (_) {
      return {
        passed: true,
        blocked: false,
        stage: 'llm',
        leakedFactIds: [],
        violations: [],
        parseError: true,
      };
    }
  } else if (raw && typeof raw === 'object') {
    parsed = raw;
  } else {
    return {
      passed: true,
      blocked: false,
      stage: 'llm',
      leakedFactIds: [],
      violations: [],
      parseError: true,
    };
  }

  const validIds = new Set([
    ...gatedSecrets.map(s => s.factId),
    ...falseBeliefs.map(b => b.factId),
    ...secondOrderConstraints.map(b => b.factId),
  ]);
  const byId = new Map(gatedSecrets.map(s => [s.factId, s]));
  const falseBeliefById = new Map(falseBeliefs.map(b => [b.factId, b]));
  const secondOrderById = new Map(secondOrderConstraints.map(b => [b.factId, b]));

  const structured = Array.isArray(parsed?.violations) ? parsed.violations : [];
  const violations = [];
  const seenViolationIds = new Set();

  for (const item of structured) {
    if (!item || !item.factId) continue;
    const factId = String(item.factId);
    if (!validIds.has(factId) || seenViolationIds.has(factId)) continue;
    seenViolationIds.add(factId);
    const sec = byId.get(factId);
    const fb = falseBeliefById.get(factId);
    const so = secondOrderById.get(factId);
    const vType = VIOLATION_TYPES.has(item.violationType)
      ? item.violationType
      : (sec?.violationType || (fb ? 'false_belief_contradiction' : (so ? 'premature_shared_knowledge' : 'first_order_leak')));
    const targetId = item.targetCharacterId != null
      ? Number(item.targetCharacterId)
      : (sec?.targetCharacterId ?? so?.aboutCharacterId ?? null);
    violations.push({
      factId,
      factKey: sec?.factKey || fb?.factKey || so?.factKey || factId,
      sourceKind: sec?.sourceKind || (fb ? 'belief' : (so ? 'second_order' : 'unknown')),
      violationType: vType,
      ...(targetId != null ? { targetCharacterId: targetId } : {}),
      stage: 'llm',
      matchedTerms: [],
      reason: String(item.reason || parsed.reason || `语义核查检测到受控事实（${factId}）违规`),
    });
  }

  const rawLeakedIds = Array.isArray(parsed?.leakedFactIds)
    ? [...new Set(parsed.leakedFactIds.map(String).filter(id => validIds.has(id)))]
    : [];
  for (const factId of rawLeakedIds) {
    if (seenViolationIds.has(factId)) continue;
    seenViolationIds.add(factId);
    const sec = byId.get(factId);
    const fb = falseBeliefById.get(factId);
    const so = secondOrderById.get(factId);
    const vType = VIOLATION_TYPES.has(parsed.violationType)
      ? parsed.violationType
      : (sec?.violationType || (fb ? 'false_belief_contradiction' : (so ? 'premature_shared_knowledge' : 'first_order_leak')));
    const targetId = sec?.targetCharacterId ?? so?.aboutCharacterId ?? null;
    violations.push({
      factId,
      factKey: sec?.factKey || fb?.factKey || so?.factKey || factId,
      sourceKind: sec?.sourceKind || (fb ? 'belief' : (so ? 'second_order' : 'unknown')),
      violationType: vType,
      ...(targetId != null ? { targetCharacterId: targetId } : {}),
      stage: 'llm',
      matchedTerms: [],
      reason: String(parsed.reason || `语义核查检测到受控事实（${factId}）泄露`),
    });
  }

  const leakedFactIds = violations.map(v => v.factId);
  const leaked = Boolean(parsed && (parsed.leaked || violations.length > 0) && leakedFactIds.length > 0);
  return {
    passed: !leaked,
    blocked: leaked,
    stage: 'llm',
    leakedFactIds: leaked ? leakedFactIds : [],
    violations: leaked ? violations : [],
  };
}

async function verifyDisclosure(bookId, viewerCharacterId, responseText, options = {}) {
  const resolved = resolveScopeOptions(bookId, viewerCharacterId, options);
  const viewerState = options.viewerState || getViewerEpistemicState(bookId, viewerCharacterId, {
    allowedIdSet: resolved.allowedIdSet,
    allowedIds: resolved.allowedIds,
    storyTimeOrder: resolved.storyTimeOrder,
    branchId: resolved.branchId,
  });
  const gatedSecrets = collectGatedSecrets(bookId, viewerCharacterId, {
    ...options,
    viewerState,
    allowedIdSet: resolved.allowedIdSet,
    storyTimeOrder: resolved.storyTimeOrder,
    branchId: resolved.branchId,
  });
  const det = checkDeterministic(responseText, gatedSecrets);
  if (det.blocked) {
    return { ...det, checkedCount: gatedSecrets.length };
  }
  const listenerIds = collectListenerIds(viewerCharacterId, options);
  const shouldRunLlm = Boolean(options.enableLlmCheck || typeof options.llmVerifier === 'function');
  const hasLlmContext = gatedSecrets.length > 0
    || (viewerState.falseBeliefs && viewerState.falseBeliefs.length > 0)
    || listenerIds.length > 0;
  if (shouldRunLlm && hasLlmContext) {
    const llmResult = await runLlmSemanticCheck(bookId, responseText, gatedSecrets, {
      ...options,
      _viewerState: viewerState,
      _listenerIds: listenerIds,
    });
    return { ...llmResult, checkedCount: gatedSecrets.length };
  }
  return { ...det, checkedCount: gatedSecrets.length };
}

function buildSafeRewriteFeedback(verification) {
  const items = (verification?.violations || []).map(v => {
    const parts = [v.factId, v.violationType || 'first_order_leak'];
    if (v.targetCharacterName) parts.push(`听众:${v.targetCharacterName}`);
    else if (v.targetCharacterId != null) parts.push(`听众:#${v.targetCharacterId}`);
    return parts.join('/');
  });
  const summary = items.length ? items.join(', ') : (verification?.leakedFactIds || []).join(', ');
  return `上次输出触发了视角保密门禁（违规项：${summary}）。请仅依据当前视角人物亲历或已知的信息、并遵守对在场听众的隐瞒边界与自身认知重写，不要提及或暗示受控事实。`;
}

async function gateAndRewrite(options) {
  const {
    bookId,
    viewerCharacterId,
    generateFn,
    extractText = value => (typeof value === 'string' ? value : JSON.stringify(value)),
    maxRetries = 1,
    ...verifyOptions
  } = options;
  let lastResult = null;
  let lastVerification = null;
  let feedback = '';
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    lastResult = await generateFn(feedback, attempt);
    const candidateText = extractText(lastResult);
    lastVerification = await verifyDisclosure(bookId, viewerCharacterId, candidateText, verifyOptions);
    if (lastVerification.passed) {
      return {
        accepted: true,
        blocked: false,
        result: lastResult,
        text: candidateText,
        attempts: attempt + 1,
        verification: lastVerification,
      };
    }
    // Targeted rewrite feedback WITHOUT leaking the secret content itself
    feedback = buildSafeRewriteFeedback(lastVerification);
  }
  return {
    accepted: false,
    blocked: true,
    result: lastResult,
    text: extractText(lastResult),
    attempts: maxRetries + 1,
    verification: lastVerification,
    leakedFactIds: lastVerification.leakedFactIds,
    violations: lastVerification.violations,
  };
}

module.exports = {
  VIOLATION_TYPES,
  collectGatedSecrets,
  checkDeterministic,
  verifyDisclosure,
  gateAndRewrite,
  buildSafeRewriteFeedback,
};
