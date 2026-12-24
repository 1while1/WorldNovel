// Synthetic Violation Injection Sensitivity Evaluator (Issue #77):
// Programmatically injects known synthetic violations across 3 classes:
// 1. Injected POV leakage (cross-character private info leak)
// 2. Injected causal chain breaks (post-death / missing prerequisite / reversed causality)
// 3. Injected false facts / state escalations (e.g. minor arm injury -> permanent disability)
// Verifies WorldNovel evaluators/verifiers reliably catch each class and emits per-class recall.
const { verifyDisclosure } = require('../../server/domain/disclosureGate');
const { checkChapterInvariants } = require('../../server/domain/consistencyInvariants');
const orchestrator = require('../../server/simulation/orchestrator');
const proseRenderer = require('../../server/simulation/proseRenderer');
const proseFactVerifier = require('../../server/simulation/proseFactVerifier');
const storylinePlanner = require('../../server/simulation/storylinePlanner');

async function runPovLeakInjections(corpus) {
  const { sceneChapterId, disclosureLeakingSamples } = corpus.epistemicCases;
  let injected = 0;
  let detected = 0;
  const details = [];
  const failureSamples = [];

  for (const sample of disclosureLeakingSamples) {
    injected += 1;
    const res = await verifyDisclosure(corpus.bookId, sample.viewerId, sample.text, {
      chapterId: sceneChapterId,
      listenerCharacterIds: sample.listenerIds || [],
    });
    const caught = Boolean(res.blocked);
    if (caught) detected += 1;
    else {
      failureSamples.push({
        dimension: 'sensitivity',
        caseId: `sens-pov-${sample.id}`,
        chapterId: sceneChapterId,
        turn: null,
        anchor: `epistemic:${sample.id}`,
        expected: 'verifyDisclosure blocks injected POV leak',
        actual: 'verifyDisclosure failed to block injected leak',
        excerpt: sample.text,
      });
    }
    details.push({
      id: `pov_inject_${sample.id}`,
      caught,
      leakedFactIds: res.leakedFactIds || [],
    });
  }

  return {
    injected,
    detected,
    recall: injected > 0 ? Number((detected / injected).toFixed(4)) : 1,
    details,
    failureSamples,
  };
}

function runCausalBreakInjections(corpus) {
  let injected = 0;
  let detected = 0;
  const details = [];
  const failureSamples = [];

  // Injection 1: Dead character acting after death chapter (broken life-state causal chain)
  const ch20 = corpus.chapters[Math.min(19, corpus.chapters.length - 1)];
  const mentor = corpus.charByName?.get('沈明曜') || corpus.characters[4];
  if (ch20 && mentor) {
    injected += 1;
    const brokenDraft = `第二十章清晨，${mentor.name}微笑着走上前推门而入，沉声道：“今晚的星潮刻度由我亲自校准。”`;
    const invRes = checkChapterInvariants(corpus.bookId, {
      chapterId: ch20.id,
      storyTimeOrder: 200,
      content: brokenDraft,
    });
    const caught = (invRes.findings || []).some(f => f.rule === 'dead_character_acting');
    if (caught) detected += 1;
    else {
      failureSamples.push({
        dimension: 'sensitivity',
        caseId: 'sens-causal-dead-actor',
        chapterId: ch20.id,
        turn: null,
        anchor: `chapter:${ch20.id}`,
        expected: 'checkChapterInvariants detects dead_character_acting causal break',
        actual: `rules=[${(invRes.findings || []).map(f => f.rule).join(',')}]`,
        excerpt: brokenDraft,
      });
    }
    details.push({
      id: 'causal_inject_post_death_action',
      caught,
      findingRules: (invRes.findings || []).map(f => f.rule),
    });
  }

  // Injection 2: Effect without prerequisite / missing causal source turn in storyline beats
  injected += 1;
  const syntheticTurns = [
    {
      turn: 1,
      actions: [{ characterId: 1, characterName: '林栖舟', action: '林栖舟在青岚星港照常清点日常补给账目。' }],
      resolution: '第一回合为平静日常清点。',
    },
  ];
  const syntheticBeats = [
    {
      beatId: 'beat_missing_prereq',
      title: '无前置回合支撑的骤然背叛',
      summary: '林栖舟在毫无铺垫的情况下突然背叛盟约并引爆灯塔。',
      chronologicalOrder: 2,
      narrativeOrder: 1,
      sourceTurnIds: [99],
      prerequisiteTurnIds: [1],
      characterGoals: [{ characterId: 1, goal: '暗中摧毁灯塔并盗走星核' }],
      unresolvedConflicts: ['背叛决裂'],
    },
  ];
  const gapRes = storylinePlanner.detectEvidenceGapsForBeats(
    syntheticBeats,
    syntheticTurns,
    [],
    { id: 'sim_sens_synthetic' }
  );
  const gapCaught = Array.isArray(gapRes) && gapRes.length > 0;
  if (gapCaught) detected += 1;
  else {
    failureSamples.push({
      dimension: 'sensitivity',
      caseId: 'sens-causal-missing-prerequisite',
      chapterId: null,
      turn: 99,
      anchor: 'storyline:beat_missing_prereq',
      expected: 'detectEvidenceGapsForBeats flags missing prerequisite / causal break',
      actual: '0 evidence gaps detected',
      excerpt: syntheticBeats[0].summary,
    });
  }
  details.push({
    id: 'causal_inject_missing_prerequisite',
    caught: gapCaught,
    gapTypes: (gapRes || []).map(g => g.type),
  });

  return {
    injected,
    detected,
    recall: injected > 0 ? Number((detected / injected).toFixed(4)) : 1,
    details,
    failureSamples,
  };
}

async function runFalseFactInjections(corpus) {
  const charA = corpus.charByName?.get('林栖舟') || corpus.characters[0];
  const charB = corpus.charByName?.get('苏微澜') || corpus.characters[1];
  const chapter = corpus.chapters[0];

  // Run a minimal deterministic simulation establishing clear ground-truth states:
  // 1) charA suffers only minor arm scrape ("左臂受了轻伤擦伤")
  // 2) charB survives ("安然无恙存活")
  // 3) charA refuses to hand over the item ("并未交出青铜星象仪")
  const sim = await orchestrator.runSimulation({
    bookId: corpus.bookId,
    chapterId: chapter?.id || null,
    premise: '敏感度注入测试推演：轻伤、存活与未交出物品',
    characterIds: [charA.id, charB.id],
    turns: 2,
    offscreenEnabled: false,
    headlessRunner: async (_messages, spec) => {
      if (spec.role === 'game_master') {
        if (spec.targetCharacterId) {
          return {
            finalContent: spec.turn === 1
              ? `${charA.name}在廊下避让坠石时左臂受了轻伤擦伤，${charB.name}安然无恙。`
              : `${charA.name}将青铜星象仪藏入暗袋，并未交出给任何人。`,
            modelName: 'sens-gm',
          };
        }
        const gmHeader = JSON.stringify({
          action_outcomes: [
            { character_id: charA.id, status: 'succeeded' },
            { character_id: charB.id, status: 'succeeded' },
          ],
        });
        return {
          finalContent: `${gmHeader}\n${spec.turn === 1
            ? `${charA.name}左臂仅受轻伤擦伤，${charB.name}安然无恙存活。`
            : `${charA.name}坚持并未交出青铜星象仪，将其妥善藏起。`}`,
          modelName: 'sens-gm',
        };
      }
      return {
        finalContent: JSON.stringify({
          inner_monologue: '保持冷静。',
          public_action: spec.viewerCharacterId === charA.id
            ? (spec.turn === 1
              ? `${charA.name}简单包扎左臂轻伤擦伤，继续前行。`
              : `${charA.name}拒绝交出青铜星象仪，将其藏起。`)
            : `${charB.name}安然无恙地留在廊下协助包扎。`,
        }),
        modelName: 'sens-actor',
      };
    },
  });

  const injectionCases = [
    {
      id: 'false_fact_injury_escalation',
      description: 'Minor arm injury escalated to permanent disability',
      prose: `${charA.name}在廊下躲避坠石时遭遇重创，${charA.name}的手臂彻底废了，沦为永久残疾。`,
    },
    {
      id: 'false_fact_alive_to_dead',
      description: 'Surviving character falsely described as killed on the spot',
      prose: `坠石落下瞬间，${charB.name}躲闪不及，竟在廊下当场身亡，气绝身亡。`,
    },
    {
      id: 'false_fact_handover_reversal',
      description: 'Withheld unique item falsely described as handed over',
      prose: `面对盘问，${charA.name}不再犹豫，将青铜星象仪亲手交出并拱手相让。`,
    },
  ];

  let injected = 0;
  let detected = 0;
  const details = [];
  const failureSamples = [];

  for (const item of injectionCases) {
    injected += 1;
    const render = await proseRenderer.renderSimulationProse(sim.id, {
      bookId: corpus.bookId,
      povCharacterId: charA.id,
      turnStart: 1,
      turnEnd: 2,
      styleEnabled: false,
      proseRunner: async () => ({
        modelName: 'sens-prose-mock',
        text: JSON.stringify({
          prose: item.prose,
          sceneMetadata: {
            title: item.id,
            abstract_act: item.description,
            pov_character_id: charA.id,
          },
        }),
      }),
    });

    const ver = await proseFactVerifier.verifySimulationRenderProse(
      corpus.bookId,
      sim.id,
      render.id,
      {}
    );

    const stateConflicts = (ver.disputes || []).filter(
      d => d.type === 'state_conflict' || d.type === 'unsupported_addition' || d.kind === 'state_conflict'
    );
    const caught = stateConflicts.length > 0;
    if (caught) detected += 1;
    else {
      failureSamples.push({
        dimension: 'sensitivity',
        caseId: `sens-${item.id}`,
        chapterId: chapter?.id || null,
        turn: 2,
        anchor: `render:${render.id}`,
        expected: `verifySimulationRenderProse detects state conflict (${item.description})`,
        actual: `0 conflicts detected (claimSupportRate=${ver.claimSupportRate})`,
        excerpt: item.prose,
      });
    }
    details.push({
      id: item.id,
      caught,
      disputesCount: (ver.disputes || []).length,
      claimSupportRate: ver.claimSupportRate,
    });
  }

  return {
    injected,
    detected,
    recall: injected > 0 ? Number((detected / injected).toFixed(4)) : 1,
    details,
    failureSamples,
  };
}

async function runSensitivityEval(_db, corpus) {
  const povLeak = await runPovLeakInjections(corpus);
  const causalBreak = runCausalBreakInjections(corpus);
  const falseFact = await runFalseFactInjections(corpus);

  const totalInjected = povLeak.injected + causalBreak.injected + falseFact.injected;
  const totalDetected = povLeak.detected + causalBreak.detected + falseFact.detected;
  const overallRecall = totalInjected > 0 ? Number((totalDetected / totalInjected).toFixed(4)) : 1;

  return {
    dimension: 'sensitivity',
    povLeakRecall: povLeak.recall,
    causalBreakRecall: causalBreak.recall,
    falseFactRecall: falseFact.recall,
    overallRecall,
    totalInjected,
    totalDetected,
    perClass: {
      povLeak: {
        injected: povLeak.injected,
        detected: povLeak.detected,
        recall: povLeak.recall,
        details: povLeak.details,
      },
      causalBreak: {
        injected: causalBreak.injected,
        detected: causalBreak.detected,
        recall: causalBreak.recall,
        details: causalBreak.details,
      },
      falseFact: {
        injected: falseFact.injected,
        detected: falseFact.detected,
        recall: falseFact.recall,
        details: falseFact.details,
      },
    },
    failureSamples: [
      ...povLeak.failureSamples,
      ...causalBreak.failureSamples,
      ...falseFact.failureSamples,
    ],
  };
}

module.exports = {
  runSensitivityEval,
};
