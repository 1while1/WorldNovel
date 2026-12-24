const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, createTempLocation, createLegacySeed, cleanup } = require('./helpers/temp-db');
const migration = require('../server/migrations/001-character-hub');
const { MIGRATIONS, MIGRATION_FILES } = require('../server/migrations');

test('character_hub_v1 migrates legacy data, seeds definitions, and creates one backup', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));

  await db.init({ filePath: location.filePath });

  assert.deepEqual(
    db.all("SELECT version FROM schema_versions ORDER BY version"),
    [
      { version: 'action_recovery_v1' },
      { version: 'agent_runs_v1' },
      { version: 'ai_style_samples_v1' },
      { version: 'backfill_jobs_persistence_v1' },
      { version: 'bitemporal_scenes_branches_v1' },
      { version: 'book_summary_propagation_v1' },
      { version: 'chapter_recycle_v1' },
      { version: 'chapter_revision_v1' },
      { version: 'chapter_versions_fk_v1' },
      { version: 'character_hub_v1' },
      { version: 'character_setup_mental_state_proactive_v1' },
      { version: 'chat_actions_lifecycle_v1' },
      { version: 'chat_actions_persistence_v1' },
      { version: 'conversations_v1' },
      { version: 'core_fk_indexes_v1' },
      { version: 'corpus_tables_v1' },
      { version: 'embedding_runtime_q8_v1' },
      { version: 'entity_event_ontology_v1' },
      { version: 'epistemic_beliefs_v1' },
      { version: 'epistemic_ledger_and_tom_v1' },
      { version: 'hybrid_rag_fts5_v1' },
      { version: 'ledger_repair_v1' },
      { version: 'llm_call_conversations_v1' },
      { version: 'llm_call_parts_v1' },
      { version: 'llm_call_schema_v1' },
      { version: 'llm_observability_v1' },
      { version: 'message_source_v1' },
      { version: 'message_tools_persistence_v1' },
      { version: 'messages_book_index_v1' },
      { version: 'persistent_graph_cache_v1' },
      { version: 'planning_handoffs_v1' },
      { version: 'polish_history_fk_v1' },
      { version: 'proposal_discard_ledger_v1' },
      { version: 'proposal_governance_v1' },
      { version: 'proposal_ontology_staging_v1' },
      { version: 'read_evidence_v1' },
      { version: 'relock_pending_v1' },
      { version: 'simulation_bdi_beats_renders_v1' },
      { version: 'simulation_offscreen_enabled_v1' },
      { version: 'simulation_sessions_v1' },
      { version: 'simulation_storylines_and_verifications_v1' },
      { version: 'simulation_world_state_persistence_v1' },
      { version: 'social_propagation_offscreen_longrun_v1' },
      { version: 'style_packs_v1' },
      { version: 'style_rules_general_v1' },
      { version: 'temporal_belief_versioning_v1' },
      { version: 'token_budget_observability_v1' },
      { version: 'volume_summary_propagation_v1' },
      { version: 'world_clock_adjudication_causality_v1' },
      { version: 'world_entity_links_v1' },
      { version: 'writer_cards_v1' },
    ]
  );
  const tables = new Set(db.all("SELECT name FROM sqlite_master WHERE type='table'").map(row => row.name));
  for (const name of [
    'character_aliases',
    'state_field_definitions',
    'relation_type_definitions',
    'story_events',
    'story_event_changes',
    'character_state_values',
    'character_relations',
    'event_proposals',
    'event_proposal_changes',
    'story_threads',
    'advisor_sessions',
    'projection_watermarks',
    'sidebar_preferences',
    'tool_audit_logs',
    'proposal_discards',
    'world_entities',
    'world_entity_links',
    'entity_field_definitions',
    'entity_state_values',
    'world_rules',
    'scenes',
    'timeline_branches',
    'branch_event_tombstones',
    'event_causal_edges',
    'event_witnesses',
    'character_beliefs',
    'simulation_sessions',
    'simulation_turns',
    'simulation_character_states',
    'simulation_renders',
    'simulation_storylines',
    'simulation_render_verifications',
    'graph_nodes',
    'graph_edges',
    'graph_meta',
    'character_worldbuilding_profiles',
    'character_mental_states',
    'character_commitments',
    'character_plan_revisions',
    'simulation_counterfactual_diffs',
    'world_clocks',
    'scheduled_events',
    'scheduled_event_runs',
    'action_execution_snapshots',
    'causal_propagation_runs',
    'branch_causal_invalidations',
    'epistemic_transmissions',
    'actor_evolution_profiles',
    'offscreen_events',
    'offscreen_clues',
    'offscreen_watermarks',
    'simulation_checkpoints',
    'simulation_action_ledger',
    'simulation_llm_cassettes',
  ]) {
    assert.equal(tables.has(name), true, `missing table ${name}`);
  }

  assert.equal(
    db.get('SELECT COUNT(*) AS n FROM state_field_definitions WHERE book_id = ?', [location.bookId]).n,
    8
  );
  assert.equal(
    db.get('SELECT COUNT(*) AS n FROM relation_type_definitions WHERE book_id = ?', [location.bookId]).n,
    11
  );
  assert.deepEqual(
    db.get(
      'SELECT alias, alias_type, is_primary FROM character_aliases WHERE character_id = ?',
      [location.characterId]
    ),
    { alias: '角辰', alias_type: 'primary', is_primary: 1 }
  );
  assert.equal(db.get('SELECT COUNT(*) AS n FROM embeddings').n, 0);

  const backups = fs.readdirSync(path.join(location.dir, 'backups'));
  assert.equal(backups.length, 1);
  assert.ok(fs.statSync(path.join(location.dir, 'backups', backups[0])).size > 0);
});

test('transaction rolls back every write and rejects async callbacks', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  assert.throws(() => db.transaction(() => {
    db.run("INSERT INTO books (title) VALUES ('会回滚')");
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM books').n, 0);

  assert.throws(
    () => db.transaction(async () => 'not allowed'),
    /必须是同步函数/
  );
  assert.equal(db.get('SELECT COUNT(*) AS n FROM books').n, 0);
});

test('migration is idempotent and seedBook initializes books created later', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  db.close();
  await db.init({ filePath: location.filePath });

  assert.equal(db.get('SELECT COUNT(*) AS n FROM schema_versions').n, 51);
  assert.equal(
    db.get('SELECT COUNT(*) AS n FROM state_field_definitions WHERE book_id = ?', [location.bookId]).n,
    8
  );
  assert.equal(fs.readdirSync(path.join(location.dir, 'backups')).length, 1);

  const newBookId = db.run("INSERT INTO books (title) VALUES ('新书')").lastInsertRowid;
  db.transaction(() => migration.seedBook(db, newBookId));
  assert.equal(
    db.get('SELECT COUNT(*) AS n FROM state_field_definitions WHERE book_id = ?', [newBookId]).n,
    8
  );
  assert.equal(
    db.get('SELECT COUNT(*) AS n FROM projection_watermarks WHERE book_id = ?', [newBookId]).n,
    4
  );
});

// 迁移注册表不变量（G2 独立审查 P2-1）：index.js 末尾按位置把 MIGRATIONS[i] 与
// MIGRATION_FILES[i] 配对计算 contentChecksum，执行序一旦与文件列表不同序，每个迁移
// 记录的就是别人文件的哈希、A9「文件被应用后改动」漂移告警错乱。2a4eb2b 曾把
// agentRunsV1 放 MIGRATIONS[1]、文件却在末尾，实测 25/26 错位。此测试让错位不可再发生。
test('迁移注册表不变量：执行序与文件列表同序、checksum 配对自洽、依赖约束成立', () => {
  assert.equal(MIGRATIONS.length, MIGRATION_FILES.length, '两个数组长度必须一致');
  const versions = MIGRATIONS.map(m => m.version);
  const fileVersions = MIGRATION_FILES.map(
    f => require(path.join(__dirname, '..', 'server', 'migrations', f)).version
  );
  assert.deepEqual(versions, fileVersions, 'MIGRATIONS 顺序必须与 MIGRATION_FILES 按 version 字母序一致');
  // 文件列表自身按编号字母序（ORDER BY version 的库内断言见首个测试；此处防手滑调换）
  assert.deepEqual(MIGRATION_FILES, [...MIGRATION_FILES].sort(), '文件列表必须按文件编号序');

  for (let i = 0; i < MIGRATION_FILES.length; i++) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'migrations', MIGRATION_FILES[i]));
    const expected = 'sha256:' + crypto.createHash('sha256').update(source).digest('hex');
    assert.equal(
      MIGRATIONS[i].contentChecksum, expected,
      `${MIGRATION_FILES[i]} 的 contentChecksum 与自身文件内容不符（索引错位）`
    );
  }

  // 依赖约束：027-action-recovery 重建 chat_actions，必须排在 016 后形态之后
  assert.ok(
    versions.indexOf('action_recovery_v1') > versions.indexOf('chat_actions_lifecycle_v1'),
    '027-action-recovery 必须在 016-chat-actions-lifecycle 之后执行'
  );
  // 026-agent-runs 只引用 books（001 建立），不得排在 001 之前
  assert.ok(
    versions.indexOf('agent_runs_v1') > versions.indexOf('character_hub_v1'),
    '026-agent-runs 依赖 001 建立的 books 表'
  );
  // 029-planning-handoffs 的 planning_notes/handoffs 引用 conversations（028 建立）
  assert.ok(
    versions.indexOf('planning_handoffs_v1') > versions.indexOf('conversations_v1'),
    '029-planning-handoffs 依赖 028 建立的 conversations 表'
  );
  // 035-core-fk-indexes 必须在 034 重建 story_event_changes/event_proposal_changes 之后执行
  assert.ok(
    versions.indexOf('core_fk_indexes_v1') > versions.indexOf('entity_event_ontology_v1'),
    '035-core-fk-indexes 必须在 034-entity-event-ontology 之后执行'
  );
  // 036-bitemporal-scenes-branches 依赖 034 的 world_entities 且排在 035 之后
  assert.ok(
    versions.indexOf('bitemporal_scenes_branches_v1') > versions.indexOf('core_fk_indexes_v1'),
    '036-bitemporal-scenes-branches 必须在 035-core-fk-indexes 之后执行'
  );
  // 037-epistemic-beliefs 排在 036 之后
  assert.ok(
    versions.indexOf('epistemic_beliefs_v1') > versions.indexOf('bitemporal_scenes_branches_v1'),
    '037-epistemic-beliefs 必须在 036-bitemporal-scenes-branches 之后执行'
  );
});

test('polish_history_fk_v1 重建表并清掉历史孤儿行（迁移 010）', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  // 先造一个「迁移前」的旧库：polish_history 无外键（旧 schema 形态），含 2 行存活 + 1 行孤儿
  await db.init({ filePath: location.filePath, migrateVersions: false });
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['旧书']).lastInsertRowid;
  const ch1 = db.run("INSERT INTO chapters (book_id, title, content) VALUES (?, ?, '正文')", [bookId, '第一章']).lastInsertRowid;
  db.exec(`
    DROP TABLE polish_history;
    CREATE TABLE polish_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chapter_id INTEGER NOT NULL,
      scope TEXT DEFAULT 'chapter',
      original TEXT DEFAULT '',
      polished TEXT DEFAULT '',
      requirement TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
  `);
  db.run('INSERT INTO polish_history (chapter_id, polished) VALUES (?, ?)', [ch1, '存活行一']);
  db.run('INSERT INTO polish_history (chapter_id, polished) VALUES (?, ?)', [ch1, '存活行二']);
  db.run('INSERT INTO polish_history (chapter_id, polished) VALUES (999999, ?)', '孤儿行');
  db.save();
  db.close();

  // 正常 init（带迁移）→ migration 010 重建：孤儿不拷贝，存活行保留，外键就位
  await db.init({ filePath: location.filePath });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM polish_history').n, 2, '孤儿行应被清掉，存活行保留');
  const fk = db.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='polish_history'");
  assert.ok(/REFERENCES chapters\(id\) ON DELETE CASCADE/.test(fk.sql), '重建后应带级联外键');
  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM schema_versions WHERE version = 'polish_history_fk_v1'").n, 1
  );
});

test('proposal_governance_v1 扩展提案治理列并新建留痕/抽取覆盖表', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const proposalCols = new Set(db.all('PRAGMA table_info(event_proposals)').map(c => c.name));
  for (const col of [
    'supersedes_event_id', 'created_by', 'created_via', 'created_session_id',
    'created_model', 'revision', 'content_hash', 'review_requested_by', 'reviewed_by',
  ]) {
    assert.equal(proposalCols.has(col), true, `event_proposals 缺列 ${col}`);
  }
  const auditCols = new Set(db.all('PRAGMA table_info(tool_audit_logs)').map(c => c.name));
  for (const col of ['requested_by', 'args_json', 'target_revision', 'result_entity_ids', 'error_details']) {
    assert.equal(auditCols.has(col), true, `tool_audit_logs 缺列 ${col}`);
  }
  const tables = new Set(db.all("SELECT name FROM sqlite_master WHERE type='table'").map(r => r.name));
  assert.equal(tables.has('proposal_revisions'), true);
  assert.equal(tables.has('chapter_extraction_runs'), true);
  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM schema_versions WHERE version = 'proposal_governance_v1'").n, 1);
});

test('chat_actions_lifecycle_v1 重建表：旧行保留、新列与 superseded 状态就位（迁移 016）', async t => {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  // 先造「迁移前」的旧库：chat_actions 旧 schema（无 expiry_notified/superseded_by，CHECK 无 superseded）
  await db.init({ filePath: location.filePath, migrateVersions: false });
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['旧库书']).lastInsertRowid;
  db.exec(`
    DROP TABLE IF EXISTS chat_actions;
    CREATE TABLE chat_actions (
      id TEXT PRIMARY KEY,
      book_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      args_json TEXT NOT NULL DEFAULT '{}',
      args_hash TEXT NOT NULL,
      session_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL DEFAULT '',
      target_revision INTEGER,
      requested_by TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      summary TEXT NOT NULL DEFAULT '',
      impact_json TEXT NOT NULL DEFAULT '[]',
      result_json TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      settled_at INTEGER,
      used_at INTEGER,
      resume_done INTEGER NOT NULL DEFAULT 0,
      resume_message_id INTEGER,
      CHECK (status IN ('pending', 'executing', 'approved', 'rejected', 'failed', 'expired'))
    );
  `);
  db.run(
    `INSERT INTO chat_actions (id, book_id, name, args_json, args_hash, session_id, status, created_at, expires_at, settled_at)
     VALUES ('c_old_pending', ?, 'create_chapter', '{"title":"第七章"}', 'h1', ?, 'pending', 1, 2, NULL),
            ('c_old_approved', ?, 'append_chapter', '{"chapterId":1,"text":"x"}', 'h2', ?, 'approved', 1, 2, 3)`,
    [bookId, `book:${bookId}`, bookId, `book:${bookId}`]
  );
  db.save();
  db.close();

  // 正常 init（带迁移）→ 016 重建表：旧行原样保留，新列取默认值
  await db.init({ filePath: location.filePath });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM chat_actions').n, 2, '重建表不得丢旧行');
  const cols = new Set(db.all('PRAGMA table_info(chat_actions)').map(c => c.name));
  assert.equal(cols.has('expiry_notified'), true);
  assert.equal(cols.has('superseded_by'), true);
  const pending = db.get("SELECT * FROM chat_actions WHERE id = 'c_old_pending'");
  assert.equal(pending.status, 'pending');
  assert.equal(pending.expiry_notified, 0, '新列取默认值');
  assert.equal(pending.superseded_by, null);
  assert.equal(pending.args_json, '{"title":"第七章"}', '参数原样保留');
  assert.equal(db.get("SELECT status FROM chat_actions WHERE id = 'c_old_approved'").status, 'approved');
  // 新 CHECK 接受 superseded（旧表会拒绝）
  db.run("UPDATE chat_actions SET status = 'superseded', superseded_by = 'c_new' WHERE id = 'c_old_pending'");
  assert.equal(db.get("SELECT superseded_by FROM chat_actions WHERE id = 'c_old_pending'").superseded_by, 'c_new');
  // 索引重建
  assert.equal(
    db.get("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_chat_actions_book'").name,
    'idx_chat_actions_book'
  );
  // 幂等：再次 init（记录已存在）不重复重建、行数不变
  db.close();
  await db.init({ filePath: location.filePath });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM chat_actions').n, 2);
});

test('message_source_v1：messages 新增 source 列，历史行默认空串（迁移 017）', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const cols = new Set(db.all('PRAGMA table_info(messages)').map(c => c.name));
  assert.equal(cols.has('source'), true, 'messages 应有 source 列');
  const info = db.all('PRAGMA table_info(messages)').find(c => c.name === 'source');
  assert.equal(info.notnull, 1, 'source NOT NULL');
  assert.equal(String(info.dflt_value).includes("''"), true, "source 默认空串");
  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM schema_versions WHERE version = 'message_source_v1'").n, 1);
});

test('ai_style_samples_v1：错题库表就位，四态复核约束与去重索引生效（迁移 018）', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const cols = new Set(db.all('PRAGMA table_info(ai_style_samples)').map(c => c.name));
  for (const col of [
    'text', 'text_hash', 'verdict', 'detector', 'detector_conf', 'labels_ratio',
    'chapter_id', 'chapter_title_snapshot', 'chapter_revision', 'review_note', 'tags', 'seen_count',
  ]) {
    assert.equal(cols.has(col), true, `错题库缺列 ${col}`);
  }

  // 去重索引：同 hash 第二次插入必须失败（去重靠索引，不靠调用方自觉）
  const ins = (hash) => db.run(
    "INSERT INTO ai_style_samples (text, text_hash, verdict) VALUES ('句子', ?, 'pending')",
    [hash]
  );
  ins('hash-a');
  assert.throws(() => ins('hash-a'), /UNIQUE|constraint/i, '同 hash 必须被唯一索引挡住');

  // 四态约束：非法状态被 CHECK 拒绝
  assert.throws(
    () => db.run("UPDATE ai_style_samples SET verdict = 'maybe' WHERE text_hash = 'hash-a'"),
    /CHECK|constraint/i
  );
  db.run("UPDATE ai_style_samples SET verdict = 'human' WHERE text_hash = 'hash-a'");
  assert.equal(db.get("SELECT verdict FROM ai_style_samples WHERE text_hash = 'hash-a'").verdict, 'human');
});

test('style_packs_v1：风格包/规则表 + books.style_pack_id 就位，内置基础包已播种（迁移 019）', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const bookCols = new Set(db.all('PRAGMA table_info(books)').map(c => c.name));
  assert.equal(bookCols.has('style_pack_id'), true, 'books 应有 style_pack_id（本机制唯一耦合点）');

  const packCols = new Set(db.all('PRAGMA table_info(style_packs)').map(c => c.name));
  for (const col of ['name', 'kind', 'book_id', 'profile_json', 'source_refs', 'builtin', 'enabled']) {
    assert.equal(packCols.has(col), true, `style_packs 缺列 ${col}`);
  }
  const ruleCols = new Set(db.all('PRAGMA table_info(style_rules)').map(c => c.name));
  for (const col of ['pack_id', 'category', 'title', 'trigger', 'rule', 'good', 'bad', 'severity', 'source']) {
    assert.equal(ruleCols.has(col), true, `style_rules 缺列 ${col}`);
  }

  const basic = db.get("SELECT * FROM style_packs WHERE builtin = 1 AND kind = 'basic'");
  assert.ok(basic, '应播种内置基础包');
  assert.equal(basic.book_id, null, '基础包是全局包，book_id 为空');
  assert.ok(basic.profile_json.includes('stance'), '基础包应有文风指纹');
  assert.ok(
    db.get('SELECT COUNT(*) AS n FROM style_rules WHERE pack_id = ?', [basic.id]).n >= 10,
    '基础包应有足量规则条目'
  );
  // 每条规则都要有出处，规则条目拆分是数据工程，来源必须可追溯
  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM style_rules WHERE source = ''").n, 0,
    '规则条目必须标注来源'
  );

  // 级联：删包即删规则（不留孤儿）
  db.run('DELETE FROM style_packs WHERE id = ?', [basic.id]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM style_rules WHERE pack_id = ?', [basic.id]).n, 0);

  // 幂等：重复 init 不重复播种
  db.close();
  await db.init({ filePath: location.filePath });
  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM style_packs WHERE builtin = 1 AND kind = 'basic'").n, 0,
    '包已被删除时不应被重新播种（迁移只跑一次，符合迁移语义）'
  );
});

test('corpus_tables_v1：corpus 三表就位，外键级联与 CHECK 约束生效（迁移 023）', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const tables = new Set(db.all("SELECT name FROM sqlite_master WHERE type='table'").map(r => r.name));
  for (const name of ['corpus_sources', 'corpus_docs', 'distill_jobs']) {
    assert.equal(tables.has(name), true, `缺表 ${name}`);
  }
  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM schema_versions WHERE version = 'corpus_tables_v1'").n, 1);

  // 级联：删源集即删其下文件登记（不留孤儿；向量/正文在侧文件，主库只登记路径）
  const sid = db.run("INSERT INTO corpus_sources (author) VALUES ('测试作家')").lastInsertRowid;
  db.run(
    'INSERT INTO corpus_docs (source_id, work, path) VALUES (?, ?, ?)',
    [sid, '测试书', 'data/corpus/src-1/test.txt']
  );
  assert.equal(db.get('SELECT COUNT(*) AS n FROM corpus_docs WHERE source_id = ?', [sid]).n, 1);
  db.run('DELETE FROM corpus_sources WHERE id = ?', [sid]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM corpus_docs').n, 0, '删源集应级联删掉文件登记');

  // CHECK：非法 stage / status 必须被拒（distill_jobs 的阶段与状态是受限枚举）
  assert.throws(
    () => db.run("INSERT INTO distill_jobs (stage) VALUES ('bogus')"),
    /CHECK|constraint/i,
    '非法 stage 必须被 CHECK 挡住'
  );
  assert.throws(
    () => db.run("INSERT INTO distill_jobs (stage, status) VALUES ('mask', 'paused')"),
    /CHECK|constraint/i,
    '非法 status 必须被 CHECK 挡住'
  );
  // 合法值可插入（source_id 允许 NULL——全局任务不挂具体源集）
  const jobId = db.run("INSERT INTO distill_jobs (stage) VALUES ('fingerprint')").lastInsertRowid;
  assert.ok(jobId > 0);
  assert.equal(db.get('SELECT status FROM distill_jobs WHERE id = ?', [jobId]).status, 'pending');
});

test('planning_handoffs_v1：笔记/交接两表就位，草稿状态与级联在库层生效（迁移 029）', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const tables = new Set(db.all("SELECT name FROM sqlite_master WHERE type='table'").map(r => r.name));
  assert.equal(tables.has('planning_notes'), true, '缺表 planning_notes');
  assert.equal(tables.has('handoffs'), true, '缺表 handoffs');
  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM schema_versions WHERE version = 'planning_handoffs_v1'").n, 1);

  // 笔记：book_id 允许 NULL（global 会话），但状态只能是 draft
  const bookId = db.run("INSERT INTO books (title) VALUES ('迁移 029 书')").lastInsertRowid;
  const convId = 'notes-conv-1';
  db.run(
    `INSERT INTO conversations (id, kind, scope, book_id, title) VALUES (?, 'agent', 'book', ?, '讨论')`,
    [convId, bookId]
  );
  db.run(
    `INSERT INTO planning_notes (id, conversation_id, book_id, title, text)
     VALUES ('note-1', ?, ?, '标题', '正文'), ('note-2', ?, NULL, '全局笔记', '正文')`,
    [convId, bookId, convId]
  );
  assert.equal(db.get('SELECT revision, status FROM planning_notes WHERE id = ?', ['note-1']).revision, 1);
  assert.equal(db.get('SELECT status FROM planning_notes WHERE id = ?', ['note-2']).status, 'draft');
  assert.throws(
    () => db.run("UPDATE planning_notes SET status = 'accepted' WHERE id = 'note-1'"),
    /CHECK|constraint/i,
    '规划笔记没有正典效力：库层不接受 draft 以外的状态'
  );

  // 交接：status 受限枚举 + 删书级联（目标会话与书都清了，交接单不许留孤儿）
  const targetId = 'writing-conv-1';
  db.run(
    `INSERT INTO conversations (id, kind, scope, book_id, title) VALUES (?, 'writing', 'book', ?, '写作')`,
    [targetId, bookId]
  );
  db.run(
    `INSERT INTO handoffs (id, book_id, origin_conversation_id, target_conversation_id, text)
     VALUES ('h-1', ?, ?, ?, '草案')`,
    [bookId, convId, targetId]
  );
  assert.throws(
    () => db.run("UPDATE handoffs SET status = 'adopted' WHERE id = 'h-1'"),
    /CHECK|constraint/i,
    'handoffs.status 只接受 draft/accepted/cancelled'
  );
  db.run('DELETE FROM books WHERE id = ?', [bookId]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM handoffs').n, 0, '删书必须级联删交接单');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM planning_notes').n, 0, '删书必须级联删书内笔记');

  // 幂等：再次 init 不重复建表、不报错
  db.close();
  await db.init({ filePath: location.filePath });
  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM schema_versions WHERE version = 'planning_handoffs_v1'").n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM handoffs').n, 0);
});

test('core_fk_indexes_v1：7 个核心外键索引生效、消除全表扫描与临时排序，且支持启动自愈（迁移 035）', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const expectedIndexes = [
    'idx_chapters_book_sort',
    'idx_chapters_volume',
    'idx_volumes_book_sort',
    'idx_characters_book',
    'idx_world_entries_book',
    'idx_story_event_changes_event',
    'idx_event_proposal_changes_proposal',
  ];

  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM schema_versions WHERE version = 'core_fk_indexes_v1'").n,
    1
  );
  for (const name of expectedIndexes) {
    assert.ok(
      db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?", [name]),
      `缺少索引 ${name}`
    );
  }

  // 新建库首次初始化与再次健康重启应保持幂等且 dirty === false
  const freshLocation = createTempLocation();
  t.after(() => cleanup(freshLocation));
  db.close();
  await db.init({ filePath: freshLocation.filePath });
  for (const name of expectedIndexes) {
    assert.ok(
      db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?", [name]),
      `新建库缺少索引 ${name}`
    );
  }
  db.close();
  await db.init({ filePath: freshLocation.filePath });
  assert.equal(db.getPersistenceStatus().dirty, false, '健康库重启不应置脏');

  // 切回旧库，造多本书数据，验证 7 条查询计划均走索引且无全表 SCAN / 临时 B-tree 排序
  db.close();
  await db.init({ filePath: location.filePath });
  let sampleBookId = location.bookId;
  let sampleVolumeId = null;
  let sampleEventId = null;
  let sampleProposalId = null;
  const now = new Date().toISOString();

  for (let b = 0; b < 3; b++) {
    const bookId = db.run('INSERT INTO books (title) VALUES (?)', [`测试书${b}`]).lastInsertRowid;
    const volumeId = db.run(
      'INSERT INTO volumes (book_id, title, sort_order) VALUES (?, ?, ?)',
      [bookId, '第一卷', 1]
    ).lastInsertRowid;
    const chapterId = db.run(
      'INSERT INTO chapters (book_id, volume_id, title, content, sort_order) VALUES (?, ?, ?, ?, ?)',
      [bookId, volumeId, '第一章', '正文', 1]
    ).lastInsertRowid;
    const charId = db.run(
      'INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)',
      [bookId, `角色${b}`, '主角']
    ).lastInsertRowid;
    db.run(
      'INSERT INTO world_entries (book_id, title, content) VALUES (?, ?, ?)',
      [bookId, `设定${b}`, '内容']
    );
    const eventId = db.run(
      `INSERT INTO story_events (book_id, title, summary, chapter_id, narrative_sequence, created_at)
       VALUES (?, ?, '', ?, 1, ?)`,
      [bookId, `事件${b}`, chapterId, now]
    ).lastInsertRowid;
    db.run(
      `INSERT INTO story_event_changes
       (event_id, book_id, change_kind, subject_ref, field_key, old_value_json, new_value_json, metadata_json, sort_order)
       VALUES (?, ?, 'character_state', ?, 'realm', 'null', '"筑基"', '{}', 0)`,
      [eventId, bookId, String(charId)]
    );
    const proposalId = db.run(
      `INSERT INTO event_proposals (book_id, title, summary, chapter_id, narrative_sequence, source_type, dedupe_key, status, created_at)
       VALUES (?, ?, '', ?, 1, 'manual', ?, 'pending', ?)`,
      [bookId, `提案${b}`, chapterId, `dedupe-${b}`, now]
    ).lastInsertRowid;
    db.run(
      `INSERT INTO event_proposal_changes
       (proposal_id, book_id, change_kind, subject_ref, field_key, old_value_json, new_value_json, metadata_json, sort_order)
       VALUES (?, ?, 'character_state', ?, 'realm', 'null', '"金丹"', '{}', 0)`,
      [proposalId, bookId, String(charId)]
    );

    if (b === 1) {
      sampleBookId = bookId;
      sampleVolumeId = volumeId;
      sampleEventId = eventId;
      sampleProposalId = proposalId;
    }
  }

  const queries = [
    {
      index: 'idx_chapters_book_sort',
      sql: 'SELECT id, title, sort_order FROM chapters WHERE book_id = ? ORDER BY sort_order, id',
      params: [sampleBookId],
    },
    {
      index: 'idx_chapters_volume',
      sql: 'SELECT COUNT(*) AS n FROM chapters WHERE volume_id = ?',
      params: [sampleVolumeId],
    },
    {
      index: 'idx_volumes_book_sort',
      sql: 'SELECT id, title, sort_order FROM volumes WHERE book_id = ? ORDER BY sort_order, id',
      params: [sampleBookId],
    },
    {
      index: 'idx_characters_book',
      sql: 'SELECT id, name FROM characters WHERE book_id = ?',
      params: [sampleBookId],
    },
    {
      index: 'idx_world_entries_book',
      sql: 'SELECT id, title FROM world_entries WHERE book_id = ?',
      params: [sampleBookId],
    },
    {
      index: 'idx_story_event_changes_event',
      sql: 'SELECT * FROM story_event_changes WHERE event_id = ? ORDER BY sort_order, id',
      params: [sampleEventId],
    },
    {
      index: 'idx_event_proposal_changes_proposal',
      sql: 'SELECT * FROM event_proposal_changes WHERE proposal_id = ? ORDER BY sort_order, id',
      params: [sampleProposalId],
    },
  ];

  for (const { index, sql, params } of queries) {
    const planRows = db.all(`EXPLAIN QUERY PLAN ${sql}`, params);
    const details = planRows.map(r => r.detail).join(' | ');
    assert.ok(
      details.includes(`USING INDEX ${index}`) || details.includes(`USING COVERING INDEX ${index}`),
      `查询应使用索引 ${index}，实际计划: ${details}`
    );
    assert.equal(/\bSCAN\b/.test(details), false, `查询不应全表 SCAN，实际计划: ${details}`);
    assert.equal(
      details.includes('USE TEMP B-TREE FOR ORDER BY'),
      false,
      `查询不应使用临时 B-tree 排序，实际计划: ${details}`
    );
  }

  // 自愈验证：手动删掉全部 7 个索引后重启，ensureCriticalIndexes 应自动补建
  for (const name of expectedIndexes) {
    db.exec(`DROP INDEX ${name}`);
    assert.equal(
      db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?", [name]),
      null,
      `${name} 应已被删除`
    );
  }
  db.close();

  await db.init({ filePath: location.filePath });
  for (const name of expectedIndexes) {
    assert.ok(
      db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?", [name]),
      `重启后 ${name} 应被 ensureCriticalIndexes 自愈补建`
    );
  }

  // 自愈后的下一次重启：不再触发补建（healedIndexes 为空）
  const { ensureCriticalIndexes } = require('../server/migrations');
  assert.deepEqual(ensureCriticalIndexes(db), [], '自愈完成后再次检查不应有缺失索引');
});

test('bitemporal_scenes_branches_v1：场景/因果边/分支表与双时态列就位且幂等（迁移 036）', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const eventCols = new Set(db.all('PRAGMA table_info(story_events)').map(c => c.name));
  for (const col of [
    'scene_id', 'story_time_order', 'story_time_label', 'branch_id',
    'replaces_canonical_event_id', 'causal_review_needed', 'causal_review_reason',
  ]) {
    assert.equal(eventCols.has(col), true, `story_events 缺列 ${col}`);
  }
  const proposalCols = new Set(db.all('PRAGMA table_info(event_proposals)').map(c => c.name));
  for (const col of ['scene_id', 'story_time_order', 'story_time_label', 'source_branch_id', 'source_branch_event_id']) {
    assert.equal(proposalCols.has(col), true, `event_proposals 缺列 ${col}`);
  }
  assert.equal(db.get('PRAGMA foreign_keys').foreign_keys, 1, '迁移后 PRAGMA foreign_keys 必须保持开启');

  // 幂等性：再次执行 migration.up 不报错
  const m036 = require('../server/migrations/036-bitemporal-scenes-branches');
  assert.doesNotThrow(() => m036.up(db));
});

test('epistemic_beliefs_v1：见证与角色认知表、CHECK 约束与级联外键就位且幂等（迁移 037）', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM schema_versions WHERE version = 'epistemic_beliefs_v1'").n,
    1
  );

  const witnessCols = new Set(db.all('PRAGMA table_info(event_witnesses)').map(c => c.name));
  for (const col of ['book_id', 'event_id', 'character_id', 'witness_role', 'chapter_id', 'note', 'created_at', 'updated_at']) {
    assert.equal(witnessCols.has(col), true, `event_witnesses 缺列 ${col}`);
  }
  const beliefCols = new Set(db.all('PRAGMA table_info(character_beliefs)').map(c => c.name));
  for (const col of [
    'book_id', 'character_id', 'subject_kind', 'subject_ref', 'fact_key',
    'status', 'belief_claim', 'secret_keywords_json', 'source_event_id',
    'updated_chapter_id', 'confidence', 'note', 'created_at', 'updated_at',
  ]) {
    assert.equal(beliefCols.has(col), true, `character_beliefs 缺列 ${col}`);
  }

  const now = new Date().toISOString();
  const eventId = db.run(
    `INSERT INTO story_events (book_id, title, summary, narrative_sequence, created_at)
     VALUES (?, '密谋事件', '暗中约定', 1, ?)`,
    [location.bookId, now]
  ).lastInsertRowid;

  // CHECK 约束：非法 witness_role / status 必须被拒绝
  assert.throws(
    () => db.run(
      `INSERT INTO event_witnesses (book_id, event_id, character_id, witness_role, created_at, updated_at)
       VALUES (?, ?, ?, 'telepathy', ?, ?)`,
      [location.bookId, eventId, location.characterId, now, now]
    ),
    /CHECK|constraint/i
  );
  assert.throws(
    () => db.run(
      `INSERT INTO character_beliefs (book_id, character_id, subject_kind, subject_ref, fact_key, status, created_at, updated_at)
       VALUES (?, ?, 'fact', 'f1', 'fact:f1', 'guessed', ?, ?)`,
      [location.bookId, location.characterId, now, now]
    ),
    /CHECK|constraint/i
  );

  // 合法插入与事件删除级联
  db.run(
    `INSERT INTO event_witnesses (book_id, event_id, character_id, witness_role, created_at, updated_at)
     VALUES (?, ?, ?, 'direct', ?, ?)`,
    [location.bookId, eventId, location.characterId, now, now]
  );
  db.run(
    `INSERT INTO character_beliefs (book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim, source_event_id, created_at, updated_at)
     VALUES (?, ?, 'event', ?, ?, 'false_belief', '以为只是普通会面', ?, ?, ?)`,
    [location.bookId, location.characterId, String(eventId), `event:${eventId}`, eventId, now, now]
  );
  db.run('DELETE FROM story_events WHERE id = ?', [eventId]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM event_witnesses').n, 0, '删除事件应级联删除见证行');
  assert.equal(db.get('SELECT source_event_id FROM character_beliefs').source_event_id, null, '删除事件应置空 source_event_id');

  // 幂等性：再次执行 migration.up 不报错
  const m037 = require('../server/migrations/037-epistemic-beliefs');
  assert.doesNotThrow(() => m037.up(db));
});

test('hybrid_rag_fts5_v1：embeddings 扩展列与 evidence_fts 虚表就位且幂等（迁移 038）', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const embedCols = new Set(db.all('PRAGMA table_info(embeddings)').map(col => col.name));
  assert.equal(embedCols.has('source_type'), true, 'embeddings 缺列 source_type');
  assert.equal(embedCols.has('source_id'), true, 'embeddings 缺列 source_id');

  const idx = db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_embeddings_book_source'");
  assert.ok(idx, 'idx_embeddings_book_source 索引应已创建');

  const fts = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'evidence_fts'");
  assert.ok(fts, 'node:sqlite 环境下 evidence_fts 虚表应已创建');

  const m038 = require('../server/migrations/038-hybrid-rag-fts5');
  assert.doesNotThrow(() => m038.up(db));
});

test('simulation_sessions_v1：推演会话与回合持久化表、CHECK 约束、级联外键与幂等性（迁移 039）', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const tables = new Set(db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map(row => row.name));
  assert.equal(tables.has('simulation_sessions'), true, '缺少 simulation_sessions 表');
  assert.equal(tables.has('simulation_turns'), true, '缺少 simulation_turns 表');

  const now = new Date().toISOString();
  assert.throws(
    () => db.run(
      `INSERT INTO simulation_sessions (id, book_id, premise, status, created_at, updated_at)
       VALUES ('sim_bad', ?, '测试', 'invalid_status', ?, ?)`,
      [location.bookId, now, now]
    ),
    /CHECK|constraint/i
  );

  db.run(
    `INSERT INTO simulation_sessions (id, book_id, premise, status, created_at, updated_at)
     VALUES ('sim_ok', ?, '测试前提', 'finished', ?, ?)`,
    [location.bookId, now, now]
  );
  db.run(
    `INSERT INTO simulation_turns (sim_id, turn, observation, actions_json, resolution, created_at)
     VALUES ('sim_ok', 1, '观察', '[]', '裁决', ?)`,
    [now]
  );
  assert.equal(db.get("SELECT COUNT(*) AS n FROM simulation_turns WHERE sim_id = 'sim_ok'").n, 1);

  // 删除书籍应级联删除推演会话与回合
  db.run('DELETE FROM books WHERE id = ?', [location.bookId]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_sessions').n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM simulation_turns').n, 0);

  const m039 = require('../server/migrations/039-simulation-sessions');
  assert.doesNotThrow(() => m039.up(db));
});

test('temporal_belief_versioning_v1：角色认知表无损迁移、多版本时态存储、提案见证列与幂等性（迁移 040）', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM schema_versions WHERE version = 'temporal_belief_versioning_v1'").n,
    1
  );

  const beliefCols = new Set(db.all('PRAGMA table_info(character_beliefs)').map(c => c.name));
  for (const col of ['effective_chapter_id', 'story_time_order', 'version']) {
    assert.equal(beliefCols.has(col), true, `character_beliefs 缺列 ${col}`);
  }
  const proposalCols = new Set(db.all('PRAGMA table_info(event_proposals)').map(c => c.name));
  assert.equal(proposalCols.has('witnesses_json'), true, 'event_proposals 缺列 witnesses_json');

  const idx = db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_character_beliefs_temporal'");
  assert.ok(idx, 'idx_character_beliefs_temporal 索引应已创建');

  // Same (book_id, character_id, fact_key) can now hold multiple temporal versions
  const now = new Date().toISOString();
  const ch1 = db.run(
    "INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第一章', '正文一', 1)",
    [location.bookId]
  ).lastInsertRowid;
  const ch2 = db.run(
    "INSERT INTO chapters (book_id, title, content, sort_order) VALUES (?, '第二章', '正文二', 2)",
    [location.bookId]
  ).lastInsertRowid;

  db.run(
    `INSERT INTO character_beliefs
     (book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
      updated_chapter_id, effective_chapter_id, story_time_order, version, created_at, updated_at)
     VALUES (?, ?, 'fact', 'betrayal', 'fact:betrayal', 'false_belief', '盟友忠诚', ?, ?, 10, 1, ?, ?)`,
    [location.bookId, location.characterId, ch1, ch1, now, now]
  );
  db.run(
    `INSERT INTO character_beliefs
     (book_id, character_id, subject_kind, subject_ref, fact_key, status, belief_claim,
      updated_chapter_id, effective_chapter_id, story_time_order, version, created_at, updated_at)
     VALUES (?, ?, 'fact', 'betrayal', 'fact:betrayal', 'known', '盟友已背叛', ?, ?, 20, 2, ?, ?)`,
    [location.bookId, location.characterId, ch2, ch2, now, now]
  );
  assert.equal(
    db.get(
      "SELECT COUNT(*) AS n FROM character_beliefs WHERE book_id = ? AND character_id = ? AND fact_key = 'fact:betrayal'",
      [location.bookId, location.characterId]
    ).n,
    2,
    '同一 fact_key 应支持多版本历史快照共存'
  );

  // Idempotency: re-running migration 040 does not error or drop rows
  const m040 = require('../server/migrations/040-temporal-belief-versioning');
  assert.doesNotThrow(() => m040.up(db));
  assert.equal(
    db.get(
      "SELECT COUNT(*) AS n FROM character_beliefs WHERE book_id = ? AND character_id = ? AND fact_key = 'fact:betrayal'",
      [location.bookId, location.characterId]
    ).n,
    2
  );
  assert.equal(db.get('PRAGMA foreign_keys').foreign_keys, 1);
});

test('proposal_ontology_staging_v1：提案本体暂存列就位、兼容旧行与幂等性（迁移 041）', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM schema_versions WHERE version = 'proposal_ontology_staging_v1'").n,
    1
  );
  const cols = new Set(db.all('PRAGMA table_info(event_proposals)').map(c => c.name));
  for (const col of ['suggested_scene_json', 'belief_changes_json', 'causal_edges_json', 'evidence_anchor']) {
    assert.equal(cols.has(col), true, `event_proposals 缺少列 ${col}`);
  }

  // 插入模拟旧行（未显式写新列），验证默认值与 getProposal 向后兼容
  const now = new Date().toISOString();
  const propId = db.run(
    `INSERT INTO event_proposals (book_id, title, summary, source_type, status, dedupe_key, created_at)
     VALUES (?, '旧版提案', '兼容验证', 'manual', 'pending', 'legacy-041-key', ?)`,
    [location.bookId, now]
  ).lastInsertRowid;
  const proposalsDomain = require('../server/domain/proposals');
  const loaded = proposalsDomain.getProposal(location.bookId, propId);
  assert.equal(loaded.suggested_scene, null);
  assert.deepEqual(loaded.belief_changes, []);
  assert.deepEqual(loaded.causal_edges, []);
  assert.equal(loaded.evidence_anchor, '');

  // 幂等重跑 041 不报错且保留已有提案行
  const m041 = require('../server/migrations/041-proposal-ontology-staging');
  assert.doesNotThrow(() => m041.up(db));
  assert.equal(db.get('SELECT id FROM event_proposals WHERE id = ?', [propId]).id, propId);
});

test('simulation_bdi_beats_renders_v1：BDI/节拍/正文渲染表与扩展列就位、外键级联与幂等性（迁移 044）', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM schema_versions WHERE version = 'simulation_bdi_beats_renders_v1'").n,
    1
  );

  const sessionCols = new Set(db.all('PRAGMA table_info(simulation_sessions)').map(c => c.name));
  for (const col of ['scene_id', 'beat_sheet_json', 'beat_state_json', 'steering_queue_json']) {
    assert.equal(sessionCols.has(col), true, `simulation_sessions 缺少列 ${col}`);
  }

  const stateCols = new Set(db.all('PRAGMA table_info(simulation_character_states)').map(c => c.name));
  for (const col of [
    'id', 'sim_id', 'character_id', 'turn', 'beliefs_json', 'desires_json',
    'intentions_json', 'emotional_state', 'inner_monologue', 'public_action',
    'disclosure_meta_json', 'created_at',
  ]) {
    assert.equal(stateCols.has(col), true, `simulation_character_states 缺少列 ${col}`);
  }

  const renderCols = new Set(db.all('PRAGMA table_info(simulation_renders)').map(c => c.name));
  for (const col of [
    'id', 'sim_id', 'book_id', 'pov_character_id', 'turn_start', 'turn_end',
    'style_packs_json', 'rendered_prose', 'scene_metadata_json', 'model_name',
    'export_target_json', 'created_at',
  ]) {
    assert.equal(renderCols.has(col), true, `simulation_renders 缺少列 ${col}`);
  }

  const now = new Date().toISOString();
  db.run(
    `INSERT INTO simulation_sessions (id, book_id, premise, created_at, updated_at)
     VALUES ('sim_mig_044', ?, '迁移测试前提', ?, ?)`,
    [location.bookId, now, now]
  );
  db.run(
    `INSERT INTO simulation_character_states (sim_id, character_id, turn, beliefs_json, inner_monologue, public_action, created_at)
     VALUES ('sim_mig_044', ?, 0, '["已知线索"]', '暗自警惕', '', ?)`,
    [location.characterId, now]
  );
  db.run(
    `INSERT INTO simulation_renders (id, sim_id, book_id, pov_character_id, turn_start, turn_end, rendered_prose, created_at)
     VALUES ('rnd_mig_044', 'sim_mig_044', ?, ?, 1, 1, '渲染正文草稿', ?)`,
    [location.bookId, location.characterId, now]
  );

  // UNIQUE(sim_id, character_id, turn) 约束生效
  assert.throws(() => {
    db.run(
      `INSERT INTO simulation_character_states (sim_id, character_id, turn, created_at)
       VALUES ('sim_mig_044', ?, 0, ?)`,
      [location.characterId, now]
    );
  });

  // 幂等重跑 044 不报错且保留已有数据
  const m044 = require('../server/migrations/044-simulation-bdi-beats-renders');
  assert.doesNotThrow(() => m044.up(db));
  assert.equal(db.get("SELECT COUNT(*) AS n FROM simulation_character_states WHERE sim_id = 'sim_mig_044'").n, 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM simulation_renders WHERE id = 'rnd_mig_044'").n, 1);

  // 删除 simulation_sessions 级联清理 simulation_character_states 和 simulation_renders
  db.run("DELETE FROM simulation_sessions WHERE id = 'sim_mig_044'");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM simulation_character_states WHERE sim_id = 'sim_mig_044'").n, 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM simulation_renders WHERE id = 'rnd_mig_044'").n, 0);
});

test('045-persistent-graph-cache creates graph tables, indexes, cascades on book delete, and is idempotent', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  const tables = new Set(db.all("SELECT name FROM sqlite_master WHERE type='table'").map(r => r.name));
  for (const name of ['graph_nodes', 'graph_edges', 'graph_meta']) {
    assert.equal(tables.has(name), true, `missing table ${name}`);
  }

  const indexes = new Set(db.all("SELECT name FROM sqlite_master WHERE type='index'").map(r => r.name));
  for (const idx of [
    'idx_graph_nodes_book_type',
    'idx_graph_nodes_book_chapter',
    'idx_graph_edges_book_src',
    'idx_graph_edges_book_dst',
  ]) {
    assert.equal(indexes.has(idx), true, `missing index ${idx}`);
  }

  const now = new Date().toISOString();
  db.run(
    `INSERT INTO graph_meta (book_id, graph_revision, hydrated, last_rebuilt_at)
     VALUES (?, 3, 1, ?)`,
    [location.bookId, now]
  );
  db.run(
    `INSERT INTO graph_nodes (book_id, node_key, source_type, source_id, title, quote, context, updated_at)
     VALUES (?, 'char:1:name', 'character', '1', '人物 · 角辰', '主角', '', ?)`,
    [location.bookId, now]
  );
  db.run(
    `INSERT INTO graph_edges (book_id, src_key, dst_key, edge_kind, weight, updated_at)
     VALUES (?, 'char:1:name', 'event:1', 'event_change', 1.1, ?)`,
    [location.bookId, now]
  );

  // Idempotent re-run preserves existing data
  const m045 = require('../server/migrations/045-persistent-graph-cache');
  assert.doesNotThrow(() => m045.up(db));
  assert.equal(db.get('SELECT graph_revision FROM graph_meta WHERE book_id = ?', [location.bookId]).graph_revision, 3);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM graph_nodes WHERE book_id = ?', [location.bookId]).n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM graph_edges WHERE book_id = ?', [location.bookId]).n, 1);

  // Deleting book cascades to graph_nodes, graph_edges, graph_meta
  db.run('DELETE FROM books WHERE id = ?', [location.bookId]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM graph_meta WHERE book_id = ?', [location.bookId]).n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM graph_nodes WHERE book_id = ?', [location.bookId]).n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM graph_edges WHERE book_id = ?', [location.bookId]).n, 0);
});

test('046-character-setup-mental-state-proactive creates tables, seeds loyalty, extends checks & columns, and is idempotent', async t => {
  const location = await createLegacySeed();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });

  // Built-in loyalty relation type seeded
  const loyalty = db.get(
    "SELECT * FROM relation_type_definitions WHERE book_id = ? AND type_key = 'loyalty'",
    [location.bookId]
  );
  assert.ok(loyalty, 'loyalty relation type should be seeded');
  assert.equal(loyalty.is_system, 1);

  // Extended simulation_sessions & simulation_character_states columns
  const simCols = new Set(db.all('PRAGMA table_info(simulation_sessions)').map(c => c.name));
  for (const col of ['story_time_order', 'adoption_status', 'proactive_mode', 'max_blocked_retries']) {
    assert.equal(simCols.has(col), true, `simulation_sessions missing ${col}`);
  }
  const stateCols = new Set(db.all('PRAGMA table_info(simulation_character_states)').map(c => c.name));
  for (const col of ['decision_input_json', 'plan_state_json', 'pending_feedback_json', 'provenance_json']) {
    assert.equal(stateCols.has(col), true, `simulation_character_states missing ${col}`);
  }

  // CHECK constraints accept mental_state_update and character_mental_states watermark
  const secSql = db.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'story_event_changes'").sql;
  const epcSql = db.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'event_proposal_changes'").sql;
  const pwSql = db.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'projection_watermarks'").sql;
  assert.ok(secSql.includes("'mental_state_update'"));
  assert.ok(epcSql.includes("'mental_state_update'"));
  assert.ok(pwSql.includes("'character_mental_states'"));

  // Idempotent re-run
  const m046 = require('../server/migrations/046-character-setup-mental-state-proactive');
  assert.doesNotThrow(() => m046.up(db));
  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM relation_type_definitions WHERE book_id = ? AND type_key = 'loyalty'", [location.bookId]).n,
    1
  );
});



