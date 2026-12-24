const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const bookBackup = require('../server/bookBackup');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const sim = require('../server/simulation/orchestrator');
const proseRenderer = require('../server/simulation/proseRenderer');
const proseFactVerifier = require('../server/simulation/proseFactVerifier');

function seedBookWithCharacters(title, chapterTitle, charAName, charBName) {
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const chapterId = db.run(
    'INSERT INTO chapters (book_id, title, content, sort_order, revision) VALUES (?, ?, ?, 1, 1)',
    [bookId, chapterTitle, `${chapterTitle}初始正文。`]
  ).lastInsertRowid;
  const charARes = characters.createCharacter(bookId, {
    name: charAName,
    role: '主角',
    intro: `${charAName}简介`,
    personality: '冷静、敏锐',
  });
  const charBRes = characters.createCharacter(bookId, {
    name: charBName,
    role: '配角',
    intro: `${charBName}简介`,
    personality: '克制、多疑',
  });
  return {
    bookId,
    chapterId,
    charA: charARes.character || charARes,
    charB: charBRes.character || charBRes,
  };
}

function makeHeadlessRunner(charA, charB, tag, { pauseOnTurn = null } = {}) {
  return async (_messages, opts) => {
    if (opts.role === 'critic') {
      if (pauseOnTurn && opts.turn === pauseOnTurn) {
        return {
          finalContent: JSON.stringify({
            action: 'pause_for_author',
            reason: '等待作者确认后续走向',
            directive: '暂停等待作者介入',
          }),
          modelName: 'critic-mock',
        };
      }
      return {
        finalContent: JSON.stringify({ action: 'approve', reason: '通过', directive: '' }),
        modelName: 'critic-mock',
      };
    }
    if (opts.role === 'game_master') {
      if (opts.targetCharacterId) {
        return { finalContent: `[${tag}] 第${opts.turn}回合观察：书房灯影摇曳。`, modelName: 'gm-mock' };
      }
      const gmHeader = JSON.stringify({
        action_outcomes: [
          { character_id: charA.id, status: 'succeeded' },
          { character_id: charB.id, status: 'succeeded' },
        ],
      });
      return { finalContent: `${gmHeader}\n[${tag}] 第${opts.turn}回合裁决：两人试探进一步升级。`, modelName: 'gm-mock' };
    }
    if (opts.role === 'character' && opts.viewerCharacterId === charA.id) {
      return {
        finalContent: JSON.stringify({
          inner_monologue: `[${tag}] ${charA.name}第${opts.turn}回合私密独白：暗格钥匙线索`,
          public_action: `[${tag}] ${charA.name}第${opts.turn}回合动作：轻叩桌面发问。`,
          bdi_update: {
            beliefs: [`[${tag}] 线索-${opts.turn}`],
            desires: [`[${tag}] 查明真相`],
            intentions: [`[${tag}] 试探${charB.name}-T${opts.turn}`],
            emotional_state: opts.turn === 1 ? '警觉' : '笃定',
          },
        }),
        modelName: 'actor-mock',
      };
    }
    if (opts.role === 'character' && opts.viewerCharacterId === charB.id) {
      return {
        finalContent: JSON.stringify({
          inner_monologue: `[${tag}] ${charB.name}第${opts.turn}回合私密独白：绝不能暴露地下室`,
          public_action: `[${tag}] ${charB.name}第${opts.turn}回合动作：垂眸倒茶掩饰。`,
          bdi_update: {
            beliefs: [`[${tag}] ${charA.name}已生疑-${opts.turn}`],
            desires: [`[${tag}] 隐瞒秘密`],
            intentions: [`[${tag}] 转移话题-T${opts.turn}`],
            emotional_state: opts.turn === 1 ? '紧张' : '克制',
          },
        }),
        modelName: 'actor-mock',
      };
    }
    return { finalContent: 'ok', modelName: 'mock' };
  };
}

async function seedBookSimulationAndRenders(bookEnv, tag, { pauseAfterTurn2 = false } = {}) {
  const { bookId, chapterId, charA, charB } = bookEnv;
  const simRes = await sim.runSimulation({
    bookId,
    characterIds: [charA.id, charB.id],
    premise: `[${tag}] 雨夜书房对峙`,
    turns: pauseAfterTurn2 ? 3 : 2,
    chapterId,
    includeCritic: pauseAfterTurn2,
    headlessRunner: makeHeadlessRunner(charA, charB, tag, { pauseOnTurn: pauseAfterTurn2 ? 2 : null }),
  });
  assert.equal(simRes.status, pauseAfterTurn2 ? 'paused' : 'finished');

  // Unexported POV draft (export_target_json = NULL, pov_character_id = charA.id)
  const draftRender = await proseRenderer.renderSimulationProse(simRes.id, {
    bookId,
    povCharacterId: charA.id,
    turnStart: 1,
    turnEnd: 2,
    styleEnabled: false,
    proseRunner: async () => ({
      modelName: 'prose-mock',
      text: JSON.stringify({
        prose: `[${tag}] 未导出草稿正文：雨夜灯火下，${charA.name}目光沉静地盯着茶盏。`,
        sceneMetadata: {
          title: `[${tag}] 雨夜试探草稿`,
          abstract_act: `${charA.name}在书房试探${charB.name}`,
          pov_character_id: charA.id,
          location_label: '古宅书房',
          story_time_label: '子时初刻',
        },
      }),
    }),
  });
  assert.equal(draftRender.exportTarget, null);

  // Exported objective render (pov_character_id = NULL, export_target_json populated)
  const exportedBaseRender = await proseRenderer.renderSimulationProse(simRes.id, {
    bookId,
    povCharacterId: null,
    turnStart: 1,
    turnEnd: 2,
    styleEnabled: false,
    proseRunner: async () => ({
      modelName: 'prose-mock-obj',
      text: JSON.stringify({
        prose: `[${tag}] 已导出客观正文：窗外雷声渐远，书房内一时只余茶水落杯之声。`,
        sceneMetadata: {
          title: `[${tag}] 书房暗潮`,
          abstract_act: '双方在书房达成短暂僵持',
          pov_character_id: null,
          location_label: '古宅书房',
          story_time_label: '子时二刻',
        },
      }),
    }),
  });
  const exportedVer = await proseFactVerifier.verifySimulationRenderProse(bookId, simRes.id, exportedBaseRender.id, {});
  const exportedResult = proseRenderer.exportSimulationRender(bookId, simRes.id, exportedBaseRender.id, {
    mode: 'new_chapter',
    title: `[${tag}] 导出新章`,
    createScene: true,
    confirmedDisputes: (exportedVer.disputes || []).map(d => d.id),
  });

  return {
    simId: simRes.id,
    draftRender,
    exportedRender: exportedResult.render,
    exportedChapterId: exportedResult.chapter.id,
    exportedSceneId: exportedResult.scene.id,
  };
}

test('bookBackup round-trips simulation_character_states and simulation_renders into an empty DB without cross-book leakage', async t => {
  const locA = createTempLocation();
  const locB = createTempLocation();
  t.after(() => {
    sim.clearSessions();
    cleanup(locA);
    cleanup(locB);
  });

  await db.init({ filePath: locA.filePath });

  const mainBook = seedBookWithCharacters('推演备份主书', '第一章 雨夜', '林雾', '沈墨');
  const otherBook = seedBookWithCharacters('推演干扰别书', '第一章 晴日', '陆川', '顾青');

  const mainSim = await seedBookSimulationAndRenders(mainBook, 'MAIN', { pauseAfterTurn2: true });
  const otherSim = await seedBookSimulationAndRenders(otherBook, 'OTHER');

  const expectedStates = db.all(
    'SELECT * FROM simulation_character_states WHERE sim_id = ? ORDER BY turn ASC, character_id ASC, id ASC',
    [mainSim.simId]
  );
  const expectedRenders = db.all(
    'SELECT * FROM simulation_renders WHERE book_id = ? ORDER BY id ASC',
    [mainBook.bookId]
  );
  assert.equal(expectedStates.length, 6, '2 characters x (Turn 0 + Turn 1 + Turn 2) = 6 BDI state rows');
  assert.equal(expectedRenders.length, 2, '1 unexported draft + 1 exported render');

  // Export Book 1 only
  const exported = bookBackup.exportBookBackup(mainBook.bookId);
  assert.ok(exported?.file);
  const backupSrcPath = path.join(path.dirname(db.getFilePath()), 'backups', exported.file);
  const backupJson = JSON.parse(fs.readFileSync(backupSrcPath, 'utf8'));

  assert.equal(backupJson.tables.simulation_character_states.length, expectedStates.length);
  assert.equal(backupJson.tables.simulation_renders.length, expectedRenders.length);
  assert.ok(
    backupJson.tables.simulation_character_states.every(r => r.sim_id === mainSim.simId),
    'simulation_character_states export must not leak other book sessions'
  );
  assert.ok(
    backupJson.tables.simulation_renders.every(r => Number(r.book_id) === mainBook.bookId && r.sim_id === mainSim.simId),
    'simulation_renders export must not leak other book renders'
  );

  // Switch to a completely fresh empty DB and restore the backup there
  sim.clearSessions();
  db.close();
  await db.init({ filePath: locB.filePath });

  const destBackupsDir = path.join(path.dirname(db.getFilePath()), 'backups');
  fs.mkdirSync(destBackupsDir, { recursive: true });
  fs.copyFileSync(backupSrcPath, path.join(destBackupsDir, exported.file));

  const restored = bookBackup.restoreBookBackup(exported.file);
  assert.equal(Number(restored.book.id), mainBook.bookId);

  // Zero foreign key violations
  assert.equal(db.get('PRAGMA foreign_keys').foreign_keys, 1);
  const fkErrors = db.all('PRAGMA foreign_key_check');
  assert.deepEqual(fkErrors, [], 'PRAGMA foreign_key_check must report zero errors after restore');

  // Distractor book must not exist in restored empty DB
  assert.equal(db.get('SELECT COUNT(*) AS n FROM books WHERE id = ?', [otherBook.bookId]).n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_sessions WHERE id = ?', [otherSim.simId]).n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_character_states WHERE sim_id = ?', [otherSim.simId]).n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_renders WHERE book_id = ?', [otherBook.bookId]).n, 0);

  // Row-by-row comparison of simulation_character_states and simulation_renders
  const restoredStates = db.all(
    'SELECT * FROM simulation_character_states ORDER BY turn ASC, character_id ASC, id ASC'
  );
  const restoredRenders = db.all(
    'SELECT * FROM simulation_renders ORDER BY id ASC'
  );
  assert.deepEqual(restoredStates, expectedStates, 'All simulation_character_states rows and columns must match verbatim');
  assert.deepEqual(restoredRenders, expectedRenders, 'All simulation_renders rows and columns must match verbatim');

  // Verify associated IDs and exported/unexported metadata
  const validCharIds = new Set(
    db.all('SELECT id FROM characters WHERE book_id = ?', [mainBook.bookId]).map(r => Number(r.id))
  );
  const validChapterIds = new Set(
    db.all('SELECT id FROM chapters WHERE book_id = ?', [mainBook.bookId]).map(r => Number(r.id))
  );
  const validSceneIds = new Set(
    db.all('SELECT id FROM scenes WHERE book_id = ?', [mainBook.bookId]).map(r => Number(r.id))
  );
  for (const stateRow of restoredStates) {
    assert.equal(stateRow.sim_id, mainSim.simId);
    assert.ok(validCharIds.has(Number(stateRow.character_id)));
  }

  const restoredDraft = proseRenderer.getSimulationRender(mainBook.bookId, mainSim.simId, mainSim.draftRender.id);
  assert.equal(restoredDraft.povCharacterId, mainBook.charA.id);
  assert.ok(validCharIds.has(restoredDraft.povCharacterId));
  assert.equal(restoredDraft.exportTarget, null);
  assert.ok(restoredDraft.renderedProse.includes('[MAIN] 未导出草稿正文'));

  const restoredExported = proseRenderer.getSimulationRender(mainBook.bookId, mainSim.simId, mainSim.exportedRender.id);
  assert.equal(restoredExported.povCharacterId, null);
  assert.ok(restoredExported.exportTarget);
  assert.equal(restoredExported.exportTarget.mode, 'new_chapter');
  assert.equal(restoredExported.exportTarget.chapterId, mainSim.exportedChapterId);
  assert.equal(restoredExported.exportTarget.sceneId, mainSim.exportedSceneId);
  assert.ok(validChapterIds.has(restoredExported.exportTarget.chapterId));
  assert.ok(validSceneIds.has(restoredExported.exportTarget.sceneId));

  // Verify post-restore viewing, resuming, and exporting work cleanly
  const aliceStates = sim.getSimulationCharacterStates(mainSim.simId, mainBook.charA.id);
  const bobStates = sim.getSimulationCharacterStates(mainSim.simId, mainBook.charB.id);
  assert.equal(aliceStates.length, 3);
  assert.equal(bobStates.length, 3);
  assert.ok(aliceStates.find(s => s.turn === 1).innerMonologue.includes('暗格钥匙线索'));
  assert.ok(bobStates.find(s => s.turn === 2).innerMonologue.includes('绝不能暴露地下室'));

  const listedRenders = proseRenderer.listSimulationRenders(mainBook.bookId, mainSim.simId);
  assert.equal(listedRenders.length, 2);

  // Resume restored simulation to finish Turn 3
  const { promise: resumePromise } = sim.resumeSimulation(mainSim.simId, {
    directorNote: '林雾决定直接点破茶杯细节',
    headlessRunner: makeHeadlessRunner(mainBook.charA, mainBook.charB, 'MAIN-RESUMED'),
  });
  const resumed = await resumePromise;
  assert.equal(resumed.status, 'finished');
  assert.equal(resumed.currentTurn, 3);
  const aliceStatesAfterResume = sim.getSimulationCharacterStates(mainSim.simId, mainBook.charA.id);
  assert.equal(aliceStatesAfterResume.length, 4);
  assert.ok(aliceStatesAfterResume.find(s => s.turn === 3).innerMonologue.includes('MAIN-RESUMED'));

  // Export previously unexported draft after restore (verify first per Issue #76 gate)
  const postRestoreVer = await proseFactVerifier.verifySimulationRenderProse(mainBook.bookId, mainSim.simId, mainSim.draftRender.id, {});
  const postRestoreExport = proseRenderer.exportSimulationRender(mainBook.bookId, mainSim.simId, mainSim.draftRender.id, {
    mode: 'new_chapter',
    title: '恢复后导出章节',
    createScene: true,
    confirmedDisputes: (postRestoreVer.disputes || []).map(d => d.id),
  });
  assert.ok(postRestoreExport.chapter.id > 0);
  assert.equal(postRestoreExport.render.exportTarget.chapterId, postRestoreExport.chapter.id);
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
});

test('bookBackup same-DB delete and restore preserves distractor book data and zero FK errors', async t => {
  const loc = createTempLocation();
  t.after(() => {
    sim.clearSessions();
    cleanup(loc);
  });

  await db.init({ filePath: loc.filePath });
  const mainBook = seedBookWithCharacters('同库恢复主书', '第一章', '林雾', '沈墨');
  const otherBook = seedBookWithCharacters('同库保留别书', '第一章', '陆川', '顾青');

  const mainSim = await seedBookSimulationAndRenders(mainBook, 'SAME-MAIN');
  const otherSim = await seedBookSimulationAndRenders(otherBook, 'SAME-OTHER');

  const mainStatesBefore = db.all(
    'SELECT * FROM simulation_character_states WHERE sim_id = ? ORDER BY turn ASC, character_id ASC, id ASC',
    [mainSim.simId]
  );
  const mainRendersBefore = db.all(
    'SELECT * FROM simulation_renders WHERE book_id = ? ORDER BY id ASC',
    [mainBook.bookId]
  );
  const otherStatesBefore = db.all(
    'SELECT * FROM simulation_character_states WHERE sim_id = ? ORDER BY turn ASC, character_id ASC, id ASC',
    [otherSim.simId]
  );
  const otherRendersBefore = db.all(
    'SELECT * FROM simulation_renders WHERE book_id = ? ORDER BY id ASC',
    [otherBook.bookId]
  );

  const exported = bookBackup.exportBookBackup(mainBook.bookId);
  sim.clearSessions();
  db.run('DELETE FROM books WHERE id = ?', [mainBook.bookId]);

  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_character_states WHERE sim_id = ?', [mainSim.simId]).n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_renders WHERE book_id = ?', [mainBook.bookId]).n, 0);

  bookBackup.restoreBookBackup(exported.file);

  assert.deepEqual(
    db.all('SELECT * FROM simulation_character_states WHERE sim_id = ? ORDER BY turn ASC, character_id ASC, id ASC', [mainSim.simId]),
    mainStatesBefore
  );
  assert.deepEqual(
    db.all('SELECT * FROM simulation_renders WHERE book_id = ? ORDER BY id ASC', [mainBook.bookId]),
    mainRendersBefore
  );
  assert.deepEqual(
    db.all('SELECT * FROM simulation_character_states WHERE sim_id = ? ORDER BY turn ASC, character_id ASC, id ASC', [otherSim.simId]),
    otherStatesBefore
  );
  assert.deepEqual(
    db.all('SELECT * FROM simulation_renders WHERE book_id = ? ORDER BY id ASC', [otherBook.bookId]),
    otherRendersBefore
  );
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
});

test('bookBackup remains backward-compatible with legacy backups missing simulation_character_states and simulation_renders', async t => {
  const loc = createTempLocation();
  t.after(() => {
    sim.clearSessions();
    cleanup(loc);
  });

  await db.init({ filePath: loc.filePath });
  const mainBook = seedBookWithCharacters('旧版兼容书', '第一章', '林雾', '沈墨');
  const mainSim = await seedBookSimulationAndRenders(mainBook, 'LEGACY');

  const exported = bookBackup.exportBookBackup(mainBook.bookId);
  const backupsDir = path.join(path.dirname(db.getFilePath()), 'backups');
  const legacyData = JSON.parse(fs.readFileSync(path.join(backupsDir, exported.file), 'utf8'));
  delete legacyData.tables.simulation_character_states;
  delete legacyData.tables.simulation_renders;

  const legacyFile = `book-${mainBook.bookId}-legacy-sim-20261224-000000.json`;
  fs.writeFileSync(path.join(backupsDir, legacyFile), JSON.stringify(legacyData));

  sim.clearSessions();
  db.run('DELETE FROM books WHERE id = ?', [mainBook.bookId]);

  const restored = bookBackup.restoreBookBackup(legacyFile);
  assert.equal(Number(restored.book.id), mainBook.bookId);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_sessions WHERE id = ?', [mainSim.simId]).n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_turns WHERE sim_id = ?', [mainSim.simId]).n, 2);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_character_states WHERE sim_id = ?', [mainSim.simId]).n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_renders WHERE book_id = ?', [mainBook.bookId]).n, 0);
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
});

test('bookBackup remains backward-compatible with v1-v5 backups omitting migration 051/052 world-state columns', async t => {
  const loc = createTempLocation();
  t.after(() => {
    sim.clearSessions();
    cleanup(loc);
  });

  await db.init({ filePath: loc.filePath });
  const mainBook = seedBookWithCharacters('旧版世界状态兼容书', '第一章', '林雾', '沈墨');
  const mainSim = await seedBookSimulationAndRenders(mainBook, 'LEGACY-WS');

  const exported = bookBackup.exportBookBackup(mainBook.bookId);
  const backupsDir = path.join(path.dirname(db.getFilePath()), 'backups');
  const legacyData = JSON.parse(fs.readFileSync(path.join(backupsDir, exported.file), 'utf8'));
  for (const row of (legacyData.tables.simulation_sessions || [])) {
    delete row.start_world_day;
    delete row.days_per_turn;
    delete row.offscreen_enabled;
    delete row.protagonist_id;
    delete row.protagonist_location_id;
    delete row.present_character_ids_json;
  }

  const legacyFile = `book-${mainBook.bookId}-legacy-ws-20261224-000000.json`;
  fs.writeFileSync(path.join(backupsDir, legacyFile), JSON.stringify(legacyData));

  sim.clearSessions();
  db.run('DELETE FROM books WHERE id = ?', [mainBook.bookId]);

  const restored = bookBackup.restoreBookBackup(legacyFile);
  assert.equal(Number(restored.book.id), mainBook.bookId);
  const hydrated = sim.getSimulation(mainSim.simId);
  assert.equal(hydrated.offscreenEnabled, true);
  assert.equal(hydrated.protagonistId, null);
  assert.equal(hydrated.protagonistLocationId, null);
  assert.equal(hydrated.presentCharacterIds, null);
  assert.equal(Number.isFinite(hydrated.startWorldDay), true);
  assert.equal(Number.isFinite(hydrated.daysPerTurn), true);
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
});
