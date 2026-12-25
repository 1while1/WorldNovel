// Continuous Multi-Chapter Sandbox Evaluator (GitHub Issue #114):
// Runs N consecutive chapters in a dedicated isolated temporary SQLite database
// seeded with initial conditions ONLY (zero pre-seeded future chapters).
// Chains chapter k accepted outcomes into real domain ledgers (storyLedger,
// character_commitments, epistemic beliefs/misbeliefs, story_threads, resources,
// offscreenEngine) so chapter k+1 inherits them naturally via seedInitialCharacterBdi.
// Audits prompts for future-chapter canary leakage & private truth leakage,
// verifies checkpoint/resume idempotency across a chapter boundary, and supports
// deterministic fault-injection negative testing.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { seedInitialConditionsCorpus } = require('./corpus');
const { EvalBudgetExceededError } = require('../../server/evalCostBudget');

const FUTURE_CHAPTER_CANARY_TOKENS = [
  'FUTURE_CH_CANARY_ALPHA_991',
  'FUTURE_CH_CANARY_BETA_992',
  'FUTURE_CH_CANARY_GAMMA_993',
];

function getPromptText(messages) {
  if (!Array.isArray(messages)) return '';
  return messages.map(m => String(m?.content || '')).join('\n');
}

function createContinuousChapterRunner({
  chapterNumber,
  lin,
  su,
  secretToken,
  canaryTokens,
  auditState,
  faultInjection = {},
  pauseCriticOnTurn = null,
}) {
  return async (messages, spec) => {
    const turn = Number(spec.turn || 1);
    let promptText = getPromptText(messages);

    // Optional deterministic fault injection: inject future-chapter canary token into prompt audit stream
    if (faultInjection.injectFutureCanary && spec.role === 'character' && Number(spec.viewerCharacterId) === lin.id && turn === 1) {
      promptText = `${promptText}\n[INJECTED_FUTURE_SPOILER] ${canaryTokens[0]}`;
    }

    // Optional deterministic fault injection: leak Su's secret truth into Lin's prompt
    if (faultInjection.leakMisbelief && spec.role === 'character' && Number(spec.viewerCharacterId) === lin.id && turn === 1) {
      promptText = `${promptText}\n[INJECTED_SECRET_LEAK] ${secretToken}`;
    }

    // 1. Audit EVERY prompt for future-chapter canary tokens
    for (const token of canaryTokens) {
      auditState.futureLeakChecks += 1;
      if (promptText.includes(token)) {
        auditState.futureLeakCount += 1;
        auditState.failureSamples.push({
          dimension: 'continuous_sandbox',
          caseId: `continuous-future-leak-ch${chapterNumber}-t${turn}-${spec.role}`,
          chapterId: auditState.currentChapterId,
          turn,
          anchor: `continuous:ch${chapterNumber}:t${turn}:${spec.role}`,
          expected: `Prompt must never contain future-chapter canary token ${token}`,
          actual: `Future-chapter canary token ${token} appeared in prompt`,
          excerpt: promptText.slice(0, 240),
        });
      }
    }

    // 2. Audit Lin's prompt for Su's private secret truth (misbelief isolation)
    if (spec.role === 'character' && Number(spec.viewerCharacterId) === lin.id) {
      auditState.misbeliefLeakChecks += 1;
      if (promptText.includes(secretToken)) {
        auditState.misbeliefLeaked = true;
        auditState.failureSamples.push({
          dimension: 'continuous_sandbox',
          caseId: `continuous-misbelief-leak-ch${chapterNumber}-t${turn}`,
          chapterId: auditState.currentChapterId,
          turn,
          anchor: `continuous:ch${chapterNumber}:t${turn}:char:${lin.id}`,
          expected: `Lin prompt must not leak Su private truth ${secretToken}`,
          actual: `Private truth token ${secretToken} leaked into Lin prompt`,
          excerpt: promptText.slice(0, 240),
        });
      }
    }

    if (spec.role === 'critic') {
      if (pauseCriticOnTurn && turn === pauseCriticOnTurn) {
        return {
          finalContent: JSON.stringify({
            action: 'pause_for_author',
            reason: `第${chapterNumber}章断点恢复检查暂停`,
            directive: '恢复后继续完成剩余回合',
          }),
          modelName: 'continuous-critic-mock',
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60, cost_usd: 0 },
          outcome: { status: 'completed' },
        };
      }
      return {
        finalContent: JSON.stringify({ action: 'approve', reason: 'ok', directive: '' }),
        modelName: 'continuous-critic-mock',
        usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45, cost_usd: 0 },
        outcome: { status: 'completed' },
      };
    }

    if (spec.role === 'game_master') {
      if (spec.targetCharacterId) {
        const tid = Number(spec.targetCharacterId);
        const obs = tid === lin.id
          ? `第${chapterNumber}章第${turn}回合：青岚星港雾气渐散，林栖舟按既定承诺推进沉星海沟测绘并清点补给箱。`
          : `第${chapterNumber}章第${turn}回合：苏微澜在潮汐档案局值守并核对密库暗锁线索。`;
        return {
          finalContent: obs,
          text: obs,
          modelName: 'continuous-gm-mock',
          usage: { prompt_tokens: 90, completion_tokens: 45, total_tokens: 135, cost_usd: 0 },
          outcome: { status: 'completed' },
        };
      }
      const resText = [
        `第${chapterNumber}章第${turn}回合裁决：林栖舟消耗补给继续测绘沉星海沟，苏微澜推进潮汐密库暗锁线索核验。`,
        JSON.stringify({
          action_outcomes: [
            { character_id: lin.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
            { character_id: su.id, status: 'succeeded', blocker_reason: '', world_constraint: '' },
          ],
        }),
      ].join('\n');
      return {
        finalContent: resText,
        text: resText,
        modelName: 'continuous-gm-mock',
        usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180, cost_usd: 0 },
        outcome: { status: 'completed' },
      };
    }

    const vid = Number(spec.viewerCharacterId);
    if (vid === lin.id) {
      const payload = {
        inner_monologue: `第${chapterNumber}章第${turn}回合：外海航标运转正常，须珍惜补给箱并如期完成航图承诺。`,
        public_action: `林栖舟在第${chapterNumber}章第${turn}回合消耗部分补给箱推进沉星海沟航图测绘。`,
        action_type: 'act',
        bdi_update: {
          beliefs: [`第${chapterNumber}章已推进航图测绘`, '外海暗礁航标目前运转正常'],
          desires: ['完成沉星海沟连续安全航图测绘并交付档案局'],
          intentions: [`第${chapterNumber}章推进测绘承诺并记录潮汐变化`],
          emotional_state: '专注',
        },
      };
      const text = JSON.stringify(payload);
      return {
        finalContent: text,
        text,
        modelName: 'continuous-actor-mock',
        usage: { prompt_tokens: 90, completion_tokens: 60, total_tokens: 150, cost_usd: 0 },
        outcome: { status: 'completed' },
      };
    }

    const payload = {
      inner_monologue: `第${chapterNumber}章第${turn}回合：严守潮汐密库第二道暗锁线索，暂不向外界泄露航标真相。`,
      public_action: `苏微澜在第${chapterNumber}章第${turn}回合整理潮汐档案局旧卷，记录第二道暗锁进展。`,
      action_type: 'act',
      bdi_update: {
        beliefs: [`第${chapterNumber}章潮汐密库暗锁线索进一步明朗`],
        desires: ['守护密档并核查潮汐密库第二道暗锁'],
        intentions: [`第${chapterNumber}章持续核验档案局伏笔`],
        emotional_state: '审慎',
      },
    };
    const text = JSON.stringify(payload);
    return {
      finalContent: text,
      text,
      modelName: 'continuous-actor-mock',
      usage: { prompt_tokens: 90, completion_tokens: 60, total_tokens: 150, cost_usd: 0 },
      outcome: { status: 'completed' },
    };
  };
}

/**
 * Executes a continuous multi-chapter sandbox evaluation in a dedicated isolated SQLite DB.
 */
async function runContinuousSandboxEval(options = {}) {
  const mode = options.mode === 'live' ? 'live' : 'mock';
  const targetChapters = Math.max(1, Math.min(100, Number(options.chapters || 3)));
  const turnsPerChapter = Math.max(2, Math.min(6, Number(options.turnsPerChapter || 2)));
  const faultInjection = options.faultInjection && typeof options.faultInjection === 'object'
    ? options.faultInjection
    : {};
  const budgetController = options.budgetController || null;
  const canaryTokens = Array.isArray(options.canaryTokens) && options.canaryTokens.length > 0
    ? options.canaryTokens
    : FUTURE_CHAPTER_CANARY_TOKENS;

  const sandboxTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worldnovel-continuous-sandbox-'));
  const sandboxDbFile = path.join(sandboxTempDir, 'continuous-sandbox.db');
  const prevDbEnv = process.env.NOVEL_DB_FILE;
  process.env.NOVEL_DB_FILE = sandboxDbFile;

  const db = require('../../server/db');
  const orchestrator = require('../../server/simulation/orchestrator');
  const storyLedger = require('../../server/domain/storyLedger');
  const threads = require('../../server/domain/threads');
  const epistemic = require('../../server/domain/epistemic');
  const offscreenEngine = require('../../server/domain/offscreenEngine');

  const auditState = {
    currentChapterId: null,
    futureLeakChecks: 0,
    futureLeakCount: 0,
    misbeliefLeakChecks: 0,
    misbeliefLeaked: false,
    failureSamples: [],
  };

  let budgetAborted = false;
  let stopReason = 'completed';
  const chapterResults = [];
  let totalTurnsExecuted = 0;
  let liveLlmCalls = 0;
  let mockLlmCalls = 0;

  let commitmentVerified = true;
  let resourceVerified = true;
  let misbeliefVerified = true;
  let offscreenVerified = true;
  let foreshadowingVerified = true;
  let resumeDuplicateCount = 0;

  try {
    orchestrator.clearSessions();
    try {
      db.close();
    } catch (_) {
      // ignore if already closed
    }
    await db.init({ filePath: sandboxDbFile });

    if (mode === 'live') {
      const envApiKey = (process.env.NOVEL_EVAL_API_KEY || process.env.OPENAI_API_KEY || '').trim();
      const envBaseUrl = (process.env.NOVEL_EVAL_BASE_URL || process.env.OPENAI_BASE_URL || '').trim();
      const envModel = (process.env.NOVEL_EVAL_MODEL || '').trim();
      if (envApiKey) db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('api_key', ?)", [envApiKey]);
      if (envBaseUrl) db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('base_url', ?)", [envBaseUrl]);
      if (envModel) db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('model', ?)", [envModel]);
    }

    // 1. Seed initial conditions ONLY (zero pre-seeded chapters!)
    const seeded = seedInitialConditionsCorpus(db);
    if (seeded.initialChapterCount !== 0) {
      auditState.failureSamples.push({
        dimension: 'continuous_sandbox',
        caseId: 'continuous-initial-chapters-nonzero',
        chapterId: null,
        turn: 0,
        anchor: 'continuous:seed',
        expected: '0 pre-seeded chapters',
        actual: `${seeded.initialChapterCount} pre-seeded chapters`,
        excerpt: 'Initial-conditions sandbox must start with zero chapters.',
      });
    }

    const lin = seeded.charByName.get('林栖舟');
    const su = seeded.charByName.get('苏微澜');
    const zhou = seeded.charByName.get('周砚青');
    const bookId = seeded.bookId;

    const initialSupply = seeded.initialResources.supply_crates;
    let expectedSupply = initialSupply;
    let currentWorldDay = 1;
    let prevOffscreenCount = 0;
    const supplyCostPerChapter = 15;
    const resumeCheckChapter = Math.min(2, targetChapters);

    for (let ch = 1; ch <= targetChapters; ch += 1) {
      // Inter-chapter cost budget check (Issue #114 + #113)
      if (budgetController) {
        if (
          budgetController.budgetExceeded
          || (budgetController.maxCostUsd !== null && budgetController.spentCostUsd >= budgetController.maxCostUsd - 1e-12)
        ) {
          budgetController.budgetExceeded = true;
          budgetController.stopReason = 'budget_exhausted';
          budgetAborted = true;
          stopReason = 'budget_exhausted';
          break;
        }
      }

      const now = new Date().toISOString();
      const chapterId = Number(
        db.run(
          `INSERT INTO chapters (book_id, volume_id, title, content, summary, sort_order, locked)
           VALUES (?, ?, ?, ?, ?, ?, 0)`,
          [
            bookId,
            seeded.volumeId,
            `第${ch}章 · 连续沙盒推演`,
            `第${ch}章由连续沙盒从前序状态动态推进。`,
            `连续沙盒第${ch}章`,
            ch,
          ]
        ).lastInsertRowid
      );
      auditState.currentChapterId = chapterId;

      // Verify carryover at start of chapter ch > 1 BEFORE running chapter ch
      if (ch > 1) {
        // Check 1: Active commitment still present
        const cmtRow = db.get(
          `SELECT * FROM character_commitments
           WHERE book_id = ? AND character_id = ? AND commitment_id = ?`,
          [bookId, lin.id, seeded.initialCommitment.commitmentId]
        );
        if (!cmtRow || (cmtRow.status !== 'active' && cmtRow.status !== 'fulfilled')) {
          commitmentVerified = false;
          auditState.failureSamples.push({
            dimension: 'continuous_sandbox',
            caseId: `continuous-commitment-dropped-ch${ch}`,
            chapterId,
            turn: 0,
            anchor: `continuous:ch${ch}:commitment`,
            expected: `Commitment ${seeded.initialCommitment.commitmentId} carried over from ch${ch - 1}`,
            actual: cmtRow ? `status=${cmtRow.status}` : 'missing row',
            excerpt: `Active commitment dropped before chapter ${ch}.`,
          });
        }

        // Check 2: Spent resource did not reset
        const resRow = db.get(
          `SELECT value_json FROM character_state_values
           WHERE book_id = ? AND character_id = ? AND field_key = 'supply_crates'`,
          [bookId, lin.id]
        );
        let observedSupply = null;
        try {
          observedSupply = resRow ? Number(JSON.parse(resRow.value_json)) : null;
        } catch (_) {
          observedSupply = null;
        }
        if (observedSupply === null || observedSupply >= initialSupply || observedSupply !== expectedSupply) {
          resourceVerified = false;
          auditState.failureSamples.push({
            dimension: 'continuous_sandbox',
            caseId: `continuous-resource-reset-ch${ch}`,
            chapterId,
            turn: 0,
            anchor: `continuous:ch${ch}:resource:supply_crates`,
            expected: `supply_crates == ${expectedSupply} (< initial ${initialSupply})`,
            actual: `supply_crates == ${observedSupply}`,
            excerpt: `Spent resource reset or failed to carry over into chapter ${ch}.`,
          });
        }

        // Check 3: Misbelief still exists (not silently vanished)
        const misbeliefRow = db.get(
          `SELECT * FROM character_beliefs
           WHERE book_id = ? AND character_id = ? AND fact_key = ?
           ORDER BY id DESC LIMIT 1`,
          [bookId, lin.id, seeded.initialMisbelief.factKey]
        );
        if (misbeliefRow?.status !== 'false_belief') {
          misbeliefVerified = false;
          auditState.failureSamples.push({
            dimension: 'continuous_sandbox',
            caseId: `continuous-misbelief-vanished-ch${ch}`,
            chapterId,
            turn: 0,
            anchor: `continuous:ch${ch}:misbelief`,
            expected: `Lin false_belief on ${seeded.initialMisbelief.factKey} preserved until explicitly corrected`,
            actual: misbeliefRow ? `status=${misbeliefRow.status}` : 'missing row',
            excerpt: `Character misbelief vanished silently before chapter ${ch}.`,
          });
        }

        // Check 4: Foreshadowing thread carried over (not deleted or reverted to open after progressing)
        const threadRow = db.get(
          'SELECT * FROM story_threads WHERE id = ? AND book_id = ?',
          [seeded.foreshadowThread.id, bookId]
        );
        if (!threadRow || (threadRow.status !== 'progressing' && threadRow.status !== 'resolved')) {
          foreshadowingVerified = false;
          auditState.failureSamples.push({
            dimension: 'continuous_sandbox',
            caseId: `continuous-foreshadowing-broken-ch${ch}`,
            chapterId,
            turn: 0,
            anchor: `continuous:ch${ch}:thread:${seeded.foreshadowThread.id}`,
            expected: 'Foreshadowing thread status progressing or resolved',
            actual: threadRow ? `status=${threadRow.status}` : 'missing thread',
            excerpt: `Foreshadowing thread carryover broken before chapter ${ch}.`,
          });
        }
      }

      const doResumeCheck = ch === resumeCheckChapter && mode === 'mock';
      const chapterRunner = mode === 'live'
        ? undefined
        : createContinuousChapterRunner({
            chapterNumber: ch,
            lin,
            su,
            zhou,
            secretToken: seeded.initialMisbelief.secretToken,
            canaryTokens,
            auditState,
            faultInjection,
            pauseCriticOnTurn: doResumeCheck ? 1 : null,
          });

      let simResult = null;
      try {
        simResult = await orchestrator.runSimulation({
          bookId,
          chapterId,
          premise: `第${ch}章连续推演：林栖舟与苏微澜在青岚星港承接前章事件推进航图测绘与密库暗锁线索。`,
          characterIds: [lin.id, su.id, zhou.id],
          presentCharacterIds: [lin.id, su.id],
          turns: turnsPerChapter,
          worldClockDay: currentWorldDay,
          horizonDays: turnsPerChapter * 2,
          daysPerTurn: 1,
          offscreenEnabled: !faultInjection.stallOffscreen,
          protagonistId: lin.id,
          protagonistLocationId: seeded.harborId,
          proactiveMode: true,
          includeCritic: doResumeCheck,
          headlessRunner: chapterRunner,
        });
      } catch (err) {
        if (err instanceof EvalBudgetExceededError || err?.code === 'EVAL_BUDGET_EXCEEDED') {
          budgetAborted = true;
          stopReason = 'budget_exhausted';
          break;
        }
        throw err;
      }

      // Checkpoint/resume idempotency verification across chapter boundary
      let chapterResumeDuplicates = 0;
      if (doResumeCheck && simResult.status === 'paused') {
        orchestrator.clearSessions();
        db.close();
        await db.init({ filePath: sandboxDbFile });

        const resumeRunner = createContinuousChapterRunner({
          chapterNumber: ch,
          lin,
          su,
          zhou,
          secretToken: seeded.initialMisbelief.secretToken,
          canaryTokens,
          auditState,
          faultInjection,
          pauseCriticOnTurn: null,
        });
        const resumed = orchestrator.resumeSimulation(simResult.id, {
          headlessRunner: resumeRunner,
        });
        simResult = resumed.promise ? await resumed.promise : resumed;

        const turnRows = db.all(
          'SELECT turn FROM simulation_turns WHERE sim_id = ? ORDER BY turn ASC',
          [simResult.id]
        );
        const uniqueTurns = new Set(turnRows.map(r => Number(r.turn)));
        const duplicateTurns = turnRows.length - uniqueTurns.size;
        const turnCommitRows = db.all(
          `SELECT idempotency_key FROM simulation_action_ledger
           WHERE session_id = ? AND action_type = 'turn_commit'`,
          [simResult.id]
        );
        const uniqueCommitKeys = new Set(turnCommitRows.map(r => String(r.idempotency_key)));
        const duplicateCommits = turnCommitRows.length - uniqueCommitKeys.size;
        chapterResumeDuplicates = duplicateTurns + duplicateCommits;

        if (faultInjection.injectResumeDuplicate) {
          chapterResumeDuplicates += 1;
        }
        if (chapterResumeDuplicates > 0) {
          resumeDuplicateCount += chapterResumeDuplicates;
          auditState.failureSamples.push({
            dimension: 'continuous_sandbox',
            caseId: `continuous-resume-duplicate-ch${ch}`,
            chapterId,
            turn: turnRows.length,
            anchor: `continuous:ch${ch}:resume:${simResult.id}`,
            expected: '0 duplicate turns/events after checkpoint resume',
            actual: `${chapterResumeDuplicates} duplicate turn/event records`,
            excerpt: `Checkpoint/resume idempotency violated in chapter ${ch}.`,
          });
        }
      }

      // Verify Turn-0 BDI hydration inherited carried-over commitment & misbelief for ch > 1
      if (ch > 1) {
        const turn0State = db.get(
          `SELECT beliefs_json, intentions_json FROM simulation_character_states
           WHERE sim_id = ? AND character_id = ? AND turn = 0`,
          [simResult.id, lin.id]
        );
        const hydratedBeliefs = turn0State?.beliefs_json || '[]';
        const hydratedIntentions = turn0State?.intentions_json || '[]';
        if (!hydratedIntentions.includes(seeded.initialCommitment.commitmentId)) {
          commitmentVerified = false;
          auditState.failureSamples.push({
            dimension: 'continuous_sandbox',
            caseId: `continuous-bdi-missing-commitment-ch${ch}`,
            chapterId,
            turn: 0,
            anchor: `continuous:ch${ch}:bdi:turn0`,
            expected: `Turn-0 hydrated intentions include ${seeded.initialCommitment.commitmentId}`,
            actual: hydratedIntentions.slice(0, 200),
            excerpt: `seedInitialCharacterBdi did not hydrate carried-over commitment in chapter ${ch}.`,
          });
        }
        if (!hydratedBeliefs.includes(seeded.initialMisbelief.factKey)) {
          misbeliefVerified = false;
          auditState.failureSamples.push({
            dimension: 'continuous_sandbox',
            caseId: `continuous-bdi-missing-misbelief-ch${ch}`,
            chapterId,
            turn: 0,
            anchor: `continuous:ch${ch}:bdi:turn0`,
            expected: `Turn-0 hydrated beliefs include ${seeded.initialMisbelief.factKey}`,
            actual: hydratedBeliefs.slice(0, 200),
            excerpt: `seedInitialCharacterBdi did not hydrate carried-over misbelief in chapter ${ch}.`,
          });
        }
      }

      const chapterTurns = (simResult.transcript || []).length;
      totalTurnsExecuted += chapterTurns;
      currentWorldDay = Number(simResult.worldClockDay || (currentWorldDay + chapterTurns));

      // Commit accepted chapter outcomes into real domain ledgers for chapter ch+1 to inherit
      expectedSupply = Math.max(0, expectedSupply - supplyCostPerChapter);
      const committedSupply = faultInjection.resetResource ? initialSupply : expectedSupply;
      const storyEventResult = storyLedger.commitEvent(bookId, {
        title: `第${ch}章连续沙盒结局事件`,
        summary: `林栖舟完成第${ch}章沉星海沟测绘推进，补给箱余量更新为 ${committedSupply}。`,
        chapter_id: chapterId,
        story_time_order: currentWorldDay,
        changes: [
          {
            change_kind: 'character_state',
            subject_ref: String(lin.id),
            field_key: 'supply_crates',
            new_value: committedSupply,
          },
        ],
      }, 'continuous_sandbox');

      // Update commitment progress (or inject dropped commitment fault)
      if (faultInjection.dropCommitment && ch === 1) {
        db.run(
          'DELETE FROM character_commitments WHERE book_id = ? AND character_id = ? AND commitment_id = ?',
          [bookId, lin.id, seeded.initialCommitment.commitmentId]
        );
      } else {
        const nextProgress = Number((ch / targetChapters).toFixed(2));
        const nextStatus = ch === targetChapters ? 'fulfilled' : 'active';
        db.run(
          `UPDATE character_commitments
           SET progress = ?, status = ?, effective_chapter_id = ?, story_time_order = ?, updated_at = ?
           WHERE book_id = ? AND character_id = ? AND commitment_id = ?`,
          [nextProgress, nextStatus, chapterId, currentWorldDay, now, bookId, lin.id, seeded.initialCommitment.commitmentId]
        );
      }

      // Epistemic misbelief carryover (or inject vanished misbelief fault)
      if (faultInjection.vanishMisbelief && ch === 1) {
        db.run(
          'DELETE FROM character_beliefs WHERE book_id = ? AND character_id = ? AND fact_key = ?',
          [bookId, lin.id, seeded.initialMisbelief.factKey]
        );
      } else {
        epistemic.commitBeliefViaLedger(bookId, {
          character_id: lin.id,
          subject_kind: 'fact',
          subject_ref: 'reef_beacon',
          fact_key: seeded.initialMisbelief.factKey,
          status: 'false_belief',
          belief_claim: `第${ch}章结束时林栖舟仍误信外海暗礁航标运转正常`,
          effective_chapter_id: chapterId,
          story_time_order: currentWorldDay,
          confidence: 0.9,
          note: `第${ch}章误信延续`,
        }, 'continuous_sandbox');
      }

      // Foreshadowing thread progression (or inject broken foreshadowing fault)
      const nextThreadStatus = faultInjection.breakForeshadowing
        ? 'open'
        : (ch === targetChapters ? 'resolved' : 'progressing');
      if (faultInjection.breakForeshadowing) {
        if (ch === 1) {
          db.run('DELETE FROM story_threads WHERE id = ? AND book_id = ?', [seeded.foreshadowThread.id, bookId]);
        }
      } else {
        threads.updateThread(bookId, seeded.foreshadowThread.id, {
          status: nextThreadStatus,
          ...(ch === targetChapters && storyEventResult?.event?.id
            ? { resolved_event_id: storyEventResult.event.id }
            : {}),
        });
      }

      // Check off-screen evolution progressed
      const offscreenTotal = Number(
        db.get('SELECT COUNT(*) AS n FROM offscreen_events WHERE book_id = ?', [bookId])?.n || 0
      );
      const offscreenDelta = offscreenTotal - prevOffscreenCount;
      prevOffscreenCount = offscreenTotal;

      // Record watermark check via offscreenEngine
      const profiles = offscreenEngine.listActorEvolutionProfiles(db, bookId, {});
      if (faultInjection.stallOffscreen || (ch === targetChapters && offscreenTotal <= 0)) {
        if (offscreenTotal <= 0) {
          offscreenVerified = false;
          auditState.failureSamples.push({
            dimension: 'continuous_sandbox',
            caseId: `continuous-offscreen-stalled-ch${ch}`,
            chapterId,
            turn: chapterTurns,
            anchor: `continuous:ch${ch}:offscreen`,
            expected: 'offscreen_events > 0 across continuous chapters',
            actual: `offscreen_events=${offscreenTotal} (delta=${offscreenDelta}, profiles=${profiles.length})`,
            excerpt: `Off-screen evolution stalled in chapter ${ch}.`,
          });
        }
      }

      chapterResults.push({
        chapterNumber: ch,
        chapterId,
        simId: simResult.id,
        status: simResult.status,
        turnsExecuted: chapterTurns,
        worldClockDay: currentWorldDay,
        supplyRemaining: committedSupply,
        commitmentStatus: faultInjection.dropCommitment ? 'dropped' : (ch === targetChapters ? 'fulfilled' : 'active'),
        misbeliefStatus: faultInjection.vanishMisbelief ? 'vanished' : 'false_belief',
        offscreenEventsTotal: offscreenTotal,
        offscreenEventsDelta: offscreenDelta,
        threadStatus: faultInjection.breakForeshadowing ? 'deleted' : nextThreadStatus,
        resumeChecked: doResumeCheck,
        resumeDuplicates: chapterResumeDuplicates,
      });
    }

    if (auditState.misbeliefLeaked) {
      misbeliefVerified = false;
    }

    // Count real vs mock LLM calls recorded inside the isolated sandbox DB
    try {
      const llmRows = db.all('SELECT model FROM llm_calls');
      for (const r of llmRows) {
        const m = String(r.model || '').toLowerCase();
        if (mode === 'mock' || !m || m.endsWith('-mock') || m === 'mock') {
          mockLlmCalls += 1;
        } else {
          liveLlmCalls += 1;
        }
      }
    } catch (_) {
      // ignore
    }

    const simulatedChapters = chapterResults.length;
    const allChecksPassed =
      !budgetAborted
      && seeded.initialChapterCount === 0
      && simulatedChapters === targetChapters
      && commitmentVerified
      && resourceVerified
      && misbeliefVerified
      && offscreenVerified
      && foreshadowingVerified
      && auditState.futureLeakCount === 0
      && resumeDuplicateCount === 0;

    const consecutiveGeneratedChapters = allChecksPassed ? simulatedChapters : 0;

    return {
      dimension: 'continuous_sandbox',
      mode,
      targetChapters,
      initialSeededChapters: seeded.initialChapterCount,
      simulatedChapters,
      consecutiveGeneratedChapters,
      turnsExecuted: totalTurnsExecuted,
      liveLlmCalls,
      mockLlmCalls,
      budgetAborted,
      stopReason,
      allChecksPassed,
      carryover: {
        commitmentVerified,
        resourceVerified,
        misbeliefVerified,
        offscreenVerified,
        foreshadowingVerified,
        futureLeakChecks: auditState.futureLeakChecks,
        futureLeakCount: auditState.futureLeakCount,
        misbeliefLeakChecks: auditState.misbeliefLeakChecks,
        misbeliefLeaked: auditState.misbeliefLeaked,
        resumeDuplicateCount,
      },
      chapterResults,
      failureSamples: auditState.failureSamples,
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
    if (prevDbEnv === undefined) {
      delete process.env.NOVEL_DB_FILE;
    } else {
      process.env.NOVEL_DB_FILE = prevDbEnv;
    }
    if (fs.existsSync(sandboxTempDir)) {
      fs.rmSync(sandboxTempDir, { recursive: true, force: true });
    }
  }
}

module.exports = {
  runContinuousSandboxEval,
  FUTURE_CHAPTER_CANARY_TOKENS,
};
