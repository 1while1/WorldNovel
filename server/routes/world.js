const express = require('express');
const db = require('../db');
const worldEntities = require('../domain/worldEntities');
const worldRules = require('../domain/worldRules');
const graphIndex = require('../evidence/graphIndex');
const { sendDomainError } = require('../domain/errors');

const router = express.Router({ mergeParams: true });

function toTrimmedString(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function scheduleWorldEntryIndex(entryId) {
  const id = Number(entryId);
  if (!Number.isInteger(id) || id <= 0) return;
  const indexer = require('../vector/indexer');
  if (typeof indexer.indexWorldEntry !== 'function') return;
  indexer.indexWorldEntry(id).catch(err => {
    console.error('[vector] 世界观索引失败:', err && err.message ? err.message : err);
  });
}

function removeWorldEntryIndex(entryId) {
  const id = Number(entryId);
  if (!Number.isInteger(id) || id <= 0) return;
  const vectorStore = require('../vector/store');
  if (typeof vectorStore.deleteWorldEntry === 'function') {
    vectorStore.deleteWorldEntry(id);
  }
}

function handle(res, next, work, status = 200) {
  try {
    res.status(status).json(work());
  } catch (err) {
    if (!sendDomainError(res, err)) next(err);
  }
}

// ---- Structured World Entities & Rules API ----

router.get('/:bookId/world/entities', (req, res, next) => {
  handle(res, next, () => ({
    items: worldEntities.listEntities(req.params.bookId, req.query),
  }));
});

router.post('/:bookId/world/entities', (req, res, next) => {
  handle(res, next, () => {
    const entity = worldEntities.createEntity(req.params.bookId, req.body || {});
    if (entity && entity.legacy_world_entry_id) {
      scheduleWorldEntryIndex(entity.legacy_world_entry_id);
    }
    return { entity };
  }, 201);
});

router.get('/:bookId/world/entities/:entityId', (req, res, next) => {
  handle(res, next, () => ({
    entity: worldEntities.getEntity(req.params.bookId, req.params.entityId),
    states: worldEntities.getEntityCurrentStates(req.params.bookId, req.params.entityId),
  }));
});

router.patch('/:bookId/world/entities/:entityId', (req, res, next) => {
  handle(res, next, () => {
    const entity = worldEntities.updateEntity(req.params.bookId, req.params.entityId, req.body || {});
    if (entity && entity.legacy_world_entry_id) {
      scheduleWorldEntryIndex(entity.legacy_world_entry_id);
    }
    return { entity };
  });
});

router.delete('/:bookId/world/entities/:entityId', (req, res, next) => {
  handle(res, next, () => {
    const entity = worldEntities.archiveEntity(req.params.bookId, req.params.entityId);
    if (entity && entity.legacy_world_entry_id) {
      removeWorldEntryIndex(entity.legacy_world_entry_id);
    }
    return { entity, ok: true };
  });
});

router.get('/:bookId/world/entities/:entityId/states', (req, res, next) => {
  handle(res, next, () => ({
    items: worldEntities.getEntityCurrentStates(req.params.bookId, req.params.entityId),
  }));
});

router.get('/:bookId/world/entity-fields', (req, res, next) => {
  handle(res, next, () => ({
    items: worldEntities.listEntityFields(req.params.bookId, req.query && req.query.entity_type),
  }));
});

router.post('/:bookId/world/entity-fields', (req, res, next) => {
  handle(res, next, () => ({
    field: worldEntities.createEntityField(req.params.bookId, req.body || {}),
  }), 201);
});

router.get('/:bookId/world/entity-links', (req, res, next) => {
  handle(res, next, () => ({
    items: worldEntities.listEntityLinks(req.params.bookId, req.query || {}),
  }));
});

router.post('/:bookId/world/entity-links', (req, res, next) => {
  handle(res, next, () => ({
    link: worldEntities.createEntityLink(req.params.bookId, req.body || {}),
  }), 201);
});

router.patch('/:bookId/world/entity-links/:linkId', (req, res, next) => {
  handle(res, next, () => ({
    link: worldEntities.updateEntityLink(req.params.bookId, req.params.linkId, req.body || {}),
  }));
});

router.delete('/:bookId/world/entity-links/:linkId', (req, res, next) => {
  handle(res, next, () => worldEntities.deleteEntityLink(req.params.bookId, req.params.linkId));
});

router.get('/:bookId/world/rules', (req, res, next) => {
  handle(res, next, () => {
    const filters = { ...(req.query || {}) };
    if (filters.enabled !== undefined && filters.enabled !== '') {
      const normalized = String(filters.enabled).trim().toLowerCase();
      if (normalized === 'false' || normalized === '0') filters.enabled = false;
      else if (normalized === 'true' || normalized === '1') filters.enabled = true;
    }
    return { items: worldRules.listRules(req.params.bookId, filters) };
  });
});

router.post('/:bookId/world/rules/test', (req, res, next) => {
  handle(res, next, () => worldRules.testCustomGuardRule(req.params.bookId, req.body || {}));
});

router.post('/:bookId/world/rules', (req, res, next) => {
  handle(res, next, () => ({
    rule: worldRules.createRule(req.params.bookId, req.body || {}),
  }), 201);
});

router.patch('/:bookId/world/rules/:ruleId', (req, res, next) => {
  handle(res, next, () => ({
    rule: worldRules.updateRule(req.params.bookId, req.params.ruleId, req.body || {}),
  }));
});

router.delete('/:bookId/world/rules/:ruleId', (req, res, next) => {
  handle(res, next, () => worldRules.deleteRule(req.params.bookId, req.params.ruleId));
});

// ---- Legacy world_entries compatibility endpoints (mirrored with world_entities) ----

router.get('/:bookId/world', (req, res, next) => {
  try {
    const entries = db.all(
      'SELECT * FROM world_entries WHERE book_id = ? ORDER BY id',
      [req.params.bookId]
    );
    const entities = db.all(
      'SELECT * FROM world_entities WHERE book_id = ? AND archived_at IS NULL ORDER BY id',
      [req.params.bookId]
    );
    res.json({ entries, entities });
  } catch (err) {
    next(err);
  }
});

router.post('/:bookId/world', (req, res, next) => {
  try {
    const title = toTrimmedString(req.body && req.body.title);
    if (!title) return res.status(400).json({ error: 'title is required' });
    const content = toTrimmedString(req.body && req.body.content);
    const { entry, entity } = db.transaction(() => {
      const result = db.run(
        'INSERT INTO world_entries (book_id, title, content) VALUES (?, ?, ?)',
        [req.params.bookId, title, content]
      );
      const created = db.get('SELECT * FROM world_entries WHERE id = ?', [result.lastInsertRowid]);
      const mirrored = worldEntities.syncFromWorldEntry(req.params.bookId, created);
      graphIndex.syncWorldEntry(req.params.bookId, created.id);
      return { entry: created, entity: mirrored };
    });
    scheduleWorldEntryIndex(entry.id);
    return res.json({ entry, entity });
  } catch (err) {
    return next(err);
  }
});

router.put('/:bookId/world/:id', (req, res, next) => {
  try {
    const existing = db.get(
      'SELECT * FROM world_entries WHERE id = ? AND book_id = ?',
      [req.params.id, req.params.bookId]
    );
    if (!existing) return res.status(404).json({ error: 'Not found' });
    const fields = [];
    const values = [];
    if (req.body.title !== undefined) {
      const title = toTrimmedString(req.body.title);
      if (!title) return res.status(400).json({ error: 'title cannot be empty' });
      fields.push('title = ?');
      values.push(title);
    }
    if (req.body.content !== undefined) {
      fields.push('content = ?');
      values.push(toTrimmedString(req.body.content));
    }
    const { entry, entity } = db.transaction(() => {
      if (fields.length) {
        values.push(req.params.id, req.params.bookId);
        db.run(
          `UPDATE world_entries SET ${fields.join(', ')} WHERE id = ? AND book_id = ?`,
          values
        );
      }
      const updated = db.get(
        'SELECT * FROM world_entries WHERE id = ? AND book_id = ?',
        [req.params.id, req.params.bookId]
      );
      const mirrored = worldEntities.syncFromWorldEntry(req.params.bookId, updated);
      graphIndex.syncWorldEntry(req.params.bookId, updated.id);
      return { entry: updated, entity: mirrored };
    });
    scheduleWorldEntryIndex(entry.id);
    return res.json({ entry, entity });
  } catch (err) {
    return next(err);
  }
});

router.delete('/:bookId/world/:id', (req, res, next) => {
  try {
    const existing = db.get(
      'SELECT id FROM world_entries WHERE id = ? AND book_id = ?',
      [req.params.id, req.params.bookId]
    );
    if (!existing) return res.status(404).json({ error: 'Not found' });
    db.transaction(() => {
      worldEntities.archiveByWorldEntry(req.params.bookId, existing.id);
      db.run(
        'DELETE FROM world_entries WHERE id = ? AND book_id = ?',
        [req.params.id, req.params.bookId]
      );
      graphIndex.deleteWorldEntry(req.params.bookId, existing.id);
    });
    removeWorldEntryIndex(existing.id);
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
