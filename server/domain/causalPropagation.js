const defaultDb = require('../db');
const { DomainError } = require('./errors');
const customGuardEvaluator = require('./customGuardEvaluator');
const worldRules = require('./worldRules');
const storyLedger = require('./storyLedger');
const proposals = require('./proposals');
const worldClock = require('./worldClock');

const RUN_STATUSES = new Set([
  'running',
  'completed',
  'paused_budget',
  'stopped_cycle',
  'cancelled',
]);

function isDbLike(arg) {
  return Boolean(arg && typeof arg === 'object' && typeof arg.get === 'function' && typeof arg.all === 'function' && typeof arg.run === 'function');
}

function resolveArgs(args) {
  if (isDbLike(args[0])) {
    return { db: args[0], bookId: args[1], rest: args.slice(2) };
  }
  return { db: defaultDb, bookId: args[0], rest: args.slice(1) };
}

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function positiveId(value, field, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new DomainError('VALIDATION_ERROR', `${field} 必须是正整数`, 400, { field });
  }
  return id;
}

function ensureBook(db, bookId) {
  const bid = positiveId(bookId, 'book_id');
  if (!db.get('SELECT id FROM books WHERE id = ?', [bid])) {
    throw new DomainError('BOOK_NOT_FOUND', '书籍不存在', 404);
  }
  return bid;
}

function parseJson(value, fallback = null) {
  if (value === undefined || value === null) return fallback;
  try { return JSON.parse(value); } catch (_) { return fallback; }
}

function hydrateRun(row) {
  if (!row) return null;
  const summary = parseJson(row.result_summary_json, {}) || {};
  return {
    ...row,
    frontier: parseJson(row.frontier_json, []) || [],
    visited_keys: parseJson(row.visited_keys_json, []) || [],
    idempotency_keys: parseJson(row.idempotency_keys_json, []) || [],
    result_summary: summary,
    max_depth_reached: Number(summary.max_depth_reached || 0),
    events_created: Number(summary.events_created || 0),
    proposals_created: Number(summary.proposals_created || 0),
    scheduled_events_created: Number(summary.scheduled_events_created || 0),
    error_message: summary.error_message || '',
  };
}

function renderTemplate(template, vars) {
  if (typeof template !== 'string') return template;
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, pathStr) => {
    const segs = pathStr.split('.');
    let cur = vars;
    for (const seg of segs) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return '';
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return '';
      cur = cur[seg];
    }
    return cur === null || cur === undefined ? '' : String(cur);
  });
}

function resolveTemplateValue(val, vars) {
  if (typeof val === 'string') {
    const exactMatch = /^\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}$/.exec(val.trim());
    if (exactMatch) {
      const segs = exactMatch[1].split('.');
      let cur = vars;
      for (const seg of segs) {
        if (cur === null || cur === undefined || typeof cur !== 'object') return null;
        if (!Object.prototype.hasOwnProperty.call(cur, seg)) return null;
        cur = cur[seg];
      }
      return cur;
    }
    return renderTemplate(val, vars);
  }
  if (Array.isArray(val)) return val.map(v => resolveTemplateValue(v, vars));
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = resolveTemplateValue(v, vars);
    }
    return out;
  }
  return val;
}

function loadEnabledConsequenceRules(db, bookId) {
  const exists = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'world_rules'");
  if (!exists) return [];
  return db.all(
    "SELECT * FROM world_rules WHERE book_id = ? AND rule_type = 'consequence_rule' AND enabled = 1 ORDER BY id",
    [bookId]
  ).map(row => ({
    ...row,
    config: parseJson(row.config_json, {}) || {},
    enabled: Boolean(row.enabled),
  }));
}

function loadEntityMap(db, bookId) {
  const map = new Map();
  for (const row of db.all('SELECT id, name, entity_type, is_unique, parent_entity_id, archived_at FROM world_entities WHERE book_id = ?', [bookId])) {
    map.set(Number(row.id), row);
  }
  return map;
}

function loadCharacterMap(db, bookId) {
  const map = new Map();
  for (const row of db.all('SELECT id, name, role, archived_at FROM characters WHERE book_id = ?', [bookId])) {
    map.set(Number(row.id), row);
  }
  return map;
}

function traverseTargets(startEntityId, traverseCfg, activeLinks, entityMap) {
  if (!traverseCfg) return [];
  const startId = Number(startEntityId);
  if (!Number.isInteger(startId) || startId <= 0) return [];
  const linkType = traverseCfg.link_type || null;
  const direction = traverseCfg.direction || 'outgoing';
  const maxHops = Number.isInteger(traverseCfg.max_hops) ? traverseCfg.max_hops : 1;
  const targetEntityType = traverseCfg.target_entity_type || null;
  const requirePassable = traverseCfg.require_passable === true;

  const visited = new Set([startId]);
  const queue = [{ id: startId, hops: 0 }];
  const found = [];

  if (traverseCfg.include_source) {
    const srcEnt = entityMap.get(startId);
    if (srcEnt && !srcEnt.archived_at && (!targetEntityType || srcEnt.entity_type === targetEntityType)) {
      found.push({
        id: Number(srcEnt.id),
        name: srcEnt.name,
        entity_type: srcEnt.entity_type,
        type: srcEnt.entity_type,
      });
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur.hops >= maxHops) continue;
    for (const link of activeLinks) {
      if (linkType && link.link_type !== linkType) continue;
      if (requirePassable && link.metadata && link.metadata.passable === false) continue;
      const src = Number(link.source_entity_id);
      const tgt = Number(link.target_entity_id);
      const sym = Boolean(link.symmetric);
      let nextId = null;
      if (direction === 'outgoing') {
        if (src === cur.id) nextId = tgt;
        else if (sym && tgt === cur.id) nextId = src;
      } else if (direction === 'incoming') {
        if (tgt === cur.id) nextId = src;
        else if (sym && src === cur.id) nextId = tgt;
      } else {
        if (src === cur.id) nextId = tgt;
        else if (tgt === cur.id) nextId = src;
      }
      if (nextId === null || visited.has(nextId)) continue;
      visited.add(nextId);
      const ent = entityMap.get(nextId);
      if (ent && !ent.archived_at) {
        if (!targetEntityType || ent.entity_type === targetEntityType) {
          found.push({
            id: Number(ent.id),
            name: ent.name,
            entity_type: ent.entity_type,
            type: ent.entity_type,
            via_link_id: link.id,
            via_link_type: link.link_type,
          });
        }
        queue.push({ id: nextId, hops: cur.hops + 1 });
      }
    }
  }
  return found;
}

function buildContextsForEvent(db, bookId, event, activeLinks, entityMap, charMap) {
  const safeEvent = {
    id: event.id,
    title: event.title || '',
    summary: event.summary || '',
    chapter_id: event.chapter_id ?? null,
    scene_id: event.scene_id ?? null,
    branch_id: event.branch_id ?? null,
    importance: event.importance || 'normal',
    origin: event.origin || 'manual',
    story_time_order: event.story_time_order ?? null,
    story_time_label: event.story_time_label || '',
  };

  const changes = Array.isArray(event.changes) ? event.changes : [];
  if (!changes.length) {
    return [{
      change: { change_kind: 'plot_event', subject_ref: String(bookId), field_key: 'plot', old_value: null, new_value: null },
      event: safeEvent,
      subject: { id: null, type: 'book', entity_type: 'book', name: '' },
      state: {},
      links: activeLinks,
    }];
  }

  const contexts = [];
  for (const ch of changes) {
    let subject = { id: null, type: 'unknown', entity_type: 'unknown', name: '' };
    const state = {};
    if (ch.change_kind === 'world_entity_state') {
      const eid = Number(ch.subject_ref);
      const ent = entityMap.get(eid);
      subject = {
        id: Number.isInteger(eid) ? eid : null,
        type: ent ? ent.entity_type : 'world_entity',
        entity_type: ent ? ent.entity_type : 'world_entity',
        name: ent ? ent.name : '',
      };
      for (const row of db.all('SELECT field_key, value_json FROM entity_state_values WHERE book_id = ? AND entity_id = ?', [bookId, eid])) {
        state[row.field_key] = parseJson(row.value_json);
      }
      state[ch.field_key] = ch.new_value;
    } else if (ch.change_kind === 'character_state') {
      const cid = Number(ch.subject_ref);
      const chRow = charMap.get(cid);
      subject = {
        id: Number.isInteger(cid) ? cid : null,
        type: 'character',
        entity_type: 'character',
        name: chRow ? chRow.name : '',
      };
      for (const row of db.all('SELECT field_key, value_json FROM character_state_values WHERE book_id = ? AND character_id = ?', [bookId, cid])) {
        state[row.field_key] = parseJson(row.value_json);
      }
      state[ch.field_key] = ch.new_value;
    }
    contexts.push({
      change: {
        change_kind: ch.change_kind,
        subject_ref: ch.subject_ref,
        field_key: ch.field_key,
        old_value: ch.old_value ?? null,
        new_value: ch.new_value ?? null,
      },
      event: safeEvent,
      subject,
      state,
      links: activeLinks,
    });
  }
  return contexts;
}

function matchesTarget(target, ctx) {
  if (!target || typeof target !== 'object') return true;
  if (Array.isArray(target.change_kinds) && target.change_kinds.length > 0) {
    if (!ctx.change?.change_kind || !target.change_kinds.includes(ctx.change.change_kind)) return false;
  }
  if (Array.isArray(target.entity_types) && target.entity_types.length > 0) {
    const et = ctx.subject?.entity_type || ctx.subject?.type;
    if (!et || !target.entity_types.includes(et)) return false;
  }
  if (Array.isArray(target.field_keys) && target.field_keys.length > 0) {
    if (!ctx.change?.field_key || !target.field_keys.includes(ctx.change.field_key)) return false;
  }
  return true;
}

function buildChangesFromThen(thenCfg, vars, target) {
  const out = [];
  if (Array.isArray(thenCfg.changes) && thenCfg.changes.length > 0) {
    for (const raw of thenCfg.changes) {
      const resolved = resolveTemplateValue(raw, vars);
      if (resolved.subject_ref === undefined || resolved.subject_ref === null || resolved.subject_ref === '') {
        if (target && target.id != null) resolved.subject_ref = String(target.id);
      }
      out.push(resolved);
    }
  } else if (thenCfg.change_template && typeof thenCfg.change_template === 'object') {
    const resolved = resolveTemplateValue(thenCfg.change_template, vars);
    if (resolved.subject_ref === undefined || resolved.subject_ref === null || resolved.subject_ref === '') {
      if (target && target.id != null) resolved.subject_ref = String(target.id);
    }
    out.push(resolved);
  }
  return out;
}

function persistRunState(db, runId, fields) {
  const sets = [];
  const params = [];
  for (const [k, v] of Object.entries(fields)) {
    sets.push(`${k} = ?`);
    params.push(v);
  }
  sets.push('updated_at = ?');
  params.push(new Date().toISOString(), runId);
  db.run(`UPDATE causal_propagation_runs SET ${sets.join(', ')} WHERE id = ?`, params);
}

function executePropagationRun(db, bid, runRow, options = {}) {
  const rules = loadEnabledConsequenceRules(db, bid);
  const branchId = runRow.branch_id ?? null;
  const budgetMaxSteps = Number(runRow.budget_max_steps || 32);
  const budgetMaxDepth = Number(runRow.budget_max_depth || 8);
  let stepsExecuted = Number(runRow.steps_executed || 0);
  let maxDepthReached = Number(runRow.max_depth_reached || 0);
  let eventsCreatedCount = Number(runRow.events_created || 0);
  let proposalsCreatedCount = Number(runRow.proposals_created || 0);
  let scheduledCreatedCount = Number(runRow.scheduled_events_created || 0);
  const frontier = Array.isArray(runRow.frontier) ? [...runRow.frontier] : [];
  const visitedKeys = new Set(Array.isArray(runRow.visited_keys) ? runRow.visited_keys : []);
  const idempotencyKeys = new Set(Array.isArray(runRow.idempotency_keys) ? runRow.idempotency_keys : []);

  const createdEvents = [];
  const createdProposals = [];
  const scheduledEvents = [];
  const activeLinks = worldRules.loadActiveBookLinks(bid, branchId)
    .filter(l => !l.source_archived && !l.target_archived);
  const entityMap = loadEntityMap(db, bid);
  const charMap = loadCharacterMap(db, bid);

  let finalStatus = 'completed';
  let errorMessage = '';

  outer:
  while (frontier.length > 0) {
    const item = frontier[0];
    const currentDepth = Number(item.depth || 0);
    if (currentDepth >= budgetMaxDepth || stepsExecuted >= budgetMaxSteps) {
      finalStatus = 'paused_budget';
      break;
    }
    frontier.shift();

    let currentEvent;
    try {
      currentEvent = storyLedger.getEvent(bid, item.event_id);
    } catch (_) {
      continue;
    }

    const contexts = buildContextsForEvent(db, bid, currentEvent, activeLinks, entityMap, charMap);
    const pathSignatures = Array.isArray(item.path_signatures) ? item.path_signatures : [];

    for (const rule of rules) {
      const checked = customGuardEvaluator.validateConsequenceRuleConfig(rule.config);
      if (!checked.valid) continue;
      const cfg = checked.normalized;
      const thenCfg = cfg.then || {};

      for (const ctx of contexts) {
        if (!matchesTarget(cfg.target, ctx)) continue;
        if (cfg.when !== undefined && !customGuardEvaluator.evaluatePredicate(cfg.when, ctx)) continue;

        const targets = cfg.traverse
          ? traverseTargets(ctx.subject?.id, cfg.traverse, activeLinks, entityMap)
          : [ctx.subject && ctx.subject.id != null ? ctx.subject : null];

        for (const target of targets) {
          if (stepsExecuted >= budgetMaxSteps) {
            // Re-queue current item at head if not fully exhausted, or pause cleanly
            frontier.unshift(item);
            finalStatus = 'paused_budget';
            break outer;
          }

          const targetRef = target && target.id != null
            ? `${target.entity_type || target.type || 'entity'}:${target.id}`
            : `book:${bid}`;
          const cycleSig = `${rule.id}:${targetRef}`;

          if (pathSignatures.includes(cycleSig)) {
            finalStatus = 'stopped_cycle';
            errorMessage = `检测到因果级联循环：规则 #${rule.id} (${rule.rule_key}) 重复作用于目标 ${targetRef}`;
            break outer;
          }

          const idemKey = `${bid}:${branchId ?? 0}:${currentEvent.id}:${rule.id}:${targetRef}`;
          if (visitedKeys.has(idemKey)) {
            continue;
          }
          // Check DB idempotency for deterministic edges already emitted for this trigger+rule+target
          const existingEdge = db.get(
            `SELECT id FROM event_causal_edges
             WHERE book_id = ? AND COALESCE(branch_id, 0) = ? AND source_event_id = ? AND trigger_rule_id = ? AND note = ?`,
            [bid, branchId ?? 0, currentEvent.id, rule.id, `cascade:${targetRef}`]
          );
          if (existingEdge) {
            visitedKeys.add(idemKey);
            continue;
          }

          const vars = {
            event: ctx.event,
            change: ctx.change,
            source: ctx.subject,
            target: target || ctx.subject,
            rule: { id: rule.id, rule_key: rule.rule_key, name: rule.name },
          };
          const renderedTitle = renderTemplate(
            thenCfg.title_template || `${rule.name}：${target ? target.name : currentEvent.title}`,
            vars
          );
          const renderedSummary = renderTemplate(
            thenCfg.summary_template || `由事件「${currentEvent.title}」经规则「${rule.name}」级联触发`,
            vars
          );
          const renderedChanges = buildChangesFromThen(thenCfg, vars, target);
          const edgeType = thenCfg.causal_edge_type || (cfg.consequence_kind === 'optional_reaction' ? 'enables' : 'caused_by');
          const delay = Number(thenCfg.delay_story_time || 0);
          const baseTime = currentEvent.story_time_order !== null && currentEvent.story_time_order !== undefined
            ? Number(currentEvent.story_time_order)
            : worldClock.getWorldClock(db, bid, branchId).current_story_time;

          if (cfg.consequence_kind === 'optional_reaction') {
            const dedupeKey = thenCfg.dedupe_key_template
              ? renderTemplate(thenCfg.dedupe_key_template, vars)
              : `cascade_prop:${idemKey}`;
            const prop = proposals.createProposalInTransaction(bid, {
              title: renderedTitle,
              summary: renderedSummary,
              chapter_id: currentEvent.chapter_id,
              scene_id: currentEvent.scene_id,
              story_time_order: delay > 0 ? baseTime + delay : currentEvent.story_time_order,
              story_time_label: currentEvent.story_time_label || '',
              importance: thenCfg.importance || 'normal',
              source_type: 'advisor',
              event_agency: thenCfg.event_agency || 'intentional_action',
              event_kind: renderedChanges.length === 0 ? 'plot_event' : undefined,
              dedupe_key: dedupeKey,
              created_by: 'advisor',
              created_via: `consequence_rule:${rule.rule_key}`,
              causal_edges: [{
                source_event_id: currentEvent.id,
                target_event_id: 'self',
                edge_type: edgeType,
                note: `cascade:${targetRef}`,
                trigger_rule_id: rule.id,
                consequence_kind: 'optional_reaction',
                support_group: thenCfg.support_group || null,
                precondition_key: thenCfg.precondition_key || null,
              }],
              changes: renderedChanges,
            });
            visitedKeys.add(idemKey);
            stepsExecuted += 1;
            proposalsCreatedCount += 1;
            maxDepthReached = Math.max(maxDepthReached, currentDepth + 1);
            createdProposals.push(prop);
          } else if (delay > 0) {
            const scheduled = worldClock.scheduleEvent(db, bid, {
              branch_id: branchId,
              title: renderedTitle,
              summary: renderedSummary,
              due_story_time: baseTime + delay,
              event_kind: 'cascade',
              event_agency: thenCfg.event_agency || 'system_consequence',
              payload: {
                title: renderedTitle,
                summary: renderedSummary,
                chapter_id: currentEvent.chapter_id,
                scene_id: currentEvent.scene_id,
                importance: thenCfg.importance || 'normal',
                origin: 'cascade',
                event_agency: thenCfg.event_agency || 'system_consequence',
                changes: renderedChanges,
                causal_edges: [{
                  source_event_id: currentEvent.id,
                  target_event_id: 'self',
                  edge_type: edgeType,
                  note: `cascade:${targetRef}`,
                  trigger_rule_id: rule.id,
                  consequence_kind: 'deterministic',
                  support_group: thenCfg.support_group || null,
                  precondition_key: thenCfg.precondition_key || null,
                }],
              },
              created_by: 'causal_propagation',
            });
            visitedKeys.add(idemKey);
            idempotencyKeys.add(idemKey);
            stepsExecuted += 1;
            scheduledCreatedCount += 1;
            maxDepthReached = Math.max(maxDepthReached, currentDepth + 1);
            scheduledEvents.push(scheduled);
          } else {
            const committed = storyLedger.commitEventInTransaction(
              bid,
              {
                title: renderedTitle,
                summary: renderedSummary,
                chapter_id: currentEvent.chapter_id,
                scene_id: currentEvent.scene_id,
                story_time_order: currentEvent.story_time_order,
                story_time_label: currentEvent.story_time_label || '',
                branch_id: branchId,
                importance: thenCfg.importance || 'normal',
                origin: 'cascade',
                event_agency: thenCfg.event_agency || 'system_consequence',
                actor_intentions: null,
                changes: renderedChanges,
                causal_edges: [{
                  source_event_id: currentEvent.id,
                  target_event_id: 'self',
                  edge_type: edgeType,
                  note: `cascade:${targetRef}`,
                  trigger_rule_id: rule.id,
                  consequence_kind: 'deterministic',
                  support_group: thenCfg.support_group || null,
                  precondition_key: thenCfg.precondition_key || null,
                }],
              },
              'causal_propagation',
              {
                branchId,
                checkOld: false,
                skipWorldRules: true,
                triggerPropagation: false,
              }
            );
            visitedKeys.add(idemKey);
            stepsExecuted += 1;
            eventsCreatedCount += 1;
            maxDepthReached = Math.max(maxDepthReached, currentDepth + 1);
            createdEvents.push(committed.event);
            frontier.push({
              event_id: committed.event.id,
              depth: currentDepth + 1,
              path_signatures: [...pathSignatures, cycleSig],
            });
          }
        }
      }
    }
  }

  const resultSummary = {
    max_depth_reached: maxDepthReached,
    events_created: eventsCreatedCount,
    proposals_created: proposalsCreatedCount,
    scheduled_events_created: scheduledCreatedCount,
    error_message: errorMessage,
  };
  persistRunState(db, runRow.id, {
    status: finalStatus,
    steps_executed: stepsExecuted,
    frontier_json: JSON.stringify(frontier),
    visited_keys_json: JSON.stringify([...visitedKeys]),
    idempotency_keys_json: JSON.stringify([...idempotencyKeys]),
    result_summary_json: JSON.stringify(resultSummary),
  });

  const updatedRun = hydrateRun(db.get('SELECT * FROM causal_propagation_runs WHERE id = ?', [runRow.id]));
  return {
    triggered: true,
    run: updatedRun,
    cascade_events: createdEvents,
    proposals: createdProposals,
    scheduled_events: scheduledEvents,
  };
}

function propagateFromEvent(...args) {
  const { db, bookId, rest } = resolveArgs(args);
  const triggerEventId = positiveId(rest[0], 'trigger_event_id');
  const options = rest[1] && typeof rest[1] === 'object' ? rest[1] : {};
  const bid = ensureBook(db, bookId);

  const rules = loadEnabledConsequenceRules(db, bid);
  if (!rules.length && options.createRunIfEmpty !== true) {
    return { triggered: false, run: null, cascade_events: [], proposals: [], scheduled_events: [] };
  }

  const triggerEvent = storyLedger.getEvent(bid, triggerEventId);
  const branchId = options.branchId !== undefined
    ? positiveId(options.branchId, 'branch_id', true)
    : (options.branch_id !== undefined ? positiveId(options.branch_id, 'branch_id', true) : (triggerEvent.branch_id ?? null));
  const budgetMaxSteps = Math.max(1, Number(options.budget_max_steps ?? options.maxSteps ?? 32));
  const budgetMaxDepth = Math.max(1, Number(options.budget_max_depth ?? options.maxDepth ?? 8));

  const work = () => {
    const now = new Date().toISOString();
    const initialFrontier = [{ event_id: triggerEvent.id, depth: 0, path_signatures: [] }];
    const res = db.run(
      `INSERT INTO causal_propagation_runs
       (book_id, branch_id, trigger_event_id, status, budget_max_steps, budget_max_depth,
        steps_executed, frontier_json, visited_keys_json, idempotency_keys_json, result_summary_json, created_at, updated_at)
       VALUES (?, ?, ?, 'running', ?, ?, 0, ?, '[]', '[]', '{}', ?, ?)`,
      [bid, branchId, triggerEvent.id, budgetMaxSteps, budgetMaxDepth, JSON.stringify(initialFrontier), now, now]
    );
    const runRow = hydrateRun(db.get('SELECT * FROM causal_propagation_runs WHERE id = ?', [res.lastInsertRowid]));
    return executePropagationRun(db, bid, runRow, options);
  };

  if (db.inTransaction()) return work();
  return db.transaction(work);
}

function listPropagationRuns(...args) {
  const { db, bookId, rest } = resolveArgs(args);
  const filters = rest[0] && typeof rest[0] === 'object' ? rest[0] : {};
  const bid = ensureBook(db, bookId);
  const clauses = ['book_id = ?'];
  const params = [bid];
  if (filters.status) {
    clauses.push('status = ?');
    params.push(text(filters.status));
  }
  if (filters.branch_id !== undefined && filters.branch_id !== '') {
    if (filters.branch_id === null || String(filters.branch_id).toLowerCase() === 'null') {
      clauses.push('branch_id IS NULL');
    } else {
      clauses.push('branch_id = ?');
      params.push(positiveId(filters.branch_id, 'branch_id'));
    }
  }
  if (filters.trigger_event_id !== undefined && filters.trigger_event_id !== '') {
    clauses.push('trigger_event_id = ?');
    params.push(positiveId(filters.trigger_event_id, 'trigger_event_id'));
  }
  return db.all(
    `SELECT * FROM causal_propagation_runs WHERE ${clauses.join(' AND ')} ORDER BY id DESC`,
    params
  ).map(hydrateRun);
}

function getPropagationRun(...args) {
  const { db, bookId, rest } = resolveArgs(args);
  const bid = ensureBook(db, bookId);
  const runId = positiveId(rest[0], 'run_id');
  const row = db.get('SELECT * FROM causal_propagation_runs WHERE id = ? AND book_id = ?', [runId, bid]);
  if (!row) {
    throw new DomainError('PROPAGATION_RUN_NOT_FOUND', '因果传播运行记录不存在', 404);
  }
  return hydrateRun(row);
}

function pausePropagationRun(...args) {
  const { db, bookId, rest } = resolveArgs(args);
  const bid = ensureBook(db, bookId);
  const run = getPropagationRun(db, bid, rest[0]);
  if (['completed', 'cancelled', 'stopped_cycle'].includes(run.status)) {
    return run;
  }
  persistRunState(db, run.id, { status: 'paused_budget' });
  return getPropagationRun(db, bid, run.id);
}

function cancelPropagationRun(...args) {
  const { db, bookId, rest } = resolveArgs(args);
  const bid = ensureBook(db, bookId);
  const run = getPropagationRun(db, bid, rest[0]);
  if (['completed', 'cancelled'].includes(run.status)) {
    return run;
  }
  persistRunState(db, run.id, { status: 'cancelled', frontier_json: '[]' });
  return getPropagationRun(db, bid, run.id);
}

function resumePropagationRun(...args) {
  const { db, bookId, rest } = resolveArgs(args);
  const bid = ensureBook(db, bookId);
  const runId = positiveId(rest[0], 'run_id');
  const options = rest[1] && typeof rest[1] === 'object' ? rest[1] : {};

  const work = () => {
    const run = getPropagationRun(db, bid, runId);
    if (run.status !== 'paused_budget') {
      throw new DomainError('INVALID_PROPAGATION_STATE', `当前状态 ${run.status} 不允许恢复执行`, 409, {
        run_id: run.id,
        status: run.status,
      });
    }
    const nextMaxSteps = options.budget_max_steps !== undefined
      ? Math.max(run.steps_executed + 1, Number(options.budget_max_steps))
      : run.budget_max_steps + Math.max(1, Number(options.additional_steps ?? 32));
    const nextMaxDepth = options.budget_max_depth !== undefined
      ? Math.max(run.max_depth_reached + 1, Number(options.budget_max_depth))
      : run.budget_max_depth + Math.max(0, Number(options.additional_depth ?? 4));

    persistRunState(db, run.id, {
      status: 'running',
      budget_max_steps: nextMaxSteps,
      budget_max_depth: nextMaxDepth,
    });
    const refreshed = getPropagationRun(db, bid, run.id);
    return executePropagationRun(db, bid, refreshed, options);
  };

  if (db.inTransaction()) return work();
  return db.transaction(work);
}

module.exports = {
  RUN_STATUSES,
  propagateFromEvent,
  listPropagationRuns,
  getPropagationRun,
  pausePropagationRun,
  resumePropagationRun,
  cancelPropagationRun,
};
