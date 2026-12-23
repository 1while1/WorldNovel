// Tier 1 确定性 SQLite 一致性不变量引擎（零 LLM 调用，本地同步执行）
// 与 server/domain/stateAudit.js 并列：在章节写入/定稿与事件提案采纳前拦截明显违背正典的不可能状态：
//   1) 已死亡角色在当前叙事时间点之后仍主动说话/行动（排除回忆/生前/梦境语境）
//   2) 同场交互角色的正典所在位置冲突（无移动/到达过渡）
//   3) 唯一物品（world_entities.is_unique=1）归属冲突或被非持有者使用
//   4) 投影完整性异常（复用 stateAudit.auditCharacterStates 高严重度投影体检）
const db = require('../db');
const stateAudit = require('./stateAudit');
const { listChapterPositions } = require('./chapterNavigation');

const DEAD_VALUES = new Set(['死亡', '已死', '身亡', '阵亡', '逝世', '殒命', 'dead', 'deceased']);
const DEAD_BLOCKED_FIELDS = new Set(['location', 'goal', 'possession', 'action', 'emotion']);

const ACTIVE_ACTION_RE = /(?:说道|笑道|冷笑道|低声道|沉声道|开口|问道|喊道|答道|喝道|起身|站起|走上前|走进|走出|转身|抬头|挥手|拔剑|拔刀|出手|冲向|拿起|接过|点头|摇头|拍了拍|看向|凝视|推门|跃起|挥舞|说道：|道：|问：)/u;
const FLASHBACK_RE = /(?:回忆|生前|曾经|当年|昔日|遗言|墓碑|坟前|梦中|梦到|梦见|想起|追忆|旧事|亡魂|鬼魂|碑文|祭奠)/u;
const TRAVEL_RE = /(?:赶到|抵达|来到|前往|离开|出发|传送|飞抵|奔赴|回到|进入|踏入|赶赴|千里之外|传音|书信|通信|电话)/u;
const ITEM_USE_RE = /(?:拔出|抽出|握着|手持|拿着|取出|拿出|祭出|挥动|佩着|佩戴|亮出|掏出|紧握|举起)/u;
const ITEM_TRANSFER_RE = /(?:递给|交给|归还|交还|夺过|抢过|递向|交予|奉上|转交)/u;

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

/**
 * 检查章节正文草稿的 Tier 1 确定性不变量（零 LLM 调用）。
 * @param {number} bookId
 * @param {{ chapterId?: number|null, content?: string, strictProjection?: boolean }} [opts]
 */
function checkChapterInvariants(bookId, opts = {}) {
  const bid = Number(bookId);
  const content = String(opts.content || '');
  const chapterId = opts.chapterId != null ? Number(opts.chapterId) : null;
  const findings = [];

  if (!db.get('SELECT id FROM books WHERE id = ?', [bid])) {
    return buildSummary(findings);
  }

  const charDir = loadCharacterDirectory(bid);
  const positions = listChapterPositions(bid);
  const ordinalByChapterId = new Map(positions.map(p => [Number(p.id), p.global_ordinal]));
  const currentOrdinal = chapterId && ordinalByChapterId.has(chapterId)
    ? ordinalByChapterId.get(chapterId)
    : Number.POSITIVE_INFINITY;

  // 1) 已死亡角色行动检查（尊重叙事时间序：仅当死亡事件不晚于当前章时生效）
  const lifeRows = db.all(
    `SELECT v.character_id, v.value_json, v.last_event_id, e.chapter_id AS death_chapter_id
     FROM character_state_values v
     LEFT JOIN story_events e ON e.id = v.last_event_id
     WHERE v.book_id = ? AND v.field_key = 'life_status'`,
    [bid]
  );
  const deadChars = [];
  for (const row of lifeRows) {
    const val = parseJson(row.value_json);
    if (!DEAD_VALUES.has(String(val || '').trim())) continue;
    const deathOrdinal = row.death_chapter_id != null && ordinalByChapterId.has(Number(row.death_chapter_id))
      ? ordinalByChapterId.get(Number(row.death_chapter_id))
      : -1;
    // 若角色在更晚章节才死亡，或当前正编辑死亡发生的那一章，则不误报
    if (chapterId && deathOrdinal >= currentOrdinal) continue;
    const info = charDir.get(Number(row.character_id));
    if (info) {
      deadChars.push({
        ...info,
        life_status: val,
        last_event_id: row.last_event_id,
        death_chapter_id: row.death_chapter_id,
      });
    }
  }

  if (content && deadChars.length) {
    const sentences = splitSentences(content);
    for (const dc of deadChars) {
      for (const sentence of sentences) {
        if (!matchedName(sentence, dc.names)) continue;
        if (FLASHBACK_RE.test(sentence)) continue;
        if (!ACTIVE_ACTION_RE.test(sentence)) continue;
        findings.push({
          tier: 1,
          rule: 'dead_character_acting',
          severity: 'high',
          blocking: true,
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

  // 2) 同场角色位置冲突检查（同一段落中两位角色同场互动，但正典位置明确不同且无移动线索）
  const locRows = db.all(
    `SELECT character_id, value_json, last_event_id
     FROM character_state_values
     WHERE book_id = ? AND field_key = 'location'`,
    [bid]
  );
  const locByChar = new Map();
  for (const row of locRows) {
    const val = String(parseJson(row.value_json) || '').trim();
    if (val) {
      locByChar.set(Number(row.character_id), { location: val, last_event_id: row.last_event_id });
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

  // 3) 唯一物品归属冲突检查（正文描写非持有者挥舞/使用唯一物品）
  const hasWorldEntities = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'world_entities'");
  if (content && hasWorldEntities) {
    const uniqueItems = db.all(
      "SELECT id, name FROM world_entities WHERE book_id = ? AND entity_type = 'item' AND is_unique = 1 AND archived_at IS NULL",
      [bid]
    );
    if (uniqueItems.length) {
      const holderMap = new Map();
      for (const row of db.all(
        "SELECT entity_id, value_json, last_event_id FROM entity_state_values WHERE book_id = ? AND field_key = 'holder'",
        [bid]
      )) {
        const cid = parseRefTargetId(parseJson(row.value_json));
        if (cid) holderMap.set(Number(row.entity_id), { holderId: cid, eventId: row.last_event_id, source: 'entity_state_values' });
      }
      const possRows = db.all(
        "SELECT character_id, value_json, last_event_id FROM character_state_values WHERE book_id = ? AND field_key = 'possession'",
        [bid]
      );
      for (const item of uniqueItems) {
        if (!holderMap.has(Number(item.id))) {
          for (const pr of possRows) {
            const list = parseJson(pr.value_json, []);
            if (Array.isArray(list) && list.some(e => itemMatchesPossessionEntry(item, e))) {
              holderMap.set(Number(item.id), { holderId: Number(pr.character_id), eventId: pr.last_event_id, source: 'character_state_values' });
              break;
            }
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
          for (const [cid, cinfo] of charDir) {
            if (cid === ownerInfo.holderId) continue;
            if (!matchedName(sentence, cinfo.names)) continue;
            findings.push({
              tier: 1,
              rule: 'missing_tracked_item',
              severity: 'high',
              blocking: true,
              character_id: cid,
              character_name: cinfo.name,
              message: `唯一物品「${item.name}」正典持有者为「${owner ? owner.name : `#${ownerInfo.holderId}`}」，但草稿描写「${cinfo.name}」正持有或使用该物品`,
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

  // 按角色分组 character_state 变更
  const charChanges = new Map();
  for (const c of changes) {
    if (c.change_kind !== 'character_state') continue;
    const cid = Number(c.subject_ref);
    if (!Number.isInteger(cid) || cid <= 0) continue;
    if (!charChanges.has(cid)) charChanges.set(cid, []);
    charChanges.get(cid).push(c);
  }

  // 1) 已死亡角色状态变更检查 & 同提案位置冲突检查
  for (const [cid, list] of charChanges) {
    const info = charDir.get(cid);
    const charName = info ? info.name : `#${cid}`;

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

  // 2) 唯一物品归属冲突检查
  const hasWorldEntities = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'world_entities'");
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

  return buildSummary(findings);
}

module.exports = {
  DEAD_VALUES,
  DEAD_BLOCKED_FIELDS,
  checkChapterInvariants,
  checkProposalInvariants,
};
