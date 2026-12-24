const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/app');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const sim = require('../server/simulation/orchestrator');
const storylinePlanner = require('../server/simulation/storylinePlanner');
const proseRenderer = require('../server/simulation/proseRenderer');
const bookBackup = require('../server/bookBackup');

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

function seedIssue75Scenario() {
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['青溪断桥记']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const chapterId = db.run(
    'INSERT INTO chapters (book_id, title, content, sort_order, revision) VALUES (?, ?, ?, 1, 1)',
    [bookId, '第一章 集市微澜', '青溪镇清晨起雾。']
  ).lastInsertRowid;

  const linRes = characters.createCharacter(bookId, {
    name: '林雾',
    role: '主角',
    intro: '青溪镇药铺掌柜',
    personality: '谨慎重诺',
  });
  const shenRes = characters.createCharacter(bookId, {
    name: '沈墨',
    role: '配角',
    intro: '渡口护卫队长',
    personality: '固执敏锐',
  });
  const lin = linRes.character || linRes;
  const shen = shenRes.character || shenRes;
  return { bookId, chapterId, lin, shen };
}

async function runIssue75Simulation(bookId, chapterId, lin, shen) {
  // Open-ended 6-turn simulation WITHOUT any preset ending:
  // Turn 1: pure daily trade (routine -> should compress)
  // Turn 2: daily trade where Lin notices loose bridge pilings & buys rope (routine + causal prerequisite -> MUST retain)
  // Turn 3: pure daily trade ledger tallying (routine -> should compress)
  // Turn 4: broken bridge collapses in rain (turning point, depends on Turn 2)
  // Turn 5: delayed rescue due to broken bridge (turning point)
  // Turn 6: misunderstanding & confrontation between Lin and Shen (turning point, unresolved conflict)
  const turnScript = {
    1: {
      obs: '清晨集市如常开张，摊贩照常买卖青菜与布匹。',
      linAction: '林雾在集市进行日常交易，照常清点干货并记账。',
      linMono: 'LIN_SECRET_T1：今天账目平稳，先收齐货款。',
      linBdi: { beliefs: ['集市平稳'], desires: ['完成日常采买'], intentions: ['清点货物'], emotional_state: '平静' },
      shenAction: '沈墨例行巡逻集市南街，与商户寒暄。',
      shenMono: 'SHEN_SECRET_T1：南街今日无异样。',
      shenBdi: { beliefs: ['秩序正常'], desires: ['维持集市秩序'], intentions: ['例行巡逻'], emotional_state: '从容' },
      resolution: '第一回合集市日常交易顺利结束，无异常发生。',
    },
    2: {
      obs: '午后阴云密布，青溪木桥桥桩在涨水中发出异响。',
      linAction: '林雾在日常采购药材途经木桥时发现桥桩松动裂痕，顺手买下一捆粗绳索备用。',
      linMono: 'LIN_SECRET_T2：这木桥桥桩松动得厉害，若下暴雨恐怕要塌，先备好绳索。',
      linBdi: { beliefs: ['木桥桥桩已松动存在坍塌隐患'], desires: ['防范木桥隐患'], intentions: ['备好绳索以防断桥'], emotional_state: '隐忧' },
      shenAction: '沈墨在渡口记账，听到路人议论木桥桥桩老旧。',
      shenMono: 'SHEN_SECRET_T2：等明天再派人修木桥吧。',
      shenBdi: { beliefs: ['木桥老旧'], desires: ['明日修缮木桥'], intentions: ['暂记在案'], emotional_state: '大意' },
      resolution: '林雾察觉木桥松动并备下绳索，为后续断桥事故埋下伏笔。',
    },
    3: {
      obs: '傍晚集市收摊，商户照常整理货架与账本。',
      linAction: '林雾回到药铺例行整理货架、记账清点。',
      linMono: 'LIN_SECRET_T3：把今天日常账本核完即可。',
      linBdi: { beliefs: ['药铺账目齐全'], desires: ['早些歇脚'], intentions: ['例行记账'], emotional_state: '平静' },
      shenAction: '沈墨照常在镇口例行巡逻并清点更夫名册。',
      shenMono: 'SHEN_SECRET_T3：再巡一圈便换班。',
      shenBdi: { beliefs: ['镇口平静'], desires: ['按时换班'], intentions: ['例行巡逻'], emotional_state: '平淡' },
      resolution: '第三回合众人照常完成例行事务。',
    },
    4: {
      obs: '入夜暴雨倾盆，山洪暴发冲向青溪木桥。',
      linAction: '林雾赶到河岸时目睹木桥轰然断裂坍塌，立刻掏出此前备好的绳索试图固定渡船。',
      linMono: 'LIN_SECRET_T4：果然断桥了！必须尽快通知对岸的沈墨！',
      linBdi: { beliefs: ['青溪木桥已被山洪冲毁断桥'], desires: ['尽快传递消息并组织救援'], intentions: ['用绳索渡河报信'], emotional_state: '焦急' },
      shenAction: '沈墨被困在对岸驿站，焦急等待林雾按约定送来急用药材。',
      shenMono: 'SHEN_SECRET_T4：林雾为何迟迟不来？',
      shenBdi: { beliefs: ['林雾爽约未至'], desires: ['尽快拿到药材救治伤员'], intentions: ['原地等待'], emotional_state: '焦虑' },
      resolution: '青溪木桥断裂坍塌，河道阻断，两岸交通彻底中断。',
    },
    5: {
      obs: '洪水湍急，林雾绕行十里山路导致救援严重延误。',
      linAction: '林雾背着药箱绕行泥泞山路，比原定时间晚了两个时辰才赶到救援点。',
      linMono: 'LIN_SECRET_T5：断桥耽误太久，希望伤员还能撑住。',
      linBdi: { beliefs: ['绕行导致救援延误'], desires: ['抢救伤员'], intentions: ['全力赶赴驿站'], emotional_state: '愧疚' },
      shenAction: '沈墨在雨中苦等无果，只能临时用劣质止血草应急，心中怨愤渐生。',
      shenMono: 'SHEN_SECRET_T5：林雾定是怕冒雨涉险，故意推诿延误救援！',
      shenBdi: { beliefs: ['林雾故意延误救援'], desires: ['保住手下性命'], intentions: ['事后质问林雾'], emotional_state: '愤怒' },
      resolution: '救援因断桥严重延误，伤员虽脱离生命危险却留下严重后患。',
    },
    6: {
      obs: '雨势渐歇，林雾浑身泥泞冲进驿站，却迎上沈墨冰冷的目光。',
      linAction: '林雾递上药箱试图解释木桥坍塌，却被沈墨当场打断。',
      linMono: 'LIN_SECRET_T6：他竟以为我是临阵退缩，根本不听我解释断桥之事。',
      linBdi: { beliefs: ['沈墨误会自己故意失约'], desires: ['消除误会说明断桥真相'], intentions: ['出示断桥绳索为证'], emotional_state: '委屈' },
      shenAction: '沈墨冷声质问林雾为何临阵退缩延误救援，拒绝听信解释，双方爆发激烈冲突并陷入深深误会。',
      shenMono: 'SHEN_SECRET_T6：区区借口，绝不可轻信，他早已背弃约定。',
      shenBdi: { beliefs: ['林雾背弃约定故意延误救援'], desires: ['追究失约责任'], intentions: ['与林雾划清界限'], emotional_state: '震怒' },
      resolution: '两人因断桥与救援延误产生严重误会并爆发质问冲突，矛盾尚未化解。',
    },
  };

  return sim.runSimulation({
    bookId,
    characterIds: [lin.id, shen.id],
    premise: '青溪镇一日风雨变局（开放推演，无预设结局）',
    turns: 6,
    chapterId,
    headlessRunner: async (_messages, opts) => {
      const s = turnScript[opts.turn] || turnScript[1];
      if (opts.role === 'game_master') {
        if (opts.targetCharacterId) {
          return { finalContent: s.obs, modelName: 'gm-mock' };
        }
        return {
          finalContent: `${JSON.stringify({ action_outcomes: [{ character_id: lin.id, status: 'succeeded' }, { character_id: shen.id, status: 'succeeded' }] })}\n${s.resolution}`,
          modelName: 'gm-mock',
        };
      }
      if (opts.role === 'character' && opts.viewerCharacterId === lin.id) {
        return {
          finalContent: JSON.stringify({
            inner_monologue: s.linMono,
            public_action: s.linAction,
            bdi_update: s.linBdi,
          }),
          modelName: 'actor-mock',
        };
      }
      if (opts.role === 'character' && opts.viewerCharacterId === shen.id) {
        return {
          finalContent: JSON.stringify({
            inner_monologue: s.shenMono,
            public_action: s.shenAction,
            bdi_update: s.shenBdi,
          }),
          modelName: 'actor-mock',
        };
      }
      return { finalContent: 'ok', modelName: 'mock' };
    },
  });
}

test('Issue #75: storyline planner generates >=2 candidates, compresses routine turns while retaining causal prerequisites, detects evidence gaps, and reorders narrativeOrder without mutating chronology or canon', async t => {
  const location = createTempLocation();
  t.after(() => {
    sim.clearSessions();
    cleanup(location);
  });

  await db.init({ filePath: location.filePath });
  const { bookId, chapterId, lin, shen } = seedIssue75Scenario();
  const simRes = await runIssue75Simulation(bookId, chapterId, lin, shen);
  assert.equal(simRes.status, 'finished');
  assert.equal(simRes.transcript.length, 6);

  const transcriptBefore = JSON.stringify(sim.getSimulation(simRes.id).transcript);
  const chaptersBefore = db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n;
  const scenesBefore = db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n;
  const eventsBefore = db.get('SELECT COUNT(*) AS n FROM story_events WHERE book_id = ?', [bookId]).n;
  const threadsBefore = db.get('SELECT COUNT(*) AS n FROM story_threads WHERE book_id = ?', [bookId]).n;

  // 1. Plan storyline via deterministic heuristic fallback (no preset ending, no live LLM)
  const storyline = await storylinePlanner.planSimulationStoryline(simRes.id, { bookId });
  assert.ok(storyline.id.startsWith('stl_'));
  assert.equal(storyline.turnStart, 1);
  assert.equal(storyline.turnEnd, 6);
  assert.ok(storyline.candidates.length >= 2, 'Must produce at least 2 distinct candidate storylines');
  assert.notEqual(storyline.candidates[0].candidateId, storyline.candidates[1].candidateId);

  // 2. Verify causal-closure routine compression:
  // Purely routine turns (1 and 3) should be compressed, while Turn 2 (bridge pilings prerequisite) MUST be retained!
  const compressedTurnIds = new Set(storyline.compressedTurns.flatMap(g => g.turnIds));
  assert.ok(compressedTurnIds.has(1), 'Turn 1 (pure daily trade) should be compressed');
  assert.ok(compressedTurnIds.has(3), 'Turn 3 (pure daily ledger) should be compressed');
  assert.ok(!compressedTurnIds.has(2), 'Turn 2 (loose bridge pilings causal prerequisite) MUST NOT be compressed');

  const retainedTurnIds = new Set(storyline.beats.flatMap(b => b.sourceTurnIds));
  assert.ok(retainedTurnIds.has(2), 'Turn 2 prerequisite must be retained in beats');
  assert.ok(retainedTurnIds.has(4), 'Turn 4 (broken bridge) must be retained');
  assert.ok(retainedTurnIds.has(5), 'Turn 5 (delayed rescue) must be retained');
  assert.ok(retainedTurnIds.has(6), 'Turn 6 (misunderstanding) must be retained');

  // Verify every beat has complete schema bindings
  for (const beat of storyline.beats) {
    assert.ok(beat.beatId);
    assert.ok(beat.title);
    assert.ok(beat.summary);
    assert.ok(Array.isArray(beat.sourceTurnIds) && beat.sourceTurnIds.length > 0);
    assert.ok(Array.isArray(beat.sourceEventRefs) && beat.sourceEventRefs.length > 0);
    assert.ok(Array.isArray(beat.characterIds) && beat.characterIds.length > 0);
    assert.ok(Array.isArray(beat.characterGoals));
    assert.ok(Array.isArray(beat.consequences));
    assert.ok(Array.isArray(beat.unresolvedConflicts));
    assert.ok(Array.isArray(beat.foreshadowing));
    assert.ok(Array.isArray(beat.prerequisiteTurnIds));
    assert.ok(Array.isArray(beat.evidenceGaps));
    assert.ok(Number.isInteger(beat.chronologicalOrder) && beat.chronologicalOrder >= 1);
    assert.ok(Number.isInteger(beat.narrativeOrder) && beat.narrativeOrder >= 1);
  }

  // Turn 4 (broken bridge) should record Turn 2 in prerequisiteTurnIds
  const bridgeBeat = storyline.beats.find(b => b.sourceTurnIds.includes(4));
  assert.ok(bridgeBeat, 'Must have beat for Turn 4 broken bridge');
  assert.ok(bridgeBeat.prerequisiteTurnIds.includes(2), 'Turn 4 broken bridge beat must link Turn 2 as prerequisite');

  // Turn 6 (misunderstanding) should capture unresolved conflicts
  const conflictBeat = storyline.beats.find(b => b.sourceTurnIds.includes(6));
  assert.ok(conflictBeat && conflictBeat.unresolvedConflicts.length > 0, 'Turn 6 beat must record unresolved conflicts');

  // 3. Evidence-gap detection with injectable plannerRunner containing unsupported motive & ungrounded consequence
  const gapStoryline = await storylinePlanner.planSimulationStoryline(simRes.id, {
    bookId,
    plannerRunner: async () => ({
      modelName: 'mock-planner-v1',
      candidates: [
        {
          candidateId: 'cand_with_gaps',
          title: '带缺口测试线',
          angle: 'mystery',
          summary: '测试证据缺口检测',
          beats: [
            {
              beatId: 'g_beat_1',
              title: '断桥阴谋',
              summary: '林雾怀疑有人蓄意破坏木桥',
              sourceTurnIds: [4],
              characterIds: [lin.id],
              characterGoals: [{ characterId: lin.id, characterName: '林雾', goal: '夺取青溪城主宝座并称霸江湖' }],
              consequences: ['城主府粮仓被神秘火焰烧毁殆尽'],
              unresolvedConflicts: ['断桥原因未明'],
              foreshadowing: ['绳索线索'],
              prerequisiteTurnIds: [2],
              narrativeOrder: 1,
            },
          ],
        },
      ],
    }),
  });
  assert.ok(gapStoryline.candidates.length >= 2, 'Planner must guarantee >=2 candidates even if runner returns 1');
  assert.ok(
    gapStoryline.evidenceGaps.some(g => g.type === 'unsupported_motive'),
    'Unsupported character motive must be flagged in evidenceGaps'
  );
  assert.ok(
    gapStoryline.evidenceGaps.some(g => g.type === 'missing_causal_link'),
    'Ungrounded consequence must be flagged as missing_causal_link in evidenceGaps'
  );

  // 4. Narrative reordering via HTTP PATCH: open with Turn 6 misunderstanding before Turn 4 broken bridge,
  // while attempting to mutate chronologicalOrder & sourceTurnIds (must be ignored/preserved!)
  const srv = await listen(createApp());
  t.after(() => srv.close());

  const listRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/storylines`);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.ok(listJson.storylines.length >= 2);

  const originalBeats = storyline.beats;
  const origChronoById = new Map(originalBeats.map(b => [b.beatId, b.chronologicalOrder]));
  const origSourceById = new Map(originalBeats.map(b => [b.beatId, b.sourceTurnIds]));

  // Put Turn 6 first (flashback opening), then Turn 2, Turn 4, Turn 5
  const reorderedPayload = originalBeats.map((b) => {
    let navOrder = b.narrativeOrder;
    if (b.sourceTurnIds.includes(6)) navOrder = 1;
    else if (b.sourceTurnIds.includes(2)) navOrder = 2;
    else if (b.sourceTurnIds.includes(4)) navOrder = 3;
    else if (b.sourceTurnIds.includes(5)) navOrder = 4;
    return {
      beatId: b.beatId,
      narrativeOrder: navOrder,
      // Attempted illegal mutations to immutable fields:
      chronologicalOrder: 999,
      sourceTurnIds: [999],
    };
  });

  const patchRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/storylines/${storyline.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ beats: reorderedPayload }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()).storyline;

  const patchedConflictBeat = patched.beats.find(b => b.sourceTurnIds.includes(6));
  const patchedBridgeBeat = patched.beats.find(b => b.sourceTurnIds.includes(4));
  assert.equal(patchedConflictBeat.narrativeOrder, 1, 'Misunderstanding beat should now have narrativeOrder=1');
  assert.ok(patchedBridgeBeat.narrativeOrder > patchedConflictBeat.narrativeOrder, 'Broken bridge beat should follow in narrativeOrder');

  // Verify chronologicalOrder & sourceTurnIds remained strictly immutable
  for (const b of patched.beats) {
    assert.equal(b.chronologicalOrder, origChronoById.get(b.beatId), 'chronologicalOrder must remain immutable');
    assert.deepEqual(b.sourceTurnIds, origSourceById.get(b.beatId), 'sourceTurnIds must remain immutable');
  }

  // 5. Render prose using the reordered storyline:
  // Verify prompt follows narrativeOrder (Turn 6 before Turn 4), includes chronologicalOrder tags,
  // compressed routine summaries, and enforces strict POV isolation (#63)!
  let capturedUserPrompt = '';
  const storylineRender = await proseRenderer.renderSimulationProse(simRes.id, {
    bookId,
    povCharacterId: lin.id,
    storylineId: storyline.id,
    styleEnabled: false,
    proseRunner: async ({ userPrompt }) => {
      capturedUserPrompt = userPrompt;
      return {
        modelName: 'prose-mock-storyline',
        text: JSON.stringify({
          prose: '雨势渐歇，驿站里沈墨冷声质问林雾。林雾回想起此前木桥坍塌与山路延误的经过。',
          sceneMetadata: { title: '倒叙·驿站质问', pov_character_id: lin.id },
        }),
      };
    },
  });

  assert.equal(storylineRender.storylineId, storyline.id);
  const idxTurn6 = capturedUserPrompt.indexOf('### 第 6 回合');
  const idxTurn4 = capturedUserPrompt.indexOf('### 第 4 回合');
  assert.ok(idxTurn6 > 0 && idxTurn4 > 0 && idxTurn6 < idxTurn4, 'Storyline render prompt must order Turn 6 before Turn 4 per narrativeOrder');
  assert.ok(capturedUserPrompt.includes('客观时间序 #'), 'Prompt must preserve immutable chronologicalOrder tags');
  assert.ok(capturedUserPrompt.includes('压缩日常过渡摘要'), 'Prompt must include compressed routine turn summaries');
  assert.ok(capturedUserPrompt.includes('LIN_SECRET_T6'), 'POV character inner monologue must be included');
  assert.ok(!capturedUserPrompt.includes('SHEN_SECRET_T6'), 'Non-POV character inner monologue must NEVER leak (#63)');

  // 6. Backward compatibility: render without storylineId
  const rawRender = await proseRenderer.renderSimulationProse(simRes.id, {
    bookId,
    povCharacterId: lin.id,
    turnStart: 4,
    turnEnd: 6,
    styleEnabled: false,
    proseRunner: async () => ({
      modelName: 'prose-mock-raw',
      text: JSON.stringify({ prose: '暴雨冲毁了青溪木桥，救援延误。', sceneMetadata: { title: '顺叙草稿' } }),
    }),
  });
  assert.equal(rawRender.storylineId, null);

  // 7. Zero-Auto-Canon & transcript immutability check
  assert.equal(JSON.stringify(sim.getSimulation(simRes.id).transcript), transcriptBefore, 'simulation_sessions transcript must never be mutated');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n, chaptersBefore);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n, scenesBefore);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM story_events WHERE book_id = ?', [bookId]).n, eventsBefore);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM story_threads WHERE book_id = ?', [bookId]).n, threadsBefore);

  // 8. Backup round-trip includes simulation_storylines with zero FK errors
  const exported = bookBackup.exportBookBackup(bookId);
  assert.ok(exported?.file);
  db.run('DELETE FROM books WHERE id = ?', [bookId]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_storylines WHERE book_id = ?', [bookId]).n, 0);
  const restored = bookBackup.restoreBookBackup(exported.file);
  assert.equal(Number(restored.book.id), bookId);
  assert.ok(db.get('SELECT COUNT(*) AS n FROM simulation_storylines WHERE book_id = ?', [bookId]).n >= 2);
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
});
