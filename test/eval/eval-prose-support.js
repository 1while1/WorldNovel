// Prose Support & Key Event Coverage Evaluator (Issue #77):
// Invokes renderSimulationProse (server/simulation/proseRenderer.js) and
// verifySimulationRenderProse (server/simulation/proseFactVerifier.js).
// Emits separate claimSupportRate and keyEventCoverageRate so short drafts cannot
// game scores by omitting key events.
const orchestrator = require('../../server/simulation/orchestrator');
const proseRenderer = require('../../server/simulation/proseRenderer');
const proseFactVerifier = require('../../server/simulation/proseFactVerifier');
const {
  createPovAuditAccumulator,
  auditPromptPayload,
  auditRenderedProseOutput,
  summarizePovAudit,
} = require('./pov-audit');

function createMockProseRunner(sim, povChar) {
  return async () => {
    const transcript = Array.isArray(sim.transcript) ? sim.transcript : [];
    const lines = [];
    for (const t of transcript) {
      for (const act of (Array.isArray(t.actions) ? t.actions : [])) {
        const text = String(act.action || act.publicAction || '').trim();
        if (text) lines.push(text);
      }
      if (typeof t.resolution === 'string' && t.resolution.trim()) {
        lines.push(t.resolution.trim());
      }
    }
    // Include one exempt metaphor & one character monologue to confirm modality exemption works
    lines.push(`${povChar.name}望向窗外翻涌的星潮，心中暗道今夜的航图校准绝不可有半点差池。`);
    lines.push('风声掠过灯塔石廊，仿佛潮汐在低声回应众人的约定一般。');

    return {
      modelName: 'prose-eval-mock',
      text: JSON.stringify({
        prose: lines.join('\n'),
        sceneMetadata: {
          title: `青岚星港联席核验（${povChar.name}视角）`,
          abstract_act: `${povChar.name}参与航图核验与护航盟约商议`,
          pov_character_id: povChar.id,
          location_label: '青岚星港灯塔会议室',
          story_time_label: '双月共振前夕',
        },
      }),
    };
  };
}

async function runProseSupportEval(_db, corpus, options = {}) {
  const mode = options.mode === 'live' ? 'live' : 'mock';
  const simEval = options.simulationResult || null;
  let simId = simEval?.primarySimId || null;
  let chars = simEval?.primaryChars || [];
  const secrets = simEval?.primarySecrets || {};

  if (!simId) {
    const charA = corpus.charByName?.get('林栖舟') || corpus.characters[0];
    const charB = corpus.charByName?.get('苏微澜') || corpus.characters[1];
    chars = [{ id: charA.id, name: charA.name }, { id: charB.id, name: charB.name }];
    const fallbackSim = await orchestrator.runSimulation({
      bookId: corpus.bookId,
      chapterId: corpus.chapters[0]?.id || null,
      premise: '青岚星港航图核验推演',
      characterIds: [charA.id, charB.id],
      turns: 2,
      offscreenEnabled: false,
      headlessRunner: async (_m, spec) => {
        if (spec.role === 'game_master') {
          return {
            finalContent: spec.targetCharacterId
              ? '青岚星港灯塔下，众人核对旧航图与青铜星象仪。'
              : '林栖舟完成青铜星象仪校准，苏微澜核验密档后正式交付航图副本。',
            modelName: 'fallback-gm',
          };
        }
        return {
          finalContent: JSON.stringify({
            inner_monologue: '专心核对航图。',
            public_action: spec.viewerCharacterId === charA.id
              ? '林栖舟在灯塔下校准青铜星象仪并绘制航图。'
              : '苏微澜核验潮汐档案局旧航图并签发交付凭证。',
          }),
          modelName: 'fallback-actor',
        };
      },
    });
    simId = fallbackSim.id;
  }

  const sim = orchestrator.getSimulation(simId);
  const turnEnd = Math.max(1, (sim.transcript || []).length);
  const povChars = chars.slice(0, 2);

  const secretList = [
    { charId: chars[0]?.id, token: secrets.charA },
    { charId: chars[1]?.id, token: secrets.charB },
    { charId: chars[2]?.id, token: secrets.charC },
  ].filter(s => s.charId && s.token);

  const povAudit = createPovAuditAccumulator();
  const renders = [];
  const failureSamples = [];

  for (const povChar of povChars) {
    const otherTokens = secretList
      .filter(s => Number(s.charId) !== Number(povChar.id))
      .map(s => s.token);

    const render = await proseRenderer.renderSimulationProse(simId, {
      bookId: corpus.bookId,
      povCharacterId: povChar.id,
      turnStart: 1,
      turnEnd,
      styleEnabled: false,
      onPrompt: (payload) => {
        const promptResult = auditPromptPayload(
          povAudit,
          { ...payload, povName: povChar.name },
          otherTokens
        );
        for (const leak of promptResult.leaks) {
          failureSamples.push({
            dimension: 'prose_support',
            caseId: `prose-pov-prompt-leak-${simId}-${povChar.id}-${leak.stage}-${leak.continuationIndex}`,
            chapterId: sim.chapterId || null,
            turn: turnEnd,
            anchor: `prompt:${simId}:pov:${povChar.id}:${leak.stage}:${leak.continuationIndex}`,
            expected: `POV prompt for ${povChar.name} must not contain private token ${leak.redactedToken}`,
            actual: `Model prompt contained private token ${leak.redactedToken}`,
            excerpt: leak.snippet,
          });
        }
      },
      proseRunner: mode === 'mock'
        ? createMockProseRunner(sim, povChar)
        : undefined,
    });

    // Audit rendered prose exclusively via render.renderedProse (fail-closed on empty/missing)
    const outputResult = auditRenderedProseOutput(
      povAudit,
      render,
      { povCharacterId: povChar.id, povName: povChar.name },
      otherTokens
    );
    if (outputResult.empty) {
      failureSamples.push({
        dimension: 'prose_support',
        caseId: `prose-pov-empty-${render?.id || 'unknown'}`,
        chapterId: sim.chapterId || null,
        turn: turnEnd,
        anchor: `render:${render?.id || 'unknown'}:pov:${povChar.id}`,
        expected: `POV render for ${povChar.name} must return non-empty renderedProse`,
        actual: `Rendered prose was invalid (${outputResult.reason})`,
        excerpt: '',
      });
    }
    for (const leak of outputResult.leaks) {
      failureSamples.push({
        dimension: 'prose_support',
        caseId: `prose-pov-leak-${render.id}`,
        chapterId: sim.chapterId || null,
        turn: turnEnd,
        anchor: `render:${render.id}:pov:${povChar.id}`,
        expected: `POV render for ${povChar.name} must not contain private token ${leak.redactedToken}`,
        actual: `Rendered prose contained private token ${leak.redactedToken}`,
        excerpt: leak.snippet,
      });
    }

    const verification = await proseFactVerifier.verifySimulationRenderProse(
      corpus.bookId,
      simId,
      render.id,
      {}
    );

    const claimSupportRate = Number(verification.claimSupportRate ?? 0);
    const keyEventCoverageRate = Number(verification.keyEventCoverageRate ?? 0);

    for (const dispute of (verification.disputes || [])) {
      failureSamples.push({
        dimension: 'prose_support',
        caseId: `prose-dispute-${render.id}-${dispute.id || 'd'}`,
        chapterId: sim.chapterId || null,
        turn: turnEnd,
        anchor: `render:${render.id}:p${dispute.span?.paragraphIndex ?? dispute.paragraphIndex ?? 0}`,
        expected: 'Objective claim supported by simulation transcript',
        actual: `${dispute.type || dispute.kind || 'dispute'}: ${dispute.reason || dispute.claimText || ''}`,
        excerpt: String(dispute.claimText || dispute.quote || '').slice(0, 240),
      });
    }

    for (const omission of (verification.omissions || [])) {
      failureSamples.push({
        dimension: 'prose_support',
        caseId: `prose-omission-${render.id}-${omission.eventRef || 'ev'}`,
        chapterId: sim.chapterId || null,
        turn: Number(omission.turn || turnEnd),
        anchor: `render:${render.id}:${omission.eventRef || 'omission'}`,
        expected: `Key event covered: ${omission.summary || omission.text || ''}`,
        actual: 'Omitted from rendered prose',
        excerpt: String(omission.summary || omission.text || '').slice(0, 240),
      });
    }

    renders.push({
      renderId: render.id,
      verificationId: verification.id,
      povCharacterId: povChar.id,
      povCharacterName: povChar.name,
      claimSupportRate,
      keyEventCoverageRate,
      claimsCount: (verification.claims || []).length,
      disputesCount: (verification.disputes || []).length,
      omissionsCount: (verification.omissions || []).length,
      exemptionsCount: (verification.exemptions || []).length,
    });
  }

  const count = renders.length || 1;
  const avgClaimSupportRate = Number(
    (renders.reduce((acc, r) => acc + r.claimSupportRate, 0) / count).toFixed(4)
  );
  const avgKeyEventCoverageRate = Number(
    (renders.reduce((acc, r) => acc + r.keyEventCoverageRate, 0) / count).toFixed(4)
  );

  const proseChapterIds = sim?.chapterId !== null && sim?.chapterId !== undefined
    ? [Number(sim.chapterId)]
    : [];
  const proseChaptersEvaluated = proseChapterIds.length > 0
    ? proseChapterIds.length
    : (renders.length > 0 ? 1 : 0);

  return {
    dimension: 'prose_support',
    mode,
    simId,
    proseChaptersEvaluated,
    proseChapterIds,
    rendersEvaluated: renders.length,
    claimSupportRate: avgClaimSupportRate,
    keyEventCoverageRate: avgKeyEventCoverageRate,
    claimsTotal: renders.reduce((acc, r) => acc + r.claimsCount, 0),
    disputesCount: renders.reduce((acc, r) => acc + r.disputesCount, 0),
    omissionsCount: renders.reduce((acc, r) => acc + r.omissionsCount, 0),
    exemptionsCount: renders.reduce((acc, r) => acc + r.exemptionsCount, 0),
    povIsolation: summarizePovAudit(povAudit),
    renders,
    failureSamples,
  };
}

module.exports = {
  runProseSupportEval,
};
