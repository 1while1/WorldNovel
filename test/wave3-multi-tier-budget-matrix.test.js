// Wave 3: Deterministic 8K–128K Multi-Tier Token-Budget Matrix Test Suite (offline, zero external API calls).
// Covers all 5 tiers (8192, 16384, 32768, 65536, 131072) across:
//   1. Agent execute (with +1 required read)
//   2. Agent discuss (read-only invariant)
//   3. Writing Chat (assembleWritingChatMessages)
//   4. Context assembly (context.assembleDetailed)
// Asserts all 4 invariants per tier:
//   1. Zero hard-cap overflow (fixedOverhead <= tier, assembled tokens + outputReserve <= tier)
//   2. Critical-section survival (identity, writingTarget, scene, active POV constraints, latest user turn)
//   3. Non-zero graceful degradation budgets (snapshotBudget >= 1500, historyBudget >= 1000)
//   4. KV-cache prefix byte-stability across consecutive turns
const test = require('node:test');
const assert = require('node:assert/strict');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const characters = require('../server/domain/characters');
const scenes = require('../server/domain/scenes');
const conversationSvc = require('../server/conversations/service');
const context = require('../server/context');
const { estimateTokens, estimateMessagesTokens } = require('../server/contextBudget');
const { allocateInteractiveTokenBudget } = require('../server/agent/token-budget');
const { AGENT_SYSTEM } = require('../server/agent/agent');
const { descriptor } = require('../server/tools/registry');
const { assembleWritingChatMessages } = require('../server/routes/chat');
const { HISTORY_MESSAGE_LIMIT } = require('../server/context/history-budget');

const TIERS = [8192, 16384, 32768, 65536, 131072];

// Titles of dynamic sections emitted AFTER the static KV-cache prefix (STATIC_EMIT_ORDER).
const DYNAMIC_TITLES = [
  '世界观设定',
  '人物卡片',
  '人物中枢快照（正典投影）',
  '未结故事线索',
  '故事状态簿（作者草稿·非正典）',
  '前情记忆',
  '当前场景元信息',
  '本轮写作定位',
  '相关证据（正典资料、定稿正文与草稿命中）',
];

function extractStaticPrefix(systemText) {
  const text = String(systemText || '');
  let cutIdx = text.length;
  for (const title of DYNAMIC_TITLES) {
    const marker = `<ctx name="${title}"`;
    const idx = text.indexOf(marker);
    if (idx !== -1 && idx < cutIdx) {
      cutIdx = idx;
    }
  }
  return text.slice(0, cutIdx);
}

function setContextWindow(win) {
  db.run(
    "INSERT INTO settings (key, value) VALUES ('context_window', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [String(win)]
  );
}

async function seedRichMatrixBook(t) {
  const location = createTempLocation();
  await db.init({ filePath: location.filePath });
  t.after(() => cleanup(location));

  const now = new Date().toISOString();
  const bookId = Number(
    db.run(
      'INSERT INTO books (title, intro, system_prompt, master_outline) VALUES (?, ?, ?, ?)',
      [
        '潮汐古港纪事',
        '一座被浓雾与潮汐钟表统治的沿海古城，主角林渊追查十年前沉船案。'.repeat(18),
        '保持冷静克制、细节具象的中文长篇叙事风格，严禁剧透未公开秘密。'.repeat(16),
        '第一卷《雾港暗账》：林渊在北港码头发现沉船残页，逐步揭开钟楼商会的阴谋。'.repeat(25),
      ]
    ).lastInsertRowid
  );
  db.transaction(() => seedBook(db, bookId));

  const hero = characters.createCharacter(bookId, {
    name: '林渊',
    role: '主角',
    personality: '审慎敏锐，善于观察细节',
    background: '前海事书吏，精通古港航道与账册核对。',
  }).character;
  const ally = characters.createCharacter(bookId, {
    name: '沈青羽',
    role: '同伴',
    personality: '果决冷静，熟悉码头暗线',
    background: '北港修船厂学徒，暗中调查商船失踪案。',
  }).character;

  const ch1Id = Number(
    db.run(
      'INSERT INTO chapters (book_id, title, content, summary, sort_order, updated_at) VALUES (?, ?, ?, ?, 1, ?)',
      [
        bookId,
        '第一章·雾港栈桥',
        '子时的雾气沿着石阶漫上栈桥，林渊提灯检查泊位木桩上的刻痕。'.repeat(50),
        '林渊在北港栈桥发现沉船火漆残片，与沈青羽约定次夜核对暗账。',
        now,
      ]
    ).lastInsertRowid
  );
  const ch2Id = Number(
    db.run(
      'INSERT INTO chapters (book_id, title, content, summary, sort_order, updated_at) VALUES (?, ?, ?, ?, 2, ?)',
      [
        bookId,
        '第二章·钟楼暗账',
        '钟楼阁楼内霉味弥漫，林渊翻开尘封的货单，逐页比对十年前的船名。'.repeat(55),
        '林渊潜入钟楼阁楼，找到缺页的旧航运总账。',
        now,
      ]
    ).lastInsertRowid
  );

  const scene = scenes.createScene(bookId, {
    chapter_id: ch2Id,
    title: '阁楼夜查暗账',
    pov_character_id: hero.id,
    location_label: '北港钟楼阁楼',
    story_time_label: '雾季次夜子时',
    story_time_order: 2,
    abstract_act: '林渊在阁楼核对十年前沉船货单并防备守夜人巡逻',
  });

  // Seed story threads and writing conversation history
  for (let i = 1; i <= 6; i++) {
    db.run(
      "INSERT INTO story_threads (book_id, type, title, status, importance, summary, created_at, updated_at) VALUES (?, 'mystery', ?, 'open', 'high', ?, ?, ?)",
      [bookId, `沉船暗账线索_${i}`, `第${i}条关键伏笔：火漆印记与钟楼失踪航运记录高度吻合。`.repeat(3), now, now]
    );
  }

  const writingConv = conversationSvc.createConversation({ kind: 'writing', scope: 'book', bookId, title: '矩阵写作会话' });
  for (let i = 1; i <= 10; i++) {
    conversationSvc.appendMessage({
      conversationId: writingConv.id,
      role: i % 2 === 1 ? 'user' : 'assistant',
      content: `历史第${i}轮讨论：` + '关于林渊在北港钟楼查账的节奏、伏笔与人物心理细节分析。'.repeat(18),
      source: 'writing',
    });
  }

  const book = db.get('SELECT * FROM books WHERE id = ?', [bookId]);
  return { bookId, book, hero, ally, ch1Id, ch2Id, scene, writingConv };
}

test('Wave 3 Matrix: 5 tiers (8K–128K) across Agent execute (+1 read), Agent discuss (read-only), Writing Chat, and assembleDetailed enforce all 4 invariants', async t => {
  const { book, hero, ch2Id, scene, writingConv } = await seedRichMatrixBook(t);
  const scopeOpts = {
    sceneId: scene.id,
    viewerCharacterId: hero.id,
    povCharacterId: hero.id,
    epistemicMode: 'pov',
  };

  for (const tier of TIERS) {
    setContextWindow(tier);

    // ------------------------------------------------------------------
    // Surface A: Agent execute (with +1 required read)
    // ------------------------------------------------------------------
    const execTurn1Msg = '请读取第二章并修改林渊在钟楼阁楼翻找货单的细节';
    const execTurn2Msg = '请继续调整第二章中守夜人脚步声逼近时的悬疑节奏';

    const execBudget = allocateInteractiveTokenBudget({
      contextWindow: tier,
      model: 'gpt-4o',
      surface: 'agent',
      mode: 'execute',
      hasBookSnapshot: true,
      currentMessage: execTurn1Msg,
      requiredReadsCount: 1,
    });

    // Invariant 1: Zero hard-cap overflow
    assert.ok(
      execBudget.fixedOverhead <= tier,
      `[Agent execute @ ${tier}] fixedOverhead (${execBudget.fixedOverhead}) exceeded tier`
    );
    assert.ok(
      execBudget.fixedOverhead + execBudget.snapshotBudget + execBudget.historyBudget <= tier,
      `[Agent execute @ ${tier}] total allocation exceeded tier`
    );
    // Invariant 3: Non-zero graceful degradation budgets
    assert.ok(
      execBudget.snapshotBudget >= 1500,
      `[Agent execute @ ${tier}] snapshotBudget (${execBudget.snapshotBudget}) < 1500`
    );
    assert.ok(
      execBudget.historyBudget >= 1000,
      `[Agent execute @ ${tier}] historyBudget (${execBudget.historyBudget}) < 1000`
    );

    const execSnap1 = await context.assembleDetailed({
      book,
      chapterId: ch2Id,
      db,
      query: execTurn1Msg,
      systemTokenBudget: execBudget.snapshotBudget,
      ...scopeOpts,
    });
    const execSnap2 = await context.assembleDetailed({
      book,
      chapterId: ch2Id,
      db,
      query: execTurn2Msg,
      systemTokenBudget: execBudget.snapshotBudget,
      ...scopeOpts,
    });
    const execSystem1 = `${AGENT_SYSTEM}\n\n${execSnap1.text}`;
    const execSystem2 = `${AGENT_SYSTEM}\n\n${execSnap2.text}`;
    const execTotal1 = estimateTokens(execSystem1) + execBudget.toolSchemaTokens + execBudget.requiredReadsReserve + estimateTokens(execTurn1Msg) + execBudget.maxOutputTokens;
    assert.ok(
      execTotal1 <= tier,
      `[Agent execute @ ${tier}] assembled system+tools+readReserve+user+output (${execTotal1}) exceeded tier`
    );
    // Invariant 2: Critical-section survival
    assert.ok(execSnap1.text.includes('<ctx name="创作准则"'), `[Agent execute @ ${tier}] identity missing`);
    assert.ok(execSnap1.text.includes('保持冷静克制'), `[Agent execute @ ${tier}] identity body missing`);
    assert.ok(execSnap1.text.includes('<ctx name="本轮写作定位"'), `[Agent execute @ ${tier}] writingTarget missing`);
    assert.ok(execSnap1.text.includes('<ctx name="当前场景元信息"'), `[Agent execute @ ${tier}] scene missing`);
    assert.ok(execSnap1.text.includes(`POV：${hero.name}`), `[Agent execute @ ${tier}] active POV constraint missing`);
    // Invariant 4: KV-cache prefix byte-stability
    const execPrefix1 = extractStaticPrefix(execSystem1);
    const execPrefix2 = extractStaticPrefix(execSystem2);
    assert.ok(execPrefix1.length > 0, `[Agent execute @ ${tier}] static prefix must be non-empty`);
    assert.equal(execPrefix1, execPrefix2, `[Agent execute @ ${tier}] KV-cache static prefix mutated across consecutive turns`);

    // ------------------------------------------------------------------
    // Surface B: Agent discuss (read-only invariant)
    // ------------------------------------------------------------------
    const discussTurn1Msg = '请从林渊视角分析第二章的悬疑铺垫和人物动机';
    const discussTurn2Msg = '如果在第二章阁楼里让守夜人提前上楼，林渊的危机感会不会更紧凑？';

    const discussBudget = allocateInteractiveTokenBudget({
      contextWindow: tier,
      model: 'gpt-4o',
      surface: 'agent',
      mode: 'discuss',
      hasBookSnapshot: true,
      currentMessage: discussTurn1Msg,
      requiredReadsCount: 0,
    });

    // Read-only invariant across every tier
    assert.ok(discussBudget.activeToolNames.length > 0, `[Agent discuss @ ${tier}] must expose read-only tools`);
    for (const toolName of discussBudget.activeToolNames) {
      const def = descriptor(toolName);
      assert.ok(def, `[Agent discuss @ ${tier}] tool ${toolName} missing from registry`);
      assert.equal(
        def.mutation,
        'read',
        `[Agent discuss @ ${tier}] read-only invariant violated by tool ${toolName} (mutation=${def.mutation})`
      );
    }

    // Invariant 1 & 3
    assert.ok(discussBudget.fixedOverhead <= tier, `[Agent discuss @ ${tier}] fixedOverhead exceeded tier`);
    assert.ok(discussBudget.snapshotBudget >= 1500, `[Agent discuss @ ${tier}] snapshotBudget < 1500`);
    assert.ok(discussBudget.historyBudget >= 1000, `[Agent discuss @ ${tier}] historyBudget < 1000`);

    const discussSnap1 = await context.assembleDetailed({
      book,
      chapterId: ch2Id,
      db,
      query: discussTurn1Msg,
      systemTokenBudget: discussBudget.snapshotBudget,
      ...scopeOpts,
    });
    const discussSnap2 = await context.assembleDetailed({
      book,
      chapterId: ch2Id,
      db,
      query: discussTurn2Msg,
      systemTokenBudget: discussBudget.snapshotBudget,
      ...scopeOpts,
    });
    const discussTotal1 = estimateTokens(`${AGENT_SYSTEM}\n\n${discussSnap1.text}`) + discussBudget.toolSchemaTokens + estimateTokens(discussTurn1Msg) + discussBudget.maxOutputTokens;
    assert.ok(discussTotal1 <= tier, `[Agent discuss @ ${tier}] total (${discussTotal1}) exceeded tier`);
    assert.equal(
      extractStaticPrefix(`${AGENT_SYSTEM}\n\n${discussSnap1.text}`),
      extractStaticPrefix(`${AGENT_SYSTEM}\n\n${discussSnap2.text}`),
      `[Agent discuss @ ${tier}] KV-cache prefix mutated across consecutive turns`
    );

    // ------------------------------------------------------------------
    // Surface C: Writing Chat (assembleWritingChatMessages)
    // ------------------------------------------------------------------
    const writingTurn1Msg = 'TURN1_UNIQUE_REQ：请续写林渊在阁楼听见守夜人脚步声的段落';
    const writingTurn2Msg = 'TURN2_UNIQUE_REQ：接着写林渊把货单藏进风衣暗袋并吹熄油灯';

    const w1 = await assembleWritingChatMessages(book, writingTurn1Msg, ch2Id, HISTORY_MESSAGE_LIMIT, writingConv.id, scopeOpts);
    const w2 = await assembleWritingChatMessages(book, writingTurn2Msg, ch2Id, HISTORY_MESSAGE_LIMIT, writingConv.id, scopeOpts);

    // Invariant 1: Zero hard-cap overflow (messages + tool schemas + outputReserve <= tier)
    assert.ok(w1.budget.fixedOverhead <= tier, `[Writing Chat @ ${tier}] fixedOverhead exceeded tier`);
    const writingMsgTokens1 = estimateMessagesTokens(w1.messages);
    const writingTotal1 = writingMsgTokens1 + w1.budget.toolSchemaTokens + w1.budget.maxOutputTokens;
    assert.ok(
      writingTotal1 <= tier,
      `[Writing Chat @ ${tier}] messages(${writingMsgTokens1}) + schemas(${w1.budget.toolSchemaTokens}) + outputReserve(${w1.budget.maxOutputTokens}) = ${writingTotal1} > ${tier}`
    );

    // Invariant 2: Critical-section survival (identity, writingTarget, scene, active POV, latest user turn)
    const w1System = w1.messages[0].content;
    const w1LastUser = w1.messages[w1.messages.length - 1];
    assert.ok(w1System.includes('<ctx name="创作准则"'), `[Writing Chat @ ${tier}] identity missing`);
    assert.ok(w1System.includes('保持冷静克制'), `[Writing Chat @ ${tier}] identity body missing`);
    assert.ok(w1System.includes('<ctx name="本轮写作定位"'), `[Writing Chat @ ${tier}] writingTarget missing`);
    assert.ok(w1System.includes('<ctx name="当前场景元信息"'), `[Writing Chat @ ${tier}] scene missing`);
    assert.ok(w1System.includes(`POV：${hero.name}`), `[Writing Chat @ ${tier}] active POV constraint missing`);
    assert.equal(w1LastUser.role, 'user', `[Writing Chat @ ${tier}] last message must be user`);
    assert.ok(w1LastUser.content.includes('TURN1_UNIQUE_REQ'), `[Writing Chat @ ${tier}] latest user turn dropped`);

    // Invariant 3: Non-zero graceful degradation budgets
    assert.ok(w1.budget.snapshotBudget >= 1500, `[Writing Chat @ ${tier}] snapshotBudget (${w1.budget.snapshotBudget}) < 1500`);
    assert.ok(w1.budget.historyBudget >= 1000, `[Writing Chat @ ${tier}] historyBudget (${w1.budget.historyBudget}) < 1000`);

    // Invariant 4: KV-cache prefix byte-stability across consecutive turns
    const wPrefix1 = extractStaticPrefix(w1.messages[0].content);
    const wPrefix2 = extractStaticPrefix(w2.messages[0].content);
    assert.ok(wPrefix1.length > 0, `[Writing Chat @ ${tier}] static prefix must be non-empty`);
    assert.equal(wPrefix1, wPrefix2, `[Writing Chat @ ${tier}] KV-cache static prefix mutated across consecutive turns`);

    // ------------------------------------------------------------------
    // Surface D: Context assembly (context.assembleDetailed)
    // ------------------------------------------------------------------
    const directBudget = Math.floor(tier * 0.5);
    const ctx1 = await context.assembleDetailed({
      book,
      chapterId: ch2Id,
      db,
      query: '查询沉船火漆与北港钟楼航运账册',
      systemTokenBudget: directBudget,
      ...scopeOpts,
    });
    const ctx2 = await context.assembleDetailed({
      book,
      chapterId: ch2Id,
      db,
      query: '核对北港码头泊位留下的火漆暗号记录',
      systemTokenBudget: directBudget,
      ...scopeOpts,
    });

    // Invariant 1: Zero hard-cap overflow
    assert.ok(
      ctx1.usedTokens <= directBudget,
      `[assembleDetailed @ ${tier}] usedTokens (${ctx1.usedTokens}) exceeded budget (${directBudget})`
    );
    assert.ok(
      estimateTokens(ctx1.text) <= directBudget,
      `[assembleDetailed @ ${tier}] actual estimateTokens exceeded budget (${directBudget})`
    );

    // Invariant 2: Critical-section survival
    assert.ok(ctx1.text.includes('<ctx name="创作准则"'), `[assembleDetailed @ ${tier}] identity missing`);
    assert.ok(ctx1.text.includes('保持冷静克制'), `[assembleDetailed @ ${tier}] identity body missing`);
    assert.ok(ctx1.text.includes('<ctx name="本轮写作定位"'), `[assembleDetailed @ ${tier}] writingTarget missing`);
    assert.ok(ctx1.text.includes('<ctx name="当前场景元信息"'), `[assembleDetailed @ ${tier}] scene missing`);
    assert.ok(ctx1.text.includes(`POV：${hero.name}`), `[assembleDetailed @ ${tier}] active POV constraint missing`);

    // Invariant 4: KV-cache prefix byte-stability
    const ctxPrefix1 = extractStaticPrefix(ctx1.text);
    const ctxPrefix2 = extractStaticPrefix(ctx2.text);
    assert.ok(ctxPrefix1.length > 0, `[assembleDetailed @ ${tier}] static prefix must be non-empty`);
    assert.equal(ctxPrefix1, ctxPrefix2, `[assembleDetailed @ ${tier}] KV-cache static prefix mutated across consecutive turns`);
  }
});
