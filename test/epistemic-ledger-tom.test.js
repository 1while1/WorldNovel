const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');

const db = require('../server/db');
const { createApp } = require('../server/app');
const { MIGRATIONS } = require('../server/migrations');
const characters = require('../server/domain/characters');
const storyLedger = require('../server/domain/storyLedger');
const proposals = require('../server/domain/proposals');
const temporalState = require('../server/domain/temporalState');
const branches = require('../server/domain/branches');
const stateAudit = require('../server/domain/stateAudit');
const epistemic = require('../server/domain/epistemic');
const disclosureGate = require('../server/domain/disclosureGate');
const bookBackup = require('../server/bookBackup');
const graphRag = require('../server/evidence/graphRag');

function createTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wn-epistemic-tom-'));
  return { dir, filePath: path.join(dir, 'novel.db') };
}

function cleanup(loc) {
  db.close();
  fs.rmSync(loc.dir, { recursive: true, force: true });
}

function createBook(title = '认知台账测试书') {
  return db.run('INSERT INTO books (title) VALUES (?)', [title]).lastInsertRowid;
}

function createChapter(bookId, volumeId, title, sortOrder) {
  return db.run(
    'INSERT INTO chapters (book_id, volume_id, title, content, sort_order, locked) VALUES (?, ?, ?, ?, ?, 1)',
    [bookId, volumeId, title, `${title}正文内容。`, sortOrder]
  ).lastInsertRowid;
}

function startServer() {
  const app = createApp();
  const server = http.createServer(app);
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function reqJson(baseUrl, method, urlPath, body = null) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (_) {
    json = { raw: text };
  }
  return { status: res.status, json };
}

test('migration 043 losslessly backfills legacy character_beliefs, enforces CHECK constraints, and rebuilds identically', async t => {
  const loc = createTempDbPath();
  t.after(() => {
    db.close();
    fs.rmSync(loc.dir, { recursive: true, force: true });
  });

  // 1. Initialize DB then downgrade character_beliefs & event_witnesses to exact pre-043 DDL to test real migration 043 upgrade
  await db.init({ filePath: loc.filePath });
  const bookId = createBook('旧库迁移测试');
  const volId = db.run("INSERT INTO volumes (book_id, title, sort_order) VALUES (?, '卷一', 1)", [bookId]).lastInsertRowid;
  const ch1 = createChapter(bookId, volId, '第一章', 1);
  const charA = characters.createCharacter(bookId, { name: '沈澜', role: '主角' }).character.id;
  const branchId = branches.createBranch(bookId, { name: '分支线' }).id;
  const branchEvId = Number(
    db.run(
      "INSERT INTO story_events (book_id, title, chapter_id, branch_id, origin, created_at) VALUES (?, '分支旧事件', ?, ?, 'manual', datetime('now'))",
      [bookId, ch1, branchId]
    ).lastInsertRowid
  );

  // Recreate pre-043 character_beliefs & event_witnesses without 043 columns and remove 043 version marker
  db.exec(`
    PRAGMA foreign_keys = OFF;
    DROP TABLE character_beliefs;
    CREATE TABLE character_beliefs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      subject_kind TEXT NOT NULL DEFAULT 'fact' CHECK (subject_kind IN ('event', 'relation', 'character_state', 'world_entity', 'fact')),
      subject_ref TEXT NOT NULL DEFAULT '',
      fact_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'known' CHECK (status IN ('known', 'suspected', 'false_belief', 'unknown')),
      belief_claim TEXT NOT NULL DEFAULT '',
      secret_keywords_json TEXT NOT NULL DEFAULT '[]',
      source_event_id INTEGER NULL REFERENCES story_events(id) ON DELETE SET NULL,
      updated_chapter_id INTEGER NULL REFERENCES chapters(id) ON DELETE SET NULL,
      effective_chapter_id INTEGER NULL REFERENCES chapters(id) ON DELETE SET NULL,
      story_time_order REAL NULL,
      version INTEGER NOT NULL DEFAULT 1,
      confidence REAL NOT NULL DEFAULT 1.0,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    DROP TABLE event_witnesses;
    CREATE TABLE event_witnesses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
      character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      witness_role TEXT NOT NULL DEFAULT 'direct' CHECK (witness_role IN ('direct', 'overheard', 'reported', 'inferred')),
      chapter_id INTEGER NULL REFERENCES chapters(id) ON DELETE SET NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (event_id, character_id)
    );
    DELETE FROM schema_versions WHERE version = 'epistemic_ledger_and_tom_v1';
    PRAGMA foreign_keys = ON;
  `);

  db.run(
    "INSERT INTO event_witnesses (book_id, event_id, character_id, witness_role, chapter_id) VALUES (?, ?, ?, 'overheard', ?)",
    [bookId, branchEvId, charA, ch1]
  );
  db.run(
    `INSERT INTO character_beliefs
     (book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
      secret_keywords_json, updated_chapter_id, effective_chapter_id, story_time_order, version, confidence, note)
     VALUES (?, ?, 'fact', 'seal_truth', 'fact:seal_truth', 'false_belief', '印章是真品', '["赝品密印"]', ?, ?, 10, 1, 0.85, '旧版手工录入')`,
    [bookId, charA, ch1, ch1]
  );
  db.close();

  // 2. Re-initialize via db.init -> runs migration 043 on the pre-043 schema & legacy rows
  await db.init({ filePath: loc.filePath });

  // Verify schema version and event_witnesses branch_id backfill
  const ver = db.get("SELECT version FROM schema_versions WHERE version = 'epistemic_ledger_and_tom_v1'");
  assert.ok(ver, '043 migration must be recorded in schema_versions');
  const migratedWitness = db.get('SELECT visibility, branch_id FROM event_witnesses WHERE event_id = ?', [branchEvId]);
  assert.equal(migratedWitness.visibility, 'public');
  assert.equal(Number(migratedWitness.branch_id), branchId, 'branch_id must backfill from story_events');

  // Verify legacy belief was backfilled into origin='import' story_events + story_event_changes
  const migratedBelief = db.get(
    "SELECT * FROM character_beliefs WHERE book_id = ? AND fact_key = 'fact:seal_truth'",
    [bookId]
  );
  assert.ok(migratedBelief.last_event_id > 0, 'legacy belief must receive last_event_id');
  const importEvent = db.get('SELECT * FROM story_events WHERE id = ?', [migratedBelief.last_event_id]);
  assert.equal(importEvent.origin, 'import');
  const importChange = db.get(
    "SELECT * FROM story_event_changes WHERE event_id = ? AND change_kind = 'belief_update'",
    [migratedBelief.last_event_id]
  );
  assert.ok(importChange, 'backfilled import event must have belief_update change');

  // Verify full rebuildProjections reproduces identical belief state
  const rebuildRes = storyLedger.rebuildProjections(bookId);
  assert.ok(rebuildRes.character_beliefs);
  const afterRebuild = db.get(
    "SELECT * FROM character_beliefs WHERE book_id = ? AND fact_key = 'fact:seal_truth'",
    [bookId]
  );
  assert.equal(afterRebuild.status, 'false_belief');
  assert.equal(afterRebuild.belief_claim, '印章是真品');
  assert.equal(afterRebuild.note, '旧版手工录入');
  assert.equal(Number(afterRebuild.confidence), 0.85);
  assert.equal(Number(afterRebuild.effective_chapter_id), ch1);
  assert.equal(Number(afterRebuild.story_time_order), 10);
  assert.equal(Number(afterRebuild.last_event_id), Number(migratedBelief.last_event_id));

  // Verify CHECK constraints: 2nd-order without about_character_id or attributed_status must fail
  assert.throws(() => {
    db.run(
      `INSERT INTO character_beliefs (book_id, character_id, subject_kind, fact_key, status, belief_order)
       VALUES (?, ?, 'fact', 'fact:bad_tom', 'known', 2)`,
      [bookId, charA]
    );
  });
  // 1st-order with about_character_id must fail
  assert.throws(() => {
    db.run(
      `INSERT INTO character_beliefs (book_id, character_id, subject_kind, fact_key, status, belief_order, about_character_id)
       VALUES (?, ?, 'fact', 'fact:bad_order1', 'known', 1, ?)`,
      [bookId, charA, charA]
    );
  });
  // Invalid event_witnesses.visibility must fail
  assert.throws(() => {
    db.run(
      "INSERT INTO event_witnesses (book_id, event_id, character_id, witness_role, visibility) VALUES (?, ?, ?, 'direct', 'secret')",
      [bookId, branchEvId, charA]
    );
  });

  // Verify migration 043 idempotency (re-running up() does not duplicate import events)
  const beforeCount = db.get("SELECT COUNT(*) AS n FROM story_events WHERE book_id = ? AND origin = 'import'", [bookId]).n;
  const mig043 = MIGRATIONS.find(m => m.version === 'epistemic_ledger_and_tom_v1');
  mig043.up(db);
  const afterCount = db.get("SELECT COUNT(*) AS n FROM story_events WHERE book_id = ? AND origin = 'import'", [bookId]).n;
  assert.equal(afterCount, beforeCount, 're-running migration 043 must be idempotent');
});

test('bookBackup export and restore preserves 2nd-order beliefs, supersedes_belief_id chains, provenance, and witness visibility/branch', async t => {
  const loc = createTempDbPath();
  t.after(() => cleanup(loc));
  await db.init({ filePath: loc.filePath });

  const bookId = createBook('备份还原ToM测试');
  const volId = db.run("INSERT INTO volumes (book_id, title, sort_order) VALUES (?, '卷一', 1)", [bookId]).lastInsertRowid;
  const ch1 = createChapter(bookId, volId, '第一章', 1);
  const ch2 = createChapter(bookId, volId, '第二章', 2);
  const charA = characters.createCharacter(bookId, { name: '林栖', role: '主角' }).character;
  const charB = characters.createCharacter(bookId, { name: '谢渊', role: '密探' }).character;

  // Multi-version 1st-order belief (creates supersedes_belief_id chain)
  const v1 = epistemic.upsertBelief(bookId, {
    character_id: charA.id,
    subject_kind: 'fact',
    fact_key: 'fact:vault_key',
    status: 'false_belief',
    belief_claim: '钥匙在城主手里',
    effective_chapter_id: ch1,
    story_time_order: 10,
  });
  const v2 = epistemic.upsertBelief(bookId, {
    character_id: charA.id,
    subject_kind: 'fact',
    fact_key: 'fact:vault_key',
    status: 'known',
    belief_claim: '钥匙其实在谢渊手里',
    effective_chapter_id: ch2,
    story_time_order: 20,
    revision_reason: 'discovered',
    source_character_id: charB.id,
  });
  assert.equal(v2.version, 2);
  assert.equal(v2.supersedes_belief_id, v1.id);

  // 2nd-order belief
  const tom = epistemic.upsertSecondOrderBelief(bookId, {
    character_id: charA.id,
    about_character_id: charB.id,
    fact_key: 'fact:vault_key',
    attributed_status: 'unknown',
    belief_claim: '林栖以为谢渊不知道自己已发现真相',
    effective_chapter_id: ch2,
    story_time_order: 20,
    revision_reason: 'inferred',
  }).belief;
  assert.equal(tom.belief_order, 2);

  // Branch event with covert witness
  const branch = branches.createBranch(bookId, { name: '暗线分支' });
  const branchEv = branches.commitBranchEvent(bookId, branch.id, {
    title: '分支密会',
    chapter_id: ch2,
    story_time_order: 25,
    witnesses: [{ character_id: charB.id, witness_role: 'overheard', visibility: 'covert' }],
    changes: [{ change_kind: 'plot_event', subject_ref: 'plot', field_key: 'note', new_value: 'secret' }],
  }).event;

  const exported = bookBackup.exportBookBackup(bookId);
  assert.ok(exported?.file);
  db.run('DELETE FROM books WHERE id = ?', [bookId]);
  const restored = bookBackup.restoreBookBackup(exported.file);
  const newBookId = restored.book_id || restored.book?.id || bookId;

  const restoredHistory = epistemic.listBeliefHistory(newBookId, { fact_key: 'fact:vault_key', belief_order: 1 });
  assert.equal(restoredHistory.length, 2);
  assert.equal(restoredHistory[1].supersedes_belief_id, restoredHistory[0].id, 'supersedes_belief_id chain must remap cleanly');
  assert.equal(restoredHistory[1].revision_reason, 'discovered');
  assert.ok(restoredHistory[1].source_character_id > 0);
  assert.ok(restoredHistory[1].last_event_id > 0);

  const restoredTom = epistemic.getSecondOrderBeliefs(newBookId);
  assert.equal(restoredTom.length, 1);
  assert.equal(restoredTom[0].attributed_status, 'unknown');
  assert.equal(restoredTom[0].revision_reason, 'inferred');

  const restoredBranches = branches.listBranches(newBookId);
  const restoredBranchWitnesses = epistemic.listWitnesses(newBookId, { branch_id: restoredBranches[0].id });
  assert.ok(restoredBranchWitnesses.some(w => w.visibility === 'covert' && w.branch_id === restoredBranches[0].id));
  assert.ok(branchEv.id > 0);
});

test('branch witness/belief isolation, bi-temporal getAsOfState replay, diffBranchAgainstCanon, promoteBranchEvents, and graphRag isolation', async t => {
  const loc = createTempDbPath();
  t.after(() => cleanup(loc));
  await db.init({ filePath: loc.filePath });

  const bookId = createBook('分支隔离与双时态重放');
  const volId = db.run("INSERT INTO volumes (book_id, title, sort_order) VALUES (?, '卷一', 1)", [bookId]).lastInsertRowid;
  const ch1 = createChapter(bookId, volId, '第一章', 1);
  const ch2 = createChapter(bookId, volId, '第二章', 2);
  const charA = characters.createCharacter(bookId, { name: '角辰', role: '船长' }).character;
  const charB = characters.createCharacter(bookId, { name: '林墨', role: '大副' }).character;

  // Canonical event at ch1 (sto=10)
  const canonEv1 = storyLedger.commitEvent(bookId, {
    title: '港口启航',
    chapter_id: ch1,
    story_time_order: 10,
    witnesses: [{ character_id: charA.id, witness_role: 'direct', visibility: 'public' }],
    changes: [{
      change_kind: 'belief_update',
      character_id: charA.id,
      fact_key: 'fact:cargo_route',
      status: 'false_belief',
      belief_claim: '航线绝对安全',
      effective_chapter_id: ch1,
      story_time_order: 10,
    }],
  }).event;

  // Canonical event at ch2 (sto=20)
  const canonEv2 = storyLedger.commitEvent(bookId, {
    title: '暗礁伏击',
    chapter_id: ch2,
    story_time_order: 20,
    witnesses: [{ character_id: charB.id, witness_role: 'direct', visibility: 'covert' }],
    changes: [{
      change_kind: 'belief_update',
      character_id: charA.id,
      fact_key: 'fact:cargo_route',
      status: 'suspected',
      belief_claim: '怀疑航线泄露',
      effective_chapter_id: ch2,
      story_time_order: 20,
    }],
  }).event;

  // Fork branch at canonEv1
  const branch = branches.createBranch(bookId, {
    name: '提前识破分支',
    fork_event_id: canonEv1.id,
    fork_chapter_id: ch1,
  });

  // Commit branch event with belief_update + covert witness
  const branchEv = branches.commitBranchEvent(bookId, branch.id, {
    title: '分支截获密信',
    chapter_id: ch2,
    story_time_order: 15,
    witnesses: [{ character_id: charA.id, witness_role: 'overheard', visibility: 'covert' }],
    changes: [
      {
        change_kind: 'belief_update',
        character_id: charA.id,
        fact_key: 'fact:cargo_route',
        status: 'known',
        belief_claim: '分支：已截获密信确知航线被卖',
        effective_chapter_id: ch2,
        story_time_order: 15,
      },
      {
        change_kind: 'belief_update',
        character_id: charA.id,
        fact_key: 'fact:branch_only_secret',
        status: 'known',
        belief_claim: '分支独有秘密：内鬼暗号是蓝鲸',
        effective_chapter_id: ch2,
        story_time_order: 15,
      },
    ],
  }).event;

  // 1. Canonical POV & knowledge matrix & witnesses & graphRag must NOT see branch beliefs/witnesses
  const canonPov = epistemic.getViewerEpistemicState(bookId, charA.id);
  assert.equal(canonPov.witnessedEventIds.has(branchEv.id), false, 'canonical POV must not witness branch event');
  assert.equal(
    canonPov.allBeliefs.some(b => b.fact_key === 'fact:branch_only_secret'),
    false,
    'canonical POV must not see branch belief'
  );
  assert.equal(
    canonPov.allBeliefs.find(b => b.fact_key === 'fact:cargo_route').status,
    'suspected'
  );

  const canonWitnesses = epistemic.listWitnesses(bookId);
  assert.equal(canonWitnesses.some(w => w.event_id === branchEv.id), false, 'canonical listWitnesses must exclude branch witnesses');

  const canonMatrix = epistemic.getKnowledgeMatrix(bookId);
  assert.equal(canonMatrix.facts.some(f => f.fact_key === 'fact:branch_only_secret'), false);

  // GraphRAG canonical vs branch witness edges
  graphRag.resetGraphCache();
  const canonGraph = graphRag.buildEntityPassageGraph(bookId, { branchId: null });
  assert.equal(canonGraph.nodes.has(`event:${branchEv.id}`), false, 'canonical GraphRAG must exclude branch event');
  const branchGraph = graphRag.buildEntityPassageGraph(bookId, { branchId: branch.id });
  assert.equal(branchGraph.nodes.has(`event:${branchEv.id}`), true, 'branch GraphRAG must include branch event');

  // 2. Bi-temporal getAsOfState replay
  const canonAt10 = temporalState.getAsOfState(bookId, { story_time_order: 10 });
  assert.equal(canonAt10.beliefs.length, 1);
  assert.equal(canonAt10.beliefs[0].status, 'false_belief');
  assert.equal(canonAt10.witnesses.some(w => w.event_id === canonEv1.id), true);
  assert.equal(canonAt10.witnesses.some(w => w.event_id === canonEv2.id), false);

  const branchAt20 = temporalState.getAsOfState(bookId, { branch_id: branch.id, story_time_order: 20 });
  assert.equal(branchAt20.beliefs.find(b => b.fact_key === 'fact:cargo_route').status, 'known');
  assert.equal(branchAt20.beliefs.some(b => b.fact_key === 'fact:branch_only_secret'), true);
  assert.equal(branchAt20.witnesses.some(w => w.event_id === branchEv.id && w.visibility === 'covert'), true);

  // 3. diffBranchAgainstCanon surfaces belief_diffs
  const diff = branches.diffBranchAgainstCanon(bookId, branch.id);
  assert.ok(Array.isArray(diff.belief_diffs) && diff.belief_diffs.length >= 2, 'diffBranchAgainstCanon must include belief_diffs');
  assert.ok(diff.belief_diffs.some(d => d.fact_key === 'fact:cargo_route' && d.change_type === 'changed'));
  assert.ok(diff.belief_diffs.some(d => d.fact_key === 'fact:branch_only_secret' && d.change_type === 'added'));

  // 4. promoteBranchEvents stages pending proposal carrying BOTH witnesses and belief_update changes without mutating canon
  const promoted = branches.promoteBranchEvents(bookId, branch.id);
  const stagedList = promoted.proposals || promoted.staged_proposals || [];
  assert.equal(stagedList.length, 1);
  const staged = stagedList[0];
  assert.equal(staged.status, 'pending');
  assert.equal(staged.witnesses.length, 1);
  assert.equal(staged.witnesses[0].visibility, 'covert');
  assert.equal(staged.changes.filter(c => c.change_kind === 'belief_update').length, 2);
  // Canon still untouched
  assert.equal(epistemic.getViewerEpistemicState(bookId, charA.id).allBeliefs.some(b => b.fact_key === 'fact:branch_only_secret'), false);
});

test('event retraction/correction cleanup, flashback protection, proposal witness-only revision, and stateAudit integrity', async t => {
  const loc = createTempDbPath();
  t.after(() => cleanup(loc));
  await db.init({ filePath: loc.filePath });

  const bookId = createBook('撤回修正与审计测试');
  const volId = db.run("INSERT INTO volumes (book_id, title, sort_order) VALUES (?, '卷一', 1)", [bookId]).lastInsertRowid;
  const ch1 = createChapter(bookId, volId, '第一章', 1);
  const ch2 = createChapter(bookId, volId, '第二章', 2);
  const charA = characters.createCharacter(bookId, { name: '陆尘', role: '主角' }).character;
  const charB = characters.createCharacter(bookId, { name: '苏晚', role: '盟友' }).character;

  // 1. Proposal witness-only edit increments revision and updates content_hash
  const p = proposals.createProposal(bookId, {
    title: '密室会谈',
    chapter_id: ch1,
    story_time_order: 10,
    witnesses: [{ character_id: charA.id, witness_role: 'direct', visibility: 'public' }],
    changes: [{
      change_kind: 'belief_update',
      character_id: charA.id,
      fact_key: 'fact:cipher',
      status: 'known',
      belief_claim: '得知密文规律',
      effective_chapter_id: ch1,
      story_time_order: 10,
    }],
  });
  const hash1 = p.content_hash;
  const pUpdated = proposals.updateProposal(bookId, p.id, {
    witnesses: [
      { character_id: charA.id, witness_role: 'direct', visibility: 'public' },
      { character_id: charB.id, witness_role: 'overheard', visibility: 'covert' },
    ],
  });
  assert.equal(pUpdated.revision, 2, 'witness-only edit must increment proposal revision');
  assert.notEqual(pUpdated.content_hash, hash1, 'witness-only edit must update content_hash');
  assert.equal(proposals.listProposalRevisions(bookId, p.id).length, 2);

  // Accept proposal -> projects belief + witnesses + advances watermark
  const accepted = proposals.acceptProposal(bookId, p.id);
  assert.equal(epistemic.listBeliefs(bookId, { character_id: charA.id }).length, 1);
  assert.equal(epistemic.listWitnesses(bookId, { event_id: accepted.event_id }).length, 2);

  // 2. Out-of-order flashback belief_update (earlier story_time_order=5 committed after sto=10)
  storyLedger.commitEvent(bookId, {
    title: '回忆：早年误判',
    chapter_id: ch2,
    story_time_order: 5,
    changes: [{
      change_kind: 'belief_update',
      character_id: charA.id,
      fact_key: 'fact:cipher',
      status: 'false_belief',
      belief_claim: '回忆中曾以为密文是废纸',
      effective_chapter_id: ch2,
      story_time_order: 5,
    }],
  });
  // Latest chronological belief at sto=10 must still be 'known' (version 2), while sto=5 is version 1
  const hist = epistemic.listBeliefHistory(bookId, { character_id: charA.id, fact_key: 'fact:cipher' });
  assert.equal(hist.length, 2);
  assert.equal(hist[0].status, 'false_belief');
  assert.equal(hist[0].version, 1);
  assert.equal(hist[1].status, 'known');
  assert.equal(hist[1].version, 2);

  // 3. stateAudit integrity: clean -> corrupt -> detect -> rebuild -> clean
  const auditClean = stateAudit.auditCharacterStates(bookId);
  assert.equal(
    auditClean.items.filter(i => i.type === 'belief_projection_mismatch').length,
    0,
    'healthy belief ledger must have 0 belief_projection_mismatch issues'
  );
  // Corrupt character_beliefs directly
  db.run(
    "UPDATE character_beliefs SET status = 'unknown' WHERE book_id = ? AND character_id = ? AND version = 2",
    [bookId, charA.id]
  );
  const auditCorrupt = stateAudit.auditCharacterStates(bookId);
  assert.ok(
    auditCorrupt.items.some(i => i.type === 'belief_projection_mismatch'),
    'stateAudit must detect manual belief projection drift'
  );
  storyLedger.rebuildProjections(bookId);
  const auditFixed = stateAudit.auditCharacterStates(bookId);
  assert.equal(
    auditFixed.items.filter(i => i.type === 'belief_projection_mismatch').length,
    0,
    'rebuildProjections must repair belief projection drift'
  );

  // 4. Retract accepted event -> zero ghost witnesses or beliefs from that event
  storyLedger.retractEvent(bookId, accepted.event_id, { reason: '推翻密室会谈设定' });
  assert.equal(epistemic.listWitnesses(bookId, { event_id: accepted.event_id }).length, 0, 'retracted event must leave zero witnesses');
  const postRetractBeliefs = epistemic.listBeliefs(bookId, { character_id: charA.id, fact_key: 'fact:cipher' });
  assert.equal(postRetractBeliefs.length, 1);
  assert.equal(postRetractBeliefs[0].status, 'false_belief', 'retracted reveal belief must vanish');
  assert.equal(
    stateAudit.auditCharacterStates(bookId).items.filter(i => i.type === 'belief_projection_mismatch').length,
    0
  );
});

test('second-order ToM domain: POV isolation, epistemic gaps, dramatic irony, matrix provenance, and mutual reveal', async t => {
  const loc = createTempDbPath();
  t.after(() => cleanup(loc));
  await db.init({ filePath: loc.filePath });

  const bookId = createBook('二阶心智理论测试');
  const volId = db.run("INSERT INTO volumes (book_id, title, sort_order) VALUES (?, '卷一', 1)", [bookId]).lastInsertRowid;
  const ch1 = createChapter(bookId, volId, '第一章', 1);
  const ch2 = createChapter(bookId, volId, '第二章', 2);
  const charA = characters.createCharacter(bookId, { name: '沈清', role: '主角' }).character;
  const charB = characters.createCharacter(bookId, { name: '顾寒', role: '盟友' }).character;

  // Secret event overheard covertly by B in ch1
  const secretEv = storyLedger.commitEvent(bookId, {
    title: '密谋换药',
    chapter_id: ch1,
    story_time_order: 10,
    witnesses: [
      { character_id: charA.id, witness_role: 'direct', visibility: 'public' },
      { character_id: charB.id, witness_role: 'overheard', visibility: 'covert' },
    ],
    changes: [
      {
        change_kind: 'belief_update',
        character_id: charA.id,
        fact_key: 'fact:poisoned_tea',
        status: 'known',
        belief_claim: '茶里下了断魂散',
        secret_keywords: ['断魂散'],
        effective_chapter_id: ch1,
        story_time_order: 10,
      },
      {
        change_kind: 'belief_update',
        character_id: charB.id,
        fact_key: 'fact:poisoned_tea',
        status: 'known',
        belief_claim: '偷听到茶里下了断魂散',
        effective_chapter_id: ch1,
        story_time_order: 10,
      },
    ],
  }).event;

  // A falsely believes B does NOT know about poisoned_tea (2nd-order belief)
  epistemic.upsertSecondOrderBelief(bookId, {
    character_id: charA.id,
    about_character_id: charB.id,
    fact_key: 'fact:poisoned_tea',
    attributed_status: 'unknown',
    belief_claim: '沈清以为顾寒毫不知情',
    effective_chapter_id: ch1,
    story_time_order: 10,
  });

  // Mutual ignorance fact
  epistemic.upsertBelief(bookId, {
    character_id: charA.id,
    fact_key: 'fact:hidden_heir',
    status: 'unknown',
    belief_claim: '不知道真实继承人',
    effective_chapter_id: ch1,
    story_time_order: 10,
  });
  epistemic.upsertBelief(bookId, {
    character_id: charB.id,
    fact_key: 'fact:hidden_heir',
    status: 'false_belief',
    belief_claim: '误以为大皇子是继承人',
    effective_chapter_id: ch1,
    story_time_order: 10,
  });

  // 1. getViewerEpistemicState partitions 1st-order vs secondOrderBeliefs without leaking B's private beliefs
  const povA = epistemic.getViewerEpistemicState(bookId, charA.id, { chapterId: ch1 });
  assert.equal(povA.allBeliefs.every(b => b.belief_order === 1), true, '1st-order arrays must only contain belief_order=1');
  assert.equal(povA.secondOrderBeliefs.length, 1);
  assert.equal(povA.secondOrderBeliefs[0].about_character_id, charB.id);
  assert.equal(povA.secondOrderBeliefs[0].attributed_status, 'unknown');

  // 2. computeEpistemicGap & computeDramaticIrony
  const gapReport = epistemic.computeEpistemicGap(bookId, { chapter_id: ch1 });
  const gaps = Array.isArray(gapReport) ? gapReport : (gapReport.gaps || []);
  assert.ok(
    gaps.some(g => g.gap_type === 'false_second_order_attribution' && g.fact_key === 'fact:poisoned_tea' && g.holder_character_id === charA.id && g.about_character_id === charB.id),
    'must detect false 2nd-order attribution'
  );
  assert.ok(
    gaps.some(g => g.gap_type === 'mutual_ignorance' && g.fact_key === 'fact:hidden_heir'),
    'must detect mutual ignorance'
  );
  const irony = epistemic.computeDramaticIrony(bookId, { chapter_id: ch1 });
  assert.ok(irony.summary.false_second_order_attribution >= 1);
  assert.ok(irony.summary.mutual_ignorance >= 1);

  // 3. Upgraded getKnowledgeMatrix includes provenance + second_order + gaps
  const matrix = epistemic.getKnowledgeMatrix(bookId, {
    chapter_id: ch1,
    include_second_order: true,
    include_gaps: true,
  });
  const teaFact = matrix.facts.find(f => f.fact_key === 'fact:poisoned_tea');
  assert.ok(teaFact);
  const cellA = teaFact.states[charA.id];
  assert.equal(cellA.version, 1);
  assert.equal(cellA.effective_chapter_id, ch1);
  assert.equal(cellA.story_time_order, 10);
  assert.ok(cellA.last_event_id > 0);
  assert.deepEqual(cellA.secret_keywords, ['断魂散']);
  assert.equal(matrix.second_order_beliefs.length, 1);
  assert.ok((matrix.epistemic_gaps.gaps || matrix.epistemic_gaps).length >= 2);

  // 4. Mutual revealFactToCharacter in ch2 creates revealed 1st-order belief + reciprocal 2nd-order beliefs via ledger
  const revealRes = epistemic.revealFactToCharacter(bookId, {
    character_id: charB.id,
    revealer_character_id: charA.id,
    mutual_knowledge: true,
    fact_key: 'fact:hidden_heir',
    subject_kind: 'fact',
    subject_ref: 'hidden_heir',
    chapter_id: ch2,
    story_time_order: 20,
    belief_claim: '沈清坦白了真实继承人的身份',
    event_id: secretEv.id,
  });
  assert.ok(revealRes.event_id > 0, 'reveal must execute via ledger event');
  assert.equal(revealRes.belief.status, 'known');
  assert.equal(revealRes.belief.revision_reason, 'revealed');
  assert.equal(revealRes.belief.source_character_id, charA.id);
  assert.equal(revealRes.second_order_beliefs.length, 2, 'mutual reveal must create reciprocal 2nd-order beliefs');
  const tomAtCh2 = epistemic.getSecondOrderBeliefs(bookId, { fact_key: 'fact:hidden_heir', as_of_chapter_id: ch2 });
  assert.equal(tomAtCh2.length, 2);
  assert.ok(tomAtCh2.every(b => b.attributed_status === 'known'));
});

test('zero-bypass epistemic REST routes (ledger + proposal mode) and belief:<id> evidence anchor resolution', async t => {
  const loc = createTempDbPath();
  t.after(() => cleanup(loc));
  await db.init({ filePath: loc.filePath });

  const { server, baseUrl } = await startServer();
  t.after(() => new Promise(resolve => server.close(resolve)));

  const bookId = createBook('零旁路REST接口测试');
  const volId = db.run("INSERT INTO volumes (book_id, title, sort_order) VALUES (?, '卷一', 1)", [bookId]).lastInsertRowid;
  const ch1 = createChapter(bookId, volId, '第一章', 1);
  const ch2 = createChapter(bookId, volId, '第二章', 2);
  const charA = characters.createCharacter(bookId, { name: '白羽', role: '主角' }).character;
  const charB = characters.createCharacter(bookId, { name: '青岚', role: '同伴' }).character;

  // 1. POST /beliefs with mode='proposal' stages proposal without mutating canon
  const stagedBelief = await reqJson(baseUrl, 'POST', `/api/books/${bookId}/epistemic/beliefs`, {
    mode: 'proposal',
    character_id: charA.id,
    fact_key: 'fact:staged_only',
    status: 'known',
    belief_claim: '暂存认知，不应直接入正典',
    effective_chapter_id: ch1,
  });
  assert.equal(stagedBelief.status, 201);
  assert.equal(stagedBelief.json.staged, true);
  assert.equal(stagedBelief.json.proposal.status, 'pending');
  assert.equal(epistemic.listBeliefs(bookId, { fact_key: 'fact:staged_only' }).length, 0, 'proposal mode must not mutate canon');

  // 2. POST /beliefs default mode commits via ledger (origin='manual') and returns event_id
  const committedBelief = await reqJson(baseUrl, 'POST', `/api/books/${bookId}/epistemic/beliefs`, {
    character_id: charA.id,
    fact_key: 'fact:canon_secret',
    status: 'known',
    belief_claim: '青铜匣里藏着星图',
    secret_keywords: ['星图'],
    effective_chapter_id: ch2,
    story_time_order: 20,
    revision_reason: 'discovered',
  });
  assert.equal(committedBelief.status, 201);
  assert.ok(committedBelief.json.event_id > 0, 'manual belief write must create ledger event');
  assert.equal(committedBelief.json.belief.last_event_id, committedBelief.json.event_id);

  // 3. POST & GET /second-order
  const tomRes = await reqJson(baseUrl, 'POST', `/api/books/${bookId}/epistemic/second-order`, {
    character_id: charA.id,
    about_character_id: charB.id,
    fact_key: 'fact:canon_secret',
    attributed_status: 'unknown',
    belief_claim: '白羽以为青岚不知道星图',
    effective_chapter_id: ch2,
    story_time_order: 20,
  });
  assert.equal(tomRes.status, 201);
  assert.ok(tomRes.json.event_id > 0);
  const tomList = await reqJson(baseUrl, 'GET', `/api/books/${bookId}/epistemic/second-order?character_id=${charA.id}`);
  assert.equal(tomList.status, 200);
  assert.equal(tomList.json.items.length, 1);

  // 4. GET /beliefs/history, /gaps, /dramatic-irony
  const histRes = await reqJson(baseUrl, 'GET', `/api/books/${bookId}/epistemic/beliefs/history?character_id=${charA.id}&fact_key=fact:canon_secret`);
  assert.equal(histRes.status, 200);
  assert.ok((histRes.json.items || histRes.json.history || []).length >= 1);

  const gapsRes = await reqJson(baseUrl, 'GET', `/api/books/${bookId}/epistemic/gaps?chapter_id=${ch2}`);
  assert.equal(gapsRes.status, 200);
  assert.ok(Array.isArray(gapsRes.json.gaps));

  const ironyRes = await reqJson(baseUrl, 'GET', `/api/books/${bookId}/epistemic/dramatic-irony?chapter_id=${ch2}`);
  assert.equal(ironyRes.status, 200);
  assert.ok(ironyRes.json.summary || (ironyRes.json.dramatic_irony && ironyRes.json.dramatic_irony.summary));

  // 5. POST /disclosure-check forwards chapter_id, story_time_order, audience_character_ids
  const checkRes = await reqJson(baseUrl, 'POST', `/api/books/${bookId}/epistemic/disclosure-check`, {
    viewer_character_id: charA.id,
    text: '青岚，你看这幅星图就在青铜匣里。',
    chapter_id: ch2,
    story_time_order: 20,
    audience_character_ids: [charB.id],
  });
  assert.equal(checkRes.status, 200);
  assert.equal(checkRes.json.passed, false, 'interlocutor concealment must block revealing secret to unaware listener');
  assert.ok(checkRes.json.violations.some(v => v.violationType === 'interlocutor_concealment' && v.targetCharacterId === charB.id));

  // 6. belief:<id> evidence anchor prioritizes effective_chapter_id (ch2) over updated_chapter_id (ch1) and returns ToM metadata
  const beliefId = tomRes.json.belief.id;
  db.run('UPDATE character_beliefs SET updated_chapter_id = ? WHERE id = ?', [ch1, beliefId]);
  const anchorAtCh1 = await reqJson(
    baseUrl,
    'GET',
    `/api/books/${bookId}/evidence/anchors/${encodeURIComponent(`belief:${beliefId}`)}?chapterId=${ch1}`
  );
  assert.equal(anchorAtCh1.status, 404, 'anchor must enforce effective_chapter_id (ch2) > updated_chapter_id (ch1)');
  const anchorAtCh2 = await reqJson(
    baseUrl,
    'GET',
    `/api/books/${bookId}/evidence/anchors/${encodeURIComponent(`belief:${beliefId}`)}?chapterId=${ch2}`
  );
  assert.equal(anchorAtCh2.status, 200);
  assert.equal(anchorAtCh2.json.metadata.effectiveChapterId, ch2);
  assert.equal(anchorAtCh2.json.metadata.beliefOrder, 2);
  assert.equal(anchorAtCh2.json.metadata.aboutCharacterId, charB.id);
  assert.equal(anchorAtCh2.json.metadata.attributedStatus, 'unknown');
  assert.equal(anchorAtCh2.json.metadata.version, 1);

  // 7. DELETE /beliefs/:id via ledger
  const delRes = await reqJson(baseUrl, 'DELETE', `/api/books/${bookId}/epistemic/beliefs/${beliefId}`);
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.deleted, true);
  assert.ok(delRes.json.event_id > 0);
});

test('interlocutor-aware disclosureGate: flashback storyTimeOrder gating, concealment, LLM ToM check, and leak-free rewrite feedback', async t => {
  const loc = createTempDbPath();
  t.after(() => cleanup(loc));
  await db.init({ filePath: loc.filePath });

  const bookId = createBook('对白披露门禁测试');
  const volId = db.run("INSERT INTO volumes (book_id, title, sort_order) VALUES (?, '卷一', 1)", [bookId]).lastInsertRowid;
  const ch1 = createChapter(bookId, volId, '第一章', 1);
  const ch2 = createChapter(bookId, volId, '第二章', 2);
  const charA = characters.createCharacter(bookId, { name: '沈墨', role: '主角' }).character;
  const charB = characters.createCharacter(bookId, { name: '顾柔', role: '同伴' }).character;

  // Ch1 (sto=10): A does NOT know about 苍穹密令
  epistemic.upsertBelief(bookId, {
    character_id: charA.id,
    fact_key: 'fact:sky_decree',
    status: 'unknown',
    belief_claim: '不知道苍穹密令',
    secret_keywords: ['苍穹密令'],
    effective_chapter_id: ch1,
    story_time_order: 10,
  });
  // Ch2 (sto=20): A learns about 苍穹密令, while B still does not know
  epistemic.upsertBelief(bookId, {
    character_id: charA.id,
    fact_key: 'fact:sky_decree',
    status: 'known',
    belief_claim: '得知苍穹密令的真相',
    secret_keywords: ['苍穹密令'],
    effective_chapter_id: ch2,
    story_time_order: 20,
  });
  epistemic.upsertBelief(bookId, {
    character_id: charB.id,
    fact_key: 'fact:sky_decree',
    status: 'unknown',
    belief_claim: '顾柔不知苍穹密令',
    secret_keywords: ['苍穹密令'],
    effective_chapter_id: ch2,
    story_time_order: 20,
  });
  // A also holds a false belief in ch2
  const falseBeliefRow = epistemic.upsertBelief(bookId, {
    character_id: charA.id,
    fact_key: 'fact:b_trust',
    status: 'false_belief',
    belief_claim: '深信顾柔从未见过密使',
    effective_chapter_id: ch2,
    story_time_order: 20,
  });

  // 1. Flashback storyTimeOrder=10 on ch2 must gate 苍穹密令 as first_order_leak
  const flashbackCheck = await disclosureGate.verifyDisclosure(bookId, charA.id, '我早就知道苍穹密令的秘密。', {
    chapterId: ch2,
    storyTimeOrder: 10,
  });
  assert.equal(flashbackCheck.passed, false);
  assert.ok(flashbackCheck.violations.some(v => v.violationType === 'first_order_leak'));

  // 2. Present time (sto=20) speaking to unaware listener B -> interlocutor_concealment
  const concealmentCheck = await disclosureGate.verifyDisclosure(bookId, charA.id, '顾柔，苍穹密令其实在我手里。', {
    chapterId: ch2,
    storyTimeOrder: 20,
    listenerCharacterIds: [charB.id],
  });
  assert.equal(concealmentCheck.passed, false);
  assert.ok(
    concealmentCheck.violations.some(v => v.violationType === 'interlocutor_concealment' && v.targetCharacterId === charB.id)
  );

  // 3. LLM semantic verifier receives speaker_false_beliefs & listeners and returns false_belief_contradiction
  let capturedLlmPayload = null;
  const llmCheck = await disclosureGate.verifyDisclosure(bookId, charA.id, '我知道你昨晚见过密使。', {
    chapterId: ch2,
    storyTimeOrder: 20,
    listenerCharacterIds: [charB.id],
    llmVerifier: async (_messages, payload) => {
      capturedLlmPayload = payload;
      return {
        leaked: true,
        violations: [{
          factId: `belief:${falseBeliefRow.id}`,
          violationType: 'false_belief_contradiction',
          targetCharacterId: charB.id,
          reason: '发言人与自身错误认知矛盾',
        }],
      };
    },
  });
  assert.ok(capturedLlmPayload, 'LLM verifier must be called');
  assert.ok(Array.isArray(capturedLlmPayload.speaker_false_beliefs) && capturedLlmPayload.speaker_false_beliefs.length >= 1);
  assert.ok(Array.isArray(capturedLlmPayload.listeners) && capturedLlmPayload.listeners.some(l => l.characterId === charB.id));
  assert.equal(llmCheck.passed, false);
  assert.equal(llmCheck.violations[0].violationType, 'false_belief_contradiction');

  // 4. gateAndRewrite feedback never leaks secret keyword '苍穹密令'
  let capturedFeedback = '';
  let attemptCount = 0;
  const rewriteRes = await disclosureGate.gateAndRewrite({
    bookId,
    viewerCharacterId: charA.id,
    chapterId: ch2,
    storyTimeOrder: 10,
    maxRetries: 1,
    generateFn: async feedback => {
      attemptCount += 1;
      if (attemptCount === 1) return '我早就知道苍穹密令的秘密。';
      capturedFeedback = String(feedback || '');
      return '此事我还一无所知，先看看再说。';
    },
  });
  assert.equal(rewriteRes.accepted, true);
  assert.equal(attemptCount, 2);
  assert.equal(capturedFeedback.includes('苍穹密令'), false, 'rewrite feedback must NEVER leak secret keyword text');
  assert.ok(capturedFeedback.includes('first_order_leak'), 'rewrite feedback should cite violationType');
});
