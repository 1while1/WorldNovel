// Tier 1 确定性 SQLite 一致性不变量引擎（零 LLM 调用，本地同步执行）
// 与 server/domain/stateAudit.js 并列：在章节写入/定稿与事件提案采纳前拦截明显违背正典的不可能状态：
//   1) 已死亡角色在当前叙事时间点之后仍主动说话/行动（排除回忆/生前/梦境语境）
//   2) 同场交互角色的正典所在位置冲突（无移动/到达过渡）
//   3) 唯一物品（world_entities.is_unique=1）归属冲突或被非持有者使用
//   4) 投影完整性异常（复用 stateAudit.auditCharacterStates 高严重度投影体检）
const db = require('../db');
const stateAudit = require('./stateAudit');
const { listChapterPositions } = require('./chapterNavigation');
const { getAsOfState } = require('./temporalState');

const DEAD_VALUES = new Set(['死亡', '已死', '身亡', '阵亡', '逝世', '殒命', 'dead', 'deceased']);
const DEAD_BLOCKED_FIELDS = new Set(['location', 'goal', 'possession', 'action', 'emotion']);

const ACTIVE_ACTION_RE = /(?:说道|笑道|冷笑道|低声道|沉声道|开口|问道|喊道|答道|喝道|起身|站起|走上前|走进|走出|转身|抬头|挥手|拔剑|拔刀|出手|冲向|拿起|接过|点头|摇头|拍了拍|看向|凝视|推门|跃起|挥舞|说道：|道：|问：)|\b(?:said|spoke|replied|shouted|laughed|smiled|walked|ran|stood|rose|drew|attacked|waved|nodded|shook|grabbed|opened|entered)\b/iu;
const FLASHBACK_RE = /(?:回忆|生前|曾经|当年|昔日|遗言|墓碑|坟前|梦中|梦到|梦见|想起|追忆|旧事|亡魂|鬼魂|碑文|祭奠)|\b(?:remembered|recalled|flashback|memory of|in a dream|dreamed of|tombstone)\b/iu;
const TRAVEL_RE = /(?:赶到|抵达|来到|前往|离开|出发|传送|飞抵|奔赴|回到|进入|踏入|赶赴|千里之外|传音|书信|通信|电话)|\b(?:arrived|traveled|departed|teleported|returned|entered)\b/iu;
const ITEM_USE_RE = /(?:拔出|抽出|握着|手持|拿着|取出|拿出|祭出|挥动|佩着|佩戴|亮出|掏出|紧握|举起)|\b(?:drew|wielded|held|swung|brandished|gripped|pulled out|raised)\b/iu;
const ITEM_TRANSFER_RE = /(?:递给|交给|归还|交还|夺过|抢过|递向|交予|奉上|转交)|\b(?:handed|gave|returned|snatched|passed)\b/iu;

const ZH_OBJECT_PREFIX_RE = /(?:向|朝|对着|对|冲着|冲|给|替|为|把|将|被|让|叫|令|使|与|跟|同|和|帮|杀|刺|劈向|劈|砍向|砍|打|望向|望着|看向|看着|盯着|想起|想到|念起|提起|提到|说到|谈起|关于|祭奠|祭拜|告别|纪念|缅怀|悼念|已故|亡故|逝去|死去|死去的|已死的)(?:着|了|过)?$/u;
const EN_OBJECT_PREFIX_RE = /\b(?:to|for|with|from|of|by|at|about|against|toward|towards|near|beside|behind|before|after|remembering|mourning|mentioning|attacking|facing|visiting|burying)\s+(?:the\s+)?(?:dead\s+|late\s+|deceased\s+)?$/i;
const POSSESSIVE_SUFFIX_RE = /^(?:的|'s\b|’s\b)/iu;
const OTHER_SUBJECT_RE = /(?:众人|大家|他们|她们|人们)|\b(?:they|everyone|somebody|someone)\b/iu;

function parseJson(value, fallback = null) {
  try { return JSON.parse(value); } catch (_) { return fallback; }
}

function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[。！？!?\n])/u)
    .map(s => s.trim())
    .filter(Boolean);
}

function splitParagraphs(text) {
  return String(text || '')
    .split(/\n+/)
    .map(p => p.trim())
    .filter(Boolean);
}

function stripQuotedDialogue(sentence) {
  return String(sentence || '')
    .replace(/“[^”]*”/gu, ' ')
    .replace(/「[^」]*」/gu, ' ')
    .replace(/『[^』]*』/gu, ' ')
    .replace(/"[^"]*"/g, ' ');
}

function splitClauses(narration) {
  return String(narration || '')
    .split(/[，,；;：:——…\n]+/u)
    .map(c => c.trim())
    .filter(Boolean);
}

function isAsciiWordChar(ch) {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch));
}

function findAllOccurrences(text, needle) {
  const results = [];
  if (!needle) return results;
  const asciiWord = /^[A-Za-z0-9_ ]+$/.test(needle);
  let pos = 0;
  while (pos <= text.length - needle.length) {
    const idx = text.indexOf(needle, pos);
    if (idx === -1) break;
    const end = idx + needle.length;
    if (!asciiWord || (!isAsciiWordChar(text[idx - 1]) && !isAsciiWordChar(text[end]))) {
      results.push({ start: idx, end, name: needle });
    }
    pos = idx + needle.length;
  }
  return results;
}

function isObjectOrPossessiveMention(clause, start, end) {
  const prefix = clause.slice(Math.max(0, start - 24), start).trimEnd();
  if (prefix && (ZH_OBJECT_PREFIX_RE.test(prefix) || EN_OBJECT_PREFIX_RE.test(prefix))) {
    return true;
  }
  const suffix = clause.slice(end, end + 4);
  if (suffix && POSSESSIVE_SUFFIX_RE.test(suffix)) {
    return true;
  }
  return false;
}

function findClauseSubjectCandidates(clause, charDir) {
  const candidates = [];
  for (const [cid, info] of charDir) {
    for (const name of info.names) {
      if (!name) continue;
      for (const hit of findAllOccurrences(clause, name)) {
        if (isObjectOrPossessiveMention(clause, hit.start, hit.end)) continue;
        candidates.push({ charId: cid, name: hit.name, start: hit.start, end: hit.end });
      }
    }
  }
  candidates.sort((a, b) => a.start - b.start || b.end - a.end);
  return candidates;
}

function resolveClauseActor(clause, verbIndex, candidates, carriedSubjectId) {
  let closest = null;
  for (const cand of candidates) {
    if (cand.end <= verbIndex && verbIndex - cand.end <= 32) {
      closest = cand;
    }
  }
  if (closest) {
    const between = clause.slice(closest.end, verbIndex);
    if (!OTHER_SUBJECT_RE.test(between)) {
      return { charId: closest.charId, confidence: 'high' };
    }
    return null;
  }
  const beforeVerb = clause.slice(0, verbIndex);
  if (carriedSubjectId != null && verbIndex <= 10 && !OTHER_SUBJECT_RE.test(beforeVerb)) {
    return { charId: carriedSubjectId, confidence: 'high' };
  }
  return null;
}

function matchDeadCharacterActing(sentence, targetChar, charDir) {
  const narration = stripQuotedDialogue(sentence);
  const clauses = splitClauses(narration);
  let carriedSubjectId = null;

  for (const clause of clauses) {
    const candidates = findClauseSubjectCandidates(clause, charDir);
    const verbMatch = clause.match(ACTIVE_ACTION_RE);
    if (verbMatch) {
      const actor = resolveClauseActor(clause, verbMatch.index, candidates, carriedSubjectId);
      if (actor && actor.charId === targetChar.id) {
        return actor;
      }
      if (actor) {
        carriedSubjectId = actor.charId;
      } else if (candidates.length > 0) {
        carriedSubjectId = candidates[0].charId;
      }
    } else if (candidates.length > 0) {
      carriedSubjectId = candidates[0].charId;
    }
  }
  return null;
}

function findItemUseViolator(sentence, item, ownerInfo, charDir) {
  const narration = stripQuotedDialogue(sentence);
  const clauses = splitClauses(narration);
  let carriedSubjectId = null;

  for (const clause of clauses) {
    const candidates = findClauseSubjectCandidates(clause, charDir);
    const verbMatch = clause.match(ITEM_USE_RE);
    if (verbMatch && clause.includes(item.name)) {
      const actor = resolveClauseActor(clause, verbMatch.index, candidates, carriedSubjectId);
      if (actor) {
        if (actor.charId === ownerInfo.holderId) return null;
        const cinfo = charDir.get(actor.charId);
        if (cinfo) return { charId: actor.charId, cinfo, confidence: actor.confidence };
      }
    }
    if (candidates.length > 0) {
      carriedSubjectId = candidates[0].charId;
    }
  }
  return null;
}

function loadCharacterDirectory(bookId) {
  const chars = db.all('SELECT id, name FROM characters WHERE book_id = ? AND archived_at IS NULL', [bookId]);
  const aliases = db.all('SELECT character_id, alias FROM character_aliases WHERE book_id = ?', [bookId]);
  const byId = new Map();
  for (const c of chars) {
    byId.set(Number(c.id), { id: Number(c.id), name: c.name, names: [c.name] });
  }
  for (const a of aliases) {
    const entry = byId.get(Number(a.character_id));
    if (entry && a.alias && !entry.names.includes(a.alias)) {
      entry.names.push(a.alias);
    }
  }
  return byId;
}

function matchedName(text, names) {
  for (const n of names) {
    if (n && text.includes(n)) return n;
  }
  return null;
}

function parseRefTargetId(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const match = trimmed.match(/^(?:character|entity|location|faction|item|rule|lore):(\d+)$/);
    if (match) return Number(match[1]);
  }
  if (typeof value === 'object' && value.id != null) {
    const id = Number(value.id);
    if (Number.isInteger(id) && id > 0) return id;
  }
  return null;
}

function itemMatchesPossessionEntry(item, entry) {
  if (entry === null || entry === undefined) return false;
  if (typeof entry === 'number') return entry === Number(item.id);
  const s = String(entry).trim();
  return s === item.name || s === String(item.id) || s === `item:${item.id}` || s === `entity:${item.id}`;
}

function buildSummary(findings) {
  let blocking = 0;
  let high = 0;
  let medium = 0;
  let low = 0;
  for (const f of findings) {
    if (f.blocking) blocking++;
    if (f.severity === 'high') high++;
    else if (f.severity === 'medium') medium++;
    else low++;
  }
  return {
    tier: 1,
    ok: blocking === 0,
    blocked: blocking > 0,
    findings,
    summary: { total: findings.length, blocking, high, medium, low },
  };
}

function resolveAsOfSnapshot(bid, opts, ordinalByChapterId) {
  const chapterId = opts.chapterId != null && ordinalByChapterId.has(Number(opts.chapterId))
    ? Number(opts.chapterId)
    : null;
  const sceneId = opts.sceneId ?? opts.scene_id ?? null;
  const storyTimeOrder = opts.storyTimeOrder ?? opts.story_time_order ?? null;
  const branchId = opts.branchId ?? opts.branch_id ?? null;

  const query = {};
  if (branchId != null) query.branch_id = branchId;

  if (storyTimeOrder !== null && storyTimeOrder !== undefined && storyTimeOrder !== '') {
    query.as_of_story_time = Number(storyTimeOrder);
    query.mode = opts.mode || 'story_time';
  } else if (sceneId !== null && sceneId !== undefined && sceneId !== '') {
    query.as_of_scene = Number(sceneId);
    if (opts.mode) query.mode = opts.mode;
  } else if (chapterId !== null) {
    const hasScenesTable = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scenes'");
    const sceneTimeRow = hasScenesTable
      ? db.get(
        'SELECT MAX(story_time_order) AS max_sto FROM scenes WHERE book_id = ? AND chapter_id = ? AND story_time_order IS NOT NULL',
        [bid, chapterId]
      )
      : null;
    if (sceneTimeRow && sceneTimeRow.max_sto !== null && sceneTimeRow.max_sto !== undefined) {
      query.as_of_story_time = Number(sceneTimeRow.max_sto);
      query.mode = opts.mode || 'story_time';
    } else {
      query.as_of_chapter = chapterId;
      query.mode = opts.mode || 'narrative';
    }
  }

  return getAsOfState(bid, query);
}

/**
 * 检查章节正文草稿的 Tier 1 确定性不变量（零 LLM 调用）。
 * @param {number} bookId
 * @param {{ chapterId?: number|null, sceneId?: number|null, storyTimeOrder?: number|null, branchId?: number|null, mode?: string, content?: string, strictProjection?: boolean }} [opts]
 */
function checkChapterInvariants(bookId, opts = {}) {
  const bid = Number(bookId);
  const content = String(opts.content || '');
  const chapterId = opts.chapterId != null ? Number(opts.chapterId) : null;
  const branchId = opts.branchId ?? opts.branch_id ?? null;
  const findings = [];

  if (!db.get('SELECT id FROM books WHERE id = ?', [bid])) {
    return buildSummary(findings);
  }

  const charDir = loadCharacterDirectory(bid);
  const positions = listChapterPositions(bid);
  const ordinalByChapterId = new Map(positions.map(p => [Number(p.id), p.global_ordinal]));
  const snapshot = resolveAsOfSnapshot(bid, opts, ordinalByChapterId);

  const charStateMap = new Map();
  for (const c of snapshot.characters) {
    charStateMap.set(Number(c.character_id), { ...c.states });
  }
  const entityStateMap = new Map();
  for (const ent of snapshot.world_entities) {
    entityStateMap.set(Number(ent.entity_id), { ...ent.states });
  }

  // Timeless/unscoped canonical states (events without chapter_id or story_time_order)
  // are merged only when the field is absent from the temporal snapshot and no branch overlay is active.
  if (branchId == null) {
    const timelessCharRows = db.all(
      `SELECT v.character_id, v.field_key, v.value_json, v.last_event_id
       FROM character_state_values v
       LEFT JOIN story_events e ON e.id = v.last_event_id
       WHERE v.book_id = ?
         AND v.field_key IN ('life_status', 'location', 'possession')
         AND (v.last_event_id IS NULL OR (e.chapter_id IS NULL AND e.story_time_order IS NULL AND e.branch_id IS NULL))`,
      [bid]
    );
    for (const row of timelessCharRows) {
      const cid = Number(row.character_id);
      if (!charStateMap.has(cid)) charStateMap.set(cid, {});
      const states = charStateMap.get(cid);
      if (!(row.field_key in states)) {
        states[row.field_key] = {
          value: parseJson(row.value_json),
          event_id: row.last_event_id || null,
          chapter_id: null,
        };
      }
    }
  }

  // 1) 已死亡角色行动检查（基于双时间快照 getAsOfState + 分句主语绑定）
  const deadChars = [];
  for (const [cid, states] of charStateMap) {
    const life = states.life_status;
    if (!life) continue;
    const val = String(life.value || '').trim();
    if (!DEAD_VALUES.has(val)) continue;
    // 若当前正编辑死亡发生的那一章，则不误报
    if (chapterId && life.chapter_id != null && Number(life.chapter_id) === chapterId) continue;
    const info = charDir.get(cid);
    if (info) {
      deadChars.push({
        ...info,
        life_status: val,
        last_event_id: life.event_id || null,
        death_chapter_id: life.chapter_id || null,
      });
    }
  }

  if (content && deadChars.length) {
    const sentences = splitSentences(content);
    for (const dc of deadChars) {
      for (const sentence of sentences) {
        if (!matchedName(sentence, dc.names)) continue;
        if (FLASHBACK_RE.test(sentence)) continue;
        const match = matchDeadCharacterActing(sentence, dc, charDir);
        if (!match) continue;
        const isHighConfidence = match.confidence === 'high';
        findings.push({
          tier: 1,
          rule: 'dead_character_acting',
          severity: isHighConfidence ? 'high' : 'medium',
          blocking: isHighConfidence,
          character_id: dc.id,
          character_name: dc.name,
          message: `人物「${dc.name}」在正典中已处于「${dc.life_status}」状态，但正文草稿描写其主动说话或行动`,
          conflicting_quote: sentence.slice(0, 180),
          source_anchor: `character_state:${dc.id}:life_status`,
          ledger_ref: {
            table: 'character_state_values',
            character_id: dc.id,
            field_key: 'life_status',
            value: dc.life_status,
            event_id: dc.last_event_id || null,
            chapter_id: dc.death_chapter_id || null,
          },
        });
        break;
      }
    }
  }

  // 2) 同场角色位置冲突检查（基于双时间快照 getAsOfState）
  const locByChar = new Map();
  for (const [cid, states] of charStateMap) {
    const loc = states.location;
    const val = loc ? String(loc.value || '').trim() : '';
    if (val) {
      locByChar.set(cid, { location: val, last_event_id: loc.event_id || null });
    }
  }
  if (content && locByChar.size >= 2) {
    const reportedPairs = new Set();
    for (const para of splitParagraphs(content)) {
      if (TRAVEL_RE.test(para) || FLASHBACK_RE.test(para)) continue;
      const present = [];
      for (const [cid, locInfo] of locByChar) {
        const info = charDir.get(cid);
        if (info && matchedName(para, info.names)) {
          present.push({ ...info, ...locInfo });
        }
      }
      if (present.length < 2) continue;
      for (let i = 0; i < present.length; i++) {
        for (let j = i + 1; j < present.length; j++) {
          const a = present[i];
          const b = present[j];
          if (a.location === b.location) continue;
          const pairKey = a.id < b.id ? `${a.id}:${b.id}` : `${b.id}:${a.id}`;
          if (reportedPairs.has(pairKey)) continue;
          reportedPairs.add(pairKey);
          findings.push({
            tier: 1,
            rule: 'conflicting_location',
            severity: 'medium',
            blocking: false,
            character_id: a.id,
            message: `人物「${a.name}」（正典位置：${a.location}）与「${b.name}」（正典位置：${b.location}）在同段出现，疑似位置冲突`,
            conflicting_quote: para.slice(0, 180),
            source_anchor: `character_state:${a.id}:location`,
            ledger_ref: {
              table: 'character_state_values',
              characters: [
                { character_id: a.id, name: a.name, location: a.location, event_id: a.last_event_id },
                { character_id: b.id, name: b.name, location: b.location, event_id: b.last_event_id },
              ],
            },
          });
        }
      }
    }
  }

  // 3) 唯一物品归属冲突检查（基于双时间快照 getAsOfState + 分句主语绑定）
  const hasWorldEntities = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'world_entities'");
  if (content && hasWorldEntities) {
    const uniqueItems = db.all(
      "SELECT id, name FROM world_entities WHERE book_id = ? AND entity_type = 'item' AND is_unique = 1 AND archived_at IS NULL",
      [bid]
    );
    if (uniqueItems.length) {
      if (branchId == null) {
        const timelessEntityRows = db.all(
          `SELECT ev.entity_id, ev.value_json, ev.last_event_id
           FROM entity_state_values ev
           LEFT JOIN story_events e ON e.id = ev.last_event_id
           WHERE ev.book_id = ? AND ev.field_key = 'holder'
             AND (ev.last_event_id IS NULL OR (e.chapter_id IS NULL AND e.story_time_order IS NULL AND e.branch_id IS NULL))`,
          [bid]
        );
        for (const row of timelessEntityRows) {
          const eid = Number(row.entity_id);
          if (!entityStateMap.has(eid)) entityStateMap.set(eid, {});
          const states = entityStateMap.get(eid);
          if (!('holder' in states)) {
            states.holder = {
              value: parseJson(row.value_json),
              event_id: row.last_event_id || null,
              chapter_id: null,
            };
          }
        }
      }

      const holderMap = new Map();
      for (const item of uniqueItems) {
        const eid = Number(item.id);
        const entStates = entityStateMap.get(eid);
        if (entStates && entStates.holder) {
          const cid = parseRefTargetId(entStates.holder.value);
          if (cid) {
            holderMap.set(eid, {
              holderId: cid,
              eventId: entStates.holder.event_id || null,
              source: 'entity_state_values',
            });
            continue;
          }
        }
        for (const [cid, states] of charStateMap) {
          const poss = states.possession;
          if (!poss || !Array.isArray(poss.value)) continue;
          if (poss.value.some(e => itemMatchesPossessionEntry(item, e))) {
            holderMap.set(eid, {
              holderId: cid,
              eventId: poss.event_id || null,
              source: 'character_state_values',
            });
            break;
          }
        }
      }

      const sentences = splitSentences(content);
      for (const item of uniqueItems) {
        const ownerInfo = holderMap.get(Number(item.id));
        if (!ownerInfo) continue;
        const owner = charDir.get(ownerInfo.holderId);
        for (const sentence of sentences) {
          if (!sentence.includes(item.name)) continue;
          if (!ITEM_USE_RE.test(sentence) || FLASHBACK_RE.test(sentence)) continue;
          // 若持有者本人在句中且存在递交/夺取语境，不误报
          if (owner && matchedName(sentence, owner.names) && ITEM_TRANSFER_RE.test(sentence)) continue;
          const violator = findItemUseViolator(sentence, item, ownerInfo, charDir);
          if (!violator) continue;
          const isHighConfidence = violator.confidence === 'high';
          findings.push({
            tier: 1,
            rule: 'missing_tracked_item',
            severity: isHighConfidence ? 'high' : 'medium',
            blocking: isHighConfidence,
            character_id: violator.charId,
            character_name: violator.cinfo.name,
            message: `唯一物品「${item.name}」正典持有者为「${owner ? owner.name : `#${ownerInfo.holderId}`}」，但草稿描写「${violator.cinfo.name}」正持有或使用该物品`,
            conflicting_quote: sentence.slice(0, 180),
            source_anchor: `world_entity:${item.id}:holder`,
            ledger_ref: {
              table: ownerInfo.source,
              entity_id: Number(item.id),
              item_name: item.name,
              holder_character_id: ownerInfo.holderId,
              event_id: ownerInfo.eventId || null,
            },
          });
          break;
        }
      }
    }
  }

  // 4) 投影完整性检查（复用 stateAudit）
  const audit = stateAudit.auditCharacterStates(bid, {
    issue_types: 'projection_mismatch,invalid_ref,entity_projection_mismatch,unique_item_duplication',
    min_severity: 'high',
    limit: 20,
  });
  for (const issue of audit.items) {
    findings.push({
      tier: 1,
      rule: 'projection_integrity',
      severity: issue.severity,
      blocking: Boolean(opts.strictProjection),
      character_id: issue.character_id,
      field_key: issue.field_key,
      message: issue.message,
      conflicting_quote: '',
      source_anchor: issue.character_id != null && issue.field_key
        ? `character_state:${issue.character_id}:${issue.field_key}`
        : `ledger_audit:${issue.type}`,
      ledger_ref: {
        audit_type: issue.type,
        character_id: issue.character_id,
        field_key: issue.field_key,
        event_id: issue.event_id,
        details: issue.details,
      },
    });
  }

  // 5) 世界规则与实体关联完整性检查（带 canonical world_rule:<id> / world_entity_link:<id> 锚点）
  const ruleAudit = stateAudit.auditCharacterStates(bid, {
    issue_types: 'world_rule_violation,broken_entity_link',
    min_severity: 'medium',
    limit: 20,
  });
  for (const issue of ruleAudit.items) {
    findings.push({
      tier: 1,
      rule: issue.type,
      severity: issue.severity,
      blocking: false,
      character_id: issue.character_id,
      field_key: issue.field_key,
      message: issue.message,
      conflicting_quote: '',
      source_anchor: issue.source_anchor || `ledger_audit:${issue.type}`,
      ledger_ref: {
        audit_type: issue.type,
        character_id: issue.character_id,
        field_key: issue.field_key,
        event_id: issue.event_id,
        details: issue.details,
      },
    });
  }

  // 6) POV 视角认知隔离检查（Tier 1 零 LLM 确定性核查：未见证秘密关键词与保密关系泄露）
  if (content) {
    const povIds = new Set();
    const explicitPov = opts.povCharacterId ?? opts.pov_character_id ?? opts.viewerCharacterId ?? opts.viewer_character_id;
    if (explicitPov != null && explicitPov !== '' && Number.isInteger(Number(explicitPov)) && Number(explicitPov) > 0) {
      povIds.add(Number(explicitPov));
    } else {
      const hasScenesTable = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scenes'");
      if (hasScenesTable) {
        const sceneId = opts.sceneId ?? opts.scene_id ?? null;
        if (sceneId != null && sceneId !== '') {
          const sc = db.get('SELECT pov_character_id FROM scenes WHERE id = ? AND book_id = ?', [Number(sceneId), bid]);
          if (sc && sc.pov_character_id != null) povIds.add(Number(sc.pov_character_id));
        } else if (chapterId != null) {
          const scRows = db.all(
            'SELECT DISTINCT pov_character_id FROM scenes WHERE book_id = ? AND chapter_id = ? AND pov_character_id IS NOT NULL',
            [bid, chapterId]
          );
          for (const sc of scRows) {
            if (sc.pov_character_id != null) povIds.add(Number(sc.pov_character_id));
          }
        }
      }
    }

    if (povIds.size > 0) {
      const disclosureGate = require('./disclosureGate');
      const strictEpistemic = Boolean(opts.strictEpistemic);
      const storyTimeOrder = opts.storyTimeOrder ?? opts.story_time_order ?? null;
      const sentences = splitSentences(content);
      for (const povId of povIds) {
        if (!charDir.has(povId)) continue;
        const povInfo = charDir.get(povId);
        let gatedSecrets = [];
        try {
          gatedSecrets = disclosureGate.collectGatedSecrets(bid, povId, {
            chapterId,
            storyTimeOrder,
            branchId,
            includeUnwitnessedEvents: opts.includeUnwitnessedEvents === true,
          });
        } catch (_) {
          continue;
        }
        if (!gatedSecrets.length) continue;
        const det = disclosureGate.checkDeterministic(content, gatedSecrets);
        for (const v of (det.violations || [])) {
          const firstTerm = (v.matchedTerms || [])[0] || '';
          const matchedSentence = firstTerm
            ? (sentences.find(s => s.includes(firstTerm)) || content.slice(0, 180))
            : content.slice(0, 180);
          findings.push({
            tier: 1,
            rule: 'epistemic_leak',
            severity: strictEpistemic ? 'high' : 'medium',
            blocking: strictEpistemic,
            character_id: povId,
            character_name: povInfo.name,
            message: `视角人物「${povInfo.name}」场景疑似泄露未见证秘密（${v.factId}）：${(v.matchedTerms || []).join('、')}`,
            conflicting_quote: matchedSentence.slice(0, 180),
            source_anchor: v.factId,
            ledger_ref: {
              table: v.sourceKind === 'relation' ? 'character_relations' : 'character_beliefs',
              character_id: povId,
              fact_id: v.factId,
              fact_key: v.factKey,
              violation_type: v.violationType,
              matched_terms: v.matchedTerms || [],
            },
          });
        }
      }
    }
  }

  return buildSummary(findings);
}

/**
 * 检查事件提案提交前的 Tier 1 确定性不变量（零 LLM 调用）。
 * @param {number} bookId
 * @param {{ id?: number, changes?: Array<object> }} proposal
 */
function checkProposalInvariants(bookId, proposal = {}) {
  const bid = Number(bookId);
  const changes = Array.isArray(proposal.changes) ? proposal.changes : [];
  const findings = [];

  if (!db.get('SELECT id FROM books WHERE id = ?', [bid])) {
    return buildSummary(findings);
  }

  const charDir = loadCharacterDirectory(bid);
  const worldRules = require('./worldRules');

  // 1) 统一世界规则引擎评估（entity_ref_exists / enum_membership / life_status_guard / unique_item_owner / custom_guard / entity_link_integrity）
  const ruleViolations = worldRules.evaluateEventRules(bid, proposal, changes);
  const hasWorldRulesTable = Boolean(
    db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'world_rules'")
  );
  const hasEnabledLifeRule = hasWorldRulesTable && Boolean(
    db.get("SELECT id FROM world_rules WHERE book_id = ? AND rule_type = 'life_status_guard' AND enabled = 1 LIMIT 1", [bid])
  );
  const hasEnabledUniqueRule = hasWorldRulesTable && Boolean(
    db.get("SELECT id FROM world_rules WHERE book_id = ? AND rule_type = 'unique_item_owner' AND enabled = 1 LIMIT 1", [bid])
  );

  for (const v of ruleViolations) {
    const cid = v.details && v.details.character_id != null ? Number(v.details.character_id) : null;
    const cinfo = cid != null ? charDir.get(cid) : null;
    let findingRule = v.rule_type;
    if (v.rule_type === 'life_status_guard') findingRule = 'dead_character_acting';
    else if (v.rule_type === 'unique_item_owner') findingRule = 'unique_item_conflict';
    findings.push({
      tier: 1,
      rule: findingRule,
      rule_id: v.rule_id ?? null,
      rule_key: v.rule_key,
      rule_type: v.rule_type,
      enforcement: v.enforcement,
      severity: v.severity || 'high',
      blocking: v.enforcement === 'block',
      ...(cid != null ? { character_id: cid, character_name: cinfo ? cinfo.name : `#${cid}` } : {}),
      ...(v.details && v.details.field_key ? { field_key: v.details.field_key } : {}),
      message: v.message,
      conflicting_quote: proposal.source_quote || '',
      source_anchor: v.source_anchor || null,
      ledger_ref: {
        table: v.rule_type === 'entity_link_integrity' ? 'world_entity_links' : 'world_rules',
        rule_id: v.rule_id ?? null,
        rule_key: v.rule_key,
        rule_type: v.rule_type,
        details: v.details || {},
      },
    });
  }

  // 按角色分组 character_state 变更
  const charChanges = new Map();
  for (const c of changes) {
    if (c.change_kind !== 'character_state') continue;
    const cid = Number(c.subject_ref);
    if (!Number.isInteger(cid) || cid <= 0) continue;
    if (!charChanges.has(cid)) charChanges.set(cid, []);
    charChanges.get(cid).push(c);
  }

  // 2) 同提案位置冲突检查 & 无 seeded life_status_guard 规则时的兜底已死亡角色检查
  for (const [cid, list] of charChanges) {
    const info = charDir.get(cid);
    const charName = info ? info.name : `#${cid}`;

    if (!hasEnabledLifeRule) {
      const lifeRow = db.get(
        "SELECT value_json, last_event_id FROM character_state_values WHERE book_id = ? AND character_id = ? AND field_key = 'life_status'",
        [bid, cid]
      );
      const currentLife = lifeRow ? String(parseJson(lifeRow.value_json) || '').trim() : '';
      const nextLifeChange = list.find(c => c.field_key === 'life_status');
      const nextLife = nextLifeChange ? String(nextLifeChange.new_value || '').trim() : currentLife;
      const resurrected = Boolean(nextLifeChange && !DEAD_VALUES.has(nextLife));

      if (DEAD_VALUES.has(currentLife) && !resurrected) {
        for (const c of list) {
          if (DEAD_BLOCKED_FIELDS.has(c.field_key)) {
            findings.push({
              tier: 1,
              rule: 'dead_character_acting',
              severity: 'high',
              blocking: true,
              character_id: cid,
              character_name: charName,
              field_key: c.field_key,
              message: `人物「${charName}」当前生存状态为「${currentLife}」，提案试图变更其「${c.field_key}」为「${JSON.stringify(c.new_value)}」`,
              conflicting_quote: proposal.source_quote || '',
              source_anchor: `character_state:${cid}:life_status`,
              ledger_ref: {
                table: 'character_state_values',
                character_id: cid,
                field_key: 'life_status',
                value: currentLife,
                event_id: lifeRow ? lifeRow.last_event_id : null,
              },
            });
          }
        }
      }
    }

    const locChanges = list.filter(c => c.field_key === 'location' && c.new_value != null && String(c.new_value).trim() !== '');
    const distinctLocs = [...new Set(locChanges.map(c => String(c.new_value).trim()))];
    if (distinctLocs.length > 1) {
      findings.push({
        tier: 1,
        rule: 'conflicting_location',
        severity: 'high',
        blocking: true,
        character_id: cid,
        character_name: charName,
        field_key: 'location',
        message: `同一提案为人物「${charName}」同时指定了多个冲突位置：${distinctLocs.join(' / ')}`,
        conflicting_quote: proposal.source_quote || '',
        source_anchor: `character_state:${cid}:location`,
        ledger_ref: {
          table: 'event_proposal_changes',
          character_id: cid,
          locations: distinctLocs,
        },
      });
    }
  }

  // 3) 无 seeded unique_item_owner 规则时的兜底唯一物品归属冲突检查
  const hasWorldEntities = !hasEnabledUniqueRule && db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'world_entities'");
  if (hasWorldEntities) {
    const uniqueItems = db.all(
      "SELECT id, name FROM world_entities WHERE book_id = ? AND entity_type = 'item' AND is_unique = 1 AND archived_at IS NULL",
      [bid]
    );
    if (uniqueItems.length) {
      const possMap = new Map();
      for (const row of db.all(
        "SELECT character_id, value_json FROM character_state_values WHERE book_id = ? AND field_key = 'possession'",
        [bid]
      )) {
        const val = parseJson(row.value_json, []);
        possMap.set(Number(row.character_id), Array.isArray(val) ? val : []);
      }
      for (const c of changes) {
        if (c.change_kind === 'character_state' && c.field_key === 'possession') {
          possMap.set(Number(c.subject_ref), Array.isArray(c.new_value) ? c.new_value : []);
        }
      }
      const holderMap = new Map();
      for (const row of db.all(
        "SELECT entity_id, value_json FROM entity_state_values WHERE book_id = ? AND field_key = 'holder'",
        [bid]
      )) {
        const id = parseRefTargetId(parseJson(row.value_json));
        if (id) holderMap.set(Number(row.entity_id), id);
      }
      for (const c of changes) {
        if (c.change_kind === 'world_entity_state' && c.field_key === 'holder') {
          const eid = Number(c.subject_ref);
          const id = parseRefTargetId(c.new_value);
          if (id) holderMap.set(eid, id);
          else holderMap.delete(eid);
        }
      }
      for (const item of uniqueItems) {
        const owners = new Set();
        for (const [cid, list] of possMap) {
          if (list.some(entry => itemMatchesPossessionEntry(item, entry))) owners.add(cid);
        }
        const explicitHolder = holderMap.get(Number(item.id));
        if (explicitHolder != null) owners.add(explicitHolder);
        if (owners.size > 1) {
          const ownerIds = [...owners].sort((a, b) => a - b);
          findings.push({
            tier: 1,
            rule: 'unique_item_conflict',
            severity: 'high',
            blocking: true,
            field_key: 'possession',
            message: `唯一物品「${item.name}」(#${item.id}) 采纳后将同时归属多位人物 (${ownerIds.join(', ')})`,
            conflicting_quote: proposal.source_quote || '',
            source_anchor: `world_entity:${item.id}:holder`,
            ledger_ref: {
              table: 'world_entities',
              entity_id: Number(item.id),
              item_name: item.name,
              owner_character_ids: ownerIds,
            },
          });
        }
      }
    }
  }

  // 3) 受影响字段的投影完整性检查
  if (charChanges.size > 0) {
    const audit = stateAudit.auditCharacterStates(bid, {
      issue_types: 'projection_mismatch,invalid_ref',
      character_ids: [...charChanges.keys()],
      min_severity: 'high',
      limit: 20,
    });
    for (const issue of audit.items) {
      findings.push({
        tier: 1,
        rule: 'projection_integrity',
        severity: issue.severity,
        blocking: false,
        character_id: issue.character_id,
        field_key: issue.field_key,
        message: issue.message,
        conflicting_quote: '',
        source_anchor: `character_state:${issue.character_id}:${issue.field_key}`,
        ledger_ref: {
          audit_type: issue.type,
          character_id: issue.character_id,
          field_key: issue.field_key,
          event_id: issue.event_id,
          details: issue.details,
        },
      });
    }
  }

  // 4) 认知变化（belief_update）不变量检查：结构合法性、同提案冲突状态、无理由认知回退
  const beliefChangesList = [
    ...changes.filter(c => c && c.change_kind === 'belief_update'),
    ...(Array.isArray(proposal.belief_changes)
      ? proposal.belief_changes.map(bc => ({ change_kind: 'belief_update', subject_ref: String(bc.character_id || ''), field_key: String(bc.fact_key || ''), new_value: bc }))
      : []),
  ];
  if (beliefChangesList.length > 0) {
    const VALID_BELIEF_STATUSES = new Set(['known', 'suspected', 'false_belief', 'unknown']);
    const seenByCompositeKey = new Map();
    const hasBeliefTable = Boolean(
      db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'character_beliefs'")
    );

    for (const bc of beliefChangesList) {
      const payload = bc.new_value && typeof bc.new_value === 'object' ? bc.new_value : {};
      const op = String(payload.op || 'upsert').trim();
      const cid = Number(payload.character_id ?? bc.subject_ref);
      const factKey = String(payload.fact_key ?? bc.field_key ?? '').trim();
      const order = payload.belief_order !== undefined && payload.belief_order !== null && payload.belief_order !== ''
        ? Number(payload.belief_order)
        : (payload.about_character_id != null && payload.about_character_id !== '' ? 2 : 1);
      const aboutCid = payload.about_character_id !== undefined && payload.about_character_id !== null && payload.about_character_id !== ''
        ? Number(payload.about_character_id)
        : null;
      const status = String(payload.status || '').trim();
      const attributedStatus = String(payload.attributed_status || '').trim();
      const info = charDir.get(cid);
      const charName = info ? info.name : `#${cid}`;

      if (order !== 1 && order !== 2) {
        findings.push({
          tier: 1,
          rule: 'epistemic_belief_invalid',
          severity: 'high',
          blocking: true,
          character_id: Number.isInteger(cid) ? cid : null,
          character_name: charName,
          field_key: factKey,
          message: `人物「${charName}」的认知变更（${factKey}）存在非法 belief_order=${order}（仅支持 1 或 2）`,
          conflicting_quote: proposal.source_quote || '',
          source_anchor: `character_state:${cid}:belief`,
          ledger_ref: { table: 'event_proposal_changes', character_id: cid, fact_key: factKey, belief_order: order },
        });
        continue;
      }
      if (order === 1 && aboutCid != null) {
        findings.push({
          tier: 1,
          rule: 'epistemic_belief_invalid',
          severity: 'high',
          blocking: true,
          character_id: Number.isInteger(cid) ? cid : null,
          character_name: charName,
          field_key: factKey,
          message: `人物「${charName}」的一阶认知（${factKey}）不能设置 about_character_id=${aboutCid}`,
          conflicting_quote: proposal.source_quote || '',
          source_anchor: `character_state:${cid}:belief`,
          ledger_ref: { table: 'event_proposal_changes', character_id: cid, fact_key: factKey, about_character_id: aboutCid },
        });
        continue;
      }
      if (order === 2 && (!Number.isInteger(aboutCid) || aboutCid <= 0 || !charDir.has(aboutCid))) {
        findings.push({
          tier: 1,
          rule: 'epistemic_belief_invalid',
          severity: 'high',
          blocking: true,
          character_id: Number.isInteger(cid) ? cid : null,
          character_name: charName,
          field_key: factKey,
          message: `人物「${charName}」的二阶认知（${factKey}）缺少有效的 about_character_id`,
          conflicting_quote: proposal.source_quote || '',
          source_anchor: `character_state:${cid}:belief`,
          ledger_ref: { table: 'event_proposal_changes', character_id: cid, fact_key: factKey, about_character_id: aboutCid },
        });
        continue;
      }
      if (op !== 'delete' && order === 2 && !VALID_BELIEF_STATUSES.has(attributedStatus)) {
        findings.push({
          tier: 1,
          rule: 'epistemic_belief_invalid',
          severity: 'high',
          blocking: true,
          character_id: Number.isInteger(cid) ? cid : null,
          character_name: charName,
          field_key: factKey,
          message: `人物「${charName}」的二阶认知（${factKey}）缺少合法的 attributed_status（received: ${attributedStatus || '空'}）`,
          conflicting_quote: proposal.source_quote || '',
          source_anchor: `character_state:${cid}:belief`,
          ledger_ref: { table: 'event_proposal_changes', character_id: cid, fact_key: factKey, attributed_status: attributedStatus },
        });
        continue;
      }
      if (op !== 'delete' && status && !VALID_BELIEF_STATUSES.has(status)) {
        findings.push({
          tier: 1,
          rule: 'epistemic_belief_invalid',
          severity: 'high',
          blocking: true,
          character_id: Number.isInteger(cid) ? cid : null,
          character_name: charName,
          field_key: factKey,
          message: `人物「${charName}」的认知变更（${factKey}）状态无效：${status}`,
          conflicting_quote: proposal.source_quote || '',
          source_anchor: `character_state:${cid}:belief`,
          ledger_ref: { table: 'event_proposal_changes', character_id: cid, fact_key: factKey, status },
        });
        continue;
      }

      const compKey = `${cid}:${order}:${aboutCid ?? ''}:${factKey}`;
      const effectiveState = op === 'delete'
        ? 'delete'
        : (order === 2 ? `${status || 'known'}:${attributedStatus}` : (status || 'known'));
      const prev = seenByCompositeKey.get(compKey);
      if (prev && prev !== effectiveState) {
        findings.push({
          tier: 1,
          rule: 'epistemic_belief_conflict',
          severity: 'high',
          blocking: true,
          character_id: Number.isInteger(cid) ? cid : null,
          character_name: charName,
          field_key: factKey,
          message: `同一提案对人物「${charName}」的认知键「${factKey}」同时给出了冲突状态：${prev} vs ${effectiveState}`,
          conflicting_quote: proposal.source_quote || '',
          source_anchor: `character_state:${cid}:belief`,
          ledger_ref: { table: 'event_proposal_changes', character_id: cid, fact_key: factKey, statuses: [prev, effectiveState] },
        });
      } else {
        seenByCompositeKey.set(compKey, effectiveState);
      }

      // 软告警：将已明确 known 的一阶认知无理由回退为 unknown
      if (hasBeliefTable && op !== 'delete' && order === 1 && status === 'unknown' && !String(payload.revision_reason || '').trim()) {
        const existing = db.get(
          `SELECT id, status FROM character_beliefs
           WHERE book_id = ? AND character_id = ? AND belief_order = 1
             AND about_character_id IS NULL AND fact_key = ? AND branch_id IS NULL
           ORDER BY version DESC, id DESC LIMIT 1`,
          [bid, cid, factKey]
        );
        if (existing && existing.status === 'known') {
          findings.push({
            tier: 1,
            rule: 'epistemic_belief_regression',
            severity: 'medium',
            blocking: Boolean(proposal.strictEpistemic),
            character_id: Number.isInteger(cid) ? cid : null,
            character_name: charName,
            field_key: factKey,
            message: `人物「${charName}」对「${factKey}」在正典中已为 known，提案在未说明 revision_reason 的情况下将其回退为 unknown`,
            conflicting_quote: proposal.source_quote || '',
            source_anchor: `belief:${existing.id}`,
            ledger_ref: { table: 'character_beliefs', belief_id: existing.id, character_id: cid, fact_key: factKey },
          });
        }
      }
    }
  }

  return buildSummary(findings);
}

module.exports = {
  DEAD_VALUES,
  DEAD_BLOCKED_FIELDS,
  checkChapterInvariants,
  checkProposalInvariants,
};
