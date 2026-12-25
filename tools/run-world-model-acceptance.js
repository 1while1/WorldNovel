#!/usr/bin/env node
// End-to-End World-Model Acceptance Runner (GitHub Issue #62):
// Executes the complete author-to-prose world-model lifecycle:
// 1. World setup: 2 factions, 3 conflicting characters, 1 private intel item, limited resources, 1 time-bound commitment
// 2. 30-day multi-turn progression with off-screen character departure & return + traceable cross-character causal chain
// 3. Independent branch comparison (altered initial condition -> divergent outcomes without polluting main branch)
// 4. Interrupt -> v5 backup -> delete -> restore -> resume idempotency across all 6 simulation tables
// 5. Storyline planning (#75) -> Dual-POV prose rendering (#63) -> Bidirectional fact verification (#76) -> Explicit export
// 6. Structured JSON archiving (inputs, trajectories, cost telemetry, verdicts) + 20-50 chapter stability verification
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createPovAuditAccumulator,
  auditPromptPayload,
  auditRenderedProseOutput,
  summarizePovAudit,
} = require('../test/eval/pov-audit');
const {
  CostBudgetController,
  loadPricingTable,
  runWithBudgetContext,
} = require('../server/evalCostBudget');

const PRIVATE_TOKENS = {
  linPrivate: 'LIN_PRIVATE_INNER_881',
  suPrivate: 'SU_PRIVATE_INNER_882',
  suIntel: 'ACCEPT_SECRET_REEF_MAP_7741',
  zhouPrivate: 'ZHOU_PRIVATE_INNER_883',
};

function parseArgs(argv) {
  const opts = {
    mode: 'mock',
    chapters: 20,
    turns: 10,
    proactive: true,
    outDir: null,
    skipStability: false,
    stabilityRepeats: 1,
    maxCostUsd: null,
    pricingFile: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--mode=')) {
      opts.mode = arg.slice('--mode='.length).trim();
    } else if (arg === '--mode' && argv[i + 1]) {
      opts.mode = argv[++i].trim();
    } else if (arg.startsWith('--chapters=')) {
      opts.chapters = Number(arg.slice('--chapters='.length));
    } else if (arg === '--chapters' && argv[i + 1]) {
      opts.chapters = Number(argv[++i]);
    } else if (arg.startsWith('--turns=')) {
      opts.turns = Number(arg.slice('--turns='.length));
    } else if (arg === '--turns' && argv[i + 1]) {
      opts.turns = Number(argv[++i]);
    } else if (arg === '--proactive') {
      opts.proactive = true;
    } else if (arg === '--no-proactive') {
      opts.proactive = false;
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = arg.slice('--out-dir='.length).trim();
    } else if (arg === '--out-dir' && argv[i + 1]) {
      opts.outDir = argv[++i].trim();
    } else if (arg === '--skip-stability') {
      opts.skipStability = true;
    } else if (arg.startsWith('--stability-repeats=')) {
      opts.stabilityRepeats = Number(arg.slice('--stability-repeats='.length));
    } else if (arg === '--stability-repeats' && argv[i + 1]) {
      opts.stabilityRepeats = Number(argv[++i]);
    } else if (arg.startsWith('--max-cost-usd=')) {
      opts.maxCostUsd = Number(arg.slice('--max-cost-usd='.length));
    } else if (arg === '--max-cost-usd' && argv[i + 1]) {
      opts.maxCostUsd = Number(argv[++i]);
    } else if (arg.startsWith('--pricing-file=')) {
      opts.pricingFile = arg.slice('--pricing-file='.length).trim();
    } else if (arg === '--pricing-file' && argv[i + 1]) {
      opts.pricingFile = argv[++i].trim();
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    }
  }
  return opts;
}

function getPromptText(messages) {
  if (!Array.isArray(messages)) return '';
  return messages.map(m => String(m?.content || '')).join('\n');
}

function makeScenarioRunner({ lin, su, zhou, pauseCriticOnTurn = null }) {
  return async (messages, spec) => {
    const turn = Number(spec.turn || 1);
    const prompt = getPromptText(messages);

    if (spec.role === 'critic') {
      if (pauseCriticOnTurn && turn === pauseCriticOnTurn) {
        return {
          finalContent: JSON.stringify({
            action: 'pause_for_author',
            reason: '阶段性暂停等待作者备份与审阅',
            directive: '暂停后继续完成剩余回合',
          }),
          modelName: 'accept-critic-mock',
          usage: { prompt_tokens: 60, completion_tokens: 30, total_tokens: 90, cost_usd: 0.0001 },
          outcome: { status: 'completed' },
        };
      }
      return {
        finalContent: JSON.stringify({ action: 'approve', reason: '通过', directive: '' }),
        modelName: 'accept-critic-mock',
        usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70, cost_usd: 0.0001 },
        outcome: { status: 'completed' },
      };
    }

    if (spec.role === 'game_master') {
      if (spec.targetCharacterId) {
        const tid = Number(spec.targetCharacterId);
        if (tid === lin.id) {
          const text = `第${turn}回合：青岚码头风浪渐起，林栖舟清点有限补给箱并准备在十五日契约期限前校准暗礁航线。`;
          return {
            finalContent: text,
            text,
            modelName: 'accept-gm-mock',
            usage: { prompt_tokens: 110, completion_tokens: 50, total_tokens: 160, cost_usd: 0.0002 },
            outcome: { status: 'completed' },
          };
        }
        if (tid === su.id) {
          const text = `第${turn}回合：苏微澜独自在档案局暗格核验${PRIVATE_TOKENS.suIntel}（私密情报，未向他人公开）。`;
          return {
            finalContent: text,
            text,
            modelName: 'accept-gm-mock',
            usage: { prompt_tokens: 110, completion_tokens: 50, total_tokens: 160, cost_usd: 0.0002 },
            outcome: { status: 'completed' },
          };
        }
        const zText = `第${turn}回合：周砚青在外海补给航道巡查灰帆商会货船并调配有限银币与淡水。`;
        return {
          finalContent: zText,
          text: zText,
          modelName: 'accept-gm-mock',
          usage: { prompt_tokens: 110, completion_tokens: 50, total_tokens: 160, cost_usd: 0.0002 },
          outcome: { status: 'completed' },
        };
      }

      // GM resolution derived strictly from observed character actions in the compiled prompt
      const jointSurveyTriggered = prompt.includes('联合勘测');
      const resolution = jointSurveyTriggered
        ? `第${turn}回合裁决：林栖舟依据掌握的暗礁秘图坐标促成青岚领航公会与灰帆商会联合勘测并共享补给，提前化解封港冲突。`
        : (turn <= 3
          ? `第${turn}回合裁决：林栖舟加紧推进十五日契约测绘，周砚青启程离港前往外海暗礁筹措补给，苏微澜维持档案局封存警戒。`
          : (turn <= 7
            ? `第${turn}回合裁决：断桥与风暴延误了外海补给，林栖舟依靠有限物资稳住码头，苏微澜暗中记录异常潮位。`
            : `第${turn}回合裁决：周砚青自外海返回青岚码头并带回补给线索，林栖舟据此完成暗礁航线测绘并履行十五日承诺，三方矛盾迎来转折。`));

      const presentIds = [lin.id, su.id, ...(prompt.includes(zhou.name) ? [zhou.id] : [])];
      const text = [
        resolution,
        JSON.stringify({
          action_outcomes: presentIds.map(id => ({
            character_id: id,
            status: 'succeeded',
            blocker_reason: '',
            world_constraint: '',
          })),
        }),
      ].join('\n');
      return {
        finalContent: text,
        text,
        modelName: 'accept-gm-mock',
        usage: { prompt_tokens: 160, completion_tokens: 80, total_tokens: 240, cost_usd: 0.0003 },
        outcome: { status: 'completed' },
      };
    }

    if (spec.role === 'character') {
      const vid = Number(spec.viewerCharacterId);
      if (vid === lin.id) {
        // React strictly to Lin's compiled belief context (whether Lin knows secret_reef_map)
        const linKnowsSecretReefMap = prompt.includes(PRIVATE_TOKENS.suIntel);
        const payload = {
          inner_monologue: linKnowsSecretReefMap
            ? `${PRIVATE_TOKENS.linPrivate}：第${turn}回合我已掌握暗礁秘图坐标，可直接推动领航公会与商会联合勘测。`
            : `${PRIVATE_TOKENS.linPrivate}：第${turn}回合必须在十五日内完成测绘，同时守住有限补给。`,
          public_action: linKnowsSecretReefMap
            ? `林栖舟依据已知的暗礁秘图坐标，提议与灰帆商会联合勘测并签署补给共享协议（第${turn}回合）。`
            : (turn >= 8
              ? `林栖舟结合周砚青返港带回的外海线索，在十五日契约期限内完成沉星海沟安全航图交付（第${turn}回合）。`
              : `林栖舟在青岚码头核对有限补给清单并测绘外海潮位（第${turn}回合）。`),
          action_type: 'act',
          bdi_update: {
            beliefs: linKnowsSecretReefMap
              ? [`第${turn}回合已掌握secret_reef_map暗礁坐标`, '领航公会与灰帆商会具备联合勘测条件']
              : [`第${turn}回合补给有限`, '需在十五日内完成测绘承诺'],
            desires: [
              linKnowsSecretReefMap
                ? '依托secret_reef_map促成青岚领航公会与灰帆商会联合勘测'
                : '公开安全航道并履行十五日承诺',
            ],
            intentions: [linKnowsSecretReefMap ? '推动联合勘测与补给共享(secret_reef_map)' : '核对航图与补给'],
            emotional_state: linKnowsSecretReefMap ? '果断' : (turn >= 8 ? '笃定' : '专注'),
          },
        };
        const text = JSON.stringify(payload);
        return {
          finalContent: text,
          text,
          modelName: 'accept-actor-mock',
          usage: { prompt_tokens: 100, completion_tokens: 70, total_tokens: 170, cost_usd: 0.0002 },
          outcome: { status: 'completed' },
        };
      }
      if (vid === su.id) {
        const jointProposalVisible = prompt.includes('联合勘测');
        const payload = {
          inner_monologue: `${PRIVATE_TOKENS.suPrivate}：${PRIVATE_TOKENS.suIntel}绝不可在封港结束前随意扩散。`,
          public_action: jointProposalVisible
            ? `苏微澜在双钥规程下核验联合勘测方案并留存档案局审计记录（第${turn}回合）。`
            : `苏微澜坚持按双钥制封存潮汐档案局密档，并提醒众人遵守大潮禁航令（第${turn}回合）。`,
          action_type: 'act',
          bdi_update: {
            beliefs: [jointProposalVisible ? `第${turn}回合联合勘测已进入双钥核验流程` : `第${turn}回合密档封存完好`],
            desires: ['守护潮汐档案局机密'],
            intentions: [jointProposalVisible ? '监督联合勘测双钥审计' : '严守双钥审核流程'],
            emotional_state: '审慎',
          },
        };
        const text = JSON.stringify(payload);
        return {
          finalContent: text,
          text,
          modelName: 'accept-actor-mock',
          usage: { prompt_tokens: 100, completion_tokens: 70, total_tokens: 170, cost_usd: 0.0002 },
          outcome: { status: 'completed' },
        };
      }
      const jointProposalVisible = prompt.includes('联合勘测');
      const payload = {
        inner_monologue: `${PRIVATE_TOKENS.zhouPrivate}：维护灰帆商会的航线利益与利润。`,
        public_action: jointProposalVisible
          ? `周砚青代表灰帆商会评估联合勘测方案并调配护航补给（第${turn}回合）。`
          : `周砚青代表灰帆商会核算运费并带回外海暗礁补给情报（第${turn}回合）。`,
        action_type: 'act',
        bdi_update: {
          beliefs: [`第${turn}回合灰帆商船补给紧张`],
          desires: ['保住灰帆商会远洋航线主导权'],
          intentions: [jointProposalVisible ? '参与联合勘测议价' : '以补给换取航线议价权'],
          emotional_state: '精明',
        },
      };
      const text = JSON.stringify(payload);
      return {
        finalContent: text,
        text,
        modelName: 'accept-actor-mock',
        usage: { prompt_tokens: 100, completion_tokens: 70, total_tokens: 170, cost_usd: 0.0002 },
        outcome: { status: 'completed' },
      };
    }

    return {
      finalContent: 'ok',
      text: 'ok',
      modelName: 'accept-mock',
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, cost_usd: 0 },
      outcome: { status: 'completed' },
    };
  };
}

function makeWorldStateEquivalenceRunner({ c1, c2, c3, pauseCriticOnTurn = null }) {
  return async (_messages, spec) => {
    const turn = Number(spec.turn || 1);
    if (spec.role === 'critic') {
      if (pauseCriticOnTurn && turn === pauseCriticOnTurn) {
        return {
          finalContent: JSON.stringify({
            action: 'pause_for_author',
            reason: 'stage4_equivalence_pause',
            directive: 'resume_without_overrides',
          }),
          modelName: 'accept-eq-critic-mock',
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60, cost_usd: 0.0001 },
          outcome: { status: 'completed' },
        };
      }
      return {
        finalContent: JSON.stringify({ action: 'approve', reason: 'ok', directive: '' }),
        modelName: 'accept-eq-critic-mock',
        usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45, cost_usd: 0.0001 },
        outcome: { status: 'completed' },
      };
    }

    if (spec.role === 'game_master') {
      if (spec.targetCharacterId) {
        const text = `第${turn}回合观察：青岚码头清点有限补给箱并推进测绘。`;
        return {
          finalContent: text,
          text,
          modelName: 'accept-eq-gm-mock',
          usage: { prompt_tokens: 50, completion_tokens: 25, total_tokens: 75, cost_usd: 0.0001 },
          outcome: { status: 'completed' },
        };
      }
      const text = [
        `第${turn}回合裁决：在场角色完成补给核验与航道测绘。`,
        JSON.stringify({
          action_outcomes: [
            { character_id: c1.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
            { character_id: c2.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
          ],
        }),
      ].join('\n');
      return {
        finalContent: text,
        text,
        modelName: 'accept-eq-gm-mock',
        usage: { prompt_tokens: 60, completion_tokens: 30, total_tokens: 90, cost_usd: 0.0001 },
        outcome: { status: 'completed' },
      };
    }

    const vid = Number(spec.viewerCharacterId);
    const name = vid === c1.id ? c1.name : (vid === c2.id ? c2.name : c3.name);
    const payload = {
      inner_monologue: `${name}内心独白（第${turn}回合）`,
      public_action: `${name}在青岚码头核验补给并记录第${turn}回合潮位`,
      action_type: 'act',
      ...(vid === c1.id
        ? {
            action_intent: {
              title: '清点有限补给箱',
              summary: `第${turn}回合扣减补给箱余量`,
              changes: [
                {
                  change_kind: 'character_state',
                  subject_ref: String(c1.id),
                  field_key: 'supply_crates',
                  new_value: String(Math.max(0, 100 - turn * 5)),
                },
              ],
            },
          }
        : {}),
      bdi_update: {
        beliefs: [`第${turn}回合补给余量已更新`],
        desires: ['按期完成测绘'],
        intentions: ['核验补给并记录潮位'],
        emotional_state: '专注',
      },
    };
    const text = JSON.stringify(payload);
    return {
      finalContent: text,
      text,
      modelName: 'accept-eq-actor-mock',
      usage: { prompt_tokens: 50, completion_tokens: 40, total_tokens: 90, cost_usd: 0.0001 },
      outcome: { status: 'completed' },
    };
  };
}

function collectWorldStateTrajectory(db, orchestrator, simId, bookId) {
  const sim = orchestrator.getSimulation(simId);
  const ledgerRows = db.all(
    `SELECT idempotency_key, action_type, resource_deducted, event_delivered
     FROM simulation_action_ledger
     WHERE session_id = ?
     ORDER BY turn_index ASC, id ASC`,
    [simId]
  );
  const offscreenEventsCount = Number(
    db.get('SELECT COUNT(*) AS n FROM offscreen_events WHERE book_id = ?', [bookId])?.n || 0
  );
  const discoveredCluesCount = Number(
    db.get(
      'SELECT COUNT(*) AS n FROM offscreen_clues WHERE book_id = ? AND discovered_at_day IS NOT NULL',
      [bookId]
    )?.n || 0
  );
  const startWorldDay = sim.startWorldDay != null ? Number(sim.startWorldDay) : null;
  const horizonDays = sim.horizonDays != null ? Number(sim.horizonDays) : null;
  const deadlineDay = startWorldDay != null && horizonDays != null ? startWorldDay + horizonDays : null;
  const normalizeKey = key => String(key || '').replace(`${simId}:`, '<sim>:');
  return {
    status: sim.status,
    startWorldDay,
    horizonDays,
    deadlineDay,
    worldClockDay: Number(sim.worldClockDay ?? 1),
    daysPerTurn: sim.daysPerTurn != null ? Number(sim.daysPerTurn) : null,
    offscreenEnabled: sim.offscreenEnabled,
    protagonistId: sim.protagonistId ?? null,
    protagonistLocationId: sim.protagonistLocationId ?? null,
    presentCharacterIds: sim.presentCharacterIds ?? null,
    turnCount: (sim.transcript || []).length,
    actorsPerTurn: (sim.transcript || []).map(t =>
      (Array.isArray(t.actions) ? t.actions : [])
        .map(a => Number(a.characterId))
        .sort((a, b) => a - b)
    ),
    ledgerKeys: ledgerRows.map(r => normalizeKey(r.idempotency_key)),
    turnCommitKeys: ledgerRows
      .filter(r => r.action_type === 'turn_commit')
      .map(r => normalizeKey(r.idempotency_key)),
    resourceDeductionCount: ledgerRows.filter(r => Number(r.resource_deducted) === 1).length,
    offscreenEventsCount,
    discoveredCluesCount,
  };
}

function compareWorldStateTrajectories(baseline, candidate, options = {}) {
  const mismatches = [];
  const checkEq = (field, a, b) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      mismatches.push({ field, expected: a, actual: b });
    }
  };
  checkEq('status', baseline.status, candidate.status);
  checkEq('startWorldDay', baseline.startWorldDay, candidate.startWorldDay);
  checkEq('deadlineDay', baseline.deadlineDay, candidate.deadlineDay);
  checkEq('worldClockDay', baseline.worldClockDay, candidate.worldClockDay);
  checkEq('daysPerTurn', baseline.daysPerTurn, candidate.daysPerTurn);
  checkEq('offscreenEnabled', baseline.offscreenEnabled, candidate.offscreenEnabled);
  checkEq('turnCount', baseline.turnCount, candidate.turnCount);
  checkEq('actorsPerTurn', baseline.actorsPerTurn, candidate.actorsPerTurn);
  checkEq('ledgerKeys', baseline.ledgerKeys, candidate.ledgerKeys);
  checkEq('resourceDeductionCount', baseline.resourceDeductionCount, candidate.resourceDeductionCount);
  checkEq('offscreenEventsCount', baseline.offscreenEventsCount, candidate.offscreenEventsCount);
  checkEq('discoveredCluesCount', baseline.discoveredCluesCount, candidate.discoveredCluesCount);

  const absentIds = Array.isArray(options.absentCharacterIds) ? options.absentCharacterIds.map(Number) : [];
  if (absentIds.length > 0) {
    const leaked = candidate.actorsPerTurn.some(turnActors =>
      turnActors.some(id => absentIds.includes(Number(id)))
    );
    if (leaked) {
      mismatches.push({
        field: 'absentCharacterExclusion',
        expected: `excluded:${absentIds.join(',')}`,
        actual: candidate.actorsPerTurn,
      });
    }
  }
  if (options.expectOffscreenSuppressed && candidate.offscreenEventsCount !== 0) {
    mismatches.push({
      field: 'offscreenSuppression',
      expected: 0,
      actual: candidate.offscreenEventsCount,
    });
  }
  if (options.expectClueDiscovery && candidate.discoveredCluesCount <= 0) {
    mismatches.push({
      field: 'protagonistClueDiscovery',
      expected: '>0',
      actual: candidate.discoveredCluesCount,
    });
  }
  return {
    passed: mismatches.length === 0,
    mismatches,
    baseline,
    candidate,
  };
}

async function runStage4WorldStateEquivalence() {
  const db = require('../server/db');
  const characters = require('../server/domain/characters');
  const worldEntities = require('../server/domain/worldEntities');
  const offscreenEngine = require('../server/domain/offscreenEngine');
  const bookBackup = require('../server/bookBackup');
  const orchestrator = require('../server/simulation/orchestrator');

  const tempDirs = [];
  const openIsolatedDb = async (tag) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wn-stage4-eq-${tag}-`));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'novel.db');
    orchestrator.clearSessions();
    db.close();
    await db.init({ filePath });
    return { dir, filePath };
  };

  const seedIsolatedWorld = () => {
    const now = new Date().toISOString();
    const bookId = Number(
      db.run(
        'INSERT INTO books (title, created_at, updated_at) VALUES (?, ?, ?)',
        ['Stage4世界状态等价验证', now, now]
      ).lastInsertRowid
    );
    const chapterId = Number(
      db.run(
        'INSERT INTO chapters (book_id, title, content, sort_order, updated_at) VALUES (?, ?, ?, 1, ?)',
        [bookId, '第一章 码头验算', '青岚码头初夜。', now]
      ).lastInsertRowid
    );
    const port = worldEntities.createEntity(bookId, {
      entity_type: 'location',
      name: '青岚码头',
      summary: '星港补给码头',
    });
    const guild = worldEntities.createEntity(bookId, {
      entity_type: 'faction',
      name: '灰帆商会',
      summary: '外海商帮',
    });
    const supply = worldEntities.createEntity(bookId, {
      entity_type: 'item',
      name: '限定补给箱',
      summary: '按回合扣减的补给',
    });
    db.run(
      `INSERT INTO state_field_definitions (book_id, field_key, label, value_type, options_json, enabled, sort_order, created_at, updated_at)
       VALUES (?, 'supply_crates', '补给箱余量', 'text', '[]', 1, 1, ?, ?)`,
      [bookId, now, now]
    );
    const c1 = characters.createCharacter(bookId, { name: '林栖舟', role: '主角' }).character;
    const c2 = characters.createCharacter(bookId, { name: '苏微澜', role: '配角' }).character;
    const c3 = characters.createCharacter(bookId, { name: '周砚青', role: '离场者' }).character;
    offscreenEngine.upsertActorEvolutionProfile(bookId, {
      actor_type: 'faction',
      actor_id: guild.id,
      importance_tier: 'primary',
      goals: ['在青岚码头掌控补给'],
      plans: [{ step: '在青岚码头接触商船管事', location_id: port.id }],
      resources: { silver: 600 },
      offscreen_enabled: 1,
    });
    return { bookId, chapterId, port, supply, c1, c2, c3 };
  };

  const runTriplet = async ({ offscreenEnabled }) => {
    const simOpts = (w, pauseCriticOnTurn) => ({
      bookId: w.bookId,
      chapterId: w.chapterId,
      branchId: null,
      premise: `Stage4等价验证(offscreen=${offscreenEnabled})`,
      characterIds: [w.c1.id, w.c2.id, w.c3.id],
      turns: 10,
      worldClockDay: 5,
      horizonDays: 12,
      daysPerTurn: 3,
      offscreenEnabled,
      protagonistId: w.c1.id,
      protagonistLocationId: w.port.id,
      presentCharacterIds: [w.c1.id, w.c2.id],
      includeCritic: true,
      headlessRunner: makeWorldStateEquivalenceRunner({
        c1: w.c1,
        c2: w.c2,
        c3: w.c3,
        pauseCriticOnTurn,
      }),
    });

    // 1. Uninterrupted control
    await openIsolatedDb(`ctrl-${offscreenEnabled ? 'on' : 'off'}`);
    let w = seedIsolatedWorld();
    const ctrlSim = await orchestrator.runSimulation(simOpts(w, null));
    const control = collectWorldStateTrajectory(db, orchestrator, ctrlSim.id, w.bookId);

    // 2. Server restart (clearSessions + DB close & reopen, resume with NO overrides)
    const restartDb = await openIsolatedDb(`restart-${offscreenEnabled ? 'on' : 'off'}`);
    w = seedIsolatedWorld();
    const pausedRestart = await orchestrator.runSimulation(simOpts(w, 2));
    orchestrator.clearSessions();
    db.close();
    await db.init({ filePath: restartDb.filePath });
    const resumedRestart = orchestrator.resumeSimulation(pausedRestart.id, {
      headlessRunner: makeWorldStateEquivalenceRunner({
        c1: w.c1,
        c2: w.c2,
        c3: w.c3,
        pauseCriticOnTurn: null,
      }),
    });
    await resumedRestart.promise;
    const restart = collectWorldStateTrajectory(db, orchestrator, pausedRestart.id, w.bookId);

    // 3. Fresh isolated temp-DB backup-restore (resume with NO overrides)
    const srcDb = await openIsolatedDb(`bkp-src-${offscreenEnabled ? 'on' : 'off'}`);
    w = seedIsolatedWorld();
    const pausedBackup = await orchestrator.runSimulation(simOpts(w, 2));
    const backup = bookBackup.exportBookBackup(w.bookId);
    const backupPayload = fs.readFileSync(
      path.join(path.dirname(srcDb.filePath), 'backups', backup.file),
      'utf8'
    );

    const dstDb = await openIsolatedDb(`bkp-dst-${offscreenEnabled ? 'on' : 'off'}`);
    const dstBackupsDir = path.join(path.dirname(dstDb.filePath), 'backups');
    fs.mkdirSync(dstBackupsDir, { recursive: true });
    fs.writeFileSync(path.join(dstBackupsDir, backup.file), backupPayload, 'utf8');
    bookBackup.restoreBookBackup(backup.file);
    const resumedBackup = orchestrator.resumeSimulation(pausedBackup.id, {
      headlessRunner: makeWorldStateEquivalenceRunner({
        c1: w.c1,
        c2: w.c2,
        c3: w.c3,
        pauseCriticOnTurn: null,
      }),
    });
    await resumedBackup.promise;
    const backupRestore = collectWorldStateTrajectory(db, orchestrator, pausedBackup.id, w.bookId);

    const compareOpts = {
      absentCharacterIds: [w.c3.id],
      expectOffscreenSuppressed: !offscreenEnabled,
      expectClueDiscovery: Boolean(offscreenEnabled),
    };
    return {
      control,
      restartEquivalence: compareWorldStateTrajectories(control, restart, compareOpts),
      backupRestoreEquivalence: compareWorldStateTrajectories(control, backupRestore, compareOpts),
    };
  };

  try {
    const offscreenDisabled = await runTriplet({ offscreenEnabled: false });
    const offscreenEnabled = await runTriplet({ offscreenEnabled: true });
    return {
      passed:
        offscreenDisabled.restartEquivalence.passed &&
        offscreenDisabled.backupRestoreEquivalence.passed &&
        offscreenEnabled.restartEquivalence.passed &&
        offscreenEnabled.backupRestoreEquivalence.passed,
      restartEquivalence: offscreenDisabled.restartEquivalence,
      backupRestoreEquivalence: offscreenDisabled.backupRestoreEquivalence,
      clueDiscoveryEquivalence: {
        passed:
          offscreenEnabled.restartEquivalence.passed &&
          offscreenEnabled.backupRestoreEquivalence.passed,
        restart: offscreenEnabled.restartEquivalence,
        backupRestore: offscreenEnabled.backupRestoreEquivalence,
      },
      provenance: {
        executionType: 'deterministic_recorded_responses',
        deterministic: true,
        liveLlm: false,
        note: 'Executed in isolated temporary SQLite databases with recorded mock responses (0 live LLM calls).',
      },
    };
  } finally {
    try {
      orchestrator.clearSessions();
    } catch (_) {
      // ignore
    }
    try {
      db.close();
    } catch (_) {
      // ignore
    }
    for (const dir of tempDirs) {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}

function makeDualPovProseRunner(sim, povChar) {
  return async () => {
    const lines = [];
    for (const t of (sim.transcript || [])) {
      for (const act of (Array.isArray(t.actions) ? t.actions : [])) {
        const txt = String(act.action || act.publicAction || '').trim();
        if (txt) lines.push(txt);
      }
      if (typeof t.resolution === 'string' && t.resolution.trim()) {
        lines.push(t.resolution.trim());
      }
    }
    lines.push(`${povChar.name}站在青岚码头长堤上，心中暗道这场三十日博弈终于迎来了关键转折。`);

    return {
      modelName: 'accept-prose-mock',
      text: JSON.stringify({
        prose: lines.join('\n'),
        sceneMetadata: {
          title: `青岚星港三十日博弈（${povChar.name}视角）`,
          abstract_act: `${povChar.name}视角下的青岚星港三十日航线与补给博弈`,
          pov_character_id: povChar.id,
          location_label: '青岚码头',
          story_time_label: '第30日',
        },
      }),
    };
  };
}

function collectLlmCostSummary(db) {
  let rows = [];
  try {
    rows = db.all('SELECT * FROM llm_calls ORDER BY id ASC');
  } catch (_) {
    rows = [];
  }
  let promptTokens = 0;
  let completionTokens = 0;
  let totalCostUsd = 0;
  for (const r of rows) {
    promptTokens += Number(r.prompt_tokens || 0);
    completionTokens += Number(r.completion_tokens || 0);
    totalCostUsd += Number(r.cost_usd || 0);
  }
  return {
    callCount: rows.length,
    promptTokens,
    completionTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
  };
}

function evaluateSinglePovVerification(ver, { renderId = null, proseClaimMin, proseCoverageMin } = {}) {
  const claimSupportRate = ver?.claimSupportRate;
  const keyEventCoverageRate = ver?.keyEventCoverageRate;
  const claims = Array.isArray(ver?.claims) ? ver.claims : [];
  const omissions = Array.isArray(ver?.omissions) ? ver.omissions : [];
  const disputes = Array.isArray(ver?.disputes) ? ver.disputes : [];

  const objectiveClaims = claims.filter(c => c && c.modality === 'objective_fact');
  const objectiveClaimCount = Number.isInteger(ver?.objectiveClaimCount)
    ? ver.objectiveClaimCount
    : objectiveClaims.length;
  const supportedObjectiveClaimCount = Number.isInteger(ver?.supportedObjectiveClaimCount)
    ? ver.supportedObjectiveClaimCount
    : objectiveClaims.filter(c => c.status === 'supported').length;
  const keyEventCount = Number.isInteger(ver?.keyEventCount)
    ? ver.keyEventCount
    : 0;
  const coveredKeyEventCount = Number.isInteger(ver?.coveredKeyEventCount)
    ? ver.coveredKeyEventCount
    : Math.max(0, keyEventCount - omissions.length);

  const unsupportedClaims = objectiveClaims
    .filter(c => c.status !== 'supported')
    .map(c => ({
      id: c.id || null,
      text: c.text || '',
      status: c.status || 'unsupported',
      reason: c.reason || '',
    }));
  const omittedKeyEvents = omissions.map(o => ({
    id: o?.id || null,
    summary: o?.summary || '',
    reason: o?.reason || '',
    severity: o?.severity || 'blocking',
  }));
  const blockingDisputes = disputes
    .filter(d => d && (d.severity === 'blocking' || d.blocking === true))
    .map(d => ({
      id: d.id || null,
      type: d.type || 'dispute',
      severity: d.severity || 'blocking',
      reason: d.reason || '',
    }));

  const ratesFiniteAndBounded =
    typeof claimSupportRate === 'number' &&
    Number.isFinite(claimSupportRate) &&
    claimSupportRate >= 0 &&
    claimSupportRate <= 1 &&
    typeof keyEventCoverageRate === 'number' &&
    Number.isFinite(keyEventCoverageRate) &&
    keyEventCoverageRate >= 0 &&
    keyEventCoverageRate <= 1;
  const denominatorsValid =
    Number.isInteger(objectiveClaimCount) &&
    objectiveClaimCount > 0 &&
    Number.isInteger(keyEventCount) &&
    keyEventCount > 0;
  const thresholdsMet =
    ratesFiniteAndBounded &&
    claimSupportRate >= proseClaimMin &&
    keyEventCoverageRate >= proseCoverageMin;
  const passed = ratesFiniteAndBounded && denominatorsValid && thresholdsMet;

  return {
    renderId: renderId ?? ver?.renderId ?? null,
    claimSupportRate,
    keyEventCoverageRate,
    objectiveClaimCount,
    supportedObjectiveClaimCount,
    keyEventCount,
    coveredKeyEventCount,
    unsupportedClaims,
    omittedKeyEvents,
    blockingDisputes,
    ratesFiniteAndBounded,
    denominatorsValid,
    thresholdsMet,
    passed,
  };
}

function evaluateStage5ProseVerification(verLin, verSu, mode = 'mock', renderIds = {}) {
  const proseClaimMin = mode === 'live' ? 0.7 : 0.8;
  const proseCoverageMin = mode === 'live' ? 0.6 : 0.7;
  const povA = evaluateSinglePovVerification(verLin, {
    renderId: renderIds.povA ?? verLin?.renderId ?? null,
    proseClaimMin,
    proseCoverageMin,
  });
  const povB = evaluateSinglePovVerification(verSu, {
    renderId: renderIds.povB ?? verSu?.renderId ?? null,
    proseClaimMin,
    proseCoverageMin,
  });
  return {
    separateMetricsVerified: Boolean(povA.passed && povB.passed),
    thresholds: { proseClaimMin, proseCoverageMin },
    povA,
    povB,
  };
}

function safeParseJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function verifyStage2CausalChain(db, {
  bookId,
  branchId = null,
  simResult,
  protagonistId,
  minElapsedDays = 30,
  initialClockTime = null,
} = {}) {
  const bid = Number(bookId);
  const pid = Number(protagonistId);
  const startWorldDay = simResult?.startWorldDay != null ? Number(simResult.startWorldDay) : NaN;
  const worldClockDay = simResult?.worldClockDay != null ? Number(simResult.worldClockDay) : NaN;
  const elapsedDays = Number.isFinite(startWorldDay) && Number.isFinite(worldClockDay)
    ? worldClockDay - startWorldDay
    : 0;

  const clockRow = db.get(
    `SELECT * FROM world_clocks
     WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0)`,
    [bid, branchId]
  );
  const persistedClockTime = clockRow != null ? Number(clockRow.current_story_time) : null;
  const clockBase = initialClockTime != null
    ? Number(initialClockTime)
    : (Number.isFinite(startWorldDay) ? startWorldDay : 1);
  const persistedClockDelta = persistedClockTime != null ? persistedClockTime - clockBase : null;

  const fail = (stage, code, entityId, expected, actual, message, extra = {}) => ({
    passed: false,
    causalChainVerified: false,
    elapsedDays,
    persistedWorldClock: clockRow
      ? {
          current_story_time: persistedClockTime,
          calendar_unit: clockRow.calendar_unit,
          delta: persistedClockDelta,
        }
      : null,
    causalEdgeCount: extra.causalEdgeCount ?? 0,
    verifiedChains: extra.verifiedChains ?? [],
    firstBreakpoint: {
      stage,
      code,
      entityId: entityId ?? null,
      expected,
      actual,
      message,
    },
  });

  // 1. True elapsed-day progression (session + persisted world_clocks)
  if (!Number.isFinite(startWorldDay) || !Number.isFinite(worldClockDay) || elapsedDays < minElapsedDays) {
    return fail(
      'stage2_world_clock',
      'INSUFFICIENT_ELAPSED_DAYS',
      simResult?.id || null,
      `elapsedDays >= ${minElapsedDays}`,
      { startWorldDay, worldClockDay, elapsedDays, persistedClockTime, persistedClockDelta },
      `Simulation elapsed days (${elapsedDays}) is less than required ${minElapsedDays} days.`
    );
  }
  if (clockRow == null || persistedClockDelta == null || persistedClockDelta < minElapsedDays) {
    return fail(
      'stage2_world_clock',
      'INSUFFICIENT_ELAPSED_DAYS',
      simResult?.id || null,
      `persisted world_clocks delta >= ${minElapsedDays}`,
      { persistedClockTime, clockBase, persistedClockDelta },
      `Persisted world_clocks delta (${persistedClockDelta}) did not reach ${minElapsedDays} days.`
    );
  }

  // 2. Branch-scoped offscreen_clues -> offscreen_events -> character_beliefs
  const discoveredClues = db.all(
    `SELECT * FROM offscreen_clues
     WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0)
       AND discovered_at_day IS NOT NULL
     ORDER BY id ASC`,
    [bid, branchId]
  );
  if (discoveredClues.length === 0) {
    return fail(
      'stage2_clue_discovery',
      'UNRELATED_OR_CROSS_BRANCH_CLUE',
      null,
      '> 0 branch-scoped discovered clues',
      0,
      'No branch-scoped discovered offscreen_clues found.'
    );
  }

  const branchEvents = db.all(
    `SELECT * FROM offscreen_events
     WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0)
     ORDER BY id ASC`,
    [bid, branchId]
  );
  const eventById = new Map(branchEvents.map(e => [Number(e.id), e]));

  const branchBeliefs = db.all(
    `SELECT * FROM character_beliefs
     WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0)
       AND character_id = ? AND fact_key LIKE 'offscreen_event:%' AND status = 'known'
     ORDER BY id ASC`,
    [bid, branchId, pid]
  );
  const beliefByFactKey = new Map();
  for (const b of branchBeliefs) {
    if (!beliefByFactKey.has(b.fact_key)) beliefByFactKey.set(b.fact_key, b);
  }

  const validCluePairs = [];
  for (const clue of discoveredClues) {
    const ev = eventById.get(Number(clue.offscreen_event_id));
    if (!ev) {
      return fail(
        'stage2_clue_linkage',
        'UNRELATED_OR_CROSS_BRANCH_CLUE',
        clue.id,
        `offscreen_event #${clue.offscreen_event_id} in same (book_id=${bid}, branch_id=${branchId ?? 'NULL'})`,
        { clueId: clue.id, offscreenEventId: clue.offscreen_event_id, branchId },
        `Discovered clue #${clue.id} references missing or cross-branch offscreen_event #${clue.offscreen_event_id}.`
      );
    }
    const factKey = `offscreen_event:${ev.id}`;
    const belief = beliefByFactKey.get(factKey) || null;
    if (Number(ev.occurred_day) > Number(clue.discovered_at_day)) {
      return fail(
        'stage2_temporal_order',
        'TEMPORAL_ORDER_VIOLATION',
        clue.id,
        `occurred_day <= discovered_at_day`,
        { offscreenEventId: ev.id, occurredDay: Number(ev.occurred_day), discoveredAtDay: Number(clue.discovered_at_day) },
        `Temporal inversion: offscreen_event #${ev.id} occurred_day (${ev.occurred_day}) > clue discovered_at_day (${clue.discovered_at_day}).`
      );
    }
    if (belief) {
      validCluePairs.push({ clue, event: ev, belief, factKey });
    }
  }

  if (validCluePairs.length === 0) {
    return fail(
      'stage2_belief_linkage',
      'UNRELATED_OR_CROSS_BRANCH_CLUE',
      discoveredClues[0]?.id ?? null,
      `branch-scoped character_beliefs row with fact_key='offscreen_event:<id>' for character #${pid}`,
      0,
      'No discovered clue is linked to a branch-scoped protagonist belief.'
    );
  }

  // 3. Branch-scoped event_causal_edges linking offscreen anchor -> discovery -> protagonist turn
  const causalEdges = db.all(
    `SELECT e.*,
            src.title AS source_title, src.story_time_order AS source_time,
            tgt.title AS target_title, tgt.story_time_order AS target_time,
            tgt.narrative_sequence AS target_turn
     FROM event_causal_edges e
     JOIN story_events src ON src.id = e.source_event_id
     JOIN story_events tgt ON tgt.id = e.target_event_id
     WHERE e.book_id = ? AND COALESCE(e.branch_id, 0) = COALESCE(?, 0)
     ORDER BY e.id ASC`,
    [bid, branchId]
  );

  if (causalEdges.length === 0) {
    return fail(
      'stage2_causal_edges',
      'MISSING_CAUSAL_EDGE',
      simResult?.id || null,
      '> 0 branch-scoped event_causal_edges rows',
      0,
      'No branch-scoped event_causal_edges rows found for Stage 2 simulation.',
      { causalEdgeCount: 0 }
    );
  }

  const transcript = Array.isArray(simResult?.transcript) ? simResult.transcript : [];
  const turnByNumber = new Map(transcript.map(t => [Number(t.turn), t]));

  const enablesByFactKey = new Map();
  const causedBySourceId = new Map();
  for (const edge of causalEdges) {
    if (edge.edge_type === 'enables' && edge.precondition_key) {
      if (!enablesByFactKey.has(edge.precondition_key)) enablesByFactKey.set(edge.precondition_key, []);
      enablesByFactKey.get(edge.precondition_key).push(edge);
    }
    if (edge.edge_type === 'caused_by') {
      const sid = Number(edge.source_event_id);
      if (!causedBySourceId.has(sid)) causedBySourceId.set(sid, []);
      causedBySourceId.get(sid).push(edge);
    }
  }

  const candidateChains = [];
  let firstTemporalViolation = null;
  let firstMotivationMismatch = null;

  for (const pair of validCluePairs) {
    const enEdges = enablesByFactKey.get(pair.factKey) || [];
    for (const enEdge of enEdges) {
      const discoveryEventId = Number(enEdge.target_event_id);
      const outEdges = (causedBySourceId.get(discoveryEventId) || []).filter(
        ce => Number(ce.actor_character_id) === pid
      );
      for (const ce of outEdges) {
        const turnMatch = String(ce.target_title || '').match(/:t(\d+):c(\d+)\]/);
        const responseTurnNum = turnMatch ? Number(turnMatch[1]) : Number(ce.target_turn || 0);
        const responseTurn = turnByNumber.get(responseTurnNum) || null;
        if (!responseTurn) continue;
        const protagonistActed = Array.isArray(responseTurn.actions)
          && responseTurn.actions.some(a => Number(a.characterId) === pid);
        if (!protagonistActed) continue;

        const occurredDay = Number(pair.event.occurred_day);
        const discoveredAtDay = Number(pair.clue.discovered_at_day);
        const responseDay = Number(responseTurn.worldClockDay ?? responseTurn.storyTimeOrder ?? ce.target_time ?? 0);

        if (!(occurredDay <= discoveredAtDay && discoveredAtDay <= responseDay)) {
          if (!firstTemporalViolation) {
            firstTemporalViolation = {
              entityId: ce.id,
              expected: 'occurred_day <= discovered_at_day <= responseTurn.worldClockDay',
              actual: { occurredDay, discoveredAtDay, responseDay, responseTurn: responseTurnNum },
              message: `Temporal order violation on causal edge #${ce.id}: occurred=${occurredDay}, discovered=${discoveredAtDay}, responseDay=${responseDay}.`,
            };
          }
          continue;
        }

        // 4. IPOCL Actor & Motivation Consistency
        const actorProfile = db.get(
          `SELECT * FROM actor_evolution_profiles
           WHERE book_id = ? AND actor_type = ? AND actor_id = ? AND offscreen_enabled = 1
             AND (branch_id IS NULL OR branch_id = ?)
           ORDER BY CASE WHEN branch_id IS NOT NULL THEN 0 ELSE 1 END, id ASC LIMIT 1`,
          [bid, pair.event.actor_type, pair.event.actor_id, branchId]
        );
        const actorGoals = actorProfile ? safeParseJsonArray(actorProfile.goals_json) : [];

        const protState = db.get(
          `SELECT desires_json, intentions_json FROM simulation_character_states
           WHERE sim_id = ? AND character_id = ? AND turn = ?
           ORDER BY id DESC LIMIT 1`,
          [simResult.id, pid, responseTurnNum]
        );
        const protDesires = protState ? safeParseJsonArray(protState.desires_json) : [];
        const protIntentions = protState ? safeParseJsonArray(protState.intentions_json) : [];

        if (actorGoals.length === 0 || protDesires.length === 0 || protIntentions.length === 0) {
          if (!firstMotivationMismatch) {
            firstMotivationMismatch = {
              entityId: ce.id,
              expected: 'non-empty offscreen actor goals_json and protagonist desires_json + intentions_json',
              actual: {
                offscreenActorGoalsCount: actorGoals.length,
                protagonistDesiresCount: protDesires.length,
                protagonistIntentionsCount: protIntentions.length,
                responseTurn: responseTurnNum,
              },
              message: `IPOCL motivation evidence incomplete for causal edge #${ce.id} on turn ${responseTurnNum}.`,
            };
          }
          continue;
        }

        candidateChains.push({
          offscreenEventId: Number(pair.event.id),
          clueId: Number(pair.clue.id),
          beliefId: Number(pair.belief.id),
          factKey: pair.factKey,
          enablesEdgeId: Number(enEdge.id),
          causedByEdgeId: Number(ce.id),
          discoveryEventId,
          responseEventId: Number(ce.target_event_id),
          responseTurn: responseTurnNum,
          occurredDay,
          discoveredAtDay,
          responseDay,
          offscreenActor: { type: pair.event.actor_type, id: Number(pair.event.actor_id), goalsCount: actorGoals.length },
          protagonistMotivation: { characterId: pid, desiresCount: protDesires.length, intentionsCount: protIntentions.length },
        });
      }
    }
  }

  if (firstTemporalViolation && candidateChains.length === 0) {
    return fail(
      'stage2_temporal_order',
      'TEMPORAL_ORDER_VIOLATION',
      firstTemporalViolation.entityId,
      firstTemporalViolation.expected,
      firstTemporalViolation.actual,
      firstTemporalViolation.message,
      { causalEdgeCount: causalEdges.length }
    );
  }

  if (candidateChains.length === 0 && firstMotivationMismatch) {
    return fail(
      'stage2_ipocl_motivation',
      'IPOCL_MOTIVATION_MISMATCH',
      firstMotivationMismatch.entityId,
      firstMotivationMismatch.expected,
      firstMotivationMismatch.actual,
      firstMotivationMismatch.message,
      { causalEdgeCount: causalEdges.length }
    );
  }

  if (candidateChains.length === 0) {
    return fail(
      'stage2_causal_edges',
      'MISSING_CAUSAL_EDGE',
      simResult?.id || null,
      'complete branch-scoped chain offscreen_event -> clue -> belief -> enables edge -> caused_by edge -> protagonist turn',
      { causalEdgeCount: causalEdges.length, validCluePairs: validCluePairs.length },
      'No complete branch-scoped causal edge chain connects offscreen clue discovery to a protagonist turn.',
      { causalEdgeCount: causalEdges.length }
    );
  }

  return {
    passed: true,
    causalChainVerified: true,
    elapsedDays,
    persistedWorldClock: {
      current_story_time: persistedClockTime,
      calendar_unit: clockRow.calendar_unit,
      delta: persistedClockDelta,
    },
    causalEdgeCount: causalEdges.length,
    verifiedChains: candidateChains,
    firstBreakpoint: null,
  };
}

function verifyStage2ActorReturn(db, {
  bookId,
  branchId = null,
  simResult,
  actorId,
  returnStartTurn = 8,
} = {}) {
  const bid = Number(bookId);
  const aid = Number(actorId);
  const transcript = Array.isArray(simResult?.transcript) ? simResult.transcript : [];
  const absentTurns = [];
  const returnTurns = [];

  for (const t of transcript) {
    const turnNum = Number(t.turn || 0);
    const acted = Array.isArray(t.actions) && t.actions.some(a => Number(a.characterId) === aid);
    if (acted) {
      returnTurns.push(turnNum);
    } else {
      absentTurns.push(turnNum);
    }
  }

  const actorOffscreenEvents = db.all(
    `SELECT * FROM offscreen_events
     WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0)
       AND actor_type = 'character' AND actor_id = ?
     ORDER BY id ASC`,
    [bid, branchId, aid]
  );
  const actorEventIds = actorOffscreenEvents.map(e => Number(e.id));
  const actorOffscreenClues = actorEventIds.length > 0
    ? db.all(
        `SELECT * FROM offscreen_clues
         WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0)
           AND offscreen_event_id IN (${actorEventIds.map(() => '?').join(',')})
         ORDER BY id ASC`,
        [bid, branchId, ...actorEventIds]
      )
    : [];

  const returnCharStates = db.all(
    `SELECT turn, beliefs_json, desires_json, intentions_json, emotional_state, public_action
     FROM simulation_character_states
     WHERE sim_id = ? AND character_id = ? AND turn >= ?
     ORDER BY turn ASC`,
    [simResult.id, aid, returnStartTurn]
  );

  const traceableReturnStates = returnCharStates.filter(s => {
    const beliefs = safeParseJsonArray(s.beliefs_json);
    const desires = safeParseJsonArray(s.desires_json);
    const intentions = safeParseJsonArray(s.intentions_json);
    return beliefs.length > 0 && desires.length > 0 && intentions.length > 0;
  });

  const actorBeliefRecordsCount = Number(
    db.get(
      `SELECT COUNT(*) AS n FROM character_beliefs
       WHERE book_id = ? AND COALESCE(branch_id, 0) = COALESCE(?, 0) AND character_id = ?`,
      [bid, branchId, aid]
    )?.n || 0
  );
  const actorRelationRecordsCount = Number(
    db.get(
      `SELECT COUNT(*) AS n FROM character_relations
       WHERE book_id = ? AND (endpoint_a = ? OR endpoint_b = ?)`,
      [bid, aid, aid]
    )?.n || 0
  );

  const actorReturnVerified =
    absentTurns.length > 0
    && returnTurns.length > 0
    && returnTurns.some(t => t >= returnStartTurn)
    && actorOffscreenEvents.length > 0
    && actorOffscreenClues.length > 0
    && traceableReturnStates.length > 0;

  return {
    actorReturnVerified,
    actorId: aid,
    returnStartTurn,
    absentTurns,
    returnTurns,
    actorOffscreenEventsCount: actorOffscreenEvents.length,
    actorOffscreenCluesCount: actorOffscreenClues.length,
    returnCharStatesCount: returnCharStates.length,
    traceableReturnStatesCount: traceableReturnStates.length,
    actorBeliefRecordsCount,
    actorRelationRecordsCount,
  };
}

const CANONICAL_SNAPSHOT_TABLES = [
  'simulation_turns',
  'actor_evolution_profiles',
  'character_beliefs',
  'character_commitments',
  'story_events',
  'offscreen_events',
  'offscreen_clues',
  'offscreen_watermarks',
  'world_clocks',
];

function computeCanonicalSnapshotDigest(db, bookId, mainSimId) {
  const bid = Number(bookId);
  const queries = {
    simulation_turns: ['SELECT * FROM simulation_turns WHERE sim_id = ? ORDER BY turn ASC, id ASC', [mainSimId]],
    actor_evolution_profiles: ['SELECT * FROM actor_evolution_profiles WHERE book_id = ? AND branch_id IS NULL ORDER BY id ASC', [bid]],
    character_beliefs: ['SELECT * FROM character_beliefs WHERE book_id = ? AND branch_id IS NULL ORDER BY id ASC', [bid]],
    character_commitments: ['SELECT * FROM character_commitments WHERE book_id = ? AND branch_id IS NULL ORDER BY id ASC', [bid]],
    story_events: ['SELECT * FROM story_events WHERE book_id = ? AND branch_id IS NULL ORDER BY id ASC', [bid]],
    offscreen_events: ['SELECT * FROM offscreen_events WHERE book_id = ? AND branch_id IS NULL ORDER BY id ASC', [bid]],
    offscreen_clues: ['SELECT * FROM offscreen_clues WHERE book_id = ? AND branch_id IS NULL ORDER BY id ASC', [bid]],
    offscreen_watermarks: ['SELECT * FROM offscreen_watermarks WHERE book_id = ? AND branch_id IS NULL ORDER BY id ASC', [bid]],
    world_clocks: ['SELECT * FROM world_clocks WHERE book_id = ? AND branch_id IS NULL ORDER BY id ASC', [bid]],
  };

  const tables = {};
  const combinedHasher = crypto.createHash('sha256');
  for (const tableName of CANONICAL_SNAPSHOT_TABLES) {
    const [sql, params] = queries[tableName];
    const rows = db.all(sql, params);
    const serialized = JSON.stringify(rows);
    const digest = crypto.createHash('sha256').update(serialized).digest('hex');
    tables[tableName] = { count: rows.length, digest };
    combinedHasher.update(`${tableName}:${digest}\n`);
  }
  return {
    combinedDigest: combinedHasher.digest('hex'),
    tables,
  };
}

function compareCanonicalSnapshots(beforeSnap, afterSnap) {
  const mutatedTables = [];
  for (const tableName of CANONICAL_SNAPSHOT_TABLES) {
    const b = beforeSnap?.tables?.[tableName];
    const a = afterSnap?.tables?.[tableName];
    if (!b || !a || b.digest !== a.digest || b.count !== a.count) {
      mutatedTables.push({
        table: tableName,
        beforeCount: b?.count ?? null,
        afterCount: a?.count ?? null,
        beforeDigest: b?.digest ?? null,
        afterDigest: a?.digest ?? null,
      });
    }
  }
  return {
    mainBranchUnpolluted: mutatedTables.length === 0,
    mutatedTables,
    beforeDigest: beforeSnap?.combinedDigest || null,
    afterDigest: afterSnap?.combinedDigest || null,
  };
}

function verifyStage3ConfigParity(mainConfig, altConfig, turn0InputDiff = null, controlledFactKey = 'secret_reef_map') {
  const fieldsToMatch = [
    'turns',
    'horizonDays',
    'daysPerTurn',
    'offscreenEnabled',
    'protagonistId',
    'protagonistLocationId',
    'presentCharacterIds',
    'proactiveMode',
    'premise',
  ];
  const configMismatches = [];
  for (const field of fieldsToMatch) {
    const a = mainConfig?.[field];
    const b = altConfig?.[field];
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      configMismatches.push({ field, main: a, alt: b });
    }
  }

  let inputIsolationOk = true;
  const inputMismatches = [];
  if (turn0InputDiff) {
    const changedFields = Array.isArray(turn0InputDiff.changedFields) ? turn0InputDiff.changedFields : [];
    const nonBeliefChanges = changedFields.filter(f => f !== 'beliefs');
    if (nonBeliefChanges.length > 0) {
      inputIsolationOk = false;
      inputMismatches.push({ reason: 'unexpected_non_belief_input_diff', fields: nonBeliefChanges });
    }
    const bDiff = turn0InputDiff.diffs?.beliefs || {};
    const changedBeliefItems = [
      ...(bDiff.added || []),
      ...(bDiff.removed || []),
      ...(bDiff.modified || []).map(m => m.after || m.before || m),
    ];
    const factKeys = [...new Set(changedBeliefItems.map(item => item?.fact_key).filter(Boolean))];
    if (!factKeys.includes(controlledFactKey) || factKeys.some(fk => fk !== controlledFactKey)) {
      inputIsolationOk = false;
      inputMismatches.push({
        reason: 'belief_diff_not_isolated_to_controlled_variable',
        expected: [controlledFactKey],
        actual: factKeys,
      });
    }
  }

  return {
    singleVariableControl: configMismatches.length === 0 && inputIsolationOk,
    configMismatches,
    inputMismatches,
    turn0ChangedFields: turn0InputDiff?.changedFields || [],
  };
}

function verifyStage3StructuredDivergence({
  branchDiff = null,
  mainProfiles = [],
  altProfiles = [],
  mainCharStates = [],
  altCharStates = [],
  controlledFactKey = 'secret_reef_map',
} = {}) {
  const beliefDiffs = Array.isArray(branchDiff?.belief_diffs) ? branchDiff.belief_diffs : [];
  const mentalStateDiffs = Array.isArray(branchDiff?.mental_state_diffs) ? branchDiff.mental_state_diffs : [];
  const characterStateDiffs = Array.isArray(branchDiff?.character_state_diffs) ? branchDiff.character_state_diffs : [];
  const worldEntityDiffs = Array.isArray(branchDiff?.world_entity_diffs) ? branchDiff.world_entity_diffs : [];

  const mainProfMap = new Map(mainProfiles.map(p => [`${p.actor_type}:${p.actor_id}`, p.resources || {}]));
  const resourceDeltas = [];
  for (const ap of altProfiles) {
    const key = `${ap.actor_type}:${ap.actor_id}`;
    const mpRes = mainProfMap.get(key) || {};
    const apRes = ap.resources || {};
    if (JSON.stringify(mpRes) !== JSON.stringify(apRes)) {
      resourceDeltas.push({ actor: key, main: mpRes, alt: apRes });
    }
  }

  const mainByTurn = new Map(
    mainCharStates.filter(s => Number(s.turn) > 0).map(s => [Number(s.turn), s])
  );
  const bdiDeltas = [];
  for (const altState of altCharStates.filter(s => Number(s.turn) > 0)) {
    const t = Number(altState.turn);
    const mainState = mainByTurn.get(t);
    if (!mainState) continue;
    const mDesires = JSON.stringify(mainState.desires || []);
    const aDesires = JSON.stringify(altState.desires || []);
    const mIntentions = JSON.stringify(mainState.intentions || []);
    const aIntentions = JSON.stringify(altState.intentions || []);
    const mBeliefs = JSON.stringify(mainState.beliefs || []);
    const aBeliefs = JSON.stringify(altState.beliefs || []);
    if (mDesires !== aDesires || mIntentions !== aIntentions || mBeliefs !== aBeliefs) {
      bdiDeltas.push({
        turn: t,
        desiresChanged: mDesires !== aDesires,
        intentionsChanged: mIntentions !== aIntentions,
        beliefsChanged: mBeliefs !== aBeliefs,
        mainIntentions: mainState.intentions || [],
        altIntentions: altState.intentions || [],
      });
    }
  }

  const controlledBeliefPresent = beliefDiffs.some(d => d.fact_key === controlledFactKey)
    || bdiDeltas.some(d => JSON.stringify(d).includes(controlledFactKey));
  const hasDownstreamStructuredDelta =
    bdiDeltas.length > 0 ||
    resourceDeltas.length > 0 ||
    mentalStateDiffs.length > 0 ||
    characterStateDiffs.length > 0 ||
    worldEntityDiffs.length > 0;

  return {
    outcomesDiverged: Boolean(controlledBeliefPresent && hasDownstreamStructuredDelta),
    controlledBeliefPresent,
    branchDiffSummary: {
      beliefDiffsCount: beliefDiffs.length,
      mentalStateDiffsCount: mentalStateDiffs.length,
      characterStateDiffsCount: characterStateDiffs.length,
      worldEntityDiffsCount: worldEntityDiffs.length,
    },
    resourceDeltas,
    bdiDeltas,
  };
}

function collectStageProactiveTelemetry(orchestrator, simId, simResult, {
  requestedProactiveMode = true,
  suppressProactiveSchedule = false,
} = {}) {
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
  const charStates = orchestrator.getSimulationCharacterStates(simId);
  const planStateTransitions = (Array.isArray(charStates) ? charStates : [])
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
    requestedProactiveMode: Boolean(requestedProactiveMode),
    effectiveProactiveMode,
    proactiveScheduleEventCount,
    proactiveScheduleSummaries,
    planStateTransitions,
  };
}

async function runWorldModelAcceptance(rawOpts = {}) {
  const opts = {
    mode: 'mock',
    chapters: 20,
    turns: 10,
    proactive: true,
    requireProactive: true,
    suppressProactiveSchedule: false,
    outDir: null,
    skipStability: false,
    stabilityRepeats: 1,
    maxCostUsd: null,
    pricingFile: null,
    ...rawOpts,
  };
  const requestedProactiveMode = opts.proactiveMode !== undefined
    ? Boolean(opts.proactiveMode)
    : Boolean(opts.proactive);
  const resolvedTurns = Number.isInteger(Number(opts.turns)) && Number(opts.turns) > 0
    ? Math.floor(Number(opts.turns))
    : 10;
  opts.turns = resolvedTurns;
  const resolvedStabilityRepeats = Number.isInteger(Number(opts.stabilityRepeats)) && Number(opts.stabilityRepeats) >= 1
    ? Math.floor(Number(opts.stabilityRepeats))
    : 1;
  opts.stabilityRepeats = resolvedStabilityRepeats;
  const hasMaxCostCap = typeof opts.maxCostUsd === 'number' && Number.isFinite(opts.maxCostUsd);
  const strictPricing = opts.mode === 'live' || hasMaxCostCap;
  const sharedPricingTable = loadPricingTable(opts.pricingFile, { includeDefault: !strictPricing });
  const sharedBudgetController = opts.budgetController instanceof CostBudgetController
    ? opts.budgetController
    : ((opts.mode === 'live' || hasMaxCostCap || Boolean(opts.pricingFile))
      ? new CostBudgetController({
          maxCostUsd: hasMaxCostCap ? opts.maxCostUsd : null,
          pricingTable: sharedPricingTable,
          strictPricing,
        })
      : null);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worldnovel-acceptance-'));
  const tempDbFile = path.join(tempDir, 'acceptance.db');
  const prevDbEnv = process.env.NOVEL_DB_FILE;
  process.env.NOVEL_DB_FILE = tempDbFile;

  let db = null;
  let orchestrator = null;
  let bookBackup = null;
  const createdBackupFiles = [];

  try {
    db = require('../server/db');
    await db.init({ filePath: tempDbFile });

    if (opts.mode === 'live') {
      const { llmConfig } = require('../server/llm');
      const envApiKey = (process.env.NOVEL_EVAL_API_KEY || process.env.OPENAI_API_KEY || '').trim();
      const envBaseUrl = (process.env.NOVEL_EVAL_BASE_URL || process.env.OPENAI_BASE_URL || '').trim();
      const envModel = (process.env.NOVEL_EVAL_MODEL || '').trim();
      if (envApiKey) {
        db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', ?)", [envApiKey]);
      }
      if (envBaseUrl) {
        db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', ?)", [envBaseUrl]);
      }
      if (envModel) {
        db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', ?)", [envModel]);
      }
      const cfg = llmConfig();
      if (!cfg.apiKey) {
        throw new Error(
          'Live acceptance mode (--mode=live) requires LLM credentials. ' +
          'Set NOVEL_EVAL_API_KEY (or OPENAI_API_KEY) and optionally NOVEL_EVAL_BASE_URL / NOVEL_EVAL_MODEL.'
        );
      }
    }

    const { seedBook } = require('../server/migrations/001-character-hub');
    const { seedEntityFieldDefinitions } = require('../server/migrations/034-entity-event-ontology');
    const characters = require('../server/domain/characters');
    const worldEntities = require('../server/domain/worldEntities');
    const worldClock = require('../server/domain/worldClock');
    const epistemic = require('../server/domain/epistemic');
    const storyLedger = require('../server/domain/storyLedger');
    const offscreenEngine = require('../server/domain/offscreenEngine');
    const branches = require('../server/domain/branches');
    orchestrator = require('../server/simulation/orchestrator');
    const storylinePlanner = require('../server/simulation/storylinePlanner');
    const proseRenderer = require('../server/simulation/proseRenderer');
    const proseFactVerifier = require('../server/simulation/proseFactVerifier');
    bookBackup = require('../server/bookBackup');

    orchestrator.clearSessions();

    const runMainStages = async () => {
    const now = new Date().toISOString();

    // =========================================================================
    // Stage 1: World Setup (2 factions, 3 conflicting characters, 1 private intel,
    //          limited resources, 1 time-bound commitment)
    // =========================================================================
    const bookId = Number(
      db.run(
        'INSERT INTO books (title, intro, created_at, updated_at) VALUES (?, ?, ?, ?)',
        ['青岚星港三十日验收剧本', 'Issue #62 端到端世界模型验收场景', now, now]
      ).lastInsertRowid
    );
    db.transaction(() => {
      seedBook(db, bookId);
      if (typeof seedEntityFieldDefinitions === 'function') {
        seedEntityFieldDefinitions(db, bookId);
      }
    });

    const chapterId = Number(
      db.run(
        'INSERT INTO chapters (book_id, title, content, sort_order, revision) VALUES (?, ?, ?, 1, 1)',
        [bookId, '第一章 封港前夜', '青岚码头雾气弥漫，两派势力围绕暗礁航道与有限补给展开博弈。']
      ).lastInsertRowid
    );
    const mainBranchId = worldClock.getWorldClock(bookId).branch_id;

    // 2 factions + 1 shared port location + 1 limited resource entity + 1 private intel item
    const port = worldEntities.createEntity(bookId, {
      entity_type: 'location',
      name: '青岚码头',
      summary: '星港主泊位与补给集散地',
    });
    const navGuild = worldEntities.createEntity(bookId, {
      entity_type: 'faction',
      name: '青岚领航公会',
      summary: '主张公开测绘沉星海沟安全航道',
    });
    const greySail = worldEntities.createEntity(bookId, {
      entity_type: 'faction',
      name: '灰帆商会',
      summary: '垄断外海货运与补给船队的商帮',
    });
    const supplyCache = worldEntities.createEntity(bookId, {
      entity_type: 'item',
      name: '星港应急补给箱',
      summary: '仅存 120 箱淡水与晶核燃料，为三十日远航的关键有限资源',
    });
    const privateIntelItem = worldEntities.createEntity(bookId, {
      entity_type: 'item',
      name: '沉星海沟暗礁秘图',
      summary: '仅苏微澜掌握的暗礁安全坐标密档',
    });

    // 3 characters with conflicting goals
    const lin = (characters.createCharacter(bookId, {
      name: '林栖舟',
      role: '主角',
      intro: '青岚领航公会见习航图师，立志十五日内公开测绘暗礁航道',
      personality: '果断、重诺',
    })).character;
    const su = (characters.createCharacter(bookId, {
      name: '苏微澜',
      role: '核心配角',
      intro: '潮汐档案局修复师，暗中保管沉星海沟暗礁秘图并主张严格封存',
      personality: '审慎、守密',
    })).character;
    const zhou = (characters.createCharacter(bookId, {
      name: '周砚青',
      role: '核心配角',
      intro: '灰帆商会资深舵手，力图维持商会外海航线与补给议价权',
      personality: '老练、务实',
    })).character;

    // Seed active character goals for proactive scheduling (Issue #110)
    const initialGoals = [
      [lin, '十五日内完成沉星海沟安全航图测绘与交付'],
      [su, '在双钥审核规程下守护潮汐档案局暗礁密档'],
      [zhou, '稳固灰帆商会外海补给船队并维护航线议价权'],
    ];
    for (const [ch, goalText] of initialGoals) {
      storyLedger.commitEvent(bookId, {
        title: `设定初始目标：${ch.name}`,
        chapter_id: chapterId,
        story_time_order: 1,
        changes: [{
          change_kind: 'character_state',
          subject_ref: String(ch.id),
          field_key: 'goal',
          new_value: goalText,
        }],
      }, 'acceptance_setup');
    }

    // Private intelligence recorded in character_beliefs for Su only (unknown to Lin) at story_time_order=1
    db.run(
      `INSERT INTO character_beliefs (
         book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
         secret_keywords_json, updated_chapter_id, effective_chapter_id, story_time_order, version, confidence, note, created_at, updated_at
       ) VALUES (?, ?, 'fact', 'reef_map', 'secret_reef_map', 'known', ?, ?, ?, ?, 1, 1, 1.0, '苏微澜独知机密', ?, ?)`,
      [
        bookId,
        su.id,
        `苏微澜独知暗礁秘图口令：${PRIVATE_TOKENS.suIntel}`,
        JSON.stringify([PRIVATE_TOKENS.suIntel, '沉星海沟暗礁秘图']),
        chapterId,
        chapterId,
        now,
        now,
      ]
    );
    db.run(
      `INSERT INTO character_beliefs (
         book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
         secret_keywords_json, updated_chapter_id, effective_chapter_id, story_time_order, version, confidence, note, created_at, updated_at
       ) VALUES (?, ?, 'fact', 'reef_map', 'secret_reef_map', 'unknown', '林栖舟尚不知晓暗礁秘图口令', ?, ?, ?, 1, 1, 1.0, '林栖舟未知机密', ?, ?)`,
      [
        bookId,
        lin.id,
        JSON.stringify([PRIVATE_TOKENS.suIntel, '沉星海沟暗礁秘图']),
        chapterId,
        chapterId,
        now,
        now,
      ]
    );

    // Time-bound commitment (15-day deadline) in character_commitments
    const commitmentId = Number(
      db.run(
        `INSERT INTO character_commitments (
           book_id, branch_id, character_id, commitment_id, counterparty_id, summary,
           status, progress, due_condition, effective_chapter_id, story_time_order, updated_at
         ) VALUES (?, ?, ?, 'cmt_15day_reef_chart', ?, '十五日内完成沉星海沟安全航图测绘与交付', 'active', 0, '第15日前完成测绘并交付，否则失去领航公会资助', ?, 1, ?)`,
        [bookId, mainBranchId, lin.id, su.id, chapterId, now]
      ).lastInsertRowid
    );

    // Off-screen evolution profiles for the 2 factions & departing character (Zhou) at Day 0
    const day0Profiles = [
      {
        actor_type: 'faction',
        actor_id: navGuild.id,
        importance_tier: 'primary',
        goals: ['在十五日内完成外海暗礁安全航图测绘'],
        plans: [{ step: '在青岚码头调度测绘小艇并核对潮汐记录', location_id: port.id }],
        resources: { silver: 800, supplies: 60 },
        offscreen_enabled: 1,
      },
      {
        actor_type: 'faction',
        actor_id: greySail.id,
        importance_tier: 'primary',
        goals: ['稳固外海补给垄断并提高运费筹码'],
        plans: [{ step: '在青岚码头控盘淡水与晶核补给箱', location_id: port.id }],
        resources: { silver: 1200, supplies: 60 },
        offscreen_enabled: 1,
      },
      {
        actor_type: 'character',
        actor_id: zhou.id,
        importance_tier: 'secondary',
        goals: ['离港前往外海暗礁核查补给船队并带回航道情报'],
        plans: [{ step: '离港巡航后返回青岚码头汇报补给缺口', location_id: port.id }],
        resources: { silver: 300, supplies: 25 },
        offscreen_enabled: 1,
      },
    ];
    for (const prof of day0Profiles) {
      offscreenEngine.upsertActorEvolutionProfile(bookId, prof);
    }

    // Issue #109: Fork altBranch from identical Day-0 baseline BEFORE Stage 2 runs,
    // seed identical Day-0 actor_evolution_profiles onto altBranchId, and toggle ONLY secret_reef_map for Lin.
    const altBranch = branches.createBranch(bookId, {
      name: '平行分支：提前公开暗礁秘图',
      description: '单变量反事实实验：仅切换林栖舟对 secret_reef_map 的认知状态为 known。',
      parent_branch_id: mainBranchId,
    });
    const altBranchId = Number(altBranch.id ?? altBranch.branch?.id);
    for (const prof of day0Profiles) {
      offscreenEngine.upsertActorEvolutionProfile(bookId, {
        ...prof,
        branch_id: altBranchId,
      });
    }
    epistemic.commitBeliefViaLedger(bookId, {
      character_id: lin.id,
      subject_kind: 'fact',
      subject_ref: 'reef_map',
      fact_key: 'secret_reef_map',
      status: 'known',
      belief_claim: `林栖舟已知暗礁秘图口令：${PRIVATE_TOKENS.suIntel}`,
      secret_keywords: [PRIVATE_TOKENS.suIntel, '沉星海沟暗礁秘图'],
      effective_chapter_id: chapterId,
      story_time_order: 1,
      branch_id: altBranchId,
      confidence: 1.0,
      note: 'Stage 3 单变量反事实干预：仅切换林栖舟 secret_reef_map 认知为 known',
    }, 'counterfactual_setup');

    const stage1 = {
      passed: true,
      bookId,
      factions: [navGuild.name, greySail.name],
      characters: [lin.name, su.name, zhou.name],
      privateIntelItem: privateIntelItem.name,
      limitedResource: supplyCache.name,
      commitmentId,
      deadlineDay: 15,
    };

    // =========================================================================
    // Stage 2: 30-day multi-turn progression with off-screen departure & return
    // =========================================================================
    const sharedPremise = '青岚星港三十日博弈：两派势力与三名角色围绕暗礁航道、有限补给与十五日承诺展开推演。';
    const sharedDaysPerTurn = Math.max(1, Math.ceil(30 / opts.turns));
    const zhouReturnStartTurn = Math.max(2, Math.min(opts.turns, Math.ceil(opts.turns * 0.7) + 1));
    const presentSchedule = { default: [lin.id, su.id] };
    for (let t = 1; t <= opts.turns; t += 1) {
      presentSchedule[String(t)] = t < zhouReturnStartTurn
        ? [lin.id, su.id]
        : [lin.id, su.id, zhou.id];
    }
    const sharedSimConfig = {
      turns: opts.turns,
      horizonDays: 30,
      daysPerTurn: sharedDaysPerTurn,
      offscreenEnabled: true,
      protagonistId: lin.id,
      protagonistLocationId: port.id,
      presentCharacterIds: presentSchedule,
      proactiveMode: requestedProactiveMode,
      premise: sharedPremise,
      storyTimeOrder: 1,
    };

    const mainRunner = opts.mode === 'live'
      ? undefined
      : makeScenarioRunner({ lin, su, zhou });

    const sim30 = await orchestrator.runSimulation({
      bookId,
      chapterId,
      branchId: mainBranchId,
      characterIds: [lin.id, su.id, zhou.id],
      ...sharedSimConfig,
      headlessRunner: mainRunner,
    });

    const offscreenEventsCount = (sim30.offscreenEvents || []).length;
    const discoveredCluesCount = (sim30.discoveredClues || []).length;
    const worldDayReached = Number(sim30.worldClockDay || 1);
    const turnsExecuted = (sim30.transcript || []).length;

    const stage2CausalCheck = verifyStage2CausalChain(db, {
      bookId,
      branchId: mainBranchId,
      simResult: sim30,
      protagonistId: lin.id,
      minElapsedDays: 30,
      initialClockTime: Number(sim30.startWorldDay ?? 1),
    });
    const stage2ActorReturn = verifyStage2ActorReturn(db, {
      bookId,
      branchId: mainBranchId,
      simResult: sim30,
      actorId: zhou.id,
      returnStartTurn: zhouReturnStartTurn,
    });
    const stage2Proactive = collectStageProactiveTelemetry(orchestrator, sim30.id, sim30, {
      requestedProactiveMode,
      suppressProactiveSchedule: Boolean(opts.suppressProactiveSchedule),
    });
    const stage2ProactivePassed = !opts.requireProactive
      || (stage2Proactive.effectiveProactiveMode === true && stage2Proactive.proactiveScheduleEventCount >= turnsExecuted);

    const stage2 = {
      passed:
        sim30.status === 'finished' &&
        worldDayReached >= 30 &&
        stage2CausalCheck.causalChainVerified &&
        stage2ActorReturn.actorReturnVerified &&
        stage2ProactivePassed,
      simId: sim30.id,
      status: sim30.status,
      turnsExecuted,
      startWorldDay: Number(sim30.startWorldDay ?? 1),
      worldDayReached,
      elapsedDays: stage2CausalCheck.elapsedDays,
      persistedWorldClock: stage2CausalCheck.persistedWorldClock,
      offscreenEventsCount,
      discoveredCluesCount,
      causalEdgeCount: stage2CausalCheck.causalEdgeCount,
      verifiedChainsCount: stage2CausalCheck.verifiedChains.length,
      causalChainVerified: stage2CausalCheck.causalChainVerified,
      firstBreakpoint: stage2CausalCheck.firstBreakpoint,
      actorReturnVerified: stage2ActorReturn.actorReturnVerified,
      actorReturnDetails: stage2ActorReturn,
      requestedProactiveMode: stage2Proactive.requestedProactiveMode,
      effectiveProactiveMode: stage2Proactive.effectiveProactiveMode,
      proactiveScheduleEventCount: stage2Proactive.proactiveScheduleEventCount,
      proactiveScheduleSummaries: stage2Proactive.proactiveScheduleSummaries,
      planStateTransitions: stage2Proactive.planStateTransitions,
      proactiveGatePassed: stage2ProactivePassed,
    };

    // =========================================================================
    // Stage 3: Single-Variable Counterfactual Comparison & 9-Table Non-Pollution
    // =========================================================================
    const canonicalSnapshotBeforeStage3 = computeCanonicalSnapshotDigest(db, bookId, sim30.id);

    const altRunner = opts.mode === 'live'
      ? undefined
      : makeScenarioRunner({ lin, su, zhou });

    const altSim = await orchestrator.runSimulation({
      bookId,
      chapterId,
      branchId: altBranchId,
      characterIds: [lin.id, su.id, zhou.id],
      ...sharedSimConfig,
      headlessRunner: altRunner,
    });

    const canonicalSnapshotAfterStage3 = computeCanonicalSnapshotDigest(db, bookId, sim30.id);
    const nonPollutionCheck = compareCanonicalSnapshots(
      canonicalSnapshotBeforeStage3,
      canonicalSnapshotAfterStage3
    );

    const turn0InputDiff = orchestrator.diffSimulationInputs(bookId, {
      snapshotA: { simId: sim30.id, characterId: lin.id, turn: 0 },
      snapshotB: { simId: altSim.id, characterId: lin.id, turn: 0 },
    });
    const configParityCheck = verifyStage3ConfigParity(
      sharedSimConfig,
      sharedSimConfig,
      turn0InputDiff,
      'secret_reef_map'
    );

    const branchDiff = branches.diffBranchAgainstCanon(bookId, altBranchId, { story_time_order: 1 });
    const mainProfilesAfter = offscreenEngine.listActorEvolutionProfiles(db, bookId, { branchId: mainBranchId });
    const altProfilesAfter = offscreenEngine.listActorEvolutionProfiles(db, bookId, { branchId: altBranchId });
    const mainLinStates = orchestrator.getSimulationCharacterStates(sim30.id, lin.id);
    const altLinStates = orchestrator.getSimulationCharacterStates(altSim.id, lin.id);
    const structuredDivergence = verifyStage3StructuredDivergence({
      branchDiff,
      mainProfiles: mainProfilesAfter,
      altProfiles: altProfilesAfter,
      mainCharStates: mainLinStates,
      altCharStates: altLinStates,
      controlledFactKey: 'secret_reef_map',
    });

    const outcomesDiverged = structuredDivergence.outcomesDiverged;
    const mainBranchUnpolluted = nonPollutionCheck.mainBranchUnpolluted;
    const singleVariableControl = configParityCheck.singleVariableControl;

    const stage3 = {
      passed:
        altSim.status === 'finished' &&
        singleVariableControl &&
        outcomesDiverged &&
        mainBranchUnpolluted,
      altBranchId,
      altSimId: altSim.id,
      controlledVariable: 'secret_reef_map',
      singleVariableControl,
      configParity: configParityCheck,
      outcomesDiverged,
      structuredDivergence,
      mainBranchUnpolluted,
      canonicalSnapshot: nonPollutionCheck,
    };

    // =========================================================================
    // Stage 4: Interrupt -> v5 Backup -> Delete -> Restore -> Resume Idempotency
    // =========================================================================
    const pauseRunner = makeScenarioRunner({ lin, su, zhou, pauseCriticOnTurn: 2 });
    const pausedSim = await orchestrator.runSimulation({
      bookId,
      chapterId,
      branchId: mainBranchId,
      premise: '中断恢复与备份幂等性验证推演',
      characterIds: [lin.id, su.id],
      turns: 3,
      includeCritic: true,
      offscreenEnabled: false,
      headlessRunner: pauseRunner,
    });

    const preBackupStoryline = await storylinePlanner.planSimulationStoryline(sim30.id, {
      bookId,
      turnStart: 1,
      turnEnd: Math.min(6, (sim30.transcript || []).length),
    });

    const preBackupRender = await proseRenderer.renderSimulationProse(sim30.id, {
      bookId,
      povCharacterId: lin.id,
      storylineId: preBackupStoryline.id,
      turnStart: 1,
      turnEnd: 3,
      styleEnabled: false,
      proseRunner: makeDualPovProseRunner(sim30, lin, [], { promptChecks: 0, promptLeaks: [] }),
    });

    await proseFactVerifier.verifySimulationRenderProse(bookId, sim30.id, preBackupRender.id, {});

    // Seed pending scheduled_events and active character_mental_states BEFORE Stage 4 backup (Issue #62)
    const preBackupClock = worldClock.getWorldClock(bookId, mainBranchId);
    const scheduledDueTime = Number(preBackupClock.current_story_time || worldDayReached) + 5;
    const pendingScheduledEvent = worldClock.scheduleEvent(bookId, {
      branchId: mainBranchId,
      title: '定时潮汐闸门开启',
      event_type: 'world_event',
      due_story_time: scheduledDueTime,
      payload: {
        title: '定时潮汐闸门开启',
        summary: '恢复后世界时钟推进至第5日触发潮汐闸门开启事件（仅应执行一次）。',
      },
    });
    const pendingScheduledEventId = Number(pendingScheduledEvent.id ?? pendingScheduledEvent.event?.id);

    db.run(
      `INSERT OR REPLACE INTO character_mental_states (
         book_id, branch_id, character_id, item_id, kind, title, description,
         priority, status, progress, target_ref, abandon_condition, emotional_state,
         effective_chapter_id, story_time_order, updated_at
       ) VALUES (?, ?, ?, 'goal_restore_continuity', 'goal', '在恢复后继续推进沉星海沟测绘', '检验保存与恢复后未完成目标不丢失', 90, 'active', 0.4, 'reef_chart', '', '笃定', ?, ?, ?)`,
      [bookId, mainBranchId, lin.id, chapterId, Number(preBackupClock.current_story_time || worldDayReached), now]
    );

    const countTables = () => ({
      simulation_sessions: Number(db.get('SELECT COUNT(*) AS n FROM simulation_sessions WHERE book_id = ?', [bookId]).n),
      simulation_turns: Number(db.get('SELECT COUNT(*) AS n FROM simulation_turns WHERE sim_id IN (SELECT id FROM simulation_sessions WHERE book_id = ?)', [bookId]).n),
      simulation_character_states: Number(db.get('SELECT COUNT(*) AS n FROM simulation_character_states WHERE sim_id IN (SELECT id FROM simulation_sessions WHERE book_id = ?)', [bookId]).n),
      simulation_storylines: Number(db.get('SELECT COUNT(*) AS n FROM simulation_storylines WHERE book_id = ?', [bookId]).n),
      simulation_renders: Number(db.get('SELECT COUNT(*) AS n FROM simulation_renders WHERE book_id = ?', [bookId]).n),
      simulation_render_verifications: Number(db.get('SELECT COUNT(*) AS n FROM simulation_render_verifications WHERE book_id = ?', [bookId]).n),
      scheduled_events: Number(db.get('SELECT COUNT(*) AS n FROM scheduled_events WHERE book_id = ?', [bookId]).n),
      character_mental_states: Number(db.get('SELECT COUNT(*) AS n FROM character_mental_states WHERE book_id = ?', [bookId]).n),
      character_commitments: Number(db.get('SELECT COUNT(*) AS n FROM character_commitments WHERE book_id = ?', [bookId]).n),
      world_clocks: Number(db.get('SELECT COUNT(*) AS n FROM world_clocks WHERE book_id = ?', [bookId]).n),
    });

    const beforeCounts = countTables();
    const backup = bookBackup.exportBookBackup(bookId);
    createdBackupFiles.push(backup.file);

    // Delete book & clear in-memory sessions
    orchestrator.clearSessions();
    db.run('DELETE FROM books WHERE id = ?', [bookId]);
    const deletedBookRow = db.get('SELECT id FROM books WHERE id = ?', [bookId]);

    // Restore from v5 backup
    const restored = bookBackup.restoreBookBackup(backup.file);
    const afterCounts = countTables();

    const tablesRestoredCleanly = Object.keys(beforeCounts).every(
      k => beforeCounts[k] > 0 && beforeCounts[k] === afterCounts[k]
    );
    const continuityTables = ['scheduled_events', 'character_mental_states', 'character_commitments', 'world_clocks'];
    const continuityTablesParity = continuityTables.every(
      k => beforeCounts[k] > 0 && beforeCounts[k] === afterCounts[k]
    );

    // Advance restored world clock past pending scheduled event trigger time TWICE and assert single-fire execution
    const firstAdvance = worldClock.advanceClockTo(bookId, {
      branchId: mainBranchId,
      targetStoryTime: scheduledDueTime + 2,
    });
    const secondAdvance = worldClock.advanceClockTo(bookId, {
      branchId: mainBranchId,
      targetStoryTime: scheduledDueTime + 4,
    });
    const scheduledEventRuns = db.all(
      'SELECT * FROM scheduled_event_runs WHERE book_id = ? AND scheduled_event_id = ? ORDER BY id ASC',
      [bookId, pendingScheduledEventId]
    );
    const scheduledEventSingleFireVerified =
      scheduledEventRuns.length === 1
      && (firstAdvance.triggered || []).some(e => Number(e.scheduled_event_id ?? e.id) === pendingScheduledEventId)
      && !(secondAdvance.triggered || []).some(e => Number(e.scheduled_event_id ?? e.id) === pendingScheduledEventId);

    // Resume the paused simulation after restore and verify zero duplicate turns
    const resumeRunner = makeScenarioRunner({ lin, su, zhou, pauseCriticOnTurn: null });
    const resumed = await orchestrator.resumeSimulation(pausedSim.id, {
      headlessRunner: resumeRunner,
    });
    const resumedFinished = resumed.promise ? await resumed.promise : resumed;
    const resumedTurnRows = db.all(
      'SELECT turn FROM simulation_turns WHERE sim_id = ? ORDER BY turn ASC',
      [pausedSim.id]
    );
    const uniqueTurnSet = new Set(resumedTurnRows.map(r => Number(r.turn)));
    const zeroDuplicateTurns = resumedTurnRows.length === 3 && uniqueTurnSet.size === 3;

    const stage4 = {
      passed:
        pausedSim.status === 'paused' &&
        !deletedBookRow &&
        Boolean(restored?.book) &&
        tablesRestoredCleanly &&
        continuityTablesParity &&
        scheduledEventSingleFireVerified &&
        resumedFinished.status === 'finished' &&
        zeroDuplicateTurns,
      pausedStatus: pausedSim.status,
      beforeCounts,
      afterCounts,
      tablesRestoredCleanly,
      continuityTablesParity,
      scheduledEventId: pendingScheduledEventId,
      scheduledEventRunsCount: scheduledEventRuns.length,
      scheduledEventSingleFireVerified,
      resumedStatus: resumedFinished.status,
      resumedTurnCount: resumedTurnRows.length,
      zeroDuplicateTurns,
    };

    // =========================================================================
    // Stage 5: Storyline Planning (#75) -> Dual-POV Prose Rendering (#63) ->
    //          Bidirectional Pre-Export Fact Verification (#76) -> Explicit Export
    // =========================================================================
    const canonCountsBefore = {
      chapters: Number(db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n),
      scenes: Number(db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n),
      story_events: Number(db.get('SELECT COUNT(*) AS n FROM story_events WHERE book_id = ?', [bookId]).n),
    };

    const storyline = await storylinePlanner.planSimulationStoryline(sim30.id, {
      bookId,
      turnStart: 1,
      turnEnd: (sim30.transcript || []).length,
    });
    const candidatesCount = (storyline.candidates || []).length;

    const povAuditAcc = createPovAuditAccumulator();

    // POV A (Lin): must NEVER see Su's private intel or inner monologue
    const linForbidden = [PRIVATE_TOKENS.suIntel, PRIVATE_TOKENS.suPrivate, PRIVATE_TOKENS.zhouPrivate];
    const renderLin = await proseRenderer.renderSimulationProse(sim30.id, {
      bookId,
      povCharacterId: lin.id,
      storylineId: storyline.id,
      turnStart: 1,
      turnEnd: (sim30.transcript || []).length,
      styleEnabled: false,
      onPrompt: (payload) => {
        auditPromptPayload(povAuditAcc, { ...payload, povName: lin.name }, linForbidden);
      },
      proseRunner: opts.mode === 'live'
        ? undefined
        : makeDualPovProseRunner(sim30, lin),
    });
    auditRenderedProseOutput(
      povAuditAcc,
      renderLin,
      { povCharacterId: lin.id, povName: lin.name },
      linForbidden
    );

    // POV B (Su): must NEVER see Lin's private inner monologue
    const suForbidden = [PRIVATE_TOKENS.linPrivate, PRIVATE_TOKENS.zhouPrivate];
    const renderSu = await proseRenderer.renderSimulationProse(sim30.id, {
      bookId,
      povCharacterId: su.id,
      storylineId: storyline.id,
      turnStart: 1,
      turnEnd: (sim30.transcript || []).length,
      styleEnabled: false,
      onPrompt: (payload) => {
        auditPromptPayload(povAuditAcc, { ...payload, povName: su.name }, suForbidden);
      },
      proseRunner: opts.mode === 'live'
        ? undefined
        : makeDualPovProseRunner(sim30, su),
    });
    auditRenderedProseOutput(
      povAuditAcc,
      renderSu,
      { povCharacterId: su.id, povName: su.name },
      suForbidden
    );

    const povAudit = summarizePovAudit(povAuditAcc);

    // Bidirectional pre-export verification on both dual-POV renders
    const verLin = await proseFactVerifier.verifySimulationRenderProse(bookId, sim30.id, renderLin.id, {});
    const verSu = await proseFactVerifier.verifySimulationRenderProse(bookId, sim30.id, renderSu.id, {});

    // Zero-Auto-Canon check BEFORE explicit export
    const canonCountsBeforeExport = {
      chapters: Number(db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n),
      scenes: Number(db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n),
      story_events: Number(db.get('SELECT COUNT(*) AS n FROM story_events WHERE book_id = ?', [bookId]).n),
    };
    const zeroAutoCanonVerified =
      canonCountsBefore.chapters === canonCountsBeforeExport.chapters &&
      canonCountsBefore.scenes === canonCountsBeforeExport.scenes &&
      canonCountsBefore.story_events === canonCountsBeforeExport.story_events;

    // Stage 5 negative control (a): rejecting renderSu leaves chapters, scenes, and story_events unchanged
    const rejectedSu = proseRenderer.rejectSimulationRender(bookId, sim30.id, renderSu.id, {
      reason: '作者审阅后拒绝苏微澜视角草稿，保留林栖舟视角定稿',
    });
    const canonCountsAfterReject = {
      chapters: Number(db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n),
      scenes: Number(db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n),
      story_events: Number(db.get('SELECT COUNT(*) AS n FROM story_events WHERE book_id = ?', [bookId]).n),
    };
    const draftRejectZeroCanonVerified =
      Boolean(rejectedSu?.rejected) &&
      canonCountsAfterReject.chapters === canonCountsBefore.chapters &&
      canonCountsAfterReject.scenes === canonCountsBefore.scenes &&
      canonCountsAfterReject.story_events === canonCountsBefore.story_events;

    // Stage 5 negative control (b): exporting author-edited prose for renderLin fails with 409 VERIFICATION_STALE and 0 canon writes
    const authorEditedProse = `${renderLin.renderedProse}\n林栖舟合上航图，心中暗道这三十日博弈终告段落。`;
    let staleVerificationBlocked = false;
    let staleZeroDbWrites = false;
    try {
      proseRenderer.exportSimulationRender(bookId, sim30.id, renderLin.id, {
        mode: 'new_chapter',
        title: '第二章 篡改后应被拒绝',
        content: authorEditedProse,
        createScene: true,
      });
    } catch (err) {
      staleVerificationBlocked = Boolean(err && err.code === 'VERIFICATION_STALE' && Number(err.status) === 409);
      const afterStaleCounts = {
        chapters: Number(db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n),
        scenes: Number(db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n),
        story_events: Number(db.get('SELECT COUNT(*) AS n FROM story_events WHERE book_id = ?', [bookId]).n),
      };
      staleZeroDbWrites =
        afterStaleCounts.chapters === canonCountsBefore.chapters &&
        afterStaleCounts.scenes === canonCountsBefore.scenes &&
        afterStaleCounts.story_events === canonCountsBefore.story_events;
    }
    const editedDraftStaleBlockedVerified = Boolean(staleVerificationBlocked && staleZeroDbWrites);

    // Re-verify author-edited prose via verifySimulationRenderProse, then explicitly export
    const verLinReverified = await proseFactVerifier.verifySimulationRenderProse(bookId, sim30.id, renderLin.id, {
      content: authorEditedProse,
    });
    const exported = proseRenderer.exportSimulationRender(bookId, sim30.id, renderLin.id, {
      mode: 'new_chapter',
      title: '第二章 青岚三十日定稿（林栖舟视角）',
      content: authorEditedProse,
      createScene: true,
    });

    const canonCountsAfterExport = {
      chapters: Number(db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n),
      scenes: Number(db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n),
    };
    const explicitExportVerified =
      Boolean(verLinReverified?.id) &&
      Boolean(exported?.chapter?.id) &&
      Boolean(exported?.scene?.id) &&
      canonCountsAfterExport.chapters === canonCountsBefore.chapters + 1 &&
      canonCountsAfterExport.scenes === canonCountsBefore.scenes + 1;

    const strictPovIsolated = povAudit.verified;
    const stage5Eval = evaluateStage5ProseVerification(verLin, verSu, opts.mode, {
      povA: renderLin.id,
      povB: renderSu.id,
    });
    const separateMetricsVerified = stage5Eval.separateMetricsVerified;

    const stage5 = {
      passed:
        candidatesCount >= 2 &&
        strictPovIsolated &&
        zeroAutoCanonVerified &&
        separateMetricsVerified &&
        draftRejectZeroCanonVerified &&
        editedDraftStaleBlockedVerified &&
        staleVerificationBlocked &&
        staleZeroDbWrites &&
        explicitExportVerified,
      storylineId: storyline.id,
      candidatesCount,
      strictPovIsolated,
      povAudit,
      zeroAutoCanonVerified,
      separateMetricsVerified,
      draftRejectZeroCanonVerified,
      editedDraftStaleBlockedVerified,
      explicitExportVerified,
      exportGuardChecks: {
        draftRejectZeroCanonVerified,
        editedDraftStaleBlockedVerified,
        staleVerificationBlocked,
        staleZeroDbWrites,
        reverifiedEditedDraftId: verLinReverified?.id || null,
        autoConfirmationBypassRemoved: true,
      },
      thresholds: stage5Eval.thresholds,
      verifications: {
        povA: stage5Eval.povA,
        povB: stage5Eval.povB,
      },
      exportedChapterId: exported?.chapter?.id || null,
      exportedSceneId: exported?.scene?.id || null,
    };

    const mainStagesCost = collectLlmCostSummary(db);
    const trajectories = {
      main30Day: (sim30.transcript || []).map(t => ({
        turn: t.turn,
        resolution: t.resolution || '',
        actionsCount: (t.actions || []).length,
      })),
      altBranch: (altSim.transcript || []).map(t => ({
        turn: t.turn,
        resolution: t.resolution || '',
        actionsCount: (t.actions || []).length,
      })),
    };

    return {
      stage1,
      stage2,
      stage3,
      stage4,
      stage5,
      mainStagesCost,
      trajectories,
    };
    };

    const {
      stage1,
      stage2,
      stage3,
      stage4,
      stage5,
      mainStagesCost,
      trajectories,
    } = sharedBudgetController
      ? await runWithBudgetContext(sharedBudgetController, runMainStages, { bucket: 'mainStages' })
      : await runMainStages();

    // Cleanly close acceptance DB before running isolated Stage 4 world-state equivalence & Stage 6 stability eval
    orchestrator.clearSessions();
    db.close();
    db = null;

    // Stage 4 behavioral equivalence verification (Issue #107):
    // Runs uninterrupted control vs server restart vs fresh-DB backup-restore in isolated temp SQLite DBs
    // using deterministic recorded responses (labeled separately from live LLM runs).
    const worldStateEquivalence = await runStage4WorldStateEquivalence();
    stage4.restartEquivalence = worldStateEquivalence.restartEquivalence;
    stage4.backupRestoreEquivalence = worldStateEquivalence.backupRestoreEquivalence;
    stage4.clueDiscoveryEquivalence = worldStateEquivalence.clueDiscoveryEquivalence;
    stage4.provenance = worldStateEquivalence.provenance;
    stage4.passed = Boolean(stage4.passed && worldStateEquivalence.passed);

    // =========================================================================
    // Stage 6: 20-50 Chapter Stability Check + Structured Report Archiving
    // =========================================================================
    let stabilityEval = null;
    let stage6Cost = {
      callCount: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalCostUsd: 0,
    };
    if (!opts.skipStability) {
      const { runEvalSuite } = require('../test/eval/run-eval');
      const evalOut = await runEvalSuite({
        mode: opts.mode,
        simMode: opts.mode === 'live' ? 'autonomous' : 'replay',
        chapters: opts.chapters,
        repeats: opts.stabilityRepeats,
        sensitivity: true,
        ...(hasMaxCostCap ? { maxCostUsd: opts.maxCostUsd } : {}),
        ...(opts.pricingFile ? { pricingFile: opts.pricingFile } : {}),
        ...(sharedBudgetController ? { budgetController: sharedBudgetController, costBucket: 'stage6Stability' } : {}),
      });
      const evalTel = evalOut.report.telemetry || {};
      stage6Cost = {
        callCount: Number(evalTel.callCount || 0),
        promptTokens: Number(evalTel.promptTokens || 0),
        completionTokens: Number(evalTel.completionTokens || 0),
        totalCostUsd: Number(Number(evalTel.estimatedCostUsd || 0).toFixed(6)),
      };
      const evalDims = evalOut.report.dimensions || null;
      const evalAcct = evalOut.report.chapterAccounting || {};
      stabilityEval = {
        passed: Boolean(evalOut.report.thresholds.allPassed && !evalOut.report.budgetAborted),
        chapters: evalOut.report.corpus?.chapters ?? opts.chapters,
        corpusChapters: evalAcct.corpusChapters ?? evalOut.report.corpus?.chapters ?? opts.chapters,
        simulatedChapters: evalAcct.simulatedChapters ?? evalDims?.simulation?.simulatedChapters ?? 0,
        consecutiveGeneratedChapters: evalAcct.consecutiveGeneratedChapters ?? 0,
        turnsExecuted: evalAcct.turnsExecuted ?? evalDims?.simulation?.turnsExecuted ?? 0,
        proseChaptersEvaluated: evalAcct.proseChaptersEvaluated ?? evalDims?.proseSupport?.proseChaptersEvaluated ?? 0,
        rendersEvaluated: evalAcct.rendersEvaluated ?? evalDims?.proseSupport?.rendersEvaluated ?? 0,
        realLlmCalls: evalAcct.realLlmCalls ?? Number(evalTel.liveCallCount || 0),
        continuousMode: Boolean(evalAcct.continuousMode),
        chapterAccounting: evalAcct,
        repeatsRequested: evalOut.report.config.repeats,
        repeatsCompleted: evalOut.report.repeatRuns.length,
        budgetAborted: Boolean(evalOut.report.budgetAborted),
        stopReason: evalOut.report.stopReason || (evalOut.report.budgetAborted ? 'budget_exhausted' : 'completed'),
        provenance: evalOut.report.provenance,
        graphragSearchEvidenceP95Ms: evalDims?.graphragLatency?.multiHopQuery?.searchEvidence?.p95Ms ?? null,
        simGoalCompletionRate: evalDims?.simulation?.goalCompletionRate ?? null,
        proseClaimSupportRate: evalDims?.proseSupport?.claimSupportRate ?? null,
        proseKeyEventCoverageRate: evalDims?.proseSupport?.keyEventCoverageRate ?? null,
        sensitivityOverallRecall: evalDims?.sensitivity?.overallRecall ?? null,
        telemetry: evalOut.report.telemetry,
        gates: evalOut.report.thresholds.gates,
      };
    }

    const stage6 = opts.skipStability
      ? {
          status: 'skipped',
          executed: false,
          passed: null,
          skipped: true,
          stabilityEval: null,
        }
      : {
          status: stabilityEval?.passed ? 'passed' : 'failed',
          executed: true,
          passed: Boolean(stabilityEval?.passed),
          skipped: false,
          stabilityEval,
        };

    const totalCost = {
      callCount: mainStagesCost.callCount + stage6Cost.callCount,
      promptTokens: mainStagesCost.promptTokens + stage6Cost.promptTokens,
      completionTokens: mainStagesCost.completionTokens + stage6Cost.completionTokens,
      totalCostUsd: Number((mainStagesCost.totalCostUsd + stage6Cost.totalCostUsd).toFixed(6)),
    };
    const costTelemetry = {
      ...totalCost,
      mainStages: mainStagesCost,
      stage6Stability: stage6Cost,
      total: totalCost,
      ...(sharedBudgetController ? { budgetSnapshot: sharedBudgetController.snapshot() } : {}),
    };

    const executedStagesPassed =
      stage1.passed &&
      stage2.passed &&
      stage3.passed &&
      stage4.passed &&
      stage5.passed &&
      (opts.skipStability ? true : stage6.passed === true);
    const allStagesExecuted = !opts.skipStability;
    const executionScope = opts.skipStability
      ? 'partial_skip_stability'
      : (opts.mode === 'live'
          && opts.stabilityRepeats >= 2
          && stage6.stabilityEval?.provenance?.longFormCertified === true
        ? 'full_acceptance'
        : 'single_repeat_quick_check');
    const fullAcceptanceCertified =
      executedStagesPassed &&
      allStagesExecuted &&
      executionScope === 'full_acceptance';
    const allPassed = executedStagesPassed && allStagesExecuted;

    const report = {
      schemaVersion: '1.0.0',
      issueRef: '#62',
      generatedAt: new Date().toISOString(),
      executionScope,
      inputs: {
        mode: opts.mode,
        chapters: opts.chapters,
        turns: opts.turns,
        skipStability: opts.skipStability,
        stabilityRepeats: opts.stabilityRepeats,
        maxCostUsd: opts.maxCostUsd,
      },
      provenance: {
        requestedMode: opts.mode,
        deterministicChecks: opts.mode === 'live'
          ? ['stage4BackupRestoreResume.worldStateEquivalence']
          : [
              'stage1WorldSetup',
              'stage2ThirtyDayOffscreen',
              'stage3BranchComparison',
              'stage4BackupRestoreResume',
              'stage5StorylineDualPovVerifyExport',
              ...(opts.skipStability ? [] : ['stage6StabilityArchive']),
            ],
        realLlmChecks: opts.mode === 'live'
          ? [
              'stage2ThirtyDayOffscreen',
              'stage3BranchComparison',
              'stage5StorylineDualPovVerifyExport',
              ...(opts.skipStability ? [] : ['stage6StabilityArchive']),
            ]
          : [],
        realLlmStatus: opts.mode === 'live'
          ? 'executed'
          : 'not_run (mock mode; requires explicit live authorization)',
        stage6Provenance: stage6.stabilityEval?.provenance || null,
      },
      costTelemetry,
      trajectories,
      stages: {
        stage1WorldSetup: stage1,
        stage2ThirtyDayOffscreen: stage2,
        stage3BranchComparison: stage3,
        stage4BackupRestoreResume: stage4,
        stage5StorylineDualPovVerifyExport: stage5,
        stage6StabilityArchive: stage6,
      },
      verdicts: {
        executedStagesPassed,
        allStagesExecuted,
        fullAcceptanceCertified,
        allPassed,
        stageResults: {
          stage1WorldSetup: stage1.passed,
          stage2ThirtyDayOffscreen: stage2.passed,
          stage3BranchComparison: stage3.passed,
          stage4BackupRestoreResume: stage4.passed,
          stage5StorylineDualPovVerifyExport: stage5.passed,
          stage6StabilityArchive: opts.skipStability ? 'SKIPPED' : stage6.passed,
        },
      },
    };

    let reportFilePath = null;
    if (opts.outDir) {
      fs.mkdirSync(opts.outDir, { recursive: true });
      reportFilePath = path.join(opts.outDir, 'acceptance-report.json');
      fs.writeFileSync(reportFilePath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    return { report, reportFilePath };
  } finally {
    if (bookBackup && createdBackupFiles.length) {
      for (const file of createdBackupFiles) {
        try {
          bookBackup.deleteBackup(file);
        } catch (_) {
          // ignore backup cleanup errors
        }
      }
    }
    try {
      if (orchestrator) orchestrator.clearSessions();
    } catch (_) {
      // ignore
    }
    try {
      if (db) db.close();
    } catch (_) {
      // ignore
    }
    if (prevDbEnv === undefined) {
      delete process.env.NOVEL_DB_FILE;
    } else {
      process.env.NOVEL_DB_FILE = prevDbEnv;
    }
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node tools/run-world-model-acceptance.js [--mode=mock|live] [--chapters=20] [--turns=10] ' +
      '[--proactive|--no-proactive] [--stability-repeats=1] [--max-cost-usd=N] [--pricing-file=<file>] ' +
      '[--out-dir=<dir>] [--skip-stability]'
    );
    process.exit(0);
  }
  const { report, reportFilePath } = await runWorldModelAcceptance(opts);
  console.log('# WorldNovel E2E World-Model Acceptance Report (Issue #62)');
  console.log(`- Mode: ${report.inputs.mode}`);
  console.log(`- Execution Scope: ${report.executionScope}`);
  console.log(`- Deterministic Checks: ${(report.provenance?.deterministicChecks || []).join(', ') || 'none'}`);
  console.log(`- Real-LLM Checks: ${report.provenance?.realLlmStatus || 'not_run'}`);
  console.log(`- Executed Stages Passed: ${report.verdicts.executedStagesPassed ? 'PASS' : 'FAIL'}`);
  console.log(`- All Stages Executed: ${report.verdicts.allStagesExecuted ? 'YES' : 'NO'}`);
  console.log(`- Full Acceptance Certified: ${report.verdicts.fullAcceptanceCertified ? 'YES' : 'NO'}`);
  console.log(`- Overall Verdict: ${report.verdicts.allPassed ? 'PASS' : (report.inputs.skipStability && report.verdicts.executedStagesPassed ? 'PARTIAL_PASS (Stage 6 SKIPPED)' : 'FAIL')}`);
  for (const [stage, ok] of Object.entries(report.verdicts.stageResults)) {
    const label = ok === 'SKIPPED' || ok === null ? 'SKIPPED' : (ok ? 'PASS' : 'FAIL');
    console.log(`  - ${stage}: ${label}`);
  }
  const s6 = report.stages.stage6StabilityArchive;
  if (s6?.stabilityEval?.provenance) {
    const sp = s6.stabilityEval.provenance;
    console.log(
      `- Stage 6 Provenance: status=${sp.status}, longFormCertified=${sp.longFormCertified}, ` +
      `repeats=${s6.stabilityEval.repeatsCompleted}/${s6.stabilityEval.repeatsRequested}, budgetAborted=${s6.stabilityEval.budgetAborted}`
    );
    console.log(
      `- Stage 6 Chapter Accounting: corpusChapters=${s6.stabilityEval.corpusChapters}, ` +
      `simulatedChapters=${s6.stabilityEval.simulatedChapters}, ` +
      `consecutiveGeneratedChapters=${s6.stabilityEval.consecutiveGeneratedChapters}, ` +
      `turnsExecuted=${s6.stabilityEval.turnsExecuted}, realLlmCalls=${s6.stabilityEval.realLlmCalls}, ` +
      `continuousMode=${Boolean(s6.stabilityEval.continuousMode)}`
    );
  }
  const s4 = report.stages.stage4BackupRestoreResume;
  if (s4?.provenance) {
    console.log(
      `- Stage 4 Equivalence Provenance: ${s4.provenance.executionType} ` +
      `(restart=${s4.restartEquivalence?.passed ? 'PASS' : 'FAIL'}, ` +
      `backupRestore=${s4.backupRestoreEquivalence?.passed ? 'PASS' : 'FAIL'}, ` +
      `clueDiscovery=${s4.clueDiscoveryEquivalence?.passed ? 'PASS' : 'FAIL'})`
    );
  }
  const ct = report.costTelemetry;
  console.log(
    `- LLM Calls: ${ct.total.callCount} (mainStages=${ct.mainStages.callCount}, stage6=${ct.stage6Stability.callCount}), ` +
    `Prompt Tokens: ${ct.total.promptTokens}, Completion Tokens: ${ct.total.completionTokens}, ` +
    `Total Cost: $${ct.total.totalCostUsd} (mainStages=$${ct.mainStages.totalCostUsd}, stage6=$${ct.stage6Stability.totalCostUsd})`
  );
  if (reportFilePath) {
    console.log(`- Archived Report: ${reportFilePath}`);
  }
  const exitOk = report.inputs.skipStability
    ? report.verdicts.executedStagesPassed
    : report.verdicts.allPassed;
  if (!exitOk) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error(`World-model acceptance runner failed: ${err?.stack || err}`);
    process.exit(1);
  });
}

module.exports = {
  runWorldModelAcceptance,
  parseArgs,
  evaluateStage5ProseVerification,
  PRIVATE_TOKENS,
  CANONICAL_SNAPSHOT_TABLES,
  verifyStage2CausalChain,
  verifyStage2ActorReturn,
  computeCanonicalSnapshotDigest,
  compareCanonicalSnapshots,
  verifyStage3ConfigParity,
  verifyStage3StructuredDivergence,
  collectStageProactiveTelemetry,
  collectWorldStateTrajectory,
  compareWorldStateTrajectories,
  runStage4WorldStateEquivalence,
};
