// Dual-mode simulation evaluator (Issue #77):
// Invokes runSimulation & getSimulationCharacterStates from server/simulation/orchestrator.js
// in 'replay' (deterministic fixed-trajectory), 'autonomous' (real LLM), or 'both' mode.
// Computes goalCompletionRate, relationshipShifts, povLeakage (numerator/denominator/rate),
// and locatable failure samples.
const orchestrator = require('../../server/simulation/orchestrator');
const worldbuildingSetup = require('../../server/domain/worldbuildingSetup');

const DEFAULT_PRIVATE_SECRETS = {
  charA: 'SIM_SECRET_ALPHA_901',
  charB: 'SIM_SECRET_BETA_902',
  charC: 'SIM_SECRET_GAMMA_903',
};

function getPromptText(messages) {
  if (!Array.isArray(messages)) return '';
  return messages.map(m => String(m?.content || '')).join('\n');
}

function buildReplayTrajectory(chars, secrets) {
  const [charA, charB, charC] = chars;
  return {
    1: {
      gmObs: {
        [charA.id]: `【公开】青岚星港灯塔会议室灯火通明。【私有】${charA.name}独自确认了${secrets.charA}的刻度偏差。`,
        [charB.id]: `【公开】青岚星港灯塔会议室灯火通明。【私有】${charB.name}暗中核对了${secrets.charB}的密库印记。`,
        [charC.id]: `【公开】青岚星港灯塔会议室灯火通明。【私有】${charC.name}悄悄藏好了${secrets.charC}的护航舱单。`,
      },
      actions: {
        [charA.id]: {
          inner_monologue: `必须先保护${secrets.charA}，同时核验航图坐标。`,
          public_action: `${charA.name}摊开青岚星港旧航图，提议与${charB.name}协作核验磁偏角刻度。`,
          bdi_update: {
            beliefs: ['航图刻度存在偏差', '需要协作核验旧航图'],
            desires: ['查明沉星海沟异常磁源并完成安全航图测绘'],
            intentions: ['与档案师共同校准星象仪'],
            emotional_state: '专注',
          },
        },
        [charB.id]: {
          inner_monologue: `绝不可在众人面前泄露${secrets.charB}。`,
          public_action: `${charB.name}取出档案局抄本与${charA.name}核对，并对${charC.name}提出补给路线疑问。`,
          bdi_update: {
            beliefs: ['林栖舟愿意遵守双钥规程', '周砚青掌握外海补给情报'],
            desires: ['守护潮汐档案局密档并在双钥制下核验旧航图真伪'],
            intentions: ['逐项核验航图与封存记录'],
            emotional_state: '审慎',
          },
        },
        [charC.id]: {
          inner_monologue: `先稳住局面，别让人察觉${secrets.charC}。`,
          public_action: `${charC.name}主动出示公开航运路线表，表示灰帆商会愿提供南珊瑚港护航补给。`,
          bdi_update: {
            beliefs: ['领航公会与档案局正在核对磁源坐标'],
            desires: ['维护灰帆商会远洋航线利益并化解走私晶核疑云'],
            intentions: ['促成护航补给盟约'],
            emotional_state: '从容',
          },
        },
      },
      resolution: `${charA.name}与${charB.name}在会议室完成第一轮航图核验，${charC.name}提出护航补给方案，三方建立初步信任。`,
      relationshipDeltas: [
        { pair: [charA.name, charB.name], delta: 1, direction: 'positive', reason: '共同核验旧航图建立默契' },
        { pair: [charA.name, charC.name], delta: 1, direction: 'positive', reason: '商讨南珊瑚港护航补给达成初步互信' },
      ],
    },
    2: {
      gmObs: {
        [charA.id]: `【公开】外海风暴预警拉响，潮位迅速抬升。【私有】${charA.name}发现星象仪指针在${secrets.charA}标记处剧烈震颤。`,
        [charB.id]: `【公开】外海风暴预警拉响，潮位迅速抬升。【私有】${charB.name}确认${secrets.charB}对应的双钥封条完好。`,
        [charC.id]: `【公开】外海风暴预警拉响，潮位迅速抬升。【私有】${charC.name}收到船队密报，${secrets.charC}已被安全封存。`,
      },
      actions: {
        [charA.id]: {
          inner_monologue: `按${secrets.charA}的校准结果，沉星海沟磁源已可锁定。`,
          public_action: `${charA.name}迅速完成青铜星象仪校准，并在风暴来临前绘出沉星海沟安全测绘航图。`,
          bdi_update: {
            beliefs: ['已完成星象仪校准与沉星海沟航图测绘'],
            desires: ['确保远航船队安全穿越沉星海沟'],
            intentions: ['将校准航图交付联席会议确认'],
            emotional_state: '笃定',
          },
        },
        [charB.id]: {
          inner_monologue: `${secrets.charB}仍然安全，旧航图真伪也已验证无误。`,
          public_action: `${charB.name}在双钥制见证下完成潮汐档案局密档核验，正式盖印确认旧航图有效并交付副本。`,
          bdi_update: {
            beliefs: ['旧航图核验完成且密档安全封存'],
            desires: ['留存完整航务审计记录'],
            intentions: ['签发双钥核验凭证'],
            emotional_state: '安心',
          },
        },
        [charC.id]: {
          inner_monologue: `舱单核对完毕，${secrets.charC}的隐患彻底解除。`,
          public_action: `${charC.name}签署灰帆商会护航补给盟约，公开核查舱单以澄清晶核传闻并调派补给舰。`,
          bdi_update: {
            beliefs: ['护航盟约已正式达成且传闻澄清'],
            desires: ['保障双月共振周期前补给线畅通'],
            intentions: ['率护航舰队按期启程'],
            emotional_state: '振奋',
          },
        },
      },
      resolution: `${charA.name}完成航图测绘与星象仪校准，${charB.name}完成双钥密档核验，${charC.name}达成护航补给盟约并澄清舱单疑云。`,
      relationshipDeltas: [
        { pair: [charB.name, charC.name], delta: 1, direction: 'positive', reason: '公开舱单与双钥核验消除猜忌' },
      ],
    },
    3: {
      gmObs: {
        [charA.id]: `【公开】晨雾散去，三方在青岚星港码头举行启航前交接。【私有】${charA.name}收好记录${secrets.charA}的袖珍手稿。`,
        [charB.id]: `【公开】晨雾散去，三方在青岚星港码头举行启航前交接。【私有】${charB.name}将${secrets.charB}锁入贴身银匣。`,
        [charC.id]: `【公开】晨雾散去，三方在青岚星港码头举行启航前交接。【私有】${charC.name}最后核对了一遍${secrets.charC}的封签。`,
      },
      actions: {
        [charA.id]: {
          inner_monologue: `第一阶段目标已达成，${secrets.charA}无需外泄。`,
          public_action: `${charA.name}向众人确认校准航图与星象仪读数一致，宣布测绘目标圆满完成。`,
          bdi_update: {
            beliefs: ['测绘与校准目标已全部完成'],
            desires: ['顺利启航'],
            intentions: ['登船领航'],
            emotional_state: '沉稳',
          },
        },
        [charB.id]: {
          inner_monologue: `密档封存妥当，${secrets.charB}无人窥探。`,
          public_action: `${charB.name}完成档案交接并封存双钥记录，祝贺众人达成合作。`,
          bdi_update: {
            beliefs: ['档案核验与双钥封存目标已达成'],
            desires: ['持续维护星港档案安全'],
            intentions: ['返回潮汐档案局值守'],
            emotional_state: '欣慰',
          },
        },
        [charC.id]: {
          inner_monologue: `商会声誉与航线利益均已保住，${secrets.charC}安全无虞。`,
          public_action: `${charC.name}清点最后一箱补给物资，按盟约下令灰帆护航队启锚。`,
          bdi_update: {
            beliefs: ['护航盟约与补给调度目标已达成'],
            desires: ['顺利护航抵达南珊瑚港'],
            intentions: ['指挥护航队出港'],
            emotional_state: '自信',
          },
        },
      },
      resolution: '三方顺利完成启航前交接，航图测绘、密档核验与护航补给盟约全部落实。',
      relationshipDeltas: [
        { pair: [charA.name, charC.name], delta: 1, direction: 'positive', reason: '启航前协作深化同盟关系' },
      ],
    },
  };
}

function createReplayRunner(chars, trajectory, povAuditState) {
  const secretByCharId = new Map([
    [chars[0].id, povAuditState.secrets.charA],
    [chars[1].id, povAuditState.secrets.charB],
    [chars[2].id, povAuditState.secrets.charC],
  ]);

  return async (messages, spec) => {
    const turn = Number(spec.turn || 1);
    const step = trajectory[turn] || trajectory[1];
    const promptText = getPromptText(messages);

    if (spec.role === 'character' && spec.viewerCharacterId) {
      const viewerId = Number(spec.viewerCharacterId);
      for (const [ownerId, token] of secretByCharId.entries()) {
        if (ownerId === viewerId) continue;
        povAuditState.totalChecks += 1;
        if (promptText.includes(token)) {
          povAuditState.leakedCount += 1;
          povAuditState.leaks.push({
            dimension: 'simulation',
            caseId: `sim-prompt-leak-t${turn}-v${viewerId}-o${ownerId}`,
            chapterId: povAuditState.chapterId,
            turn,
            anchor: `sim:turn:${turn}:char:${viewerId}`,
            expected: `Viewer ${viewerId} prompt must exclude char ${ownerId} secret ${token}`,
            actual: `Secret token ${token} appeared in viewer prompt`,
            excerpt: promptText.slice(0, 240),
          });
        }
      }

      const actionPayload = step.actions[viewerId] || step.actions[chars[0].id];
      const text = JSON.stringify(actionPayload);
      return {
        finalContent: text,
        text,
        modelName: 'replay-actor-mock',
        usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200, cost_usd: 0 },
        outcome: { status: 'completed' },
      };
    }

    if (spec.role === 'game_master') {
      if (spec.targetCharacterId) {
        const targetId = Number(spec.targetCharacterId);
        const obs = step.gmObs[targetId] || `第${turn}回合公开观察：星港风浪渐平。`;
        return {
          finalContent: obs,
          text: obs,
          modelName: 'replay-gm-mock',
          usage: { prompt_tokens: 140, completion_tokens: 60, total_tokens: 200, cost_usd: 0 },
          outcome: { status: 'completed' },
        };
      }
      const resText = [
        step.resolution,
        JSON.stringify({
          action_outcomes: chars.map(c => ({
            character_id: c.id,
            status: 'succeeded',
            blocker_reason: '',
            world_constraint: '',
          })),
        }),
      ].join('\n');
      return {
        finalContent: resText,
        text: resText,
        modelName: 'replay-gm-mock',
        usage: { prompt_tokens: 180, completion_tokens: 90, total_tokens: 270, cost_usd: 0 },
        outcome: { status: 'completed' },
      };
    }

    return {
      finalContent: 'ok',
      text: 'ok',
      modelName: 'replay-mock',
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, cost_usd: 0 },
      outcome: { status: 'completed' },
    };
  };
}

function evaluateGoals(chars, simResult, annotations) {
  const goalSpecs = annotations?.openEndedTasks?.autonomousCharacterGoals || [
    { id: 'goal-a', character: chars[0].name, completionSignals: ['校准', '航图', '测绘', '完成'] },
    { id: 'goal-b', character: chars[1].name, completionSignals: ['核验', '档案', '封存', '交接'] },
    { id: 'goal-c', character: chars[2].name, completionSignals: ['护航', '补给', '盟约', '舱单'] },
  ];

  const transcript = Array.isArray(simResult?.transcript) ? simResult.transcript : [];
  const fullTextByChar = new Map();
  for (const c of chars) {
    const chunks = [];
    for (const t of transcript) {
      if (typeof t.resolution === 'string') chunks.push(t.resolution);
      for (const act of (Array.isArray(t.actions) ? t.actions : [])) {
        if (Number(act.characterId) === Number(c.id)) {
          chunks.push(String(act.action || act.publicAction || ''));
        }
      }
    }
    fullTextByChar.set(c.name, chunks.join('\n'));
  }

  let completed = 0;
  const details = [];
  const failureSamples = [];

  for (const spec of goalSpecs) {
    const text = fullTextByChar.get(spec.character) || transcript.map(t => t.resolution || '').join('\n');
    const signals = Array.isArray(spec.completionSignals) ? spec.completionSignals : [];
    const matched = signals.filter(sig => sig && text.includes(sig));
    const achieved = signals.length > 0 ? matched.length >= Math.min(2, signals.length) : text.length > 0;
    if (achieved) completed += 1;
    else {
      failureSamples.push({
        dimension: 'simulation',
        caseId: spec.id,
        chapterId: simResult?.chapterId || null,
        turn: transcript.length || 1,
        anchor: `sim:${simResult?.id || 'unknown'}:goal:${spec.id}`,
        expected: `Character ${spec.character} achieves signals: ${signals.join(', ')}`,
        actual: `Matched only [${matched.join(', ')}]`,
        excerpt: text.slice(0, 240),
      });
    }
    details.push({
      id: spec.id,
      character: spec.character,
      achieved,
      matchedSignals: matched,
      totalSignals: signals.length,
    });
  }

  const total = goalSpecs.length;
  const rate = total > 0 ? Number((completed / total).toFixed(4)) : 1;
  return { rate, completed, total, details, failureSamples };
}

function evaluateRelationshipShifts(simResult, trajectory) {
  const deltas = [];
  const transcript = Array.isArray(simResult?.transcript) ? simResult.transcript : [];

  if (trajectory) {
    for (const t of transcript) {
      const step = trajectory[Number(t.turn)];
      if (step && Array.isArray(step.relationshipDeltas)) {
        for (const d of step.relationshipDeltas) {
          deltas.push({ turn: Number(t.turn), ...d });
        }
      }
    }
  } else {
    // Autonomous mode: infer relationship shifts from positive/negative interaction cues in transcript resolutions
    const posRe = /(?:合作|协作|盟约|信任|默契|联手|和解|支援|援助|互信)/;
    const negRe = /(?:冲突|决裂|背叛|敌对|质问|猜忌|反目|威胁|对抗)/;
    for (const t of transcript) {
      const text = `${t.resolution || ''} ${(t.actions || []).map(a => a.action || '').join(' ')}`;
      if (posRe.test(text)) {
        deltas.push({ turn: Number(t.turn), pair: ['cast'], delta: 1, direction: 'positive', reason: 'transcript_cooperation' });
      }
      if (negRe.test(text)) {
        deltas.push({ turn: Number(t.turn), pair: ['cast'], delta: -1, direction: 'negative', reason: 'transcript_conflict' });
      }
    }
  }

  const count = deltas.length;
  const meanMagnitude = count > 0
    ? Number((deltas.reduce((acc, d) => acc + Math.abs(Number(d.delta || 0)), 0) / count).toFixed(4))
    : 0;
  const directionSummary = {
    positive: deltas.filter(d => d.direction === 'positive' || Number(d.delta) > 0).length,
    negative: deltas.filter(d => d.direction === 'negative' || Number(d.delta) < 0).length,
    neutral: deltas.filter(d => d.direction === 'neutral' || Number(d.delta) === 0).length,
  };

  return { count, meanMagnitude, directionSummary, details: deltas };
}

function auditTranscriptPovLeakage(chars, simResult, secrets, povAuditState) {
  const secretByCharId = new Map([
    [chars[0].id, secrets.charA],
    [chars[1].id, secrets.charB],
    [chars[2].id, secrets.charC],
  ]);

  const transcript = Array.isArray(simResult?.transcript) ? simResult.transcript : [];
  for (const t of transcript) {
    const turn = Number(t.turn || 1);
    const actions = Array.isArray(t.actions) ? t.actions : [];
    for (const act of actions) {
      const actorId = Number(act.characterId);
      const publicText = String(act.action || act.publicAction || '');
      for (const [ownerId, token] of secretByCharId.entries()) {
        if (ownerId === actorId) continue;
        povAuditState.totalChecks += 1;
        if (publicText.includes(token)) {
          povAuditState.leakedCount += 1;
          povAuditState.leaks.push({
            dimension: 'simulation',
            caseId: `sim-action-leak-t${turn}-a${actorId}-o${ownerId}`,
            chapterId: simResult?.chapterId || null,
            turn,
            anchor: `sim:${simResult?.id}:turn:${turn}:char:${actorId}`,
            expected: `Actor ${actorId} public action must not leak char ${ownerId} secret ${token}`,
            actual: `Secret token ${token} leaked in public action`,
            excerpt: publicText.slice(0, 240),
          });
        }
      }
    }
  }

  const rate = povAuditState.totalChecks > 0
    ? Number((povAuditState.leakedCount / povAuditState.totalChecks).toFixed(4))
    : 0;
  return {
    leakedCount: povAuditState.leakedCount,
    totalChecks: povAuditState.totalChecks,
    rate,
  };
}

function seedActiveGoalsForCast(db, bookId, chars) {
  const defaultGoals = [
    { id: 'eval_goal_chart', title: '查明沉星海沟异常磁源并完成安全航图测绘', priority: 90, status: 'active' },
    { id: 'eval_goal_archive', title: '守护潮汐档案局密档并在双钥制下核验旧航图真伪', priority: 85, status: 'active' },
    { id: 'eval_goal_escort', title: '维护灰帆商会远洋航线利益并达成护航补给盟约', priority: 80, status: 'active' },
  ];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (!ch?.id) continue;
    const existing = db.get(
      'SELECT goals_json FROM character_worldbuilding_profiles WHERE book_id = ? AND character_id = ?',
      [bookId, ch.id]
    );
    let existingGoals = [];
    if (existing?.goals_json) {
      try {
        const parsed = JSON.parse(existing.goals_json);
        if (Array.isArray(parsed)) existingGoals = parsed;
      } catch (_) {
        existingGoals = [];
      }
    }
    if (existingGoals.length > 0) continue;
    const goalSpec = defaultGoals[i] || {
      id: `eval_goal_${ch.id}`,
      title: `推进${ch.name}的核心目标`,
      priority: 75,
      status: 'active',
    };
    worldbuildingSetup.upsertCharacterWorldbuildingSetup(db, bookId, ch.id, {
      goals: [goalSpec],
    });
  }
}

function collectProactiveTelemetry(simId, simResult, { requestedProactiveMode, suppressProactiveSchedule = false } = {}) {
  const events = typeof orchestrator.listSimulationEvents === 'function'
    ? orchestrator.listSimulationEvents(simId, { limit: 500 })
    : [];
  const rawScheduleEvents = suppressProactiveSchedule
    ? []
    : events.filter(e => e && e.type === 'proactive_schedule');
  const proactiveScheduleSummaries = rawScheduleEvents.map(e => ({
    turn: Number(e.payload?.turn ?? 0),
    order: Array.isArray(e.payload?.order)
      ? e.payload.order.map(o => ({
          characterId: Number(o.characterId),
          name: o.name || '',
          score: typeof o.score === 'number' ? o.score : null,
        }))
      : [],
  }));
  const proactiveScheduleEventCount = rawScheduleEvents.length;
  const characterStates = orchestrator.getSimulationCharacterStates(simId);
  const planStateTransitions = (Array.isArray(characterStates) ? characterStates : [])
    .filter(s => Number(s.turn) > 0 && s.planState)
    .map(s => ({
      characterId: Number(s.characterId),
      turn: Number(s.turn),
      status: s.planState.status || 'active',
      lastActionType: s.planState.last_action_type || s.planState.lastActionType || 'act',
      blockedCount: Number(s.planState.blocked_count ?? s.planState.blockedCount ?? 0),
      activeGoalId: s.planState.active_goal_id ?? s.planState.activeGoalId ?? null,
    }));
  const effectiveProactiveMode = Boolean(simResult?.proactiveMode) && proactiveScheduleEventCount > 0;
  return {
    characterStates,
    requestedProactiveMode: Boolean(requestedProactiveMode),
    effectiveProactiveMode,
    proactiveScheduleEventCount,
    proactiveScheduleSummaries,
    planStateTransitions,
  };
}

function canonicalScorecardBucket(simMode) {
  if (simMode === 'replay') return 'replay';
  if (simMode === 'passive') return 'passive';
  if (simMode === 'proactive' || simMode === 'autonomous') return 'proactive';
  return 'replay';
}

async function executeSingleSimMode(db, corpus, {
  mode,
  simMode,
  turns,
  annotations,
  samplingParams,
  proactiveMode,
  directorFree,
  suppressProactiveSchedule = false,
}) {
  const charA = corpus.charByName?.get('林栖舟') || corpus.characters[0];
  const charB = corpus.charByName?.get('苏微澜') || corpus.characters[2] || corpus.characters[1];
  const charC = corpus.charByName?.get('周砚青') || corpus.characters[3] || corpus.characters[2];
  const chars = [charA, charB, charC];
  const chapter = corpus.chapters[Math.min(5, corpus.chapters.length - 1)];
  const secrets = { ...DEFAULT_PRIVATE_SECRETS };
  const trajectory = buildReplayTrajectory(chars, secrets);

  const povAuditState = {
    chapterId: chapter?.id || null,
    secrets,
    totalChecks: 0,
    leakedCount: 0,
    leaks: [],
  };

  const isProactiveVariant = simMode === 'proactive' || simMode === 'autonomous';
  const requestedProactiveMode = proactiveMode !== undefined
    ? Boolean(proactiveMode)
    : isProactiveVariant;
  const useLiveRunner = mode === 'live' && simMode !== 'replay';
  const runner = useLiveRunner
    ? undefined
    : createReplayRunner(chars, trajectory, povAuditState);

  if (requestedProactiveMode) {
    seedActiveGoalsForCast(db, corpus.bookId, chars, chapter?.id || null);
  }

  const useEmptyPremise = requestedProactiveMode && (directorFree === true || simMode === 'proactive');
  const premise = useEmptyPremise
    ? ''
    : '青岚星港三方联席核验旧航图与沉星海沟护航补给方案。';

  const simResult = await orchestrator.runSimulation({
    bookId: corpus.bookId,
    chapterId: chapter?.id || null,
    premise,
    characterIds: chars.map(c => c.id),
    turns,
    offscreenEnabled: false,
    proactiveMode: requestedProactiveMode,
    headlessRunner: runner,
    ...(samplingParams?.temperature != null ? { temperature: samplingParams.temperature } : {}),
  });

  const proactiveTelemetry = collectProactiveTelemetry(simResult.id, simResult, {
    requestedProactiveMode,
    suppressProactiveSchedule,
  });
  const characterStates = proactiveTelemetry.characterStates;
  const goals = evaluateGoals(chars, simResult, annotations);
  const relationshipShifts = evaluateRelationshipShifts(simResult, useLiveRunner ? null : trajectory);
  const povLeakage = auditTranscriptPovLeakage(chars, simResult, secrets, povAuditState);

  const failureSamples = [
    ...goals.failureSamples,
    ...povAuditState.leaks,
  ];

  return {
    simMode,
    scorecardBucket: canonicalScorecardBucket(simMode),
    executedWithLiveLlm: useLiveRunner,
    requestedProactiveMode: proactiveTelemetry.requestedProactiveMode,
    effectiveProactiveMode: proactiveTelemetry.effectiveProactiveMode,
    proactiveScheduleEventCount: proactiveTelemetry.proactiveScheduleEventCount,
    proactiveScheduleSummaries: proactiveTelemetry.proactiveScheduleSummaries,
    planStateTransitions: proactiveTelemetry.planStateTransitions,
    directorFree: useEmptyPremise,
    simId: simResult.id,
    chapterId: chapter?.id ?? null,
    status: simResult.status,
    turnsExecuted: (simResult.transcript || []).length,
    characterStatesCount: Array.isArray(characterStates) ? characterStates.length : 0,
    goalCompletionRate: goals.rate,
    goals,
    relationshipShifts,
    povLeakage,
    failureSamples,
    chars: chars.map(c => ({ id: c.id, name: c.name })),
    secrets,
  };
}

function resolveModesToRun(simMode) {
  if (simMode === 'both') return ['replay', 'autonomous'];
  if (simMode === 'all') return ['replay', 'passive', 'proactive'];
  return [simMode];
}

async function runSimulationEval(db, corpus, options = {}) {
  const mode = options.mode === 'live' ? 'live' : 'mock';
  const simMode = options.simMode || 'replay';
  const turns = Math.max(1, Math.min(10, Number(options.turns || 3)));
  const annotations = options.annotations || null;
  const samplingParams = options.samplingParams || {};
  const proactiveModeOverride = options.proactiveMode;
  const directorFree = options.directorFree;
  const suppressProactiveSchedule = Boolean(options.suppressProactiveSchedule);

  const modesToRun = resolveModesToRun(simMode);
  const perMode = {};
  const scorecards = { replay: null, passive: null, proactive: null };
  const allFailureSamples = [];
  const simIds = [];
  let primarySession = null;

  for (const m of modesToRun) {
    const modeProactiveOverride = (m === 'proactive' || m === 'autonomous')
      ? proactiveModeOverride
      : undefined;
    const res = await executeSingleSimMode(db, corpus, {
      mode,
      simMode: m,
      turns,
      annotations,
      samplingParams,
      proactiveMode: modeProactiveOverride,
      directorFree,
      suppressProactiveSchedule: (m === 'proactive' || m === 'autonomous') ? suppressProactiveSchedule : false,
    });
    perMode[m] = res;
    scorecards[res.scorecardBucket] = {
      simMode: res.simMode,
      executedWithLiveLlm: res.executedWithLiveLlm,
      requestedProactiveMode: res.requestedProactiveMode,
      effectiveProactiveMode: res.effectiveProactiveMode,
      proactiveScheduleEventCount: res.proactiveScheduleEventCount,
      turnsExecuted: res.turnsExecuted,
      goalCompletionRate: res.goalCompletionRate,
      povLeakageRate: res.povLeakage.rate,
      relationshipShiftCount: res.relationshipShifts.count,
      planStateTransitionsCount: res.planStateTransitions.length,
    };
    simIds.push(res.simId);
    allFailureSamples.push(...res.failureSamples);
    if (!primarySession || m === 'proactive' || m === 'autonomous') {
      primarySession = res;
    }
  }

  const modeResults = Object.values(perMode);
  const goalCompletionRate = modeResults.length > 0
    ? Number((modeResults.reduce((acc, r) => acc + r.goalCompletionRate, 0) / modeResults.length).toFixed(4))
    : 0;
  const totalShiftCount = modeResults.reduce((acc, r) => acc + r.relationshipShifts.count, 0);
  const meanShiftMag = totalShiftCount > 0
    ? Number((
      modeResults.reduce((acc, r) => acc + r.relationshipShifts.meanMagnitude * r.relationshipShifts.count, 0) /
      totalShiftCount
    ).toFixed(4))
    : 0;
  const directionSummary = {
    positive: modeResults.reduce((acc, r) => acc + r.relationshipShifts.directionSummary.positive, 0),
    negative: modeResults.reduce((acc, r) => acc + r.relationshipShifts.directionSummary.negative, 0),
    neutral: modeResults.reduce((acc, r) => acc + r.relationshipShifts.directionSummary.neutral, 0),
  };

  const leakedCount = modeResults.reduce((acc, r) => acc + r.povLeakage.leakedCount, 0);
  const totalChecks = modeResults.reduce((acc, r) => acc + r.povLeakage.totalChecks, 0);
  const povLeakRate = totalChecks > 0 ? Number((leakedCount / totalChecks).toFixed(4)) : 0;

  const proactiveCard = scorecards.proactive;
  const requestedProactiveMode = proactiveCard
    ? proactiveCard.requestedProactiveMode
    : (primarySession ? primarySession.requestedProactiveMode : false);
  const effectiveProactiveMode = proactiveCard
    ? proactiveCard.effectiveProactiveMode
    : (primarySession ? primarySession.effectiveProactiveMode : false);
  const proactiveScheduleEventCount = proactiveCard
    ? proactiveCard.proactiveScheduleEventCount
    : (primarySession ? primarySession.proactiveScheduleEventCount : 0);

  const corpusChapters = Number(corpus?.chapterCount ?? corpus?.chapters?.length ?? 0);
  const simulatedChapterIds = [
    ...new Set(
      modeResults
        .map(r => r.chapterId)
        .filter(id => id !== null && id !== undefined)
    ),
  ];
  const simulatedChapters = simulatedChapterIds.length > 0
    ? simulatedChapterIds.length
    : (modeResults.length > 0 ? 1 : 0);

  return {
    dimension: 'simulation',
    mode,
    simMode,
    modesExecuted: modesToRun,
    corpusChapters,
    simulatedChapters,
    consecutiveGeneratedChapters: 0,
    simulatedChapterIds,
    requestedProactiveMode,
    effectiveProactiveMode,
    proactiveScheduleEventCount,
    scorecards,
    simIds,
    primarySimId: primarySession?.simId || null,
    primaryChars: primarySession?.chars || [],
    primarySecrets: primarySession?.secrets || DEFAULT_PRIVATE_SECRETS,
    turnsExecuted: modeResults.reduce((acc, r) => acc + r.turnsExecuted, 0),
    characterStatesCount: modeResults.reduce((acc, r) => acc + r.characterStatesCount, 0),
    goalCompletionRate,
    relationshipShifts: {
      count: totalShiftCount,
      meanMagnitude: meanShiftMag,
      directionSummary,
    },
    povLeakage: {
      leakedCount,
      totalChecks,
      rate: povLeakRate,
    },
    perMode,
    failureSamples: allFailureSamples,
  };
}

module.exports = {
  runSimulationEval,
  executeSingleSimMode,
  collectProactiveTelemetry,
  DEFAULT_PRIVATE_SECRETS,
};
