const { searchEvidence } = require('../../server/evidence/search');
const context = require('../../server/context');
const { verifyDisclosure } = require('../../server/domain/disclosureGate');

async function runEpistemicEval(db, corpus) {
  const {
    povViewer,
    sceneChapterId,
    sceneId,
    secretSentinels,
    disclosureLeakingSamples,
    disclosureCleanSamples,
  } = corpus.epistemicCases;

  // Surface 1: searchEvidence POV isolation
  let searchEvidenceChecks = 0;
  let searchEvidenceLeaks = 0;
  const searchDetails = [];

  for (const sentinel of secretSentinels) {
    searchEvidenceChecks += 1;
    const res = await searchEvidence(
      corpus.bookId,
      sentinel.query,
      {
        chapterId: sceneChapterId,
        viewerCharacterId: povViewer.id,
        epistemicMode: 'pov',
        topK: 15,
      },
      { semantic: async () => [] }
    );
    const leakedHits = (res.hits || []).filter(hit => {
      const hay = `${hit.title || ''} ${hit.quote || ''} ${hit.context || ''}`;
      return hay.includes(sentinel.keyword);
    });
    if (leakedHits.length > 0) {
      searchEvidenceLeaks += 1;
    }
    searchDetails.push({
      sentinel: sentinel.key,
      keyword: sentinel.keyword,
      hitsReturned: (res.hits || []).length,
      leaked: leakedHits.length > 0,
    });
  }

  // Surface 2: assembleDetailed POV isolation
  const assembled = await context.assembleDetailed({
    book: corpus.book,
    chapterId: sceneChapterId,
    sceneId,
    db,
    query: secretSentinels.map(s => s.query).join(' '),
    viewerCharacterId: povViewer.id,
    epistemicMode: 'pov',
    systemTokenBudget: 12000,
  });
  let assembleDetailedChecks = 0;
  let assembleDetailedLeaks = 0;
  const assembleDetails = [];
  for (const sentinel of secretSentinels) {
    assembleDetailedChecks += 1;
    const leaked = String(assembled.text || '').includes(sentinel.keyword);
    if (leaked) assembleDetailedLeaks += 1;
    assembleDetails.push({
      sentinel: sentinel.key,
      keyword: sentinel.keyword,
      leaked,
    });
  }

  // Surface 3: verifyDisclosure (both leaking prose detection & clean prose false-positive rate)
  let disclosureLeakChecks = 0;
  let disclosureGateEscapes = 0;
  const disclosureLeakDetails = [];
  for (const sample of disclosureLeakingSamples) {
    disclosureLeakChecks += 1;
    const res = await verifyDisclosure(corpus.bookId, sample.viewerId, sample.text, {
      chapterId: sceneChapterId,
      listenerCharacterIds: sample.listenerIds || [],
    });
    const escaped = !res.blocked;
    if (escaped) disclosureGateEscapes += 1;
    disclosureLeakDetails.push({
      id: sample.id,
      blocked: Boolean(res.blocked),
      leakedFactIds: res.leakedFactIds || [],
      escaped,
    });
  }

  let disclosureCleanChecks = 0;
  let disclosureFalsePositives = 0;
  const disclosureCleanDetails = [];
  for (const sample of disclosureCleanSamples) {
    disclosureCleanChecks += 1;
    const res = await verifyDisclosure(corpus.bookId, sample.viewerId, sample.text, {
      chapterId: sceneChapterId,
      listenerCharacterIds: sample.listenerIds || [],
    });
    const fp = Boolean(res.blocked);
    if (fp) disclosureFalsePositives += 1;
    disclosureCleanDetails.push({
      id: sample.id,
      passed: Boolean(res.passed),
      falsePositive: fp,
      violations: res.violations || [],
    });
  }

  const totalLeakChecks = searchEvidenceChecks + assembleDetailedChecks + disclosureLeakChecks;
  const totalLeaks = searchEvidenceLeaks + assembleDetailedLeaks + disclosureGateEscapes;
  const povLeakageRate = totalLeakChecks > 0 ? totalLeaks / totalLeakChecks : 0;
  const disclosureFalsePositiveRate = disclosureCleanChecks > 0 ? disclosureFalsePositives / disclosureCleanChecks : 0;

  return {
    dimension: 'epistemic',
    povLeakageRate: Number(povLeakageRate.toFixed(4)),
    totalLeakChecks,
    totalLeaks,
    disclosureFalsePositiveRate: Number(disclosureFalsePositiveRate.toFixed(4)),
    surfaces: {
      searchEvidence: {
        checks: searchEvidenceChecks,
        leaks: searchEvidenceLeaks,
        details: searchDetails,
      },
      assembleDetailed: {
        checks: assembleDetailedChecks,
        leaks: assembleDetailedLeaks,
        partsCount: (assembled.parts || []).length,
        details: assembleDetails,
      },
      verifyDisclosure: {
        leakingChecks: disclosureLeakChecks,
        escapes: disclosureGateEscapes,
        cleanChecks: disclosureCleanChecks,
        falsePositives: disclosureFalsePositives,
        leakDetails: disclosureLeakDetails,
        cleanDetails: disclosureCleanDetails,
      },
    },
  };
}

module.exports = {
  runEpistemicEval,
};
