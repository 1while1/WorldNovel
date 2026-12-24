// Tiered intent-routed tool profiles for tight context windows (<= 16384 tokens).
// Full profiles (writing=43, agent=72, agent-discuss=43) remain default on >= 32768 tiers.
// On 8K/16K tiers, loads a compact core (~8-10 essential tools) plus deterministic
// intent-routed domain packs, strictly intersected with the base profile allowlist
// and strictly enforcing mutation === 'read' for agent-discuss.
const { estimateTokens } = require('../../contextBudget');
const { listTools, listAllTools } = require('../registry');
const { toOpenAITools } = require('../adapters/openai');

const TIERED_WINDOW_THRESHOLD = 16384;
const DEFAULT_TIGHT_SCHEMA_CAP_8K = 2200;
const DEFAULT_TIGHT_SCHEMA_CAP_16K = 2450;

// Compact core profiles (~8-10 essential tools each, ~900-1,250 tokens).
const CORE_PROFILES = Object.freeze({
  writing: Object.freeze([
    'read_chapter',
    'list_chapters',
    'resolve_chapter',
    'search_evidence',
    'search_story',
    'get_story_state',
    'list_characters',
    'append_chapter',
    'replace_chapter',
  ]),
  agent: Object.freeze([
    'list_books',
    'list_chapters',
    'resolve_chapter',
    'read_chapter',
    'search_evidence',
    'get_story_state',
    'list_characters',
    'append_chapter',
    'replace_chapter',
  ]),
  'agent-discuss': Object.freeze([
    'list_books',
    'list_chapters',
    'resolve_chapter',
    'read_chapter',
    'search_evidence',
    'search_story',
    'get_story_state',
    'list_characters',
    'get_book_info',
  ]),
});

// Domain packs attached deterministically by intent routing on <= 16K tiers.
// Every pack is intersected with the base profile allowlist at resolution time,
// and agent-discuss additionally filters strictly to descriptor.mutation === 'read'.
const DOMAIN_PACKS = Object.freeze({
  chapter_editing: Object.freeze([
    'read_chapter_range',
    'grep_chapters',
    'create_chapter',
    'append_chapter',
    'replace_chapter',
    'set_chapter_meta',
    'summarize_chapter',
    'list_chapter_versions',
    'restore_chapter',
    'lock_chapter',
    'polish_text',
  ]),
  character_ledger: Object.freeze([
    'find_characters',
    'get_character_context',
    'get_character_relations',
    'get_character_timeline',
    'get_character_beliefs',
    'list_state_fields',
    'get_story_ledger',
    'get_story_event',
    'get_event_proposals',
    'create_character',
    'update_character_profile',
    'propose_story_event',
    'propose_relation_change',
  ]),
  outline_worldview: Object.freeze([
    'get_book_info',
    'list_worldview',
    'get_story_threads',
    'set_master_outline',
    'update_volume',
    'add_worldview',
    'create_story_thread',
    'update_story_thread',
    'update_book_progress',
    'check_drift',
    'consult_plot',
    'verify_chapter_consistency',
  ]),
  web_research: Object.freeze([
    'web_search',
    'web_extract',
    'batch_search',
    'skill_search',
  ]),
});

const PACK_PATTERNS = Object.freeze([
  {
    pack: 'web_research',
    pattern: /(联网|上网|搜索一下|网上查|查资料|查最新|网页|文献|百科|新闻|现实资料|考据|背景资料|web[_\s-]?search|search\s+the\s+web|online|internet|http:\/\/|https:\/\/)/i,
  },
  {
    pack: 'character_ledger',
    pattern: /(人物|角色|主角|配角|反派|关系|状态|台账|提案|设定卡|时间线|认知|心智|信念|别名|档案|character|relation|ledger|proposal|belief|timeline|profile)/i,
  },
  {
    pack: 'outline_worldview',
    pattern: /(大纲|总纲|卷纲|分卷|世界观|设定|伏笔|线索|剧情线|偏离|一致性|进度|outline|worldview|volume|thread|foreshadow|drift|consistency)/i,
  },
  {
    pack: 'chapter_editing',
    pattern: /(第[\d一二三四五六七八九十百千万零两]+章|章节|续写|改写|重写|润色|正文|回滚|版本|定稿|锁定|总结|概括|新建章|创建章|append|replace|chapter|rewrite|polish|version|summary)/i,
  },
]);

const COMPACT_TOOL_GUIDE_BASE = `
【工具规则】
- 查章/读文：先 resolve_chapter/list_chapters 取真实 ID，再 read_chapter；回忆旧文用 search_evidence/search_story。
- 写正文：用一次 replace_chapter 或 append_chapter 交齐完整正文；写工具需作者确认，未返回确认结果前不得声称已保存。
- 人物/台账：使用稳定人物数字 ID；动态状态/关系走事件提案。
- 联网需求必须调用 web_search，不得用站内检索替代。`;

let _descriptorByName = null;
function getDescriptorMap() {
  if (!_descriptorByName) {
    _descriptorByName = new Map(listAllTools().map(d => [d.name, d]));
  }
  return _descriptorByName;
}

const _singleToolTokenCache = new Map();
function estimateSingleToolTokens(profile, toolName) {
  const key = `${profile}:${toolName}`;
  if (!_singleToolTokenCache.has(key)) {
    const schemas = toOpenAITools(profile, { allowedTools: new Set([toolName]) });
    _singleToolTokenCache.set(key, schemas.length ? estimateTokens(JSON.stringify(schemas[0])) : 0);
  }
  return _singleToolTokenCache.get(key);
}

/**
 * Deterministic zero-LLM-call intent router for tight context tiers.
 * @param {string} userText
 * @returns {string[]} Matched domain pack names in priority order
 */
function detectIntentPacks(userText) {
  const text = String(userText || '').trim();
  if (!text) return [];
  const matched = [];
  for (const entry of PACK_PATTERNS) {
    if (entry.pattern.test(text)) {
      matched.push(entry.pack);
    }
  }
  return matched;
}

function isToolPermittedForProfile(profile, profileSet, toolName) {
  if (!profileSet.has(toolName)) return false;
  if (profile === 'agent-discuss') {
    const desc = getDescriptorMap().get(toolName);
    if (!desc || desc.mutation !== 'read') return false;
  }
  return true;
}

/**
 * Resolve active tool selection for a profile + context window + user prompt.
 * - >= 32768 (> 16384): full profile (tiered=false, allowedTools=null)
 * - <= 16384: compact core + matched intent packs, bounded by maxSchemaTokens
 */
function resolveTieredToolSelection({
  profile = 'writing',
  contextWindow = 32768,
  userText = '',
  packs = null,
  maxSchemaTokens = null,
} = {}) {
  const win = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0
    ? Math.floor(Number(contextWindow))
    : 32768;

  const baseTools = listTools(profile);
  const profileSet = new Set(baseTools.map(t => t.name));

  if (win > TIERED_WINDOW_THRESHOLD || !Object.hasOwn(CORE_PROFILES, profile)) {
    const schemas = toOpenAITools(profile);
    return {
      profile,
      tiered: false,
      packs: ['full'],
      allowedTools: null,
      toolNames: baseTools.map(t => t.name),
      schemas,
      schemaTokens: estimateTokens(JSON.stringify(schemas)),
    };
  }

  const schemaCap = Number.isFinite(Number(maxSchemaTokens)) && Number(maxSchemaTokens) > 0
    ? Math.floor(Number(maxSchemaTokens))
    : (win <= 8192 ? DEFAULT_TIGHT_SCHEMA_CAP_8K : DEFAULT_TIGHT_SCHEMA_CAP_16K);

  const selectedPacks = Array.isArray(packs)
    ? packs.filter(p => Object.hasOwn(DOMAIN_PACKS, p))
    : detectIntentPacks(userText);

  const selectedNames = [];
  const seen = new Set();
  let runningTokens = 4; // JSON array framing []

  const tryAdd = (name, force = false) => {
    if (seen.has(name)) return false;
    if (!isToolPermittedForProfile(profile, profileSet, name)) return false;
    const cost = estimateSingleToolTokens(profile, name) + 1;
    if (!force && runningTokens + cost > schemaCap) return false;
    seen.add(name);
    selectedNames.push(name);
    runningTokens += cost;
    return true;
  };

  for (const coreName of CORE_PROFILES[profile]) {
    tryAdd(coreName, true);
  }

  for (const packName of selectedPacks) {
    const packTools = DOMAIN_PACKS[packName] || [];
    for (const toolName of packTools) {
      tryAdd(toolName, false);
    }
  }

  const allowedTools = new Set(selectedNames);
  const schemas = toOpenAITools(profile, { allowedTools });
  const schemaTokens = estimateTokens(JSON.stringify(schemas));

  return {
    profile,
    tiered: true,
    packs: selectedPacks,
    allowedTools,
    toolNames: schemas.map(s => s.function.name),
    schemas,
    schemaTokens,
  };
}

function compactToolGuide(profile = 'writing', packs = []) {
  const extras = [];
  if (Array.isArray(packs) && packs.includes('character_ledger')) {
    extras.push('- 提交提案前先用 list_state_fields 查字段；未见过的 old_value 请省略。');
  }
  if (Array.isArray(packs) && packs.includes('web_research')) {
    extras.push('- 多维度并行查资料用 batch_search，单页精读用 web_extract。');
  }
  return extras.length ? `${COMPACT_TOOL_GUIDE_BASE}\n${extras.join('\n')}` : COMPACT_TOOL_GUIDE_BASE;
}

module.exports = {
  TIERED_WINDOW_THRESHOLD,
  DEFAULT_TIGHT_SCHEMA_CAP_8K,
  DEFAULT_TIGHT_SCHEMA_CAP_16K,
  CORE_PROFILES,
  DOMAIN_PACKS,
  COMPACT_TOOL_GUIDE_BASE,
  detectIntentPacks,
  resolveTieredToolSelection,
  compactToolGuide,
};
