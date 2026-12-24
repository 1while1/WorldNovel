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

// 第一遍保底 token 配额：防止高优先级长节（如 16K identity 或满载文风包）饿死大纲、状态簿、写作定位、场景、人物、正典投影、线索、世界观、前情记忆与检索证据
const PROVIDER_FLOORS = {
  writingTarget: 200,
  scene: 200,
  worldview: 300,
  characters: 400,
  outline: 350,
  storyState: 300,
  hub: 500,
  threads: 300,
  memory: 800,
  retrieval: 400,
};

// Pass 2 加权水漫灌权重：随窗口（8K–128K+）平滑分配余量，避免单节贪婪吞光
const PROVIDER_WEIGHTS = {
  identity: 1.5,
  style: 1.5,
  worldview: 1.2,
  characters: 1.2,
  outline: 1.2,
  hub: 1.5,
  threads: 1.0,
  storyState: 1.0,
  memory: 2.0,
  scene: 1.0,
  writingTarget: 0.8,
  retrieval: 1.5,
};

// 身份节在其他活跃节仍需 token 时的软上限占比（防止 16K identity 在 2K/4K/8K 预算下饿死大纲与状态簿）
const IDENTITY_SOFT_SHARE = 0.40;

// KV-Cache 前缀稳定性：纯静态书级节（identity/style/outline）永远排在动态/按问题重排节之前，保证跨轮提示词前缀确定性复用
const STATIC_EMIT_ORDER = ['identity', 'style', 'outline'];
const DYNAMIC_EMIT_ORDER = ['worldview', 'characters', 'hub', 'threads', 'storyState', 'memory', 'scene', 'writingTarget', 'retrieval'];
const EMIT_RANK = new Map([
  ...STATIC_EMIT_ORDER.map((name, idx) => [name, idx]),
  ...DYNAMIC_EMIT_ORDER.map((name, idx) => [name, STATIC_EMIT_ORDER.length + idx]),
]);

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

  // 构建非风格层 Provider，移除静态字符预截断，完整内容进入 token 分配器
  const built = new Map();
  for (const p of sorted) {
    if (p.name === 'style') continue;
    const content = await p.build(ctx);
    if (!content || !content.trim()) continue;
    const text = content.trim();
    const wrapTokens = estimateTokens(formatSection(p, ''));
    const fullTokens = estimateTokens(formatSection(p, text));
    built.set(p.name, { provider: p, text, wrapTokens, fullTokens });
  }

  // 为节间分隔符预留固定预算（与动态节是否命中无关，保障静态前缀 KV-Cache 字节级稳定）
  const sepReserve = Math.max(0, PROVIDERS.length - 1) * SECTION_SEP_TOKENS;
  const sectionBudget = Math.max(0, budget - sepReserve);
  const STATIC_SET = new Set(STATIC_EMIT_ORDER);
  const staticProviders = sorted.filter(p => STATIC_SET.has(p.name));
  const dynamicProviders = sorted.filter(p => !STATIC_SET.has(p.name));

  // 解耦静态前缀与动态轮次节的预算分配：
  // 静态书级节（identity/style/worldview/characters/outline）仅基于 (sectionBudget, staticBuilt, 非检索动态需求) 确定性分配，
  // 绝不受本轮动态检索（retrieval）命中与否或长短变化影响，
  // 从而在 8K–128K 所有档位下严格保证跨轮 KV-Cache 静态前缀逐字节一致；
  // 同时在无章节/无动态节的纯静态书上不人为腰斩 identity 预算。
  const nonRetrievalDynamicNeed = dynamicProviders
    .filter(p => p.name !== 'retrieval')
    .reduce((sum, p) => {
      const entry = built.get(p.name);
      return entry ? sum + entry.fullTokens : sum;
    }, 0);
  const dynamicFloorReserve = Math.min(Math.floor(sectionBudget * 0.52), nonRetrievalDynamicNeed);
  const staticEnvelope = Math.max(0, sectionBudget - dynamicFloorReserve);
  const allocations = new Map();

  // ---- 阶段 A：静态书级节确定性分配（仅依赖 sectionBudget 与静态节内容） ----
  const identityEntry = built.get('identity');
  const identitySoftCap = identityEntry
    ? Math.min(identityEntry.fullTokens, Math.max(identityEntry.wrapTokens + 20, Math.floor(sectionBudget * IDENTITY_SOFT_SHARE)))
    : 0;
  const identityMin = identityEntry
    ? Math.min(identitySoftCap, Math.max(identityEntry.wrapTokens + 20, Math.floor(staticEnvelope * 0.35)))
    : 0;
  if (identityEntry && identityMin > identityEntry.wrapTokens) {
    allocations.set('identity', Math.min(identityMin, staticEnvelope));
  }

  const staticFloorAvail = Math.max(0, staticEnvelope - (allocations.get('identity') || 0));
  const staticFloorNeeds = [];
  let staticFloorWant = 0;
  for (const p of staticProviders) {
    const floor = PROVIDER_FLOORS[p.name];
    if (!floor) continue;
    const entry = built.get(p.name);
    if (!entry) continue;
    const want = Math.min(entry.fullTokens, Math.max(entry.wrapTokens + 1, floor));
    staticFloorNeeds.push({ name: p.name, want, wrapTokens: entry.wrapTokens });
    staticFloorWant += want;
  }

  let staticReserved = allocations.get('identity') || 0;
  if (staticFloorWant <= staticFloorAvail) {
    for (const item of staticFloorNeeds) {
      allocations.set(item.name, item.want);
      staticReserved += item.want;
    }
  } else if (staticFloorAvail > 0 && staticFloorWant > 0) {
    let left = staticFloorAvail;
    for (const item of staticFloorNeeds) {
      if (left <= item.wrapTokens) continue;
      const scaled = Math.min(left, Math.max(item.wrapTokens + 1, Math.floor((item.want * staticFloorAvail) / staticFloorWant)));
      allocations.set(item.name, scaled);
      staticReserved += scaled;
      left -= scaled;
    }
  }

  // 动态约束风格层（静态节）：仅依赖 staticEnvelope 与其他静态保底，保证与动态节变化解耦
  const styleProvider = sorted.find(p => p.name === 'style');
  if (styleProvider) {
    const otherStaticFloors = staticReserved - (allocations.get('identity') || 0);
    const identityReserved = identityEntry
      ? Math.min(identityEntry.fullTokens, Math.max(0, staticEnvelope - otherStaticFloors))
      : 0;
    const styleReserved = otherStaticFloors + identityReserved;
    const styleTokenCap = Math.max(
      0,
      Math.min(
        Math.floor(sectionBudget * style.STYLE_MAX_TOKEN_SHARE),
        staticEnvelope - styleReserved
      )
    );
    ctx.reservedFloorTokens = styleReserved;
    ctx.styleBudgetChars = style.computeDynamicStyleBudgetChars(sectionBudget, styleReserved);
    ctx.styleDegraded = false;
    const content = await styleProvider.build(ctx);
    if (content && content.trim() && styleTokenCap > 0) {
      const text = content.trim();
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

  // 静态节加权水漫灌（在 staticEnvelope 内完成，不受动态节影响）
  const waterFill = (providersList, initialRemaining, ceilingFn) => {
    let rem = Math.max(0, initialRemaining);
    for (let round = 0; round < 16 && rem > 0; round += 1) {
      const hungry = [];
      let weightSum = 0;
      for (const p of providersList) {
        const entry = built.get(p.name);
        if (!entry) continue;
        const already = allocations.get(p.name) || 0;
        const ceiling = ceilingFn(p, entry);
        const need = Math.max(0, ceiling - already);
        if (need <= 0) continue;
        if (already === 0 && rem <= entry.wrapTokens) continue;
        const weight = PROVIDER_WEIGHTS[p.name] || 1.0;
        hungry.push({ p, entry, already, need, weight });
        weightSum += weight;
      }
      if (!hungry.length || weightSum <= 0) break;

      let distributed = 0;
      for (const item of hungry) {
        if (rem <= 0) break;
        const share = Math.max(1, Math.floor((rem * item.weight) / weightSum));
        let grant = Math.min(item.need, share, rem);
        if (item.already === 0 && grant <= item.entry.wrapTokens) {
          if (rem > item.entry.wrapTokens) {
            grant = Math.min(item.need, rem, item.entry.wrapTokens + 1);
          } else {
            continue;
          }
        }
        allocations.set(item.p.name, item.already + grant);
        rem -= grant;
        distributed += grant;
      }
      if (distributed === 0) break;
    }
    return rem;
  };

  let staticRem = waterFill(staticProviders, staticEnvelope - staticReserved, (p, entry) => {
    const hardCeiling = entry.ceilingTokens !== undefined ? entry.ceilingTokens : entry.fullTokens;
    if (p.name === 'identity') return Math.min(hardCeiling, identitySoftCap);
    return hardCeiling;
  });
  // 静态节内其余节已满足软上限后，在 staticEnvelope 内释放余量给 identity
  if (staticRem > 0) {
    staticRem = waterFill(staticProviders, staticRem, (_p, entry) => (
      entry.ceilingTokens !== undefined ? entry.ceilingTokens : entry.fullTokens
    ));
  }

  let staticAllocatedTotal = 0;
  for (const p of staticProviders) {
    staticAllocatedTotal += allocations.get(p.name) || 0;
  }

  // ---- 阶段 B：动态轮次节分配（接收全部动态预算 + 静态节未用完的余量） ----
  const CRITICAL_DYNAMIC = new Set(['writingTarget', 'scene']);
  const dynamicBudgetAvail = Math.max(0, sectionBudget - staticAllocatedTotal);
  let dynamicReserved = 0;

  // 先保底关键动态节（writingTarget、scene/POV），防止紧窗口下被长 memory/hub 等比挤压截断
  for (const p of dynamicProviders) {
    if (!CRITICAL_DYNAMIC.has(p.name)) continue;
    const floor = PROVIDER_FLOORS[p.name];
    const entry = built.get(p.name);
    if (!floor || !entry) continue;
    const avail = Math.max(0, dynamicBudgetAvail - dynamicReserved);
    const want = Math.min(entry.fullTokens, Math.max(entry.wrapTokens + 1, floor));
    if (avail > entry.wrapTokens) {
      const grant = Math.min(want, avail);
      allocations.set(p.name, grant);
      dynamicReserved += grant;
    }
  }

  const remainingDynamicForFloors = Math.max(0, dynamicBudgetAvail - dynamicReserved);
  const dynamicFloorNeeds = [];
  let dynamicFloorWant = 0;
  for (const p of dynamicProviders) {
    if (CRITICAL_DYNAMIC.has(p.name)) continue;
    const floor = PROVIDER_FLOORS[p.name];
    if (!floor) continue;
    const entry = built.get(p.name);
    if (!entry) continue;
    const want = Math.min(entry.fullTokens, Math.max(entry.wrapTokens + 1, floor));
    dynamicFloorNeeds.push({ name: p.name, want, wrapTokens: entry.wrapTokens });
    dynamicFloorWant += want;
  }

  if (dynamicFloorWant <= remainingDynamicForFloors) {
    for (const item of dynamicFloorNeeds) {
      allocations.set(item.name, item.want);
      dynamicReserved += item.want;
    }
  } else if (remainingDynamicForFloors > 0 && dynamicFloorWant > 0) {
    let left = remainingDynamicForFloors;
    for (const item of dynamicFloorNeeds) {
      if (left <= item.wrapTokens) continue;
      const scaled = Math.min(left, Math.max(item.wrapTokens + 1, Math.floor((item.want * remainingDynamicForFloors) / dynamicFloorWant)));
      allocations.set(item.name, scaled);
      dynamicReserved += scaled;
      left -= scaled;
    }
  }

  waterFill(dynamicProviders, dynamicBudgetAvail - dynamicReserved, (_p, entry) => (
    entry.ceilingTokens !== undefined ? entry.ceilingTokens : entry.fullTokens
  ));

  // 解耦分配优先级与输出顺序：静态书级节先于动态轮次节输出，保障跨轮 KV-Cache 前缀稳定性
  const emitSorted = [...PROVIDERS].sort((a, b) => {
    const ra = EMIT_RANK.has(a.name) ? EMIT_RANK.get(a.name) : 1000 + a.priority;
    const rb = EMIT_RANK.has(b.name) ? EMIT_RANK.get(b.name) : 1000 + b.priority;
    return ra - rb || a.priority - b.priority;
  });

  for (const p of emitSorted) {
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

  const finalText = sections.join(SECTION_SEP);
  const usedTokens = finalText ? estimateTokens(finalText) : 0;
  const remainingTokens = Math.max(0, budget - usedTokens);
  const cleanParts = parts.map(({ _provider, _text, ...rest }) => rest);
  return {
    text: finalText,
    parts: cleanParts,
    budget,
    usedTokens,
    remainingTokens,
    unusedTokens: remainingTokens,
  };
}

async function assemble(ctx) {
  return (await assembleDetailed(ctx)).text;
}

module.exports = {
  assemble,
  assembleDetailed,
  escapeXml,
  truncateToTokens,
  PROVIDER_FLOORS,
  PROVIDER_WEIGHTS,
  STATIC_EMIT_ORDER,
  DYNAMIC_EMIT_ORDER,
};
