// Style-grounded Prose Renderer & Zero-Auto-Canon Export pipeline for simulation runs.
// Renders persisted simulation transcripts + POV-isolated inner monologue into narrative prose
// grounded in the book's resolved style packs, persisting previews to simulation_renders
// without modifying chapters or scenes until explicit author export.
const crypto = require('crypto');
const db = require('../db');
const llm = require('../llm');
const contextBudget = require('../contextBudget');
const runSvc = require('../runtime/run-service');
const { DomainError } = require('../domain/errors');
const stylePacks = require('../style/packs');
const styleProvider = require('../context/providers/style');
const chapterCatalog = require('../domain/chapterCatalog');
const { applyChapterMutationInTransaction } = require('../domain/chapterMutations');
const disclosureGate = require('../domain/disclosureGate');
const scenes = require('../domain/scenes');
const orchestrator = require('./orchestrator');
const storylinePlanner = require('./storylinePlanner');
const proseFactVerifier = require('./proseFactVerifier');
const budgetedAiRunner = require('./budgetedAiRunner');

const VALID_EXPORT_MODES = new Set(['new_chapter', 'append_chapter', 'scene_only']);
const MAX_PROSE_CONTINUATIONS = 3;

function newRenderId() {
  return `rnd_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function parsePositiveInt(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function extractJsonObject(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const candidates = [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) candidates.push(fenced[1].trim());
  candidates.push(text);
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch (_) {
      // try next candidate
    }
  }
  return null;
}

function formatRenderRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    simId: row.sim_id,
    bookId: Number(row.book_id),
    povCharacterId: row.pov_character_id != null ? Number(row.pov_character_id) : null,
    storylineId: row.storyline_id ?? null,
    turnStart: Number(row.turn_start),
    turnEnd: Number(row.turn_end),
    stylePacks: parseJsonSafe(row.style_packs_json, []),
    renderedProse: row.rendered_prose || '',
    sceneMetadata: parseJsonSafe(row.scene_metadata_json, {}),
    modelName: row.model_name ?? null,
    exportTarget: parseJsonSafe(row.export_target_json, null),
    createdAt: row.created_at,
  };
}

function loadCharacterStatesForRange(simId, turnStart, turnEnd) {
  try {
    const hasTable = Boolean(
      db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'simulation_character_states'")
    );
    if (!hasTable) return [];
    return db.all(
      `SELECT sim_id, character_id, turn, beliefs_json, desires_json, intentions_json,
              emotional_state, inner_monologue, public_action, disclosure_meta_json, created_at
       FROM simulation_character_states
       WHERE sim_id = ? AND turn >= ? AND turn <= ?
       ORDER BY turn ASC, character_id ASC`,
      [String(simId), Number(turnStart), Number(turnEnd)]
    );
  } catch (_) {
    return [];
  }
}

function extractPrivateSecretTokens(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const tokens = new Set();
  const patterns = [
    /「([^」]{2,32})」/g,
    /『([^』]{2,32})』/g,
    /“([^”]{2,32})”/g,
    /"([^"]{2,32})"/g,
    /《([^》]{2,32})》/g,
    /(?:暗号|密码|口令|密信|秘密|真相|代号)[为是：:\s]*([^\s，。！？、；;""''「」『』]{2,24})/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(raw)) !== null) {
      const candidate = String(m[1] || '').trim();
      if (candidate.length >= 2) tokens.add(candidate);
    }
  }
  const clauses = raw
    .split(/[。！？\r\n]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 8);
  for (const c of clauses) {
    tokens.add(c);
  }
  return [...tokens];
}

function collectVisibleTurnObservations(turn, povCharacter) {
  const lines = [];
  const publicObsText = typeof turn?.publicObservation === 'string' && turn.publicObservation.trim()
    ? turn.publicObservation.trim()
    : (typeof turn?.public_observation === 'string' && turn.public_observation.trim()
      ? turn.public_observation.trim()
      : '');
  if (publicObsText) {
    lines.push(`【公开环境观察】${publicObsText}`);
  }

  const structured = Array.isArray(turn?.observations) ? turn.observations : [];
  if (structured.length > 0) {
    for (const obs of structured) {
      if (!obs || typeof obs !== 'object') continue;
      const text = String(obs.text || '').trim();
      if (!text) continue;
      if (obs.visibility === 'public') {
        lines.push(`【公开环境观察】${text}`);
        continue;
      }
      if (!povCharacter) {
        // Objective perspective: NEVER include any character's private or unattributed observation.
        continue;
      }
      const obsCharId = parsePositiveInt(obs.characterId ?? obs.character_id);
      if (obsCharId != null && obsCharId === Number(povCharacter.id)) {
        lines.push(`【${povCharacter.name}的私人观察（仅限该POV视角）】${text}`);
      }
    }
  }
  // Conservative legacy handling: when structured `observations` is missing/empty and only a raw
  // unattributed `turn.observation` string exists, do NOT pass it to either single-POV or objective
  // prompts so merged multi-character private observations cannot leak.
  return lines;
}

function collectForbiddenPrivateTextsForTurn(allTurns, stateRows, povCharacter, maxTurn) {
  const texts = [];
  for (const t of allTurns || []) {
    if (Number(t.turn) > Number(maxTurn)) continue;
    const structured = Array.isArray(t.observations) ? t.observations : [];
    for (const obs of structured) {
      if (!obs || typeof obs !== 'object' || obs.visibility === 'public') continue;
      const obsCharId = parsePositiveInt(obs.characterId ?? obs.character_id);
      if (!povCharacter || obsCharId == null || obsCharId !== Number(povCharacter.id)) {
        const text = String(obs.text || '').trim();
        if (text) texts.push(text);
      }
    }
    for (const a of (Array.isArray(t.actions) ? t.actions : [])) {
      if (!a || typeof a !== 'object') continue;
      const charId = parsePositiveInt(a.characterId ?? a.character_id);
      if (!povCharacter || charId == null || charId !== Number(povCharacter.id)) {
        const mono = String(a.innerMonologue ?? a.inner_monologue ?? '').trim();
        if (mono) texts.push(mono);
      }
    }
  }
  for (const row of stateRows || []) {
    if (Number(row.turn) > Number(maxTurn)) continue;
    if (!povCharacter || Number(row.character_id) !== Number(povCharacter.id)) {
      const mono = String(row.inner_monologue || '').trim();
      if (mono) texts.push(mono);
    }
  }
  return texts;
}

function collectAllowedVisibleTextUpToTurn(allTurns, povCharacter, maxTurn) {
  const chunks = [];
  for (const t of allTurns || []) {
    if (Number(t.turn) > Number(maxTurn)) continue;
    if (typeof t.publicObservation === 'string' && t.publicObservation.trim()) {
      chunks.push(t.publicObservation.trim());
    }
    if (typeof t.public_observation === 'string' && t.public_observation.trim()) {
      chunks.push(t.public_observation.trim());
    }
    for (const obs of (Array.isArray(t.observations) ? t.observations : [])) {
      if (!obs || typeof obs !== 'object') continue;
      const text = String(obs.text || '').trim();
      if (!text) continue;
      const obsCharId = parsePositiveInt(obs.characterId ?? obs.character_id);
      if (obs.visibility === 'public' || (povCharacter && obsCharId != null && obsCharId === Number(povCharacter.id))) {
        chunks.push(text);
      }
    }
    for (const a of (Array.isArray(t.actions) ? t.actions : [])) {
      if (a && typeof a.action === 'string' && a.action.trim()) {
        chunks.push(a.action.trim());
      }
    }
  }
  return chunks.join('\n').toLocaleLowerCase('zh-CN');
}

function sanitizePerspectiveText(rawText, { forbiddenTokens = [], gatedSecrets = [] } = {}) {
  const text = String(rawText || '').trim();
  if (!text) return '';
  const hasForbiddenToken = (segment) => {
    const low = segment.toLocaleLowerCase('zh-CN');
    return forbiddenTokens.some(tok => tok && low.includes(tok.toLocaleLowerCase('zh-CN')));
  };
  const hasGatedSecret = (segment) => {
    if (!gatedSecrets.length) return false;
    try {
      return Boolean(disclosureGate.checkDeterministic(segment, gatedSecrets).blocked);
    } catch (_) {
      return false;
    }
  };
  const isSegmentSafe = (segment) => !hasForbiddenToken(segment) && !hasGatedSecret(segment);
  if (isSegmentSafe(text)) return text;

  // Split conservatively by sentence/newline boundaries and retain only safe segments.
  const segments = text
    .split(/(?<=[。！？\n])/)
    .map(s => s.trim())
    .filter(Boolean);
  const safeSegments = segments.filter(isSegmentSafe);
  return safeSegments.join('').trim();
}

function computePrivateOnlyTokens(allTurns, stateRows, povCharacter, maxTurn) {
  const forbiddenTexts = collectForbiddenPrivateTextsForTurn(allTurns, stateRows, povCharacter, maxTurn);
  if (!forbiddenTexts.length) return [];
  const allowedHay = collectAllowedVisibleTextUpToTurn(allTurns, povCharacter, maxTurn);
  const out = [];
  const seen = new Set();
  for (const text of forbiddenTexts) {
    for (const tok of extractPrivateSecretTokens(text)) {
      const low = tok.toLocaleLowerCase('zh-CN');
      if (seen.has(low)) continue;
      if (allowedHay.includes(low)) continue;
      seen.add(low);
      out.push(tok);
    }
  }
  return out;
}

function normalizeSceneMetadata(rawMeta, defaults = {}) {
  const m = rawMeta && typeof rawMeta === 'object' ? rawMeta : {};
  return {
    title: String(m.title || defaults.title || '').trim(),
    abstract_act: String(m.abstract_act || m.abstractAct || defaults.abstract_act || '').trim(),
    pov_character_id: parsePositiveInt(m.pov_character_id ?? m.povCharacterId) ?? defaults.pov_character_id ?? null,
    location_label: String(m.location_label || m.locationLabel || defaults.location_label || '').trim(),
    story_time_label: String(m.story_time_label || m.storyTimeLabel || defaults.story_time_label || '').trim(),
  };
}

function looksLikeRawJsonPayload(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return true;
  if (/^```json\b/i.test(trimmed)) return true;
  if (/^```\s*[\[{]/.test(trimmed)) return true;
  return false;
}

function parseRendererOutput(rawResult, defaults = {}) {
  if (rawResult && typeof rawResult === 'object' && typeof rawResult.prose === 'string') {
    const trimmedProse = rawResult.prose.trim();
    if (looksLikeRawJsonPayload(trimmedProse) && !extractJsonObject(trimmedProse)) {
      return {
        prose: '',
        sceneMetadata: normalizeSceneMetadata(rawResult.sceneMetadata || rawResult.scene_metadata, defaults),
        modelName: rawResult.modelName || rawResult.model_name || null,
        hasExplicitMetadata: Boolean(rawResult.sceneMetadata || rawResult.scene_metadata),
        rejectedRawJson: true,
      };
    }
    return {
      prose: trimmedProse,
      sceneMetadata: normalizeSceneMetadata(rawResult.sceneMetadata || rawResult.scene_metadata, defaults),
      modelName: rawResult.modelName || rawResult.model_name || null,
      hasExplicitMetadata: Boolean(rawResult.sceneMetadata || rawResult.scene_metadata),
      rejectedRawJson: false,
    };
  }
  const rawText = typeof rawResult === 'string'
    ? rawResult
    : String((rawResult && (rawResult.text || rawResult.finalContent)) || '');
  const modelName = rawResult && typeof rawResult === 'object'
    ? (rawResult.modelName || rawResult.model_name || null)
    : null;
  const parsed = extractJsonObject(rawText);
  if (parsed && typeof parsed.prose === 'string' && parsed.prose.trim()) {
    return {
      prose: parsed.prose.trim(),
      sceneMetadata: normalizeSceneMetadata(parsed.sceneMetadata || parsed.scene_metadata, defaults),
      modelName,
      hasExplicitMetadata: Boolean(parsed.sceneMetadata || parsed.scene_metadata),
      rejectedRawJson: false,
    };
  }
  if (looksLikeRawJsonPayload(rawText)) {
    return {
      prose: '',
      sceneMetadata: normalizeSceneMetadata(null, defaults),
      modelName,
      hasExplicitMetadata: false,
      rejectedRawJson: true,
    };
  }
  return {
    prose: rawText.trim(),
    sceneMetadata: normalizeSceneMetadata(null, defaults),
    modelName,
    hasExplicitMetadata: false,
    rejectedRawJson: false,
  };
}

function joinProseContinuation(accumulated, continuation) {
  const prev = String(accumulated || '').trimEnd();
  const next = String(continuation || '').trim();
  if (!prev) return next;
  if (!next) return prev;
  const endsCleanly = /[。！？.!?\n」』”"]$/.test(prev);
  return endsCleanly ? `${prev}\n\n${next}` : `${prev}${next}`;
}

async function renderSimulationProse(simId, options = {}) {
  const simKey = String(simId || '').trim();
  if (!simKey) {
    throw new DomainError('VALIDATION_ERROR', 'simId 不能为空', 400, { field: 'simId' });
  }

  // Acquire ONLY sim:session:<simId>; NEVER acquire book:write:<bookId>.
  const scopes = [runSvc.simSessionScope(simKey)];
  const ownerId = `sim-render:${simKey}:${crypto.randomBytes(3).toString('hex')}`;
  const acquired = runSvc.acquireScopes(scopes, ownerId);
  if (!acquired.ok) {
    throw new DomainError('SIMULATION_BUSY', '推演会话正被占用，请稍后再试', 409, { busy: acquired.busy });
  }

  try {
    const sim = orchestrator.getSimulation(simKey);
    const requestedBookId = parsePositiveInt(options.bookId ?? options.book_id);
    if (requestedBookId && Number(sim.bookId) !== requestedBookId) {
      throw new DomainError('SIMULATION_NOT_FOUND', '推演会话不属于当前书籍', 404, {
        bookId: requestedBookId,
        simId: simKey,
      });
    }
    const bookId = Number(sim.bookId);

    const transcript = Array.isArray(sim.transcript) ? sim.transcript : [];
    if (!transcript.length) {
      throw new DomainError('VALIDATION_ERROR', '推演尚无已完成回合，无法渲染正文', 400, { simId: simKey });
    }

    const rawStorylineId = options.storylineId ?? options.storyline_id;
    let storyline = null;
    if (rawStorylineId !== undefined && rawStorylineId !== null && String(rawStorylineId).trim()) {
      storyline = storylinePlanner.getSimulationStoryline(bookId, simKey, String(rawStorylineId).trim());
    }

    const minTurn = Number(transcript[0].turn) || 1;
    const maxTurn = Number(transcript[transcript.length - 1].turn) || minTurn;
    const rawStart = parsePositiveInt(options.turnStart ?? options.turn_start) ?? (storyline ? storyline.turnStart : null);
    const rawEnd = parsePositiveInt(options.turnEnd ?? options.turn_end) ?? (storyline ? storyline.turnEnd : null);
    const turnStart = rawStart != null ? Math.max(minTurn, Math.min(maxTurn, rawStart)) : minTurn;
    const turnEnd = rawEnd != null ? Math.max(turnStart, Math.min(maxTurn, rawEnd)) : maxTurn;

    const selectedTurns = transcript.filter(t => Number(t.turn) >= turnStart && Number(t.turn) <= turnEnd);
    if (!selectedTurns.length) {
      throw new DomainError('VALIDATION_ERROR', '指定回合范围内没有可渲染的推演记录', 400, { turnStart, turnEnd });
    }

    const rawPovId = options.povCharacterId ?? options.pov_character_id ?? options.viewerCharacterId ?? options.viewer_character_id;
    let povCharacter = null;
    if (rawPovId !== undefined && rawPovId !== null && rawPovId !== '') {
      const povId = parsePositiveInt(rawPovId);
      if (!povId) {
        throw new DomainError('VALIDATION_ERROR', 'povCharacterId 必须是正整数', 400, { field: 'povCharacterId' });
      }
      povCharacter = db.get('SELECT id, name, role FROM characters WHERE id = ? AND book_id = ?', [povId, bookId]);
      if (!povCharacter) {
        throw new DomainError('CHARACTER_NOT_FOUND', 'POV 角色不存在或不属于当前书籍', 404, { povCharacterId: povId, bookId });
      }
    }

    // Load persisted BDI/monologue rows up to turnEnd for strict POV isolation & leakage filtering.
    const stateRows = loadCharacterStatesForRange(simKey, minTurn, turnEnd);
    const povMonologueByTurn = new Map();
    if (povCharacter) {
      for (const row of stateRows) {
        if (Number(row.character_id) !== Number(povCharacter.id)) continue;
        if (Number(row.turn) < turnStart || Number(row.turn) > turnEnd) continue;
        if (row.inner_monologue && String(row.inner_monologue).trim()) {
          povMonologueByTurn.set(Number(row.turn), {
            innerMonologue: String(row.inner_monologue).trim(),
            emotionalState: String(row.emotional_state || '').trim(),
          });
        }
      }
    }

    let gatedSecrets = [];
    if (povCharacter) {
      try {
        const numericBranchId = parsePositiveInt(sim.branchId);
        gatedSecrets = disclosureGate.collectGatedSecrets(bookId, povCharacter.id, {
          chapterId: sim.chapterId ?? undefined,
          storyTimeOrder: sim.storyTimeOrder ?? undefined,
          branchId: numericBranchId ?? undefined,
        });
      } catch (_) {
        gatedSecrets = [];
      }
    }

    // Resolve and compile book style packs using shared style provider helpers.
    const styleFlag = options.styleEnabled !== undefined
      ? Boolean(options.styleEnabled)
      : (options.style_enabled !== undefined ? Boolean(options.style_enabled) : true);
    let styleText = '';
    let resolvedStylePacks = [];
    if (styleFlag && styleProvider.styleLayerEnabled(db)) {
      const resolved = stylePacks.resolveForBook(bookId);
      const chain = Array.isArray(resolved?.chain) ? resolved.chain : [];
      if (chain.length) {
        const budgetChars = styleProvider.computeDynamicStyleBudgetChars(options.systemTokenBudget);
        if (budgetChars > 0) {
          styleText = stylePacks.compileCardsText(chain.map(p => p.id), { maxChars: budgetChars });
        }
        resolvedStylePacks = chain.map(p => ({
          id: p.id,
          name: p.name,
          slug: p.slug || '',
          source: resolved.source || 'bound',
        }));
      }
    }

    const systemPrompt = [
      '你是小说正文的「风格化渲染器（Prose Renderer）」。',
      '你的任务是将多智能体故事推演的回合记录改写为流畅、连贯、符合本书文风的小说正文草稿。',
      povCharacter
        ? `【严格视角约束】本段正文必须严格采用「${povCharacter.name}」(id=${povCharacter.id}) 的有限第三人称/贴身视角；允许融入下方提供的「${povCharacter.name}」内心独白与情绪，绝不得写入其他任何角色的内心独白或视角外隐秘心理。`
        : '【视角约束】采用客观第三人称叙事，仅描写公开可见的动作、对话与环境变化，不得捏造未在记录中出现的私密心理。',
      styleText ? styleText : '',
      '请直接输出完整的 Markdown 小说正文段落，不要包裹 JSON、不要输出额外元信息或代码块标记。',
    ].filter(Boolean).join('\n\n');

    const buildTurnBlock = (t) => {
      const obsLines = collectVisibleTurnObservations(t, povCharacter);
      const privateOnlyTokens = computePrivateOnlyTokens(transcript, stateRows, povCharacter, Number(t.turn));
      const lines = [
        `### 第 ${t.turn} 回合`,
        ...obsLines,
        '【公开行动与对话】',
        ...(Array.isArray(t.actions) ? t.actions : []).map(a => `- ${a.characterName}：${a.action}`),
      ];
      if (povCharacter && povMonologueByTurn.has(Number(t.turn))) {
        const povMemo = povMonologueByTurn.get(Number(t.turn));
        lines.push(`【${povCharacter.name}的内心独白（仅限该POV视角）】${povMemo.innerMonologue}`);
        if (povMemo.emotionalState) {
          lines.push(`【${povCharacter.name}的情绪状态】${povMemo.emotionalState}`);
        }
      }
      if (t.resolution) {
        const safeResolution = sanitizePerspectiveText(t.resolution, {
          forbiddenTokens: privateOnlyTokens,
          gatedSecrets,
        });
        if (safeResolution) {
          lines.push(`【主持人裁决】${safeResolution}`);
        }
      }
      return lines.filter(Boolean).join('\n');
    };

    const turnByNumber = new Map(selectedTurns.map(t => [Number(t.turn), t]));
    let narrativeContentBlock;
    if (storyline && Array.isArray(storyline.beats) && storyline.beats.length > 0) {
      const orderedBeats = [...storyline.beats].sort(
        (a, b) => (Number(a.narrativeOrder || 0) - Number(b.narrativeOrder || 0))
          || (Number(a.chronologicalOrder || 0) - Number(b.chronologicalOrder || 0))
      );
      const beatSections = orderedBeats.map((beat) => {
        const boundTurns = (Array.isArray(beat.sourceTurnIds) ? beat.sourceTurnIds : [])
          .map(tid => turnByNumber.get(Number(tid)))
          .filter(Boolean);
        const header = [
          `## 叙事顺序 #${beat.narrativeOrder}（客观时间序 #${beat.chronologicalOrder} · 来源回合：${(beat.sourceTurnIds || []).join(', ')}）· ${beat.title}`,
          beat.summary ? `【节拍摘要】${beat.summary}` : '',
          Array.isArray(beat.consequences) && beat.consequences.length
            ? `【因果后果】${beat.consequences.join('；')}`
            : '',
          Array.isArray(beat.unresolvedConflicts) && beat.unresolvedConflicts.length
            ? `【未解冲突】${beat.unresolvedConflicts.join('；')}`
            : '',
          Array.isArray(beat.foreshadowing) && beat.foreshadowing.length
            ? `【伏笔呼应】${beat.foreshadowing.join('；')}`
            : '',
          Array.isArray(beat.evidenceGaps) && beat.evidenceGaps.length
            ? `【证据缺口护栏（禁止自行编造）】${beat.evidenceGaps.map(g => g.message || g.type).join('；')}`
            : '',
        ].filter(Boolean);
        const turnDetails = boundTurns.map(buildTurnBlock);
        return [...header, ...turnDetails].join('\n');
      });

      const compressedSection = Array.isArray(storyline.compressedTurns) && storyline.compressedTurns.length > 0
        ? [
          '【压缩日常过渡摘要（一笔带过，勿喧宾夺主）】',
          ...storyline.compressedTurns.map(g => `- ${g.summary}`),
        ].join('\n')
        : '';

      const gapGuardrailSection = Array.isArray(storyline.evidenceGaps) && storyline.evidenceGaps.length > 0
        ? [
          '【全局证据缺口护栏】以下动机或因果在推演中缺乏充分依据，请保持克制留白，切勿擅自补全未发生事实：',
          ...storyline.evidenceGaps.map(g => `- ${g.message || g.type}`),
        ].join('\n')
        : '';

      narrativeContentBlock = [
        `【故事线规划】storylineId=${storyline.id}，已选候选=${storyline.selectedCandidateId || ''}。请严格按照下方「叙事顺序」展开正文，并尊重标注的「客观时间序」（支持倒叙/插叙但不得篡改事实先后）。`,
        compressedSection,
        ...beatSections,
        gapGuardrailSection,
      ].filter(Boolean).join('\n\n');
    } else {
      narrativeContentBlock = selectedTurns.map(buildTurnBlock).join('\n\n');
    }

    const premisePrivateTokens = computePrivateOnlyTokens(transcript, stateRows, povCharacter, turnEnd);
    const safePremise = sanitizePerspectiveText(sim.premise || '', {
      forbiddenTokens: premisePrivateTokens,
      gatedSecrets,
    });

    const modelOverride = options.modelOverride ?? options.model_override;
    const activeModelHint = typeof modelOverride === 'string' && modelOverride.trim()
      ? modelOverride.trim()
      : (modelOverride && typeof modelOverride === 'object' && modelOverride.model
        ? String(modelOverride.model)
        : llm.llmConfig().model);
    const headerLines = [
      `【书名】${sim.bookTitle || ''}`,
      safePremise ? `【推演前提】${safePremise}` : '',
      `【回合范围】第 ${turnStart} 回合至第 ${turnEnd} 回合`,
      povCharacter ? `【指定 POV 角色】${povCharacter.name} (id=${povCharacter.id})` : '【指定 POV 角色】无（客观第三人称）',
    ].filter(Boolean);
    const footerLine = '请基于以上推演记录直接输出流畅连贯的 Markdown 小说正文。';
    const headerAndFooterTokens = contextBudget.estimateTokens([...headerLines, footerLine].join('\n\n'));
    const inputTokenBudget = budgetedAiRunner.resolveInputTokenBudget(activeModelHint, 6000, {
      systemTokens: contextBudget.estimateTokens(systemPrompt),
      minTokens: 1024,
    });
    const narrativeBudget = Math.max(512, inputTokenBudget - headerAndFooterTokens - 128);
    const boundedNarrativeBlock = contextBudget.estimateTokens(narrativeContentBlock) > narrativeBudget
      ? llm.fitTextToTokenBudget(narrativeContentBlock, narrativeBudget, {
          mode: 'head',
          suffix: '\n\n……（部分回合细节已按模型上下文预算裁剪）',
        })
      : narrativeContentBlock;

    const userPrompt = [
      ...headerLines,
      boundedNarrativeBlock,
      footerLine,
    ].filter(Boolean).join('\n\n');

    let rawOutput;
    let resolvedModelName = null;
    let continuationsUsed = 0;
    let proseTruncated = false;
    const abortSignal = options.abortSignal || options.signal || undefined;
    const onPrompt = typeof options.onPrompt === 'function' ? options.onPrompt : null;
    const resolvedPovCharacterId = povCharacter ? povCharacter.id : null;

    if (typeof options.proseRunner === 'function') {
      if (onPrompt) {
        await onPrompt({
          stage: 'prose_runner',
          continuationIndex: 0,
          systemPrompt,
          userPrompt,
          povCharacterId: resolvedPovCharacterId,
          simId: simKey,
          turnStart,
          turnEnd,
        });
      }
      rawOutput = await options.proseRunner({
        systemPrompt,
        userPrompt,
        modelOverride,
        role: 'prose_renderer',
        simId: simKey,
        bookId,
        povCharacterId: resolvedPovCharacterId,
        storylineId: storyline ? storyline.id : null,
        storyline,
        turnStart,
        turnEnd,
        styleText,
        stylePacks: resolvedStylePacks,
      });
      if (rawOutput && typeof rawOutput === 'object' && rawOutput.modelName) {
        resolvedModelName = rawOutput.modelName;
      }
    } else {
      if (onPrompt) {
        await onPrompt({
          stage: 'prose_render',
          continuationIndex: 0,
          systemPrompt,
          userPrompt,
          povCharacterId: resolvedPovCharacterId,
          simId: simKey,
          turnStart,
          turnEnd,
        });
      }
      const firstRun = await budgetedAiRunner.runBudgetedGenerateText({
        role: 'creative_prose',
        modelRole: 'prose_renderer',
        modelOverride,
        operation: 'chat',
        minOutputTokens: 6000,
        system: systemPrompt,
        prompt: userPrompt,
        abortSignal,
        bookId,
        simulationId: simKey,
        scope: 'prose_render',
        generateTextImpl: options.generateTextImpl,
        getModelImpl: options.getModelImpl,
      });
      resolvedModelName = firstRun.modelName;
      let accumulatedText = firstRun.text;
      let lastTruncated = firstRun.truncated;

      while (
        lastTruncated
        && continuationsUsed < MAX_PROSE_CONTINUATIONS
        && accumulatedText.trim()
        && !looksLikeRawJsonPayload(accumulatedText)
      ) {
        continuationsUsed += 1;
        const tailBudget = Math.min(2000, Math.max(400, Math.floor(inputTokenBudget * 0.35)));
        const proseTail = llm.fitTextToTokenBudget(accumulatedText, tailBudget, {
          mode: 'tail',
          suffix: '……（前文已生成）\n',
        });
        const continuePrompt = [
          `【书名】${sim.bookTitle || ''}`,
          `【回合范围】第 ${turnStart} 回合至第 ${turnEnd} 回合`,
          '【已生成正文结尾】',
          proseTail,
          '上一段正文因长度限制尚未写完。请紧接上文自然续写剩余情节与收尾，直接输出 Markdown 正文，不要重复前文内容，也不要输出 JSON 或解释。',
        ].join('\n\n');
        if (onPrompt) {
          await onPrompt({
            stage: 'prose_render_continue',
            continuationIndex: continuationsUsed,
            systemPrompt,
            userPrompt: continuePrompt,
            povCharacterId: resolvedPovCharacterId,
            simId: simKey,
            turnStart,
            turnEnd,
          });
        }
        const nextRun = await budgetedAiRunner.runBudgetedGenerateText({
          role: 'creative_prose',
          modelRole: 'prose_renderer',
          modelOverride,
          operation: 'chat',
          minOutputTokens: 4096,
          system: systemPrompt,
          prompt: continuePrompt,
          abortSignal,
          bookId,
          simulationId: simKey,
          scope: 'prose_render_continue',
          generateTextImpl: options.generateTextImpl,
          getModelImpl: options.getModelImpl,
        });
        const nextChunk = String(nextRun.text || '').trim();
        if (!nextChunk) {
          lastTruncated = nextRun.truncated;
          break;
        }
        accumulatedText = joinProseContinuation(accumulatedText, nextChunk);
        lastTruncated = nextRun.truncated;
      }

      proseTruncated = Boolean(lastTruncated);
      rawOutput = { text: accumulatedText, modelName: resolvedModelName };
    }

    const defaults = {
      title: `${sim.bookTitle || '推演'}·第${turnStart}-${turnEnd}回合草稿`,
      abstract_act: safePremise || '',
      pov_character_id: povCharacter ? povCharacter.id : null,
      location_label: '',
      story_time_label: '',
    };
    const parsed = parseRendererOutput(rawOutput, defaults);
    if (!parsed.prose) {
      throw new DomainError(
        'PROSE_RENDER_EMPTY',
        parsed.rejectedRawJson ? '正文渲染返回了未闭合的原始 JSON，已拒绝写入草稿' : '正文渲染结果为空',
        502,
        { simId: simKey, rejectedRawJson: Boolean(parsed.rejectedRawJson) }
      );
    }

    let finalSceneMetadata = parsed.sceneMetadata;
    if (
      !parsed.hasExplicitMetadata
      && typeof options.proseRunner !== 'function'
      && options.skipMetadataExtraction !== true
    ) {
      try {
        const excerpt = llm.fitTextToTokenBudget(parsed.prose, 1200, { mode: 'head' });
        const metaSystemPrompt = [
          '你是小说场景元数据提取器。',
          '请根据下方小说正文草稿提炼简短的结构化场景元数据，严格输出单个 JSON 对象：',
          '{"title":"场景标题","abstract_act":"本场核心戏剧动作摘要","pov_character_id":null,"location_label":"地点","story_time_label":"时间标签"}',
        ].join('\n');
        const metaUserPrompt = JSON.stringify({
          bookTitle: sim.bookTitle || '',
          turnRange: [turnStart, turnEnd],
          povCharacter: povCharacter ? { id: povCharacter.id, name: povCharacter.name } : null,
          premise: safePremise || '',
          proseExcerpt: excerpt,
        });
        const metaRun = await budgetedAiRunner.runBudgetedGenerateText({
          role: 'utility_json',
          modelRole: 'prose_renderer',
          modelOverride,
          operation: 'chat',
          maxTokens: 512,
          system: metaSystemPrompt,
          prompt: metaUserPrompt,
          abortSignal,
          bookId,
          simulationId: simKey,
          scope: 'prose_render_metadata',
          generateTextImpl: options.generateTextImpl,
          getModelImpl: options.getModelImpl,
        });
        const extractedMeta = extractJsonObject(metaRun.text);
        if (extractedMeta) {
          finalSceneMetadata = normalizeSceneMetadata(extractedMeta, defaults);
        }
      } catch (err) {
        const { isBudgetOrPricingError } = require('../evalCostBudget');
        if (isBudgetOrPricingError(err)) throw err;
        // Metadata extraction is best-effort; preserve rendered prose with deterministic defaults.
      }
    }

    const renderId = newRenderId();
    const now = new Date().toISOString();
    const finalModelName = parsed.modelName || resolvedModelName || null;

    // Zero-Auto-Canon: persist ONLY to simulation_renders; NEVER touch chapters or scenes.
    db.run(
      `INSERT INTO simulation_renders (
         id, sim_id, book_id, pov_character_id, storyline_id, turn_start, turn_end,
         style_packs_json, rendered_prose, scene_metadata_json,
         model_name, export_target_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      [
        renderId,
        simKey,
        bookId,
        povCharacter ? povCharacter.id : null,
        storyline ? storyline.id : null,
        turnStart,
        turnEnd,
        JSON.stringify(resolvedStylePacks),
        parsed.prose,
        JSON.stringify(finalSceneMetadata),
        finalModelName,
        now,
      ]
    );

    const row = db.get('SELECT * FROM simulation_renders WHERE id = ?', [renderId]);
    const formatted = formatRenderRow(row);
    formatted.diagnostics = {
      continuationsUsed,
      truncated: proseTruncated,
    };
    return formatted;
  } finally {
    runSvc.releaseScopes(scopes, ownerId);
  }
}

function listSimulationRenders(bookId, simId) {
  const bid = parsePositiveInt(bookId);
  if (!bid) throw new DomainError('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  const sim = orchestrator.getSimulation(simId);
  if (Number(sim.bookId) !== bid) {
    throw new DomainError('SIMULATION_NOT_FOUND', '推演会话不属于当前书籍', 404, { bookId: bid, simId });
  }
  const rows = db.all(
    'SELECT * FROM simulation_renders WHERE sim_id = ? AND book_id = ? ORDER BY created_at DESC, rowid DESC',
    [String(simId), bid]
  );
  return rows.map(formatRenderRow);
}

function getSimulationRender(bookId, simId, renderId) {
  const bid = parsePositiveInt(bookId);
  if (!bid) throw new DomainError('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  const row = db.get(
    'SELECT * FROM simulation_renders WHERE id = ? AND sim_id = ? AND book_id = ?',
    [String(renderId || ''), String(simId || ''), bid]
  );
  if (!row) {
    throw new DomainError('RENDER_NOT_FOUND', '指定的正文渲染记录不存在', 404, {
      bookId: bid,
      simId: String(simId || ''),
      renderId: String(renderId || ''),
    });
  }
  return formatRenderRow(row);
}

function exportSimulationRender(bookId, simId, renderId, options = {}) {
  const bid = parsePositiveInt(bookId);
  if (!bid) throw new DomainError('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  const render = getSimulationRender(bid, simId, renderId);

  const mode = String(options.mode || '').trim();
  if (!VALID_EXPORT_MODES.has(mode)) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'mode 必须是 new_chapter、append_chapter 或 scene_only',
      400,
      { field: 'mode', allowed: [...VALID_EXPORT_MODES] }
    );
  }

  const proseContent = typeof options.content === 'string' && options.content.trim()
    ? options.content
    : render.renderedProse;
  const rawMeta = options.sceneMetadata && typeof options.sceneMetadata === 'object'
    ? options.sceneMetadata
    : (options.scene_metadata && typeof options.scene_metadata === 'object' ? options.scene_metadata : {});
  const mergedMeta = normalizeSceneMetadata(
    { ...render.sceneMetadata, ...rawMeta },
    {
      title: options.title || render.sceneMetadata?.title || '',
      pov_character_id: render.povCharacterId ?? null,
    }
  );
  const createSceneFlag = Boolean(options.createScene ?? options.create_scene);
  const allowRetcon = Boolean(options.allowRetcon ?? options.allow_retcon);
  const retconReason = String(options.retconReason ?? options.retcon_reason ?? '').trim();

  // Pre-export bidirectional fact verification gate (Issue #76)
  const contentHash = proseFactVerifier.computeProseContentHash(proseContent);
  const latestVerification = proseFactVerifier.getLatestRenderVerification(bid, simId, render.id);
  if (!latestVerification) {
    throw new DomainError(
      'VERIFICATION_REQUIRED',
      '导出前必须先完成正文双向事实校验',
      409,
      { renderId: render.id }
    );
  }
  if (latestVerification.contentHash !== contentHash) {
    throw new DomainError(
      'VERIFICATION_STALE',
      '正文内容在校验后已被修改，请重新校验后再导出',
      409,
      {
        renderId: render.id,
        verificationId: latestVerification.id,
        expectedHash: latestVerification.contentHash,
        actualHash: contentHash,
      }
    );
  }

  const rawConfirmed = options.confirmedDisputes ?? options.confirmed_disputes;
  const normalizedConfirmedDisputes = [];
  const confirmedIdSet = new Set();
  if (Array.isArray(rawConfirmed)) {
    for (const entry of rawConfirmed) {
      if (typeof entry === 'string' && entry.trim()) {
        const id = entry.trim();
        if (!confirmedIdSet.has(id)) {
          confirmedIdSet.add(id);
          normalizedConfirmedDisputes.push({ id, confirmed: true });
        }
      } else if (entry && typeof entry === 'object') {
        const id = String(entry.id ?? entry.disputeId ?? entry.dispute_id ?? '').trim();
        const isConfirmed = entry.confirmed !== false;
        if (id && isConfirmed && !confirmedIdSet.has(id)) {
          confirmedIdSet.add(id);
          normalizedConfirmedDisputes.push({
            id,
            confirmed: true,
            note: String(entry.note || entry.reason || '').trim() || undefined,
          });
        }
      }
    }
  }

  const blockingDisputes = (Array.isArray(latestVerification.disputes) ? latestVerification.disputes : [])
    .filter(d => d && (d.severity === 'blocking' || d.blocking === true));
  const unconfirmedDisputes = blockingDisputes.filter(d => !confirmedIdSet.has(String(d.id || '')));
  if (unconfirmedDisputes.length > 0) {
    throw new DomainError(
      'UNCONFIRMED_DISPUTES',
      '存在未确认的阻断性事实争议，请逐项确认或修改正文后重试',
      409,
      {
        renderId: render.id,
        verificationId: latestVerification.id,
        unconfirmedDisputes,
      }
    );
  }

  return db.transaction(() => {
    let chapter = null;
    let scene = null;

    if (mode === 'append_chapter') {
      const targetChapterId = parsePositiveInt(options.chapterId ?? options.chapter_id);
      if (!targetChapterId) {
        throw new DomainError('VALIDATION_ERROR', 'append_chapter 模式必须提供 chapterId', 400, { field: 'chapterId' });
      }
      const targetChapter = db.get('SELECT * FROM chapters WHERE id = ? AND book_id = ?', [targetChapterId, bid]);
      if (!targetChapter) {
        throw new DomainError('CHAPTER_NOT_FOUND', '目标章节不存在', 404, { chapterId: targetChapterId, bookId: bid });
      }
      // Locked Chapter Guard: explicitly block locked chapters BEFORE applyChapterMutationInTransaction
      // so locked chapters are NEVER auto-unlocked or overwritten.
      if (Number(targetChapter.locked) === 1) {
        throw new DomainError(
          'CHAPTER_LOCKED',
          '目标章节已定稿锁定，禁止直接覆写或追加',
          409,
          { chapterId: targetChapterId }
        );
      }

      const expectedRevision = options.expectedRevision !== undefined
        ? options.expectedRevision
        : options.expected_revision;
      const existingContent = String(targetChapter.content || '');
      const nextContent = existingContent ? `${existingContent}\n\n${proseContent}` : proseContent;

      const mutation = applyChapterMutationInTransaction({
        bookId: bid,
        chapterId: targetChapterId,
        expectedRevision,
        patch: { content: nextContent },
        reason: `simulation-render-export:${render.id}`,
        allowRetcon,
        retconReason,
      });
      chapter = mutation.chapter;

      if (createSceneFlag) {
        scene = scenes.createScene(bid, {
          chapter_id: chapter.id,
          title: mergedMeta.title || options.title || chapter.title || '',
          abstract_act: mergedMeta.abstract_act || '',
          pov_character_id: mergedMeta.pov_character_id ?? render.povCharacterId ?? null,
          location_label: mergedMeta.location_label || '',
          story_time_label: mergedMeta.story_time_label || '',
        });
      }
    } else if (mode === 'new_chapter') {
      const draftChapter = chapterCatalog.createChapterInTransaction(bid, {
        title: typeof options.title === 'string' && options.title.trim()
          ? options.title.trim()
          : (mergedMeta.title || undefined),
        volumeId: options.volumeId ?? options.volume_id ?? null,
      });

      const mutation = applyChapterMutationInTransaction({
        bookId: bid,
        chapterId: draftChapter.id,
        expectedRevision: draftChapter.revision,
        patch: { content: proseContent },
        reason: `simulation-render-export:${render.id}`,
        allowRetcon,
        retconReason,
      });
      chapter = mutation.chapter;

      if (createSceneFlag) {
        scene = scenes.createScene(bid, {
          chapter_id: chapter.id,
          title: mergedMeta.title || chapter.title || '',
          abstract_act: mergedMeta.abstract_act || '',
          pov_character_id: mergedMeta.pov_character_id ?? render.povCharacterId ?? null,
          location_label: mergedMeta.location_label || '',
          story_time_label: mergedMeta.story_time_label || '',
        });
      }
    } else if (mode === 'scene_only') {
      const sim = orchestrator.getSimulation(simId);
      const targetChapterId = parsePositiveInt(options.chapterId ?? options.chapter_id ?? sim.chapterId);
      scene = scenes.createScene(bid, {
        chapter_id: targetChapterId,
        title: mergedMeta.title || options.title || '',
        abstract_act: mergedMeta.abstract_act || '',
        pov_character_id: mergedMeta.pov_character_id ?? render.povCharacterId ?? null,
        location_label: mergedMeta.location_label || '',
        story_time_label: mergedMeta.story_time_label || '',
      });
    }

    const exportTarget = {
      mode,
      chapterId: chapter ? Number(chapter.id) : (scene ? Number(scene.chapter_id) : null),
      sceneId: scene ? Number(scene.id) : null,
      verificationId: latestVerification.id,
      confirmedDisputes: normalizedConfirmedDisputes,
      exportedAt: new Date().toISOString(),
    };
    const persistedProse = String(proseContent).replace(/\r\n/g, '\n');
    db.run(
      'UPDATE simulation_renders SET rendered_prose = ?, export_target_json = ? WHERE id = ? AND book_id = ?',
      [persistedProse, JSON.stringify(exportTarget), render.id, bid]
    );
    const updatedRow = db.get('SELECT * FROM simulation_renders WHERE id = ?', [render.id]);
    return {
      render: formatRenderRow(updatedRow),
      chapter,
      scene,
    };
  });
}

function rejectSimulationRender(bookId, simId, renderId, options = {}) {
  const bid = parsePositiveInt(bookId);
  if (!bid) throw new DomainError('VALIDATION_ERROR', 'bookId 必须是正整数', 400, { field: 'bookId' });
  const render = getSimulationRender(bid, simId, renderId);
  const reason = String(options.reason || '').trim() || '作者拒绝此草稿';
  const rejectionRecord = {
    status: 'rejected',
    reason,
    rejectedAt: new Date().toISOString(),
  };
  db.run(
    'UPDATE simulation_renders SET export_target_json = ? WHERE id = ? AND book_id = ?',
    [JSON.stringify(rejectionRecord), render.id, bid]
  );
  const updatedRow = db.get('SELECT * FROM simulation_renders WHERE id = ?', [render.id]);
  return {
    render: formatRenderRow(updatedRow),
    rejected: true,
    reason,
  };
}

module.exports = {
  renderSimulationProse,
  listSimulationRenders,
  getSimulationRender,
  exportSimulationRender,
  rejectSimulationRender,
  parseRendererOutput,
  looksLikeRawJsonPayload,
  MAX_PROSE_CONTINUATIONS,
};
