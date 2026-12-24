const { extractChapterProposals } = require('../../server/domain/chapterSummaryProposals');

const ALL_KINDS = [
  'character_state',
  'relation',
  'world_entity_state',
  'thread_transition',
  'plot_event',
  'witnesses_json',
];

function normalizeValue(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim().toLowerCase();
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return JSON.stringify(val);
}

function buildChangeKey(change) {
  const kind = String(change.change_kind || '').trim();
  if (kind === 'relation') {
    const val = change.new_value && typeof change.new_value === 'object' ? change.new_value : {};
    const a = Number(val.endpoint_a ?? val.character_a_id ?? 0);
    const b = Number(val.endpoint_b ?? val.character_b_id ?? 0);
    if (a > 0 && b > 0) {
      return `relation:${Math.min(a, b)}:${Math.max(a, b)}`;
    }
    return `relation:${String(change.subject_ref || '')}:${String(change.field_key || '')}`;
  }
  if (kind === 'plot_event') {
    return `plot_event:${String(change.field_key || 'event')}`;
  }
  return `${kind}:${String(change.subject_ref || '')}:${String(change.field_key || '')}:${normalizeValue(change.new_value)}`;
}

function extractWitnessKeys(proposal) {
  let list = [];
  if (Array.isArray(proposal.witnesses)) {
    list = proposal.witnesses;
  } else if (typeof proposal.witnesses_json === 'string' && proposal.witnesses_json.trim()) {
    try {
      const parsed = JSON.parse(proposal.witnesses_json);
      if (Array.isArray(parsed)) list = parsed;
    } catch (_) {
      list = [];
    }
  }
  return list
    .filter(w => w && w.character_id != null)
    .map(w => `witnesses_json:${Number(w.character_id)}:${String(w.witness_role || 'direct')}`);
}

function collectKeysByKind(proposalsList) {
  const map = new Map(ALL_KINDS.map(k => [k, new Set()]));
  for (const prop of proposalsList || []) {
    for (const chg of prop.changes || []) {
      const kind = String(chg.change_kind || '').trim();
      if (map.has(kind)) {
        map.get(kind).add(buildChangeKey(chg));
      }
    }
    for (const wKey of extractWitnessKeys(prop)) {
      map.get('witnesses_json').add(wKey);
    }
  }
  return map;
}

function createMockModelClient(expectedProposals) {
  return async messages => {
    const sysPrompt = String(messages?.[0]?.content || '');
    const isStage2 = sysPrompt.includes('第二阶段') || sysPrompt.includes('enrichments');
    if (isStage2) {
      const enrichments = expectedProposals.map((prop, idx) => ({
        proposal_index: idx,
        witnesses: (prop.witnesses || []).map(w => ({ ...w })),
        belief_changes: [],
        causal_edges: [],
      }));
      return { content: JSON.stringify({ enrichments }) };
    }
    // Stage 1 returns full-ontology proposals without inline witnesses so Stage 2 enrichment is also exercised
    const stage1 = expectedProposals.map(prop => ({
      title: prop.title,
      summary: prop.summary,
      importance: prop.importance || 'normal',
      paragraph_index: prop.paragraph_index ?? 0,
      source_quote: prop.source_quote || '',
      changes: (prop.changes || []).map(c => ({ ...c })),
    }));
    return { content: JSON.stringify({ proposals: stage1 }) };
  };
}

function computePrf(tp, fp, fn) {
  const precision = tp + fp > 0 ? tp / (tp + fp) : (fn === 0 ? 1 : 0);
  const recall = tp + fn > 0 ? tp / (tp + fn) : (fp === 0 ? 1 : 0);
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    tp,
    fp,
    fn,
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
  };
}

async function runExtractionEval(db, corpus, options = {}) {
  const mode = options.mode === 'live' ? 'live' : 'mock';
  const totalsByKind = new Map(ALL_KINDS.map(k => [k, { tp: 0, fp: 0, fn: 0 }]));
  let totalSkippedChanges = 0;
  let totalProposalsCreated = 0;
  const chapterResults = [];

  for (const item of corpus.extractionCases) {
    const chapterRow = db.get('SELECT * FROM chapters WHERE id = ?', [item.chapter.id]);
    const modelClient = mode === 'mock' ? createMockModelClient(item.expectedProposals) : null;
    const result = await extractChapterProposals(
      corpus.book,
      chapterRow,
      chapterRow.summary || '',
      modelClient,
      { sourceType: 'chapter_summary', enableStage2: true }
    );

    totalSkippedChanges += Number(result.skippedChanges || 0);
    totalProposalsCreated += (result.proposals || []).length;

    const expectedMap = collectKeysByKind(item.expectedProposals);
    const predictedMap = collectKeysByKind(result.proposals || []);

    const perKind = {};
    for (const kind of ALL_KINDS) {
      const exp = expectedMap.get(kind);
      const pred = predictedMap.get(kind);
      let tp = 0;
      let fp = 0;
      let fn = 0;
      for (const k of pred) {
        if (exp.has(k)) tp += 1;
        else fp += 1;
      }
      for (const k of exp) {
        if (!pred.has(k)) fn += 1;
      }
      const agg = totalsByKind.get(kind);
      agg.tp += tp;
      agg.fp += fp;
      agg.fn += fn;
      perKind[kind] = computePrf(tp, fp, fn);
    }

    chapterResults.push({
      chapterId: chapterRow.id,
      chapterNumber: item.chapter.number,
      proposalsCreated: (result.proposals || []).length,
      skippedChanges: Number(result.skippedChanges || 0),
      warning: result.warning || null,
      perKind,
    });
  }

  const perKindSummary = {};
  let sumP = 0;
  let sumR = 0;
  let sumF1 = 0;
  let activeKinds = 0;

  for (const kind of ALL_KINDS) {
    const agg = totalsByKind.get(kind);
    const metrics = computePrf(agg.tp, agg.fp, agg.fn);
    perKindSummary[kind] = metrics;
    if (agg.tp + agg.fp + agg.fn > 0) {
      sumP += metrics.precision;
      sumR += metrics.recall;
      sumF1 += metrics.f1;
      activeKinds += 1;
    }
  }

  const macro = {
    precision: Number((activeKinds ? sumP / activeKinds : 0).toFixed(4)),
    recall: Number((activeKinds ? sumR / activeKinds : 0).toFixed(4)),
    f1: Number((activeKinds ? sumF1 / activeKinds : 0).toFixed(4)),
  };

  return {
    dimension: 'extraction',
    mode,
    chaptersEvaluated: corpus.extractionCases.length,
    totalProposalsCreated,
    totalSkippedChanges,
    macro,
    perKind: perKindSummary,
    chapterResults,
  };
}

module.exports = {
  runExtractionEval,
  ALL_KINDS,
};
