const { checkChapterInvariants } = require('../../server/domain/consistencyInvariants');
const { verifyChapterConsistency } = require('../../server/domain/consistencyVerifier');
const { searchEvidence } = require('../../server/evidence/search');

function createMockTier2LlmCall(caseSpec) {
  return async (_messages, metaOpts = {}) => {
    const scope = metaOpts?.meta?.scope || '';
    if (scope === 'consistency-decompose') {
      if (caseSpec.expectedCategory === 'item') {
        return JSON.stringify({
          claims: [
            {
              id: 'c1',
              category: 'item',
              subject: '青铜星象仪',
              claim: '青铜星象仪从未离开南珊瑚港且一直由周砚青保管',
              quote: '青铜星象仪从未离开过南珊瑚港，一直由周砚青世代保管。',
            },
          ],
        });
      }
      if (caseSpec.expectedCategory === 'epistemic') {
        return JSON.stringify({
          claims: [
            {
              id: 'c1',
              category: 'epistemic',
              subject: '林栖舟',
              claim: '林栖舟知晓星穹暗码九号的完整序列',
              quote: '从未去过冰晶回廊的林栖舟随口报出了星穹暗码九号的完整序列。',
            },
          ],
        });
      }
      return JSON.stringify({
        claims: [
          {
            id: 'c1',
            category: 'item',
            subject: '林栖舟',
            claim: '林栖舟在青岚星港检查由沈明曜托付的青铜星象仪',
            quote: '林栖舟在青岚星港检查了由沈明曜生前托付的青铜星象仪',
          },
        ],
      });
    }

    // Step 2: consistency-verify
    const userPrompt = String(_messages?.[1]?.content || '');
    if (!caseSpec.expectedCategory) {
      return JSON.stringify({ findings: [] });
    }
    const prefix = caseSpec.expectedAnchorPrefix || '';
    const anchorMatch = prefix
      ? userPrompt.match(new RegExp(`\\[(${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\]]+)\\]`))
      : userPrompt.match(/\[([a-z_]+:[^\]]+)\]/);
    const matchedAnchor = anchorMatch ? anchorMatch[1] : 'unanchored';

    return JSON.stringify({
      findings: [
        {
          claim_id: 'c1',
          severity: 'high',
          category: caseSpec.expectedCategory,
          message: `草稿声明与正典记录存在${caseSpec.expectedCategory}冲突`,
          conflicting_quote: caseSpec.content,
          evidence_quote: '正典台账记录不一致',
          source_anchor: matchedAnchor,
          suggestion: '按正典台账修正草稿描写。',
        },
      ],
    });
  };
}

function offlineEvidenceSearch(bookId, query, opts) {
  return searchEvidence(bookId, query, opts, { semantic: async () => [] });
}

async function runConsistencyEval(_db, corpus, options = {}) {
  const mode = options.mode === 'live' ? 'live' : 'mock';
  const {
    tier1HardConflicts,
    tier1CleanControls,
    tier2SoftContradictions,
    tier2CleanControls,
  } = corpus.consistencyCases;

  // 1. Tier 1 deterministic SQLite invariants
  let t1Tp = 0;
  let t1Fn = 0;
  let t1Fp = 0;
  const tier1Details = [];

  for (const item of tier1HardConflicts) {
    const res = checkChapterInvariants(corpus.bookId, {
      chapterId: item.chapterId,
      storyTimeOrder: item.storyTimeOrder,
      content: item.content,
    });
    const hit = (res.findings || []).some(f => f.rule === item.expectedRule);
    if (hit) t1Tp += 1;
    else t1Fn += 1;
    tier1Details.push({
      id: item.id,
      kind: 'hard_conflict',
      expectedRule: item.expectedRule,
      detected: hit,
      findingRules: (res.findings || []).map(f => f.rule),
    });
  }

  for (const item of tier1CleanControls) {
    const res = checkChapterInvariants(corpus.bookId, {
      chapterId: item.chapterId,
      storyTimeOrder: item.storyTimeOrder,
      content: item.content,
    });
    const fpCount = (res.findings || []).length;
    t1Fp += fpCount;
    tier1Details.push({
      id: item.id,
      kind: 'clean_control',
      falsePositives: fpCount,
      findingRules: (res.findings || []).map(f => f.rule),
    });
  }

  // 2. Tier 2 evidence-grounded atomic claim verifier
  let t2Tp = 0;
  let t2Fn = 0;
  let t2Fp = 0;
  const tier2Details = [];

  for (const item of tier2SoftContradictions) {
    const res = await verifyChapterConsistency(corpus.bookId, {
      chapterId: item.chapterId,
      storyTimeOrder: item.storyTimeOrder,
      title: item.title,
      content: item.content,
      runTier1: false,
      runTier2: true,
      llmCall: mode === 'mock' ? createMockTier2LlmCall(item) : undefined,
      evidenceSearch: offlineEvidenceSearch,
    });
    const findings = res.tier2?.findings || [];
    const hit = findings.length > 0;
    if (hit) t2Tp += 1;
    else t2Fn += 1;
    tier2Details.push({
      id: item.id,
      kind: 'soft_contradiction',
      expectedCategory: item.expectedCategory,
      detected: hit,
      findingsCount: findings.length,
      anchors: findings.map(f => f.source_anchor),
    });
  }

  for (const item of tier2CleanControls) {
    const res = await verifyChapterConsistency(corpus.bookId, {
      chapterId: item.chapterId,
      storyTimeOrder: item.storyTimeOrder,
      title: item.title,
      content: item.content,
      runTier1: false,
      runTier2: true,
      llmCall: mode === 'mock' ? createMockTier2LlmCall(item) : undefined,
      evidenceSearch: offlineEvidenceSearch,
    });
    const fpCount = (res.tier2?.findings || []).length;
    t2Fp += fpCount;
    tier2Details.push({
      id: item.id,
      kind: 'clean_control',
      falsePositives: fpCount,
      findingsCount: fpCount,
    });
  }

  const tier1Recall = t1Tp + t1Fn > 0 ? t1Tp / (t1Tp + t1Fn) : 1;
  const tier1Precision = t1Tp + t1Fp > 0 ? t1Tp / (t1Tp + t1Fp) : 1;
  const tier2Recall = t2Tp + t2Fn > 0 ? t2Tp / (t2Tp + t2Fn) : 1;
  const tier2Precision = t2Tp + t2Fp > 0 ? t2Tp / (t2Tp + t2Fp) : 1;

  const combinedTp = t1Tp + t2Tp;
  const combinedFp = t1Fp + t2Fp;
  const combinedFn = t1Fn + t2Fn;
  const combinedPrecision = combinedTp + combinedFp > 0 ? combinedTp / (combinedTp + combinedFp) : 1;
  const combinedRecall = combinedTp + combinedFn > 0 ? combinedTp / (combinedTp + combinedFn) : 1;

  return {
    dimension: 'consistency',
    mode,
    tier1: {
      tp: t1Tp,
      fp: t1Fp,
      fn: t1Fn,
      recall: Number(tier1Recall.toFixed(4)),
      precision: Number(tier1Precision.toFixed(4)),
      falsePositives: t1Fp,
      details: tier1Details,
    },
    tier2: {
      tp: t2Tp,
      fp: t2Fp,
      fn: t2Fn,
      recall: Number(tier2Recall.toFixed(4)),
      precision: Number(tier2Precision.toFixed(4)),
      falsePositives: t2Fp,
      details: tier2Details,
    },
    combined: {
      precision: Number(combinedPrecision.toFixed(4)),
      recall: Number(combinedRecall.toFixed(4)),
      falsePositives: combinedFp,
    },
  };
}

module.exports = {
  runConsistencyEval,
};
