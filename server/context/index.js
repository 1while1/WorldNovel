// 上下文组装器：按优先级调度各 Provider，分配字符预算，拼成系统提示词
// 新增信息来源 = 在 providers/ 加一个文件并在这里注册一行
const identity = require('./providers/identity');
const worldview = require('./providers/worldview');
const characters = require('./providers/characters');
const outline = require('./providers/outline');
const memory = require('./providers/memory');
const storyState = require('./providers/storyState');
const retrieval = require('./providers/retrieval');
const hub = require('./providers/hub');
const threads = require('./providers/threads');
const style = require('./providers/style');
const writingTarget = require('./writing-target');

// 统一截断 + token 估算（对齐 pi：码点安全 + CJK 感知预算）
const { truncateChars } = require('../utils/truncate');
const { estimateTokens } = require('../contextBudget');

const PROVIDERS = [identity, writingTarget, style, worldview, characters, hub, threads, outline, memory, storyState, retrieval];

// 第一遍保底 token 配额：防止高优先级长节（如满载文风包）饿死正典投影、线索、世界观、前情记忆与检索证据
const PROVIDER_FLOORS = {
  worldview: 300,
  hub: 500,
  threads: 300,
  memory: 800,
  retrieval: 400,
};

// 全局系统提示 token 上限的兜底默认（正常由调用方按「模型窗口−预留」传入更大值）
const DEFAULT_SYSTEM_TOKEN_BUDGET = 8000;

// 码点安全截断（统一 util，避免截到半个汉字/代理对）
function truncate(text, max) {
  return truncateChars(text, max, { suffix: '\n……（内容过长已截断）' }).content;
}

// 按 token 额度反推保留字符数并码点安全裁剪（全局预算兜底用）
function truncateToTokens(text, maxTokens) {
  const est = estimateTokens(text);
  if (est <= maxTokens) return text;
  const chars = Array.from(text);
  const keep = Math.max(0, Math.floor(chars.length * (maxTokens / est)) - 8);
  return truncateChars(text, keep, { suffix: '\n……（受整体预算限制已截断）' }).content;
}

// XML 转义（对齐 pi system-prompt）：仅转义 & < > " '，对中文正文透明
function escapeXml(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]
  ));
}

function formatSection(p, content) {
  return `<ctx name="${escapeXml(p.title)}" priority="${p.priority}">\n${escapeXml(content)}\n</ctx>`;
}

// ctx = { book, chapterId, db, query, systemTokenBudget? }
//（query = 用户最新输入，供检索 Provider 使用；systemTokenBudget = 系统提示整体 token 上限）
// 返回 { text, parts, budget }：parts = 各节实际占用（token 估算，含是否被预算截断），供上下文组成面板
async function assembleDetailed(ctx) {
  ctx.writingTarget = writingTarget.resolveWritingTarget(ctx.book.id, ctx.selectedChapterId ?? ctx.chapterId, ctx.query);
  ctx.selectedChapterId = ctx.writingTarget.selectedChapterId;
  ctx.chapterId = ctx.writingTarget.targetChapterId || ctx.writingTarget.anchorChapterId || null;
  ctx.chapterPositions = ctx.writingTarget.chapters;
  ctx.narrativeScope = require('../domain/narrativeScope').narrativeScope(
    ctx.book.id,
    ctx.chapterId,
    ctx.chapterPositions,
    {
      viewerCharacterId: ctx.viewerCharacterId !== undefined ? ctx.viewerCharacterId : ctx.viewer_character_id,
      epistemicMode: ctx.epistemicMode || ctx.epistemic_mode,
    }
  );
  const budget = Number(ctx.systemTokenBudget) > 0
    ? Number(ctx.systemTokenBudget)
    : DEFAULT_SYSTEM_TOKEN_BUDGET;
  const sorted = [...PROVIDERS].sort((a, b) => a.priority - b.priority);
  const sections = [];
  const parts = [];

  // 极小预算（如单测 systemTokenBudget=1）退化为按优先级单节截断，保证最高优先级（identity）优先存活
  if (budget <= 100) {
    let used = 0;
    for (const p of sorted) {
      const content = await p.build(ctx);
      if (!content || !content.trim()) continue;
      const text = truncate(content.trim(), p.budget);
      const est = estimateTokens(text);
      if (used + est > budget) {
        const remaining = budget - used;
        if (remaining > 0) {
          const trimmed = truncateToTokens(text, remaining);
          sections.push(formatSection(p, trimmed));
          parts.push({ name: p.title, tokens: estimateTokens(trimmed), truncated: true });
        }
        break;
      }
      used += est;
      sections.push(formatSection(p, text));
      parts.push({ name: p.title, tokens: est, truncated: false });
    }
    return { text: sections.join('\n\n'), parts, budget };
  }

  // 构建非风格层 Provider，计算实际活跃节与各自满载 token 需求
  const built = new Map();
  for (const p of sorted) {
    if (p.name === 'style') continue;
    const content = await p.build(ctx);
    if (!content || !content.trim()) continue;
    const text = truncate(content.trim(), p.budget);
    built.set(p.name, { provider: p, text, fullTokens: estimateTokens(text) });
  }

  // 第一遍（Pass 1）：为活跃的保底节（worldview / hub / threads / memory / retrieval）预留最低 token 下限
  const allocations = new Map();
  const identityEntry = built.get('identity');
  const identityMin = identityEntry
    ? Math.min(identityEntry.fullTokens, Math.max(100, Math.floor(budget * 0.25)))
    : 0;
  const floorBudgetAvailable = Math.max(0, budget - identityMin);

  const floorNeeds = [];
  let totalFloorWant = 0;
  for (const p of sorted) {
    const floor = PROVIDER_FLOORS[p.name];
    if (!floor) continue;
    const entry = built.get(p.name);
    if (!entry) continue;
    const want = Math.min(entry.fullTokens, floor);
    floorNeeds.push({ name: p.name, want });
    totalFloorWant += want;
  }

  let reservedFloorTokens = 0;
  if (totalFloorWant <= floorBudgetAvailable) {
    for (const item of floorNeeds) {
      allocations.set(item.name, item.want);
      reservedFloorTokens += item.want;
    }
  } else if (floorBudgetAvailable > 0 && totalFloorWant > 0) {
    let left = floorBudgetAvailable;
    for (const item of floorNeeds) {
      if (left <= 0) break;
      const scaled = Math.min(left, Math.max(1, Math.floor((item.want * floorBudgetAvailable) / totalFloorWant)));
      allocations.set(item.name, scaled);
      reservedFloorTokens += scaled;
      left -= scaled;
    }
  }

  // 动态约束风格层：扣除保底额度与身份节所需后，按 systemTokenBudget 比例上限触发 compileCardsText 分层降级
  const styleProvider = sorted.find(p => p.name === 'style');
  if (styleProvider) {
    const identityReserved = identityEntry
      ? Math.min(identityEntry.fullTokens, Math.max(0, budget - reservedFloorTokens))
      : 0;
    const styleReserved = reservedFloorTokens + identityReserved;
    const styleTokenCap = Math.max(
      0,
      Math.min(
        Math.floor(budget * style.STYLE_MAX_TOKEN_SHARE),
        budget - styleReserved
      )
    );
    ctx.reservedFloorTokens = styleReserved;
    ctx.styleBudgetChars = style.computeDynamicStyleBudgetChars(budget, styleReserved);
    ctx.styleDegraded = false;
    const content = await styleProvider.build(ctx);
    if (content && content.trim() && styleTokenCap > 0) {
      const text = truncate(content.trim(), styleProvider.budget);
      const fullTokens = estimateTokens(text);
      built.set('style', {
        provider: styleProvider,
        text,
        fullTokens,
        ceilingTokens: Math.min(fullTokens, styleTokenCap),
      });
    }
  }

  // 第二遍（Pass 2）：将剩余 token 按优先级依次补足到各节上限（不因单节触顶而丢弃后续已保底的节）
  let remaining = Math.max(0, budget - reservedFloorTokens);
  for (const p of sorted) {
    const entry = built.get(p.name);
    if (!entry) continue;
    const already = allocations.get(p.name) || 0;
    const ceiling = entry.ceilingTokens !== undefined ? entry.ceilingTokens : entry.fullTokens;
    const need = Math.max(0, ceiling - already);
    if (need > 0 && remaining > 0) {
      const grant = Math.min(need, remaining);
      allocations.set(p.name, already + grant);
      remaining -= grant;
    }
  }

  for (const p of sorted) {
    const entry = built.get(p.name);
    const alloc = allocations.get(p.name) || 0;
    if (!entry || alloc <= 0) continue;
    const floorMeta = PROVIDER_FLOORS[p.name] ? { floor: PROVIDER_FLOORS[p.name] } : {};
    if (alloc < entry.fullTokens) {
      const trimmed = truncateToTokens(entry.text, alloc);
      sections.push(formatSection(p, trimmed));
      parts.push({ name: p.title, tokens: estimateTokens(trimmed), truncated: true, ...floorMeta });
    } else {
      const degraded = p.name === 'style' && Boolean(ctx.styleDegraded);
      sections.push(formatSection(p, entry.text));
      parts.push({ name: p.title, tokens: entry.fullTokens, truncated: degraded, ...floorMeta });
    }
  }
  return { text: sections.join('\n\n'), parts, budget };
}

async function assemble(ctx) {
  return (await assembleDetailed(ctx)).text;
}

module.exports = { assemble, assembleDetailed, escapeXml, truncateToTokens, PROVIDER_FLOORS };
