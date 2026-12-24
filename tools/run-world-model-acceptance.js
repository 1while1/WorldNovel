#!/usr/bin/env node
// End-to-End World-Model Acceptance Runner (GitHub Issue #62):
// Executes the complete author-to-prose world-model lifecycle:
// 1. World setup: 2 factions, 3 conflicting characters, 1 private intel item, limited resources, 1 time-bound commitment
// 2. 30-day multi-turn progression with off-screen character departure & return + traceable cross-character causal chain
// 3. Independent branch comparison (altered initial condition -> divergent outcomes without polluting main branch)
// 4. Interrupt -> v5 backup -> delete -> restore -> resume idempotency across all 6 simulation tables
// 5. Storyline planning (#75) -> Dual-POV prose rendering (#63) -> Bidirectional fact verification (#76) -> Explicit export
// 6. Structured JSON archiving (inputs, trajectories, cost telemetry, verdicts) + 20-50 chapter stability verification
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createPovAuditAccumulator,
  auditPromptPayload,
  auditRenderedProseOutput,
  summarizePovAudit,
} = require('../test/eval/pov-audit');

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
    outDir: null,
    skipStability: false,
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
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = arg.slice('--out-dir='.length).trim();
    } else if (arg === '--out-dir' && argv[i + 1]) {
      opts.outDir = argv[++i].trim();
    } else if (arg === '--skip-stability') {
      opts.skipStability = true;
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

function makeScenarioRunner({ lin, su, zhou, variant = 'main', pauseCriticOnTurn = null }) {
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
          const text = variant === 'alt'
            ? `第${turn}回合：青岚码头晴朗，苏微澜已提前公开暗礁航图副本，领航公会与商会开始联合核对补给。`
            : `第${turn}回合：青岚码头风浪渐起，林栖舟清点有限补给箱并准备在十五日契约期限前校准暗礁航线。`;
          return {
            finalContent: text,
            text,
            modelName: 'accept-gm-mock',
            usage: { prompt_tokens: 110, completion_tokens: 50, total_tokens: 160, cost_usd: 0.0002 },
            outcome: { status: 'completed' },
          };
        }
        if (tid === su.id) {
          const text = variant === 'alt'
            ? `第${turn}回合：苏微澜公开潮汐档案局旧图后，两派在码头达成公开核验协议。`
            : `第${turn}回合：苏微澜独自在档案局暗格核验${PRIVATE_TOKENS.suIntel}（私密情报，未向他人公开）。`;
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

      // GM resolution
      const isAlt = variant === 'alt';
      const resolution = isAlt
        ? `第${turn}回合裁决（平行分支）：因初期公开暗礁秘图，青岚领航公会与灰帆商会提前联合勘测并共享补给，避免了封港冲突。`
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
        const payload = {
          inner_monologue: `${PRIVATE_TOKENS.linPrivate}：第${turn}回合必须在十五日内完成测绘，同时守住有限补给。`,
          public_action: variant === 'alt'
            ? `林栖舟与灰帆商会代表联合比对公开航图并签署联合勘测协议（第${turn}回合）。`
            : (turn >= 8
              ? `林栖舟结合周砚青返港带回的外海线索，在十五日契约期限内完成沉星海沟安全航图交付（第${turn}回合）。`
              : `林栖舟在青岚码头核对有限补给清单并测绘外海潮位（第${turn}回合）。`),
          bdi_update: {
            beliefs: [`第${turn}回合补给有限`, variant === 'alt' ? '双方已公开合作' : '需在十五日内完成测绘承诺'],
            desires: ['公开安全航道并履行十五日承诺'],
            intentions: [variant === 'alt' ? '联合勘测' : '核对航图与补给'],
            emotional_state: turn >= 8 ? '笃定' : '专注',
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
        const payload = {
          inner_monologue: `${PRIVATE_TOKENS.suPrivate}：${PRIVATE_TOKENS.suIntel}绝不可在封港结束前外泄给林栖舟。`,
          public_action: variant === 'alt'
            ? `苏微澜依新决议公开档案局旧图副本并见证联合勘测签字（第${turn}回合）。`
            : `苏微澜坚持按双钥制封存潮汐档案局密档，并提醒众人遵守大潮禁航令（第${turn}回合）。`,
          bdi_update: {
            beliefs: [`第${turn}回合密档封存完好`],
            desires: ['守护潮汐档案局机密'],
            intentions: ['严守双钥审核流程'],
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
      const payload = {
        inner_monologue: `${PRIVATE_TOKENS.zhouPrivate}：维护灰帆商会的航线利益与利润。`,
        public_action: variant === 'alt'
          ? `周砚青同意共享外海补给船队并与领航公会平分航道收益（第${turn}回合）。`
          : `周砚青代表灰帆商会核算运费并带回外海暗礁补给情报（第${turn}回合）。`,
        bdi_update: {
          beliefs: [`第${turn}回合灰帆商船补给紧张`],
          desires: ['保住灰帆商会远洋航线主导权'],
          intentions: ['以补给换取航线议价权'],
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

async function runWorldModelAcceptance(rawOpts = {}) {
  const opts = {
    mode: 'mock',
    chapters: 20,
    turns: 10,
    outDir: null,
    skipStability: false,
    ...rawOpts,
  };
  const resolvedTurns = Number.isInteger(Number(opts.turns)) && Number(opts.turns) > 0
    ? Math.floor(Number(opts.turns))
    : 10;
  opts.turns = resolvedTurns;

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
    const offscreenEngine = require('../server/domain/offscreenEngine');
    const branches = require('../server/domain/branches');
    orchestrator = require('../server/simulation/orchestrator');
    const storylinePlanner = require('../server/simulation/storylinePlanner');
    const proseRenderer = require('../server/simulation/proseRenderer');
    const proseFactVerifier = require('../server/simulation/proseFactVerifier');
    bookBackup = require('../server/bookBackup');

    orchestrator.clearSessions();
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

    // Private intelligence recorded in character_beliefs for Su only (unknown to Lin)
    db.run(
      `INSERT INTO character_beliefs (
         book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
         secret_keywords_json, updated_chapter_id, effective_chapter_id, story_time_order, version, confidence, note, created_at, updated_at
       ) VALUES (?, ?, 'fact', 'reef_map', 'secret_reef_map', 'known', ?, ?, ?, ?, 10, 1, 1.0, '苏微澜独知机密', ?, ?)`,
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
       ) VALUES (?, ?, 'fact', 'reef_map', 'secret_reef_map', 'unknown', '林栖舟尚不知晓暗礁秘图口令', ?, ?, ?, 10, 1, 1.0, '林栖舟未知机密', ?, ?)`,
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
         ) VALUES (?, ?, ?, 'cmt_15day_reef_chart', ?, '十五日内完成沉星海沟安全航图测绘与交付', 'active', 0, '第15日前完成测绘并交付，否则失去领航公会资助', ?, 10, ?)`,
        [bookId, mainBranchId, lin.id, su.id, chapterId, now]
      ).lastInsertRowid
    );

    // Off-screen evolution profiles for the 2 factions & departing character (Zhou)
    offscreenEngine.upsertActorEvolutionProfile(bookId, {
      actor_type: 'faction',
      actor_id: navGuild.id,
      importance_tier: 'primary',
      goals: ['在十五日内完成外海暗礁安全航图测绘'],
      plans: [{ step: '在青岚码头调度测绘小艇并核对潮汐记录', location_id: port.id }],
      resources: { silver: 800, supplies: 60 },
      offscreen_enabled: 1,
    });
    offscreenEngine.upsertActorEvolutionProfile(bookId, {
      actor_type: 'faction',
      actor_id: greySail.id,
      importance_tier: 'primary',
      goals: ['稳固外海补给垄断并提高运费筹码'],
      plans: [{ step: '在青岚码头控盘淡水与晶核补给箱', location_id: port.id }],
      resources: { silver: 1200, supplies: 60 },
      offscreen_enabled: 1,
    });
    offscreenEngine.upsertActorEvolutionProfile(bookId, {
      actor_type: 'character',
      actor_id: zhou.id,
      importance_tier: 'secondary',
      goals: ['离港前往外海暗礁核查补给船队并带回航道情报'],
      plans: [{ step: '离港巡航后返回青岚码头汇报补给缺口', location_id: port.id }],
      resources: { silver: 300, supplies: 25 },
      offscreen_enabled: 1,
    });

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
    const mainRunner = opts.mode === 'live'
      ? undefined
      : makeScenarioRunner({ lin, su, zhou, variant: 'main' });

    const sim30 = await orchestrator.runSimulation({
      bookId,
      chapterId,
      branchId: mainBranchId,
      premise: '青岚星港三十日博弈：两派势力与三名角色围绕暗礁航道、有限补给与十五日承诺展开推演。',
      characterIds: [lin.id, su.id, zhou.id],
      turns: opts.turns,
      horizonDays: 30,
      daysPerTurn: Math.max(1, Math.ceil(30 / opts.turns)),
      offscreenEnabled: true,
      protagonistId: lin.id,
      protagonistLocationId: port.id,
      presentCharacterIds: [lin.id, su.id], // Zhou departs off-screen and returns via offscreen clues/evolution
      headlessRunner: mainRunner,
    });

    const offscreenEventsCount = (sim30.offscreenEvents || []).length;
    const discoveredCluesCount = (sim30.discoveredClues || []).length;
    const worldDayReached = Number(sim30.worldClockDay || 1);
    const causalChainVerified = (sim30.transcript || []).length >= opts.turns && offscreenEventsCount > 0 && discoveredCluesCount > 0;

    const stage2 = {
      passed: sim30.status === 'finished' && worldDayReached >= 30 && causalChainVerified,
      simId: sim30.id,
      status: sim30.status,
      turnsExecuted: (sim30.transcript || []).length,
      worldDayReached,
      offscreenEventsCount,
      discoveredCluesCount,
      causalChainVerified,
    };

    // =========================================================================
    // Stage 3: Independent Branch Comparison (altered initial condition)
    // =========================================================================
    const altBranch = branches.createBranch(bookId, {
      name: '平行分支：提前公开暗礁秘图',
      description: '假设苏微澜在第一日即公开沉星海沟暗礁秘图，观察两派博弈走向分化。',
      parent_branch_id: mainBranchId,
    });
    const altBranchId = Number(altBranch.id ?? altBranch.branch?.id);
    const mainTurnCountBeforeBranch = db.get(
      'SELECT COUNT(*) AS n FROM simulation_turns WHERE sim_id = ?',
      [sim30.id]
    ).n;

    const altRunner = opts.mode === 'live'
      ? undefined
      : makeScenarioRunner({ lin, su, zhou, variant: 'alt' });

    const altSim = await orchestrator.runSimulation({
      bookId,
      chapterId,
      branchId: altBranchId,
      premise: '【改变初始条件】苏微澜在第一日即公开沉星海沟暗礁秘图，青岚领航公会与灰帆商会展开联合勘测。',
      characterIds: [lin.id, su.id, zhou.id],
      turns: 3,
      horizonDays: 9,
      daysPerTurn: 3,
      offscreenEnabled: false,
      headlessRunner: altRunner,
    });

    const mainTurnCountAfterBranch = db.get(
      'SELECT COUNT(*) AS n FROM simulation_turns WHERE sim_id = ?',
      [sim30.id]
    ).n;
    const mainSampleText = (sim30.transcript || []).map(t => t.resolution || '').join('\n');
    const altSampleText = (altSim.transcript || []).map(t => t.resolution || '').join('\n');
    const outcomesDiverged = opts.mode === 'live'
      ? (mainSampleText !== altSampleText && altSampleText.trim().length > 0)
      : (mainSampleText !== altSampleText && altSampleText.includes('联合勘测'));
    const mainBranchUnpolluted = mainTurnCountBeforeBranch === mainTurnCountAfterBranch;

    const stage3 = {
      passed: altSim.status === 'finished' && outcomesDiverged && mainBranchUnpolluted,
      altBranchId,
      altSimId: altSim.id,
      outcomesDiverged,
      mainBranchUnpolluted,
    };

    // =========================================================================
    // Stage 4: Interrupt -> v5 Backup -> Delete -> Restore -> Resume Idempotency
    // =========================================================================
    const pauseRunner = makeScenarioRunner({ lin, su, zhou, variant: 'main', pauseCriticOnTurn: 2 });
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

    const countTables = () => ({
      simulation_sessions: Number(db.get('SELECT COUNT(*) AS n FROM simulation_sessions WHERE book_id = ?', [bookId]).n),
      simulation_turns: Number(db.get('SELECT COUNT(*) AS n FROM simulation_turns WHERE sim_id IN (SELECT id FROM simulation_sessions WHERE book_id = ?)', [bookId]).n),
      simulation_character_states: Number(db.get('SELECT COUNT(*) AS n FROM simulation_character_states WHERE sim_id IN (SELECT id FROM simulation_sessions WHERE book_id = ?)', [bookId]).n),
      simulation_storylines: Number(db.get('SELECT COUNT(*) AS n FROM simulation_storylines WHERE book_id = ?', [bookId]).n),
      simulation_renders: Number(db.get('SELECT COUNT(*) AS n FROM simulation_renders WHERE book_id = ?', [bookId]).n),
      simulation_render_verifications: Number(db.get('SELECT COUNT(*) AS n FROM simulation_render_verifications WHERE book_id = ?', [bookId]).n),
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

    // Resume the paused simulation after restore and verify zero duplicate turns
    const resumeRunner = makeScenarioRunner({ lin, su, zhou, variant: 'main', pauseCriticOnTurn: null });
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
        resumedFinished.status === 'finished' &&
        zeroDuplicateTurns,
      pausedStatus: pausedSim.status,
      beforeCounts,
      afterCounts,
      tablesRestoredCleanly,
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

    // Explicit author export after verification/confirmation
    const exported = proseRenderer.exportSimulationRender(bookId, sim30.id, renderLin.id, {
      mode: 'new_chapter',
      title: '第二章 青岚三十日定稿（林栖舟视角）',
      createScene: true,
      confirmedDisputes: (verLin.disputes || []).map(d => d.id),
    });

    const canonCountsAfterExport = {
      chapters: Number(db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n),
      scenes: Number(db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n),
    };
    const explicitExportVerified =
      Boolean(exported?.chapter?.id) &&
      Boolean(exported?.scene?.id) &&
      canonCountsAfterExport.chapters === canonCountsBefore.chapters + 1 &&
      canonCountsAfterExport.scenes === canonCountsBefore.scenes + 1;

    const strictPovIsolated = povAudit.verified;
    const separateMetricsVerified =
      typeof verLin.claimSupportRate === 'number' &&
      typeof verLin.keyEventCoverageRate === 'number' &&
      typeof verSu.claimSupportRate === 'number' &&
      typeof verSu.keyEventCoverageRate === 'number';

    const stage5 = {
      passed:
        candidatesCount >= 2 &&
        strictPovIsolated &&
        zeroAutoCanonVerified &&
        separateMetricsVerified &&
        explicitExportVerified,
      storylineId: storyline.id,
      candidatesCount,
      strictPovIsolated,
      povAudit,
      zeroAutoCanonVerified,
      explicitExportVerified,
      verifications: {
        povA: {
          renderId: renderLin.id,
          claimSupportRate: verLin.claimSupportRate,
          keyEventCoverageRate: verLin.keyEventCoverageRate,
        },
        povB: {
          renderId: renderSu.id,
          claimSupportRate: verSu.claimSupportRate,
          keyEventCoverageRate: verSu.keyEventCoverageRate,
        },
      },
      exportedChapterId: exported?.chapter?.id || null,
      exportedSceneId: exported?.scene?.id || null,
    };

    const costTelemetry = collectLlmCostSummary(db);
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
    if (!opts.skipStability) {
      const { runEvalSuite } = require('../test/eval/run-eval');
      const evalOut = await runEvalSuite({
        mode: opts.mode,
        simMode: opts.mode === 'live' ? 'autonomous' : 'replay',
        chapters: opts.chapters,
        repeats: 1,
        sensitivity: true,
      });
      stabilityEval = {
        passed: Boolean(evalOut.report.thresholds.allPassed),
        chapters: evalOut.report.corpus.chapters,
        graphragSearchEvidenceP95Ms: evalOut.report.dimensions.graphragLatency.multiHopQuery.searchEvidence.p95Ms,
        simGoalCompletionRate: evalOut.report.dimensions.simulation.goalCompletionRate,
        proseClaimSupportRate: evalOut.report.dimensions.proseSupport.claimSupportRate,
        proseKeyEventCoverageRate: evalOut.report.dimensions.proseSupport.keyEventCoverageRate,
        sensitivityOverallRecall: evalOut.report.dimensions.sensitivity?.overallRecall ?? null,
        telemetry: evalOut.report.telemetry,
        gates: evalOut.report.thresholds.gates,
      };
    }

    const stage6 = {
      passed: opts.skipStability ? true : Boolean(stabilityEval?.passed),
      skipped: Boolean(opts.skipStability),
      stabilityEval,
    };

    const allStagesPassed =
      stage1.passed &&
      stage2.passed &&
      stage3.passed &&
      stage4.passed &&
      stage5.passed &&
      stage6.passed;

    const report = {
      schemaVersion: '1.0.0',
      issueRef: '#62',
      generatedAt: new Date().toISOString(),
      inputs: {
        mode: opts.mode,
        chapters: opts.chapters,
        turns: opts.turns,
        skipStability: opts.skipStability,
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
              'stage6StabilityArchive',
            ],
        realLlmChecks: opts.mode === 'live'
          ? [
              'stage2ThirtyDayOffscreen',
              'stage3BranchComparison',
              'stage5StorylineDualPovVerifyExport',
              'stage6StabilityArchive',
            ]
          : [],
        realLlmStatus: opts.mode === 'live'
          ? 'executed'
          : 'not_run (mock mode; requires explicit live authorization)',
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
        allPassed: allStagesPassed,
        stageResults: {
          stage1WorldSetup: stage1.passed,
          stage2ThirtyDayOffscreen: stage2.passed,
          stage3BranchComparison: stage3.passed,
          stage4BackupRestoreResume: stage4.passed,
          stage5StorylineDualPovVerifyExport: stage5.passed,
          stage6StabilityArchive: stage6.passed,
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
      'Usage: node tools/run-world-model-acceptance.js [--mode=mock|live] [--chapters=20] [--turns=10] [--out-dir=<dir>] [--skip-stability]'
    );
    process.exit(0);
  }
  const { report, reportFilePath } = await runWorldModelAcceptance(opts);
  console.log('# WorldNovel E2E World-Model Acceptance Report (Issue #62)');
  console.log(`- Mode: ${report.inputs.mode}`);
  console.log(`- Deterministic Checks: ${(report.provenance?.deterministicChecks || []).join(', ') || 'none'}`);
  console.log(`- Real-LLM Checks: ${report.provenance?.realLlmStatus || 'not_run'}`);
  console.log(`- Overall Verdict: ${report.verdicts.allPassed ? 'PASS' : 'FAIL'}`);
  for (const [stage, ok] of Object.entries(report.verdicts.stageResults)) {
    console.log(`  - ${stage}: ${ok ? 'PASS' : 'FAIL'}`);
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
  console.log(`- LLM Calls: ${report.costTelemetry.callCount}, Prompt Tokens: ${report.costTelemetry.promptTokens}, Completion Tokens: ${report.costTelemetry.completionTokens}, Cost: $${report.costTelemetry.totalCostUsd}`);
  if (reportFilePath) {
    console.log(`- Archived Report: ${reportFilePath}`);
  }
  if (!report.verdicts.allPassed) {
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
  PRIVATE_TOKENS,
  collectWorldStateTrajectory,
  compareWorldStateTrajectories,
  runStage4WorldStateEquivalence,
};
