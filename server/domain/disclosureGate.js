const db = require('../db');
const { callLLMFull } = require('../llm');
const { getViewerEpistemicState } = require('./epistemic');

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

function collectGatedSecrets(bookId, viewerCharacterId, options = {}) {
  const viewerState = options.viewerState || getViewerEpistemicState(bookId, viewerCharacterId, {
    allowedIdSet: options.allowedIdSet,
    allowedIds: options.allowedIds,
  });
  const bid = viewerState.bookId;
  const secrets = [];
  const seenFactIds = new Set();

  // 1. Explicit unknown beliefs for the viewer
  for (const belief of viewerState.unknownBeliefs) {
    const factId = `belief:${belief.id}`;
    if (seenFactIds.has(factId)) continue;
    seenFactIds.add(factId);
    const keywords = [...(belief.secret_keywords || [])];
    const phrases = [];
    if (belief.belief_claim && belief.belief_claim.length >= 2) {
      phrases.push(belief.belief_claim);
      phrases.push(...extractPhrases(belief.belief_claim));
    }
    const entityPairs = [];
    if (belief.subject_kind === 'event' && belief.subject_ref) {
      const event = db.get('SELECT id, title, summary FROM story_events WHERE id = ? AND book_id = ?', [Number(belief.subject_ref), bid]);
      if (event) {
        if (event.title && event.title.length >= 2) phrases.push(event.title);
        phrases.push(...extractPhrases(event.summary));
      }
    } else if (belief.subject_kind === 'relation' && belief.subject_ref) {
      const rel = db.get(
        `SELECT r.public_id, r.note, a.name AS a_name, b.name AS b_name, t.forward_label, t.reverse_label
         FROM character_relations r
         JOIN characters a ON a.id = r.endpoint_a
         JOIN characters b ON b.id = r.endpoint_b
         JOIN relation_type_definitions t ON t.id = r.relation_type_id
         WHERE r.public_id = ? AND r.book_id = ?`,
        [belief.subject_ref, bid]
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
    secrets.push({
      factId,
      factKey: belief.fact_key,
      sourceKind: 'belief',
      keywords: [...new Set(keywords)],
      phrases: [...new Set(phrases)],
      entityPairs,
      summary: belief.belief_claim || belief.note || belief.fact_key,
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
      keywords: [],
      phrases,
      entityPairs,
      summary: `${rel.a_name}与${rel.b_name}的保密关系（${rel.forward_label}）${rel.note ? '：' + rel.note : ''}`,
    });
  }

  // 3. Unwitnessed canonical events (including future-chapter events, without LIMIT truncation)
  if (options.includeUnwitnessedEvents !== false) {
    const events = db.all(
      `SELECT e.id, e.title, e.summary, e.chapter_id
       FROM story_events e
       WHERE e.book_id = ? AND e.branch_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM story_events s WHERE s.supersedes_event_id = e.id AND s.branch_id IS NULL)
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
        keywords: [],
        phrases: [...new Set(phrases)],
        entityPairs: [],
        summary: [event.title, event.summary].filter(Boolean).join('：'),
      });
    }
  }

  // 4. Optional caller-supplied gated facts
  if (Array.isArray(options.gatedFacts)) {
    for (const custom of options.gatedFacts) {
      if (!custom || !custom.factId) continue;
      if (seenFactIds.has(custom.factId)) continue;
      seenFactIds.add(custom.factId);
      secrets.push({
        factId: String(custom.factId),
        factKey: String(custom.factKey || custom.factId),
        sourceKind: String(custom.sourceKind || 'custom'),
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
      violations.push({
        factId: secret.factId,
        factKey: secret.factKey,
        sourceKind: secret.sourceKind,
        stage: 'deterministic',
        matchedTerms: uniqueMatched,
        reason: `检测到视角人物未知的受控事实（${secret.factId}）关键词/实体泄露：${uniqueMatched.join('、')}`,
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
  const payload = {
    response: String(responseText || ''),
    gated_secrets: gatedSecrets.map(s => ({ factId: s.factId, summary: s.summary })),
  };
  const messages = [
    {
      role: 'system',
      content: '你是小说视角隔离核查器。检查候选文本是否直接或隐晦地泄露、预设或暗示了 gated_secrets 中任何一项视角人物尚未知晓的秘密。严格输出 JSON：{"leaked":false,"leakedFactIds":[],"reason":""}。仅当确实泄露时将 leaked 设为 true 并在 leakedFactIds 中列出对应的 factId。',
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
  const validIds = new Set(gatedSecrets.map(s => s.factId));
  const leakedFactIds = Array.isArray(parsed && parsed.leakedFactIds)
    ? [...new Set(parsed.leakedFactIds.map(String).filter(id => validIds.has(id)))]
    : [];
  const leaked = Boolean(parsed && parsed.leaked && leakedFactIds.length > 0);
  const byId = new Map(gatedSecrets.map(s => [s.factId, s]));
  const violations = leaked
    ? leakedFactIds.map(factId => ({
      factId,
      factKey: byId.get(factId)?.factKey || factId,
      sourceKind: byId.get(factId)?.sourceKind || 'unknown',
      stage: 'llm',
      matchedTerms: [],
      reason: String(parsed.reason || `语义核查检测到受控事实（${factId}）泄露`),
    }))
    : [];
  return {
    passed: !leaked,
    blocked: leaked,
    stage: 'llm',
    leakedFactIds,
    violations,
  };
}

async function verifyDisclosure(bookId, viewerCharacterId, responseText, options = {}) {
  const gatedSecrets = collectGatedSecrets(bookId, viewerCharacterId, options);
  const det = checkDeterministic(responseText, gatedSecrets);
  if (det.blocked) {
    return { ...det, checkedCount: gatedSecrets.length };
  }
  const shouldRunLlm = Boolean(options.enableLlmCheck || typeof options.llmVerifier === 'function');
  if (shouldRunLlm && gatedSecrets.length > 0) {
    const llmResult = await runLlmSemanticCheck(bookId, responseText, gatedSecrets, options);
    return { ...llmResult, checkedCount: gatedSecrets.length };
  }
  return { ...det, checkedCount: gatedSecrets.length };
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
    feedback = `上次输出触发了视角保密门禁（违规事实 ID：${lastVerification.leakedFactIds.join(', ')}）。请仅依据当前视角人物亲历或已知的信息重写，不要提及或暗示未见证的事件与保密关系。`;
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
  collectGatedSecrets,
  checkDeterministic,
  verifyDisclosure,
  gateAndRewrite,
};
