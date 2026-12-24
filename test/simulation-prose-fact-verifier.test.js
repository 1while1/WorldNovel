const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/app');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const sim = require('../server/simulation/orchestrator');
const proseRenderer = require('../server/simulation/proseRenderer');
const proseFactVerifier = require('../server/simulation/proseFactVerifier');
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

function seedIssue76Scenario() {
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['雨夜密信录']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const chapterId = db.run(
    'INSERT INTO chapters (book_id, title, content, sort_order, revision) VALUES (?, ?, ?, 1, 1)',
    [bookId, '第一章 廊下轻伤', '雨夜寂静无声。']
  ).lastInsertRowid;

  const linRes = characters.createCharacter(bookId, {
    name: '林雾',
    role: '主角',
    intro: '书院调查员',
    personality: '敏锐克制',
  });
  const shenRes = characters.createCharacter(bookId, {
    name: '沈墨',
    role: '配角',
    intro: '旧宅管家',
    personality: '沉稳多疑',
  });
  return {
    bookId,
    chapterId,
    lin: linRes.character || linRes,
    shen: shenRes.character || shenRes,
  };
}

async function runIssue76Simulation(bookId, chapterId, lin, shen) {
  return sim.runSimulation({
    bookId,
    characterIds: [lin.id, shen.id],
    premise: '雨夜书房交接密信与廊下轻伤',
    turns: 2,
    chapterId,
    headlessRunner: async (_messages, opts) => {
      if (opts.role === 'game_master') {
        if (opts.targetCharacterId) {
          return {
            finalContent: opts.turn === 1
              ? '廊下青砖湿滑，林雾避让落瓦时左臂受了轻伤擦伤。'
              : '书房灯火摇曳，沈墨从袖中取出一封火漆密信。',
            modelName: 'gm-mock',
          };
        }
        const outcomeHeader = JSON.stringify({
          action_outcomes: [
            { character_id: lin.id, status: 'succeeded' },
            { character_id: shen.id, status: 'succeeded' },
          ],
        });
        return {
          finalContent: opts.turn === 1
            ? `${outcomeHeader}\n林雾左臂仅受轻伤擦伤，简单包扎后行动如常。`
            : `${outcomeHeader}\n沈墨亲手将密信送达林雾手中，林雾确认信封火漆完好。`,
          modelName: 'gm-mock',
        };
      }
      if (opts.role === 'character' && opts.viewerCharacterId === lin.id) {
        return {
          finalContent: JSON.stringify({
            inner_monologue: opts.turn === 1 ? '只是皮外擦伤，无大碍。' : '这封密信分量极重。',
            public_action: opts.turn === 1
              ? '林雾扶住廊柱稳住身形，用布条包扎左臂轻伤。'
              : '林雾伸手接过沈墨递交的密信，收入怀中。',
            bdi_update: {
              beliefs: [opts.turn === 1 ? '左臂受了轻伤' : '已收到沈墨送达的密信'],
              desires: ['查清密信真相'],
              intentions: ['妥善保管密信'],
              emotional_state: '警觉',
            },
          }),
          modelName: 'actor-mock',
        };
      }
      if (opts.role === 'character' && opts.viewerCharacterId === shen.id) {
        return {
          finalContent: JSON.stringify({
            inner_monologue: '务必要把密信安全交到林雾手里。',
            public_action: opts.turn === 1
              ? '沈墨提灯迎出廊下，关切查看林雾手臂擦伤。'
              : '沈墨在书房将一封火漆密信正式送达林雾手中。',
            bdi_update: {
              beliefs: ['林雾手臂只是轻伤'],
              desires: ['完成密信送达'],
              intentions: ['递交密信'],
              emotional_state: '谨慎',
            },
          }),
          modelName: 'actor-mock',
        };
      }
      return { finalContent: 'ok', modelName: 'mock' };
    },
  });
}

test('Issue #76: bidirectional fact verifier flags state conflicts & omissions, exempts metaphor/rumor/false_belief/monologue, reports separate metrics, enforces stale/dispute export gates, and preserves Zero-Auto-Canon', async t => {
  const location = createTempLocation();
  t.after(() => {
    sim.clearSessions();
    cleanup(location);
  });

  await db.init({ filePath: location.filePath });
  const { bookId, chapterId, lin, shen } = seedIssue76Scenario();
  const simRes = await runIssue76Simulation(bookId, chapterId, lin, shen);
  assert.equal(simRes.status, 'finished');

  // Render prose containing:
  // - Escalated state conflict: minor arm injury -> permanent disability ("林雾的手臂彻底废了，沦为永久残疾。")
  // - Omission: never mentions the delivered sealed letter (Turn 2)
  // - Exempt metaphor: "林雾听闻变故，只觉心如刀割。"
  // - Exempt rumor: "坊间传言黑市昨夜已经封锁城门。"
  // - Exempt false belief: "沈墨误以为旧账簿早已烧毁。"
  // - Exempt character monologue: "林雾心里想今夜必定还有暗流。"
  const problematicProse = [
    '雨夜廊下青砖湿滑，林雾扶住廊柱稳住身形。林雾的手臂彻底废了，沦为永久残疾。',
    '林雾听闻变故，只觉心如刀割。坊间传言黑市昨夜已经封锁城门。',
    '沈墨误以为旧账簿早已烧毁。林雾心里想今夜必定还有暗流。',
  ].join('\n');

  const render = await proseRenderer.renderSimulationProse(simRes.id, {
    bookId,
    povCharacterId: lin.id,
    turnStart: 1,
    turnEnd: 2,
    styleEnabled: false,
    proseRunner: async () => ({
      modelName: 'prose-mock-76',
      text: JSON.stringify({
        prose: problematicProse,
        sceneMetadata: {
          title: '廊下变故',
          abstract_act: '林雾雨夜受伤',
          pov_character_id: lin.id,
          location_label: '古宅廊下',
          story_time_label: '雨夜',
        },
      }),
    }),
  });

  const srv = await listen(createApp());
  t.after(() => srv.close());

  const chaptersBefore = db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n;
  const scenesBefore = db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n;
  const eventsBefore = db.get('SELECT COUNT(*) AS n FROM story_events WHERE book_id = ?', [bookId]).n;
  const beliefsBefore = db.get('SELECT COUNT(*) AS n FROM character_beliefs WHERE book_id = ?', [bookId]).n;
  const transcriptBefore = JSON.stringify(sim.getSimulation(simRes.id).transcript);

  // 1. Exporting BEFORE verification MUST be rejected with HTTP 409 VERIFICATION_REQUIRED
  const unverifiedRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'new_chapter', title: '未校验导出' }),
  });
  assert.equal(unverifiedRes.status, 409);
  assert.equal((await unverifiedRes.json()).error.code, 'VERIFICATION_REQUIRED');

  // 2. Run bidirectional verification via HTTP POST .../verify (deterministic heuristic)
  const verifyRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(verifyRes.status, 201);
  const { verification } = await verifyRes.json();

  assert.ok(verification.id.startsWith('ver_'));
  assert.equal(verification.contentHash, proseFactVerifier.computeProseContentHash(problematicProse));
  assert.equal(typeof verification.claimSupportRate, 'number');
  assert.equal(typeof verification.keyEventCoverageRate, 'number');
  assert.ok(verification.claimSupportRate < 1.0, 'Disability escalation must lower claimSupportRate');
  assert.ok(verification.keyEventCoverageRate < 1.0, 'Omitted delivered letter must lower keyEventCoverageRate');

  // State conflict check with exact span & sourceTurnLink
  const conflictDispute = verification.disputes.find(d => d.type === 'state_conflict');
  assert.ok(conflictDispute, 'Must flag minor-injury-to-permanent-disability escalation as state_conflict');
  assert.equal(conflictDispute.severity, 'blocking');
  assert.equal(conflictDispute.span.paragraphIndex, 0);
  assert.ok(conflictDispute.span.startOffset >= 0 && conflictDispute.span.endOffset > conflictDispute.span.startOffset);
  assert.ok(conflictDispute.span.quote.includes('永久残疾'));
  assert.equal(conflictDispute.sourceTurnLink.simId, simRes.id);
  assert.equal(conflictDispute.sourceTurnLink.turn, 1);

  // Reverse pass omission check: delivered sealed letter (Turn 2) omitted
  const letterOmission = verification.omissions.find(o => o.summary.includes('密信') || o.sourceTurnLink.turn === 2);
  assert.ok(letterOmission, 'Must flag omitted delivered letter in omissions');
  assert.equal(letterOmission.sourceTurnLink.simId, simRes.id);
  assert.equal(letterOmission.sourceTurnLink.turn, 2);

  // Exemptions check: metaphor, rumor, false_belief, character_monologue MUST be exempt and NOT in disputes
  const exemptModalities = new Set(verification.exemptions.map(e => e.modality));
  assert.ok(exemptModalities.has('metaphor'), 'Metaphor "心如刀割" must be exempt');
  assert.ok(exemptModalities.has('rumor'), 'Rumor must be exempt');
  assert.ok(exemptModalities.has('false_belief'), 'False belief must be exempt');
  assert.ok(exemptModalities.has('character_monologue'), 'Character monologue must be exempt');
  assert.ok(
    verification.exemptions.some(e => e.modality === 'metaphor' && e.span.quote.includes('心如刀割') && e.span.paragraphIndex === 1),
    'Metaphor exemption must carry exact paragraphIndex and quote span'
  );
  assert.ok(
    !verification.disputes.some(d => String(d.claimText || '').includes('心如刀割')),
    'Exempt metaphor must NEVER trigger a factual dispute'
  );

  // 3. GET .../verifications returns persisted audit history
  const histRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/verifications`);
  assert.equal(histRes.status, 200);
  const histJson = await histRes.json();
  assert.equal(histJson.verifications.length, 1);
  assert.equal(histJson.verifications[0].id, verification.id);

  // 4. Exporting with unconfirmed blocking disputes -> HTTP 409 UNCONFIRMED_DISPUTES
  const unconfirmedRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'new_chapter', title: '未确认争议导出' }),
  });
  assert.equal(unconfirmedRes.status, 409);
  const unconfirmedBody = await unconfirmedRes.json();
  assert.equal(unconfirmedBody.error.code, 'UNCONFIRMED_DISPUTES');
  assert.ok(Array.isArray(unconfirmedBody.error.details.unconfirmedDisputes) && unconfirmedBody.error.details.unconfirmedDisputes.length > 0);

  // 5. Editing prose invalidates hash -> HTTP 409 VERIFICATION_STALE
  const editedProse = [
    '雨夜廊下青砖湿滑，林雾扶住廊柱稳住身形，用布条包扎左臂轻伤擦伤。',
    '书房灯火摇曳，沈墨将一封火漆密信送达林雾手中，林雾伸手接过收入怀中。',
    '林雾听闻变故，只觉心如刀割。',
  ].join('\n');

  const staleRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'new_chapter', title: '编辑后未重验', content: editedProse }),
  });
  assert.equal(staleRes.status, 409);
  assert.equal((await staleRes.json()).error.code, 'VERIFICATION_STALE');

  // Zero-Auto-Canon before export: none of the verification or failed export calls wrote to canon!
  assert.equal(db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n, chaptersBefore);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n, scenesBefore);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM story_events WHERE book_id = ?', [bookId]).n, eventsBefore);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM character_beliefs WHERE book_id = ?', [bookId]).n, beliefsBefore);
  assert.equal(JSON.stringify(sim.getSimulation(simRes.id).transcript), transcriptBefore);

  // 6. Re-verify edited prose -> high claimSupportRate & keyEventCoverageRate
  const reVerifyRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: editedProse }),
  });
  assert.equal(reVerifyRes.status, 201);
  const reVerification = (await reVerifyRes.json()).verification;
  assert.equal(reVerification.contentHash, proseFactVerifier.computeProseContentHash(editedProse));
  assert.equal(reVerification.claimSupportRate, 1.0);
  assert.ok(reVerification.keyEventCoverageRate >= 0.5);

  const confirmedIds = (reVerification.disputes || []).map(d => ({ id: d.id, note: '作者已复核确认' }));

  // 7. Export succeeds across all 3 modes (new_chapter, append_chapter, scene_only) and records verificationId & confirmedDisputes
  const newChapRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'new_chapter',
      title: '第二章 密信送达',
      content: editedProse,
      createScene: true,
      confirmedDisputes: confirmedIds,
    }),
  });
  assert.equal(newChapRes.status, 200);
  const newChapJson = await newChapRes.json();
  assert.equal(newChapJson.render.exportTarget.verificationId, reVerification.id);
  assert.equal(newChapJson.render.exportTarget.mode, 'new_chapter');
  assert.ok(Array.isArray(newChapJson.render.exportTarget.confirmedDisputes));

  const appendRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'append_chapter',
      chapterId,
      expectedRevision: 1,
      content: editedProse,
      confirmedDisputes: confirmedIds,
    }),
  });
  assert.equal(appendRes.status, 200);
  const appendJson = await appendRes.json();
  assert.equal(appendJson.render.exportTarget.verificationId, reVerification.id);
  assert.equal(appendJson.chapter.revision, 2);

  const sceneOnlyRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'scene_only',
      chapterId,
      content: editedProse,
      confirmedDisputes: confirmedIds,
    }),
  });
  assert.equal(sceneOnlyRes.status, 200);
  const sceneOnlyJson = await sceneOnlyRes.json();
  assert.equal(sceneOnlyJson.render.exportTarget.verificationId, reVerification.id);
  assert.ok(sceneOnlyJson.scene && sceneOnlyJson.scene.id > 0);

  // 8. Injectable verifyRunner test: separate claimSupportRate (1.0) vs keyEventCoverageRate (0.5)
  const customVer = await proseFactVerifier.verifySimulationRenderProse(bookId, simRes.id, render.id, {
    content: '林雾左臂轻伤。',
    verifyRunner: async () => ({
      modelName: 'mock-verifier-v1',
      claims: [
        { id: 'c1', text: '林雾左臂轻伤。', modality: 'objective_fact', status: 'supported', quote: '林雾左臂轻伤。', sourceTurnLink: { turn: 1, actor: '林雾', eventRef: 'turn:1:action:1' } },
      ],
      omissions: [
        { id: 'o1', summary: '沈墨送达密信', reason: '未提及密信送达', severity: 'blocking', sourceTurnLink: { turn: 2, actor: '沈墨', eventRef: 'turn:2:action:2' } },
      ],
      totalKeyEvents: 2,
      coveredKeyEvents: 1,
    }),
  });
  assert.equal(customVer.claimSupportRate, 1.0, 'All objective claims supported -> claimSupportRate=1.0');
  assert.equal(customVer.keyEventCoverageRate, 0.5, '1 of 2 key events covered -> keyEventCoverageRate=0.5');

  // 9. Backup round-trip preserves simulation_render_verifications with zero FK errors
  const exported = bookBackup.exportBookBackup(bookId);
  assert.ok(exported?.file);
  const verCountBefore = db.get('SELECT COUNT(*) AS n FROM simulation_render_verifications WHERE book_id = ?', [bookId]).n;
  assert.equal(verCountBefore, 3);
  db.run('DELETE FROM books WHERE id = ?', [bookId]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_render_verifications WHERE book_id = ?', [bookId]).n, 0);
  const restored = bookBackup.restoreBookBackup(exported.file);
  assert.equal(Number(restored.book.id), bookId);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_render_verifications WHERE book_id = ?', [bookId]).n, verCountBefore);
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
});

test('Issue #104: render -> edit (multi-line) -> POST /verify -> POST /export -> GET /renders & /verifications share one persisted prose version with zero hash drift', async (t) => {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  const app = createApp({ db });
  const srv = await listen(app);
  t.after(async () => {
    await srv.close();
    sim.clearSessions();
    cleanup(location);
  });

  const { bookId, chapterId, lin, shen } = seedIssue76Scenario();
  const simRes = await runIssue76Simulation(bookId, chapterId, lin, shen);

  // 1. Create initial render with multi-line prose
  const initialProse = '初稿第一行：雨夜寂静。\n初稿第二行：林雾左臂轻伤。';
  const render = await proseRenderer.renderSimulationProse(simRes.id, {
    bookId,
    povCharacterId: lin.id,
    turnStart: 1,
    turnEnd: 2,
    styleEnabled: false,
    proseRunner: async () => ({
      modelName: 'issue104-mock',
      text: JSON.stringify({
        prose: initialProse,
        sceneMetadata: {
          title: '廊下密信',
          abstract_act: '林雾负轻伤接过密信',
          pov_character_id: lin.id,
          location_label: '旧宅书房',
          story_time_label: '雨夜',
        },
      }),
    }),
  });
  assert.equal(render.renderedProse, initialProse);

  const chaptersBeforeVerify = db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n;
  const scenesBeforeVerify = db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n;

  // 2. Author edits prose with CRLF + LF newlines and calls POST /verify
  const editedWithCrlf = '修订第一段：廊下青砖湿滑，林雾左臂受了轻伤擦伤。\r\n修订第二段：书房灯火摇曳，沈墨亲手将火漆密信送达林雾手中。';
  const expectedNormalized = editedWithCrlf.replace(/\r\n/g, '\n');

  const verifyRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: editedWithCrlf }),
  });
  assert.equal(verifyRes.status, 201);
  const verifyJson = await verifyRes.json();
  assert.ok(verifyJson.verification?.id);
  assert.ok(verifyJson.render?.id);
  assert.equal(verifyJson.render.renderedProse, expectedNormalized);

  // Zero-Auto-Canon: verify must NOT touch chapters or scenes
  assert.equal(db.get('SELECT COUNT(*) AS n FROM chapters WHERE book_id = ?', [bookId]).n, chaptersBeforeVerify);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM scenes WHERE book_id = ?', [bookId]).n, scenesBeforeVerify);

  // 3. Reload via GET /renders and GET /verifications -> zero hash drift (no false stale warning)
  const listBeforeExport = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders`).then(r => r.json());
  const reloadedBeforeExport = listBeforeExport.renders.find(r => r.id === render.id);
  assert.equal(reloadedBeforeExport.renderedProse, expectedNormalized);

  const versRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/verifications`).then(r => r.json());
  assert.ok(versRes.verifications.length >= 1);
  const latestVer = versRes.verifications[0];
  assert.equal(
    proseFactVerifier.computeProseContentHash(reloadedBeforeExport.renderedProse),
    latestVer.contentHash,
    'Reloaded renderedProse hash must match latest verification contentHash with zero drift'
  );

  // 4. POST /export using the same edited prose
  const confirmedIds = (verifyJson.verification.disputes || []).map(d => d.id);
  const exportRes = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders/${render.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'new_chapter',
      title: '第二章 修订定稿',
      content: editedWithCrlf,
      createScene: true,
      confirmedDisputes: confirmedIds,
    }),
  });
  assert.equal(exportRes.status, 200);
  const exportJson = await exportRes.json();
  assert.equal(exportJson.render.renderedProse, expectedNormalized);
  assert.equal(exportJson.render.exportTarget.chapterId, exportJson.chapter.id);
  assert.equal(exportJson.render.exportTarget.sceneId, exportJson.scene.id);

  // 5. Final GET /renders reload confirms consistent prose and exportTarget
  const listAfterExport = await fetch(`${srv.baseUrl}/api/books/${bookId}/simulations/${simRes.id}/renders`).then(r => r.json());
  const reloadedAfterExport = listAfterExport.renders.find(r => r.id === render.id);
  assert.equal(reloadedAfterExport.renderedProse, expectedNormalized);
  assert.equal(reloadedAfterExport.exportTarget.chapterId, exportJson.chapter.id);
  assert.equal(reloadedAfterExport.exportTarget.sceneId, exportJson.scene.id);
  assert.equal(
    proseFactVerifier.computeProseContentHash(reloadedAfterExport.renderedProse),
    latestVer.contentHash
  );
});

