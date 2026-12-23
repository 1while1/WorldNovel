const express = require('express');
const { searchEvidence } = require('../evidence/search');
const { parseAnchor } = require('../evidence/anchors');
const draftLexical = require('../evidence/draftLexical');
const { narrativeScope } = require('../domain/narrativeScope');
const db = require('../db');

const router = express.Router({ mergeParams: true });

const ALLOWED_CHARACTER_FIELDS = new Set([
  'name', 'role', 'intro', 'appearance', 'personality', 'background', 'note',
]);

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
      return res.json({
        anchor: rawAnchor,
        type: 'chapter',
        title: `${chapter.locked ? '定稿' : '草稿'} · ${chapter.title} · 第 ${value.paragraphIndex + 1} 段`,
        quote: paragraph ? paragraph.text : '',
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
      const lastEvent = rel.last_event_id
        ? db.get('SELECT chapter_id FROM story_events WHERE id = ? AND book_id = ?', [rel.last_event_id, bookId])
        : null;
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
        location: lastEvent && lastEvent.chapter_id ? { chapterId: lastEvent.chapter_id } : null,
        stale: rel.lifecycle === 'ended',
      });
    }

    if (value.type === 'event') {
      const event = db.get(
        'SELECT * FROM story_events WHERE id = ? AND book_id = ?',
        [value.id, bookId]
      );
      if (!event) return notFound(res);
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
        location: thread.opened_chapter_id ? { chapterId: thread.opened_chapter_id } : null,
        stale: thread.status === 'abandoned',
      });
    }

    if (value.type === 'world') {
      const entry = db.get(
        'SELECT * FROM world_entries WHERE id = ? AND book_id = ?',
        [value.id, bookId]
      );
      if (!entry) return notFound(res);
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

    return notFound(res);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
