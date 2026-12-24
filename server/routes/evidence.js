const express = require('express');
const { searchEvidence } = require('../evidence/search');
const { parseAnchor } = require('../evidence/anchors');
const draftLexical = require('../evidence/draftLexical');
const { narrativeScope, allowsHit, containsSecretKeyword } = require('../domain/narrativeScope');
const { isEventVisibleToViewer, isRelationVisibleToViewer } = require('../domain/epistemic');
const { auditCharacterStates, ISSUE_TYPES } = require('../domain/stateAudit');
const db = require('../db');

const router = express.Router({ mergeParams: true });

const ALLOWED_CHARACTER_FIELDS = new Set([
  'name', 'role', 'intro', 'appearance', 'personality', 'background', 'note',
]);

function readOptionalParam(obj, ...keys) {
  if (!obj) return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') {
      return obj[key];
    }
  }
  return undefined;
}

function renderJsonValue(rawJson) {
  let parsed = rawJson;
  try {
    parsed = JSON.parse(rawJson);
  } catch (_) {
    // keep raw string
  }
  let text = '';
  if (parsed === null || parsed === undefined) {
    text = '';
  } else if (Array.isArray(parsed)) {
    text = parsed.map(v => String(v)).join('、');
  } else if (typeof parsed === 'object') {
    text = JSON.stringify(parsed);
  } else {
    text = String(parsed);
  }
  return { parsed, text };
}

function hasSecretLeak(scope, text) {
  if (!scope || scope.epistemicMode !== 'pov' || !scope.epistemic) return false;
  return containsSecretKeyword(text, scope.epistemic.secretKeywords);
}

function hasTable(name) {
  try {
    return Boolean(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]));
  } catch (_) {
    return false;
  }
}

router.post('/:bookId/evidence/search', async (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    const body = req.body || {};
    const query = String(body.query || '').trim();
    if (!query) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'query 不能为空' } });
    }
    const chapterId = body.chapter_id !== undefined ? body.chapter_id : (body.chapterId !== undefined ? body.chapterId : null);
    const viewerCharacterId = body.viewer_character_id !== undefined ? body.viewer_character_id : body.viewerCharacterId;
    const epistemicMode = body.epistemic_mode !== undefined ? body.epistemic_mode : body.epistemicMode;
    const scope = (chapterId != null || viewerCharacterId != null || epistemicMode === 'pov')
      ? narrativeScope(bookId, chapterId, null, { viewerCharacterId, epistemicMode })
      : null;
    const result = await searchEvidence(bookId, query, {
      topK: Math.max(1, Math.min(30, Number(body.top_k) || 12)),
      excludeChapterId: body.exclude_chapter_id,
      sourceTypes: body.source_types,
      chapterId,
      narrativeScope: scope,
    });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

function notFound(res) {
  return res.status(404).json({ error: { code: 'EVIDENCE_NOT_FOUND', message: '证据不存在' } });
}

router.get('/:bookId/evidence/anchors/:anchor', (req, res, next) => {
  try {
    const bookId = Number(req.params.bookId);
    const rawAnchor = decodeURIComponent(req.params.anchor);
    const value = parseAnchor(rawAnchor);
    if (!value) {
      return res.status(400).json({ error: { code: 'INVALID_ANCHOR', message: '证据锚点无效' } });
    }

    const q = req.query || {};
    const rawChapterId = readOptionalParam(q, 'chapter_id', 'chapterId', 'as_of_chapter', 'asOfChapter');
    const chapterId = rawChapterId !== undefined ? Number(rawChapterId) : null;
    const viewerCharacterId = readOptionalParam(q, 'viewer_character_id', 'viewerCharacterId');
    const epistemicMode = readOptionalParam(q, 'epistemic_mode', 'epistemicMode');
    const rawBranchId = readOptionalParam(q, 'branch_id', 'branchId');
    const branchId = rawBranchId !== undefined ? Number(rawBranchId) : null;

    let scope = null;
    if (chapterId != null || viewerCharacterId !== undefined || epistemicMode !== undefined) {
      scope = narrativeScope(bookId, chapterId, null, { viewerCharacterId, epistemicMode });
    }
    const isPov = scope?.epistemicMode === 'pov' && Boolean(scope.epistemic);

    if (value.type === 'chapter') {
      const chapter = db.get(
        'SELECT id, title, content, locked, updated_at, revision FROM chapters WHERE id = ? AND book_id = ?',
        [value.id, bookId]
      );
      if (!chapter) return notFound(res);
      const paras = draftLexical.paragraphs(chapter.content);
      const paragraph = paras[value.paragraphIndex];
      const currentHashPrefix = draftLexical.revision(chapter.content).slice(0, 8);
      const hashMismatch = Boolean(value.hashPrefix) && value.hashPrefix !== currentHashPrefix;
      const quote = paragraph ? paragraph.text : '';
      if (scope && !allowsHit(scope, {
        sourceType: chapter.locked ? 'chapter_final' : 'chapter_draft',
        sourceId: String(chapter.id),
        title: chapter.title,
        quote,
        location: { chapterId: chapter.id },
      })) {
        return notFound(res);
      }
      return res.json({
        anchor: rawAnchor,
        type: 'chapter',
        title: `${chapter.locked ? '定稿' : '草稿'} · ${chapter.title} · 第 ${value.paragraphIndex + 1} 段`,
        quote,
        metadata: {
          chapterId: chapter.id,
          chapterTitle: chapter.title,
          locked: Boolean(chapter.locked),
          revision: Number(chapter.revision || 1),
          updatedAt: chapter.updated_at || null,
        },
        location: { chapterId: chapter.id, paragraphIndex: value.paragraphIndex, revisionHash: currentHashPrefix },
        stale: !paragraph || hashMismatch,
      });
    }

    if (value.type === 'character') {
      if (!ALLOWED_CHARACTER_FIELDS.has(value.field)) return notFound(res);
      const character = db.get(
        'SELECT * FROM characters WHERE id = ? AND book_id = ?',
        [value.id, bookId]
      );
      if (!character) return notFound(res);
      const aliases = db.all(
        'SELECT alias, alias_type, is_primary FROM character_aliases WHERE character_id = ? ORDER BY is_primary DESC, id ASC',
        [character.id]
      ).map(r => r.alias);
      const fieldValue = String(character[value.field] || '');
      if (hasSecretLeak(scope, `${character.name} ${fieldValue}`)) {
        return notFound(res);
      }
      return res.json({
        anchor: rawAnchor,
        type: 'character',
        title: `人物 · ${character.name} · ${value.field}`,
        quote: fieldValue,
        metadata: {
          characterId: character.id,
          name: character.name,
          field: value.field,
          role: character.role || '',
          aliases,
          archived: Boolean(character.archived_at),
          updatedAt: character.updated_at || null,
        },
        location: null,
        stale: Boolean(character.archived_at) || !fieldValue.trim(),
      });
    }

    if (value.type === 'relation') {
      const rel = db.get(
        `SELECT r.*, a.name AS a_name, b.name AS b_name, t.forward_label, t.type_key
         FROM character_relations r
         JOIN characters a ON a.id = r.endpoint_a
         JOIN characters b ON b.id = r.endpoint_b
         JOIN relation_type_definitions t ON t.id = r.relation_type_id
         WHERE r.public_id = ? AND r.book_id = ?`,
        [value.id, bookId]
      );
      if (!rel) return notFound(res);
      const refEventId = rel.last_event_id || rel.source_event_id;
      const lastEvent = refEventId
        ? db.get('SELECT chapter_id FROM story_events WHERE id = ? AND book_id = ?', [refEventId, bookId])
        : null;
      const location = lastEvent && lastEvent.chapter_id ? { chapterId: lastEvent.chapter_id } : null;
      if (isPov && !isRelationVisibleToViewer(rel, scope.epistemic)) {
        return notFound(res);
      }
      if (scope && !allowsHit(scope, {
        sourceType: 'relation',
        sourceId: rel.public_id,
        secrecy: rel.secrecy,
        title: `${rel.a_name} ↔ ${rel.b_name} · ${rel.forward_label}`,
        quote: rel.note || '',
        context: `${rel.polarity} / ${rel.lifecycle} / ${rel.secrecy}`,
        location,
      })) {
        return notFound(res);
      }
      return res.json({
        anchor: rawAnchor,
        type: 'relation',
        title: `${rel.a_name} ↔ ${rel.b_name} · ${rel.forward_label}`,
        quote: rel.note || `${rel.forward_label}，强度 ${rel.strength}`,
        metadata: {
          publicId: rel.public_id,
          endpointA: { id: rel.endpoint_a, name: rel.a_name },
          endpointB: { id: rel.endpoint_b, name: rel.b_name },
          relationType: rel.forward_label,
          relationTypeKey: rel.type_key,
          direction: rel.direction,
          strength: rel.strength,
          polarity: rel.polarity,
          lifecycle: rel.lifecycle,
          secrecy: rel.secrecy,
          sourceEventId: rel.source_event_id,
          lastEventId: rel.last_event_id,
          updatedAt: rel.updated_at || null,
        },
        location,
        stale: rel.lifecycle === 'ended',
      });
    }

    if (value.type === 'event') {
      const event = db.get(
        'SELECT * FROM story_events WHERE id = ? AND book_id = ?',
        [value.id, bookId]
      );
      if (!event) return notFound(res);
      if (branchId != null) {
        if (event.branch_id != null && Number(event.branch_id) !== branchId) {
          return notFound(res);
        }
        const tombstoned = db.get(
          'SELECT 1 AS t FROM branch_event_tombstones WHERE book_id = ? AND branch_id = ? AND canonical_event_id = ?',
          [bookId, branchId, event.id]
        );
        if (tombstoned) return notFound(res);
      }
      const location = event.chapter_id ? {
        chapterId: event.chapter_id,
        paragraphIndex: event.paragraph_index,
        revisionHash: event.source_revision_hash || '',
        ...(event.story_time_order != null ? { storyTimeOrder: event.story_time_order } : {}),
      } : null;
      if (isPov && !isEventVisibleToViewer(event.id, scope.epistemic)) {
        return notFound(res);
      }
      if (scope && !allowsHit(scope, {
        sourceType: 'event',
        sourceId: String(event.id),
        title: event.title,
        quote: event.source_quote || event.summary || event.title,
        context: event.summary || '',
        location,
      })) {
        return notFound(res);
      }
      const supersededBy = db.get(
        'SELECT id FROM story_events WHERE book_id = ? AND supersedes_event_id = ? AND branch_id IS NULL ORDER BY id DESC LIMIT 1',
        [bookId, event.id]
      );
      let hashMismatch = false;
      if (event.chapter_id && event.source_revision_hash) {
        const ch = db.get('SELECT content FROM chapters WHERE id = ? AND book_id = ?', [event.chapter_id, bookId]);
        if (!ch || draftLexical.revision(ch.content) !== event.source_revision_hash) {
          hashMismatch = true;
        }
      }
      return res.json({
        anchor: rawAnchor,
        type: 'event',
        title: `故事事件 · ${event.title}`,
        quote: event.source_quote || event.summary || event.title,
        metadata: {
          eventId: event.id,
          summary: event.summary || '',
          importance: event.importance,
          origin: event.origin,
          chapterId: event.chapter_id || null,
          paragraphIndex: event.paragraph_index != null ? event.paragraph_index : null,
          storyTimeOrder: event.story_time_order != null ? event.story_time_order : null,
          storyTimeLabel: event.story_time_label || '',
          superseded: Boolean(supersededBy),
          supersededById: supersededBy ? supersededBy.id : null,
          createdAt: event.created_at || null,
        },
        location: event.chapter_id ? {
          chapterId: event.chapter_id,
          paragraphIndex: event.paragraph_index,
          revisionHash: event.source_revision_hash || '',
        } : null,
        stale: Boolean(event.source_stale) || Boolean(supersededBy) || hashMismatch,
      });
    }

    if (value.type === 'thread') {
      const thread = db.get(
        'SELECT * FROM story_threads WHERE id = ? AND book_id = ?',
        [value.id, bookId]
      );
      if (!thread) return notFound(res);
      const location = thread.opened_chapter_id ? { chapterId: thread.opened_chapter_id } : null;
      if (scope && !allowsHit(scope, {
        sourceType: 'thread',
        sourceId: String(thread.id),
        title: thread.title,
        quote: thread.summary || thread.title,
        context: `${thread.type} / ${thread.status}`,
        location,
      })) {
        return notFound(res);
      }
      const characterIds = db.all(
        'SELECT character_id FROM story_thread_characters WHERE thread_id = ? ORDER BY character_id ASC',
        [thread.id]
      ).map(r => r.character_id);
      return res.json({
        anchor: rawAnchor,
        type: 'thread',
        title: `故事线索 · ${thread.title}`,
        quote: thread.summary || thread.title,
        metadata: {
          threadId: thread.id,
          threadType: thread.type,
          status: thread.status,
          importance: thread.importance,
          openedChapterId: thread.opened_chapter_id || null,
          targetChapterId: thread.target_chapter_id || null,
          resolvedEventId: thread.resolved_event_id || null,
          characterIds,
          updatedAt: thread.updated_at || null,
        },
        location,
        stale: thread.status === 'abandoned',
      });
    }

    if (value.type === 'world') {
      const entry = db.get(
        'SELECT * FROM world_entries WHERE id = ? AND book_id = ?',
        [value.id, bookId]
      );
      if (!entry) return notFound(res);
      if (hasSecretLeak(scope, `${entry.title} ${entry.content || ''}`)) {
        return notFound(res);
      }
      const empty = !String(entry.title || '').trim() && !String(entry.content || '').trim();
      return res.json({
        anchor: rawAnchor,
        type: 'world',
        title: `世界观 · ${entry.title}`,
        quote: entry.content || entry.title,
        metadata: {
          worldEntryId: entry.id,
          title: entry.title,
        },
        location: null,
        stale: empty,
      });
    }

    if (value.type === 'message') {
      const msg = db.get(
        'SELECT * FROM messages WHERE id = ? AND book_id = ?',
        [value.id, bookId]
      );
      if (!msg) return notFound(res);
      if (hasSecretLeak(scope, msg.content || '')) {
        return notFound(res);
      }
      return res.json({
        anchor: rawAnchor,
        type: 'message',
        title: `对话消息 · ${msg.role} #${msg.id}`,
        quote: msg.content || '',
        metadata: {
          messageId: msg.id,
          role: msg.role,
          conversationId: msg.conversation_id || null,
          source: msg.source || '',
          compressed: Boolean(msg.compressed),
          createdAt: msg.created_at || null,
        },
        location: null,
        stale: Boolean(msg.compressed),
      });
    }

    if (value.type === 'belief') {
      const belief = db.get(
        `SELECT cb.*, c.name AS character_name, e.chapter_id AS source_event_chapter_id
         FROM character_beliefs cb
         JOIN characters c ON c.id = cb.character_id
         LEFT JOIN story_events e ON e.id = cb.source_event_id
         WHERE cb.id = ? AND cb.book_id = ?`,
        [value.id, bookId]
      );
      if (!belief) return notFound(res);
      const effectiveChapterId = belief.effective_chapter_id || belief.updated_chapter_id || belief.source_event_chapter_id || null;
      if (isPov && Number(belief.character_id) !== Number(scope.viewerCharacterId)) {
        return notFound(res);
      }
      if (scope?.allowedIdSet) {
        if (effectiveChapterId != null) {
          if (!scope.allowedIdSet.has(Number(effectiveChapterId))) return notFound(res);
        } else if (scope.historical) {
          return notFound(res);
        }
      }
      return res.json({
        anchor: rawAnchor,
        type: 'belief',
        title: `角色认知 · ${belief.character_name} · ${belief.fact_key}`,
        quote: belief.belief_claim || belief.note || `${belief.fact_key} (${belief.status})`,
        metadata: {
          beliefId: belief.id,
          characterId: belief.character_id,
          characterName: belief.character_name,
          subjectKind: belief.subject_kind,
          subjectRef: belief.subject_ref,
          factKey: belief.fact_key,
          status: belief.status,
          confidence: belief.confidence,
          version: Number(belief.version || 1),
          beliefOrder: Number(belief.belief_order || 1),
          aboutCharacterId: belief.about_character_id != null ? Number(belief.about_character_id) : null,
          attributedStatus: belief.attributed_status || null,
          revisionReason: belief.revision_reason || '',
          sourceEventId: belief.source_event_id || null,
          effectiveChapterId,
          updatedChapterId: belief.updated_chapter_id || null,
          updatedAt: belief.updated_at || null,
        },
        location: effectiveChapterId ? { chapterId: effectiveChapterId } : null,
        stale: false,
      });
    }

    if (value.type === 'character_state') {
      const row = db.get(
        `SELECT csv.*, c.name AS character_name, c.archived_at AS character_archived_at,
                e.chapter_id AS event_chapter_id
         FROM character_state_values csv
         JOIN characters c ON c.id = csv.character_id
         LEFT JOIN story_events e ON e.id = csv.last_event_id
         WHERE csv.book_id = ? AND csv.character_id = ? AND csv.field_key = ?`,
        [bookId, value.id, value.field]
      );
      if (!row || row.character_archived_at) return notFound(res);
      const { parsed, text } = renderJsonValue(row.value_json);
      if (isPov) {
        const stateKey = `${row.character_id}:${row.field_key}`;
        if (scope.epistemic.hiddenStateKeys && scope.epistemic.hiddenStateKeys.has(stateKey)) {
          return notFound(res);
        }
        if (hasSecretLeak(scope, `${row.character_name} ${row.field_key} ${text}`)) {
          return notFound(res);
        }
      }
      if (scope?.allowedIdSet) {
        if (row.event_chapter_id != null) {
          if (!scope.allowedIdSet.has(Number(row.event_chapter_id))) return notFound(res);
        } else if (scope.historical) {
          return notFound(res);
        }
      }
      return res.json({
        anchor: rawAnchor,
        type: 'character_state',
        title: `人物状态 · ${row.character_name} · ${row.field_key}`,
        quote: text,
        metadata: {
          characterId: row.character_id,
          characterName: row.character_name,
          fieldKey: row.field_key,
          value: parsed,
          sourceEventId: row.source_event_id || null,
          lastEventId: row.last_event_id || null,
          updatedAt: row.updated_at || null,
        },
        location: row.event_chapter_id ? { chapterId: row.event_chapter_id } : null,
        stale: false,
      });
    }

    if (value.type === 'world_entity') {
      const entity = db.get(
        'SELECT * FROM world_entities WHERE id = ? AND book_id = ?',
        [value.id, bookId]
      );
      if (!entity || entity.archived_at) return notFound(res);

      if (value.field) {
        const st = db.get(
          `SELECT esv.*, e.chapter_id AS event_chapter_id
           FROM entity_state_values esv
           LEFT JOIN story_events e ON e.id = esv.last_event_id
           WHERE esv.book_id = ? AND esv.entity_id = ? AND esv.field_key = ?`,
          [bookId, entity.id, value.field]
        );
        if (!st) return notFound(res);
        const { parsed, text } = renderJsonValue(st.value_json);
        if (hasSecretLeak(scope, `${entity.name} ${entity.summary || ''} ${st.field_key} ${text}`)) {
          return notFound(res);
        }
        if (scope?.allowedIdSet) {
          if (st.event_chapter_id != null) {
            if (!scope.allowedIdSet.has(Number(st.event_chapter_id))) return notFound(res);
          } else if (scope.historical) {
            return notFound(res);
          }
        }
        return res.json({
          anchor: rawAnchor,
          type: 'world_entity',
          title: `世界实体状态 · ${entity.name} · ${st.field_key}`,
          quote: text,
          metadata: {
            entityId: entity.id,
            name: entity.name,
            entityType: entity.entity_type,
            fieldKey: st.field_key,
            value: parsed,
            isUnique: Boolean(entity.is_unique),
            sourceEventId: st.source_event_id || null,
            lastEventId: st.last_event_id || null,
            updatedAt: st.updated_at || null,
          },
          location: st.event_chapter_id ? { chapterId: st.event_chapter_id } : null,
          stale: false,
        });
      }

      if (hasSecretLeak(scope, `${entity.name} ${entity.summary || ''}`)) {
        return notFound(res);
      }
      return res.json({
        anchor: rawAnchor,
        type: 'world_entity',
        title: `世界实体 · ${entity.name}`,
        quote: entity.summary || entity.name,
        metadata: {
          entityId: entity.id,
          name: entity.name,
          entityType: entity.entity_type,
          parentEntityId: entity.parent_entity_id || null,
          isUnique: Boolean(entity.is_unique),
          updatedAt: entity.updated_at || null,
        },
        location: null,
        stale: false,
      });
    }

    if (value.type === 'world_rule') {
      if (!hasTable('world_rules')) return notFound(res);
      const rule = db.get(
        'SELECT * FROM world_rules WHERE id = ? AND book_id = ? AND enabled = 1',
        [value.id, bookId]
      );
      if (!rule) return notFound(res);
      if (hasSecretLeak(scope, `${rule.name || ''} ${rule.rule_key || ''} ${rule.description || ''}`)) {
        return notFound(res);
      }
      return res.json({
        anchor: rawAnchor,
        type: 'world_rule',
        title: `世界规则 · ${rule.name}`,
        quote: rule.description || rule.name,
        metadata: {
          ruleId: rule.id,
          ruleKey: rule.rule_key,
          name: rule.name,
          ruleType: rule.rule_type,
          enforcement: rule.enforcement,
          severity: rule.severity,
          enabled: Boolean(rule.enabled),
          updatedAt: rule.updated_at || null,
        },
        location: null,
        stale: false,
      });
    }

    if (value.type === 'world_entity_link') {
      if (!hasTable('world_entity_links') || !hasTable('world_entities')) return notFound(res);
      const link = db.get(
        `SELECT l.*,
           se.name AS source_name, se.entity_type AS source_entity_type, se.summary AS source_summary, se.archived_at AS source_archived_at,
           te.name AS target_name, te.entity_type AS target_entity_type, te.summary AS target_summary, te.archived_at AS target_archived_at
         FROM world_entity_links l
         JOIN world_entities se ON se.id = l.source_entity_id AND se.book_id = l.book_id
         JOIN world_entities te ON te.id = l.target_entity_id AND te.book_id = l.book_id
         WHERE l.id = ? AND l.book_id = ?`,
        [value.id, bookId]
      );
      if (!link || link.source_archived_at || link.target_archived_at) return notFound(res);
      const leakText = [
        link.link_type,
        link.label,
        link.note,
        link.source_name,
        link.source_summary,
        link.target_name,
        link.target_summary,
      ].filter(Boolean).join(' ');
      if (hasSecretLeak(scope, leakText)) {
        return notFound(res);
      }
      const relationLabel = link.label || link.link_type;
      const arrow = link.symmetric ? '↔' : '→';
      return res.json({
        anchor: rawAnchor,
        type: 'world_entity_link',
        title: `实体关联 · ${link.source_name} ${arrow} ${link.target_name} (${relationLabel})`,
        quote: link.note || `${link.source_name} ${arrow} ${link.target_name} [${relationLabel}]`,
        metadata: {
          linkId: link.id,
          sourceEntityId: link.source_entity_id,
          sourceEntityName: link.source_name,
          sourceEntityType: link.source_entity_type,
          targetEntityId: link.target_entity_id,
          targetEntityName: link.target_name,
          targetEntityType: link.target_entity_type,
          linkType: link.link_type,
          label: link.label || '',
          symmetric: Boolean(link.symmetric),
          note: link.note || '',
          branchId: link.branch_id ?? null,
          updatedAt: link.updated_at || null,
        },
        location: null,
        stale: false,
      });
    }

    if (value.type === 'ledger_audit') {
      if (!ISSUE_TYPES.has(value.kind)) return notFound(res);
      const audit = auditCharacterStates(bookId, { issue_types: [value.kind], limit: 20 });
      let items = audit.items;
      if (scope?.allowedIdSet) {
        items = items.filter(item => item.chapter_id == null || scope.allowedIdSet.has(Number(item.chapter_id)));
      }
      if (isPov) {
        items = items.filter(item => {
          if (item.event_id != null && !isEventVisibleToViewer(item.event_id, scope.epistemic)) return false;
          if (item.character_id != null && item.field_key && scope.epistemic.hiddenStateKeys?.has(`${item.character_id}:${item.field_key}`)) {
            return false;
          }
          if (hasSecretLeak(scope, item.message || '')) return false;
          return true;
        });
      }
      const firstChapterId = items.find(i => i.chapter_id != null)?.chapter_id || null;
      return res.json({
        anchor: rawAnchor,
        type: 'ledger_audit',
        title: `台账体检 · ${value.kind}`,
        quote: items.length
          ? items.slice(0, 3).map(i => i.message).join('；')
          : `当前无 ${value.kind} 类型异常`,
        metadata: {
          issueKind: value.kind,
          total: items.length,
          bySeverity: audit.summary.by_severity,
          items,
        },
        location: firstChapterId ? { chapterId: firstChapterId } : null,
        stale: items.length === 0,
      });
    }

    return notFound(res);
  } catch (err) {
    if (err && err.code && err.status) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    return next(err);
  }
});

module.exports = router;
