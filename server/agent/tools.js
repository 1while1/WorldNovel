// 兼容入口：Agent 工具由统一 registry + AI SDK adapter 生成，不再维护第二套业务实现。
const { toAISDKTools } = require('../tools/adapters/ai-sdk');
const { profiles } = require('../tools/registry');
const { DomainError } = require('../domain/errors');

function parsePositiveInt(value) {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function parseOptionalFiniteNumber(value) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function resolveToolProfile(context = {}) {
  const requested = typeof context.toolProfile === 'string' && context.toolProfile.trim()
    ? context.toolProfile.trim()
    : (typeof context.profile === 'string' && context.profile.trim() ? context.profile.trim() : '');
  if (requested) {
    if (!profiles[requested]) {
      throw new DomainError('INVALID_TOOL_PROFILE', `未知的工具配置集：${requested}`, 400, { profile: requested });
    }
    return requested;
  }
  // S3-05：discuss=只读工具面（agent-discuss）；execute=完整 agent 面（写操作仍走确认）
  return context.mode === 'discuss' ? 'agent-discuss' : 'agent';
}

async function buildTools(context = {}) {
  const profile = resolveToolProfile(context);
  return toAISDKTools(profile, {
    sessionId: context.sessionId || 'agent:anonymous',
    model: context.model || '',
    source: context.source || 'agent',
    actor: context.actor || 'author',
    bookId: parsePositiveInt(context.bookId),
    runGate: context.runGate,
    settledAction: context.settledAction,
    // S2-02：确认卡创建时快照发起运行 id（中断恢复可关联展示）
    runId: context.runId || null,
    // A-4：运行所属会话 id——只读工具（如规划笔记）据此把范围收在「本会话」。
    // runAgent 的 context 里已有该字段（routes/agent.js 注入），但本函数是白名单式重建，
    // 不显式带上就会在这里丢掉（实测：漏掉时列表工具拿不到会话范围，返 NOTE_SCOPE_REQUIRED）。
    conversationId: context.conversationId || null,
    // S3-02：服务端工具事件观察（会话证据持久化）
    onToolResult: context.onToolResult || null,
    readReceipts: context.readReceipts || null,
    readAttempts: context.readAttempts || null,
    // Headless simulation runtime: sandboxed autonomy, isolated scratchpad, and optional POV viewer
    autonomyMode: context.autonomyMode || 'interactive',
    scratchpad: context.scratchpad || null,
    chapterId: parsePositiveInt(context.chapterId ?? context.chapter_id),
    narrativeScope: context.narrativeScope || null,
    branchId: parsePositiveInt(context.branchId ?? context.branch_id),
    sceneId: parsePositiveInt(context.sceneId ?? context.scene_id),
    epistemicMode: context.epistemicMode || context.epistemic_mode || null,
    viewerCharacterId: parsePositiveInt(
      context.viewerCharacterId ?? context.viewer_character_id ?? context.povCharacterId ?? context.pov_character_id
    ),
    povCharacterId: parsePositiveInt(context.povCharacterId ?? context.pov_character_id),
    storyTimeOrder: parseOptionalFiniteNumber(context.storyTimeOrder ?? context.story_time_order),
    role: context.role || null,
    turn: context.turn ?? null,
    // S3-05：discuss / character 只读约束传给执行器（executeForModel 内 ensureAllowed 二次校验）
    profile,
  });
}

module.exports = { buildTools, resolveToolProfile };
