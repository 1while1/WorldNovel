// 上下文组装器：按优先级调度各 Provider，分配字符预算，拼成系统提示词
// 新增信息来源 = 在 providers/ 加一个文件并在这里注册一行
const identity = require('./providers/identity');
const worldview = require('./providers/worldview');
const scene = require('./providers/scene');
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

const PROVIDERS = [identity, writingTarget, style, worldview, scene, characters, hub, threads, outline, memory, storyState, retrieval];

// 第一遍保底 token 配额：防止高优先级长节（如满载文风包）饿死写作定位、场景、人物、正典投影、线索、世界观、前情记忆与检索证据
const PROVIDER_FLOORS = {
  writingTarget: 200,
  scene: 200,
  worldview: 300,
  characters: 400,
  hub: 500,
  threads: 300,
  memory: 800,
  retrieval: 400,
};

// 全局系统提示 token 上限的兜底默认（正常由调用方按「模型窗口−预留」传入更大值）
const DEFAULT_SYSTEM_TOKEN_BUDGET = 8000;
const BUDGET_TRUNCATE_SUFFIX = '\n……（受整体预算限制已截断）';
const SECTION_SEP = '\n\n';
const SECTION_SEP_TOKENS = Math.max(1, estimateTokens(SECTION_SEP));

// 码点安全截断（统一 util，避免截到半个汉字/代理对）
function truncate(text, max) {
  return truncateChars(text, max, { suffix: '\n……（内容过长已截断）', reserveSuffix: true }).content;
}

// 按 token 额度码点安全裁剪并保证保留后缀后总 token 严格不超过 maxTokens
function truncateToTokens(text, maxTokens) {
  const limit = Math.floor(Number(maxTokens) || 0);
  if (limit <= 0 || !text) return '';
  if (estimateTokens(text) <= limit) return text;
  const suffix = estimateTokens(BUDGET_TRUNCATE_SUFFIX) < limit
    ? BUDGET_TRUNCATE_SUFFIX
    : (estimateTokens('…') <= limit ? '…' : '');
  const chars = Array.from(text);
  const suffixLen = Array.from(suffix).length;
  let lo = 0;
  let hi = chars.length;
  let best = '';
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = truncateChars(text, mid + suffixLen, { suffix, reserveSuffix: true }).content;
    if (estimateTokens(candidate) <= limit) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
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

function truncateToXmlSectionTokens(p, text, maxSectionTokens) {
  const limit = Math.floor(Number(maxSectionTokens) || 0);
  const emptySection = formatSection(p, '');
  const wrapTokens = estimateTokens(emptySection);
  if (limit <= wrapTokens) {
    return { body: '', section: emptySection, tokens: wrapTokens, truncated: Boolean(text) };
  }
  const fullSection = formatSection(p, text);
  const fullTokens = estimateTokens(fullSection);
  if (fullTokens <= limit) {
    return { body: text, section: fullSection, tokens: fullTokens, truncated: false };
  }
  const bodyBudget = limit - wrapTokens;
  const suffix = estimateTokens(BUDGET_TRUNCATE_SUFFIX) < bodyBudget
    ? BUDGET_TRUNCATE_SUFFIX
    : (estimateTokens('…') <= bodyBudget ? '…' : '');
  const chars = Array.from(text);
  const suffixLen = Array.from(suffix).length;
  let lo = 0;
  let hi = chars.length;
  let bestBody = '';
  let bestSection = emptySection;
  let bestTokens = wrapTokens;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidateBody = truncateChars(text, mid + suffixLen, { suffix, reserveSuffix: true }).content;
    const candidateSection = formatSection(p, candidateBody);
    const tok = estimateTokens(candidateSection);
    if (tok <= limit) {
      bestBody = candidateBody;
      bestSection = candidateSection;
      bestTokens = tok;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { body: bestBody, section: bestSection, tokens: bestTokens, truncated: true };
}

// ctx = { book, chapterId, db, query, systemTokenBudget? }
//（query = 用户最新输入，供检索 Provider 使用；systemTokenBudget = 系统提示整体 token 上限）
// 返回 { text, parts, budget }：parts = 各节实际占用（token 估算，含是否被预算截断），供上下文组成面板
async function assembleDetailed(ctx) {
  const rawSceneId = ctx.sceneId !== undefined ? ctx.sceneId : ctx.scene_id;
  let initialChapterId = ctx.selectedChapterId ?? ctx.chapterId;
  if (initialChapterId == null && rawSceneId !== undefined && rawSceneId !== null && rawSceneId !== '') {
    const parsedSceneId = Number(rawSceneId);
    if (Number.isInteger(parsedSceneId) && parsedSceneId > 0) {
      try {
        const scRow = ctx.db.get('SELECT chapter_id FROM scenes WHERE id = ? AND book_id = ?', [parsedSceneId, ctx.book.id]);
        if (scRow && scRow.chapter_id != null) initialChapterId = scRow.chapter_id;
      } catch (_) {
        // Defer validation errors to narrativeScope()
      }
    }
  }
  ctx.writingTarget = writingTarget.resolveWritingTarget(ctx.book.id, initialChapterId, ctx.query);
  ctx.selectedChapterId = ctx.writingTarget.selectedChapterId;
  ctx.chapterId = ctx.writingTarget.targetChapterId || ctx.writingTarget.anchorChapterId || null;
  ctx.chapterPositions = ctx.writingTarget.chapters;
  ctx.narrativeScope = require('../domain/narrativeScope').narrativeScope(
    ctx.book.id,
    ctx.chapterId,
    ctx.chapterPositions,
    {
      viewerCharacterId: ctx.viewerCharacterId !== undefined ? ctx.viewerCharacterId : ctx.viewer_character_id,
      povCharacterId: ctx.povCharacterId !== undefined ? ctx.povCharacterId : ctx.pov_character_id,
      epistemicMode: ctx.epistemicMode !== undefined ? ctx.epistemicMode : ctx.epistemic_mode,
      branchId: ctx.branchId !== undefined ? ctx.branchId : ctx.branch_id,
      sceneId: rawSceneId,
      storyTimeOrder: ctx.storyTimeOrder !== undefined ? ctx.storyTimeOrder : ctx.story_time_order,
    }
  );
  const budget = Number(ctx.systemTokenBudget) > 0
    ? Number(ctx.systemTokenBudget)
    : DEFAULT_SYSTEM_TOKEN_BUDGET;
  const sorted = [...PROVIDERS].sort((a, b) => a.priority - b.priority);
  const sections = [];
  const parts = [];

  // 极小预算（如单测 systemTokenBudget=1 或 <=100）退化为按优先级单节截断，保证最高优先级（identity）优先存活
  if (budget <= 100) {
    let used = 0;
    for (const p of sorted) {
      const content = await p.build(ctx);
      if (!content || !content.trim()) continue;
      const text = truncate(content.trim(), p.budget);
      const sepCost = sections.length > 0 ? SECTION_SEP_TOKENS : 0;
      const wrapCost = estimateTokens(formatSection(p, ''));
      const fullSection = formatSection(p, text);
      const fullTokens = estimateTokens(fullSection);
      if (used + sepCost + fullTokens > budget) {
        const remaining = budget - used - sepCost;
        if (sections.length === 0 || remaining > wrapCost) {
          const fit = truncateToXmlSectionTokens(p, text, Math.max(0, remaining));
          sections.push(fit.section);
          parts.push({ name: p.title, tokens: fit.tokens, truncated: true });
        }
        break;
      }
      used += sepCost + fullTokens;
      sections.push(fullSection);
      parts.push({ name: p.title, tokens: fullTokens, truncated: false });
    }
    return { text: sections.join(SECTION_SEP), parts, budget };
  }

  // 构建非风格层 Provider，计算实际活跃节与各自含 XML 包装的满载 token 需求
  const built = new Map();
  for (const p of sorted) {
    if (p.name === 'style') continue;
    const content = await p.build(ctx);
    if (!content || !content.trim()) continue;
    const text = truncate(content.trim(), p.budget);
    const wrapTokens = estimateTokens(formatSection(p, ''));
    const fullTokens = estimateTokens(formatSection(p, text));
    built.set(p.name, { provider: p, text, wrapTokens, fullTokens });
  }

  // 为节间分隔符预留预算（含可能的 style 节）
  const maxSectionCount = built.size + 1;
  const sepReserve = Math.max(0, maxSectionCount - 1) * SECTION_SEP_TOKENS;
  const sectionBudget = Math.max(0, budget - sepReserve);

  // 第一遍（Pass 1）：为活跃的保底节预留最低 token 下限（含 XML 包装开销）
  const allocations = new Map();
  const identityEntry = built.get('identity');
  const identityMin = identityEntry
    ? Math.min(identityEntry.fullTokens, Math.max(identityEntry.wrapTokens + 20, Math.floor(sectionBudget * 0.25)))
    : 0;
  const floorBudgetAvailable = Math.max(0, sectionBudget - identityMin);

  const floorNeeds = [];
  let totalFloorWant = 0;
  for (const p of sorted) {
    const floor = PROVIDER_FLOORS[p.name];
    if (!floor) continue;
    const entry = built.get(p.name);
    if (!entry) continue;
    const want = Math.min(entry.fullTokens, Math.max(entry.wrapTokens + 1, floor));
    floorNeeds.push({ name: p.name, want, wrapTokens: entry.wrapTokens });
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
      if (left <= item.wrapTokens) continue;
      const scaled = Math.min(left, Math.max(item.wrapTokens + 1, Math.floor((item.want * floorBudgetAvailable) / totalFloorWant)));
      allocations.set(item.name, scaled);
      reservedFloorTokens += scaled;
      left -= scaled;
    }
  }

  // 动态约束风格层：扣除保底额度与身份节所需后，按 systemTokenBudget 比例上限触发 compileCardsText 分层降级
  const styleProvider = sorted.find(p => p.name === 'style');
  if (styleProvider) {
    const identityReserved = identityEntry
      ? Math.min(identityEntry.fullTokens, Math.max(0, sectionBudget - reservedFloorTokens))
      : 0;
    const styleReserved = reservedFloorTokens + identityReserved;
    const styleTokenCap = Math.max(
      0,
      Math.min(
        Math.floor(sectionBudget * style.STYLE_MAX_TOKEN_SHARE),
        sectionBudget - styleReserved
      )
    );
    ctx.reservedFloorTokens = styleReserved;
    ctx.styleBudgetChars = style.computeDynamicStyleBudgetChars(sectionBudget, styleReserved);
    ctx.styleDegraded = false;
    const content = await styleProvider.build(ctx);
    if (content && content.trim() && styleTokenCap > 0) {
      const text = truncate(content.trim(), styleProvider.budget);
      const wrapTokens = estimateTokens(formatSection(styleProvider, ''));
      const fullTokens = estimateTokens(formatSection(styleProvider, text));
      if (styleTokenCap > wrapTokens) {
        built.set('style', {
          provider: styleProvider,
          text,
          wrapTokens,
          fullTokens,
          ceilingTokens: Math.min(fullTokens, styleTokenCap),
        });
      }
    }
  }

  // 第二遍（Pass 2）：将剩余 token 按优先级依次补足到各节上限（不因单节触顶而丢弃后续已保底的节）
  let remaining = Math.max(0, sectionBudget - reservedFloorTokens);
  for (const p of sorted) {
    const entry = built.get(p.name);
    if (!entry) continue;
    const already = allocations.get(p.name) || 0;
    const ceiling = entry.ceilingTokens !== undefined ? entry.ceilingTokens : entry.fullTokens;
    const need = Math.max(0, ceiling - already);
    if (need > 0 && remaining > 0) {
      if (already === 0 && remaining <= entry.wrapTokens) continue;
      const grant = Math.min(need, remaining);
      allocations.set(p.name, already + grant);
      remaining -= grant;
    }
  }

  for (const p of sorted) {
    const entry = built.get(p.name);
    const alloc = allocations.get(p.name) || 0;
    if (!entry || alloc <= entry.wrapTokens) continue;
    const floorMeta = PROVIDER_FLOORS[p.name] ? { floor: PROVIDER_FLOORS[p.name] } : {};
    if (alloc < entry.fullTokens) {
      const fit = truncateToXmlSectionTokens(p, entry.text, alloc);
      sections.push(fit.section);
      parts.push({ name: p.title, tokens: fit.tokens, truncated: true, ...floorMeta, _provider: p, _text: entry.text });
    } else {
      const degraded = p.name === 'style' && Boolean(ctx.styleDegraded);
      sections.push(formatSection(p, entry.text));
      parts.push({ name: p.title, tokens: entry.fullTokens, truncated: degraded, ...floorMeta, _provider: p, _text: entry.text });
    }
  }

  // 最终硬上限校验：确保 XML 包装与节间分隔符拼装后的整体输出严格不超过 budget
  while (sections.length > 0 && estimateTokens(sections.join(SECTION_SEP)) > budget) {
    const excess = estimateTokens(sections.join(SECTION_SEP)) - budget;
    const lastIdx = sections.length - 1;
    const lastPart = parts[lastIdx];
    const targetTokens = lastPart.tokens - excess;
    const wrapTokens = estimateTokens(formatSection(lastPart._provider, ''));
    if (targetTokens <= wrapTokens) {
      sections.pop();
      parts.pop();
    } else {
      const fit = truncateToXmlSectionTokens(lastPart._provider, lastPart._text, targetTokens);
      sections[lastIdx] = fit.section;
      lastPart.tokens = fit.tokens;
      lastPart.truncated = true;
    }
  }

  const cleanParts = parts.map(({ _provider, _text, ...rest }) => rest);
  return { text: sections.join(SECTION_SEP), parts: cleanParts, budget };
}

async function assemble(ctx) {
  return (await assembleDetailed(ctx)).text;
}

module.exports = { assemble, assembleDetailed, escapeXml, truncateToTokens, PROVIDER_FLOORS };
