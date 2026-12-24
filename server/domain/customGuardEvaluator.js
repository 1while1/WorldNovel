// Pure, synchronous, side-effect-free JSON-AST validator & evaluator for `custom_guard` world rules.
// Security invariants:
// - ZERO eval, new Function, vm, or user-supplied RegExp.
// - Strict operator allowlist, context path prefix allowlist, prototype key rejection.
// - Hard caps: max AST depth 6, max node count 64, max array literal length 100.

const MAX_AST_DEPTH = 6;
const MAX_NODE_COUNT = 64;
const MAX_ARRAY_LENGTH = 100;

const ALLOWED_SCOPES = new Set(['event', 'audit', 'both']);
const ALLOWED_TOP_KEYS = new Set(['version', 'scope', 'target', 'when', 'assert', 'violation_message']);
const ALLOWED_TARGET_KEYS = new Set(['change_kinds', 'entity_types', 'field_keys']);
const ALLOWED_OPS = new Set([
  'all',
  'any',
  'not',
  'eq',
  'neq',
  'in',
  'not_in',
  'gt',
  'gte',
  'lt',
  'lte',
  'exists',
  'contains',
  'link_exists',
  'link_count',
]);
const ALLOWED_PATH_PREFIXES = new Set(['change', 'event', 'subject', 'state', 'links']);
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_DIRECTIONS = new Set(['outgoing', 'incoming', 'any']);

const NODE_ALLOWED_KEYS = {
  all: new Set(['op', 'conditions']),
  any: new Set(['op', 'conditions']),
  not: new Set(['op', 'condition']),
  eq: new Set(['op', 'path', 'value', 'value_path']),
  neq: new Set(['op', 'path', 'value', 'value_path']),
  gt: new Set(['op', 'path', 'value', 'value_path']),
  gte: new Set(['op', 'path', 'value', 'value_path']),
  lt: new Set(['op', 'path', 'value', 'value_path']),
  lte: new Set(['op', 'path', 'value', 'value_path']),
  contains: new Set(['op', 'path', 'value', 'value_path']),
  in: new Set(['op', 'path', 'values', 'value']),
  not_in: new Set(['op', 'path', 'values', 'value']),
  exists: new Set(['op', 'path']),
  link_exists: new Set(['op', 'link_type', 'direction', 'source_entity_id', 'source_path', 'target_entity_id', 'target_path', 'target_entity_type']),
  link_count: new Set(['op', 'link_type', 'direction', 'source_entity_id', 'source_path', 'target_entity_id', 'target_path', 'target_entity_type', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'min', 'max']),
};

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPrimitive(value) {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function validatePath(pathStr, loc, errors) {
  if (typeof pathStr !== 'string' || !pathStr.trim()) {
    errors.push(`${loc}: path 必须是非空字符串`);
    return null;
  }
  const trimmed = pathStr.trim();
  const segments = trimmed.split('.');
  if (segments.length < 2) {
    errors.push(`${loc}: path "${trimmed}" 必须包含 allowlist 前缀与字段名（如 state.location）`);
    return null;
  }
  if (!ALLOWED_PATH_PREFIXES.has(segments[0])) {
    errors.push(`${loc}: path 前缀 "${segments[0]}" 不在允许列表中（允许：${[...ALLOWED_PATH_PREFIXES].join(', ')}）`);
    return null;
  }
  for (const seg of segments) {
    if (!seg || FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      errors.push(`${loc}: path 包含禁止访问的段 "${seg}"`);
      return null;
    }
    if (!/^[A-Za-z0-9_-]+$/.test(seg)) {
      errors.push(`${loc}: path 段 "${seg}" 包含非法字符`);
      return null;
    }
  }
  return trimmed;
}

function validateStringArray(value, loc, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${loc}: 必须是字符串数组`);
    return [];
  }
  if (value.length > MAX_ARRAY_LENGTH) {
    errors.push(`${loc}: 数组长度超过上限 ${MAX_ARRAY_LENGTH}`);
    return [];
  }
  const out = [];
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string' || !value[i].trim()) {
      errors.push(`${loc}[${i}]: 必须是非空字符串`);
    } else {
      out.push(value[i].trim());
    }
  }
  return out;
}

function validateNode(node, depth, state, loc, errors) {
  if (depth > MAX_AST_DEPTH) {
    errors.push(`${loc}: AST 嵌套深度超过上限 ${MAX_AST_DEPTH}`);
    return null;
  }
  state.nodeCount += 1;
  if (state.nodeCount > MAX_NODE_COUNT) {
    errors.push(`${loc}: AST 节点总数超过上限 ${MAX_NODE_COUNT}`);
    return null;
  }
  if (!isPlainObject(node)) {
    errors.push(`${loc}: 谓词节点必须是对象`);
    return null;
  }
  for (const key of Object.keys(node)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(key)) {
      errors.push(`${loc}: 包含禁止的键 "${key}"`);
      return null;
    }
  }
  const op = typeof node.op === 'string' ? node.op.trim() : '';
  if (!ALLOWED_OPS.has(op)) {
    errors.push(`${loc}: 不支持的操作符 "${op || '(empty)'}"`);
    return null;
  }
  const allowedKeys = NODE_ALLOWED_KEYS[op];
  for (const key of Object.keys(node)) {
    if (!allowedKeys.has(key)) {
      errors.push(`${loc}: 操作符 "${op}" 不允许字段 "${key}"`);
    }
  }

  if (op === 'all' || op === 'any') {
    if (!Array.isArray(node.conditions) || node.conditions.length === 0) {
      errors.push(`${loc}.conditions: "${op}" 必须提供非空条件数组`);
      return null;
    }
    if (node.conditions.length > MAX_ARRAY_LENGTH) {
      errors.push(`${loc}.conditions: 数组长度超过上限 ${MAX_ARRAY_LENGTH}`);
      return null;
    }
    const normalizedChildren = node.conditions.map((child, idx) =>
      validateNode(child, depth + 1, state, `${loc}.conditions[${idx}]`, errors)
    );
    return { op, conditions: normalizedChildren };
  }

  if (op === 'not') {
    if (!hasOwn(node, 'condition')) {
      errors.push(`${loc}.condition: "not" 必须提供 condition 子节点`);
      return null;
    }
    const child = validateNode(node.condition, depth + 1, state, `${loc}.condition`, errors);
    return { op, condition: child };
  }

  if (op === 'exists') {
    const path = validatePath(node.path, `${loc}.path`, errors);
    return { op, path };
  }

  if (op === 'in' || op === 'not_in') {
    const path = validatePath(node.path, `${loc}.path`, errors);
    const rawList = hasOwn(node, 'values') ? node.values : node.value;
    if (!Array.isArray(rawList)) {
      errors.push(`${loc}.values: "${op}" 必须提供数组`);
      return null;
    }
    if (rawList.length > MAX_ARRAY_LENGTH) {
      errors.push(`${loc}.values: 数组长度超过上限 ${MAX_ARRAY_LENGTH}`);
      return null;
    }
    for (let i = 0; i < rawList.length; i++) {
      if (!isPrimitive(rawList[i])) {
        errors.push(`${loc}.values[${i}]: 数组元素必须是基础类型`);
      }
    }
    return { op, path, values: [...rawList] };
  }

  if (op === 'eq' || op === 'neq' || op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte' || op === 'contains') {
    const path = validatePath(node.path, `${loc}.path`, errors);
    const hasVal = hasOwn(node, 'value');
    const hasValPath = hasOwn(node, 'value_path') && node.value_path !== undefined;
    if (!hasVal && !hasValPath) {
      errors.push(`${loc}: "${op}" 必须提供 value 或 value_path`);
      return null;
    }
    if (hasVal && hasValPath) {
      errors.push(`${loc}: "${op}" 不能同时提供 value 和 value_path`);
      return null;
    }
    if (hasValPath) {
      const valuePath = validatePath(node.value_path, `${loc}.value_path`, errors);
      return { op, path, value_path: valuePath };
    }
    if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
      if (typeof node.value !== 'number' || !Number.isFinite(node.value)) {
        errors.push(`${loc}.value: "${op}" 的 value 必须是有限数字`);
      }
    } else if (!isPrimitive(node.value)) {
      errors.push(`${loc}.value: "${op}" 的 value 必须是基础类型`);
    }
    return { op, path, value: node.value };
  }

  if (op === 'link_exists' || op === 'link_count') {
    const normalized = { op };
    if (node.link_type !== undefined) {
      if (typeof node.link_type !== 'string' || !node.link_type.trim()) {
        errors.push(`${loc}.link_type: 必须是非空字符串`);
      } else {
        normalized.link_type = node.link_type.trim();
      }
    }
    if (node.direction !== undefined) {
      const dir = typeof node.direction === 'string' ? node.direction.trim() : '';
      if (!ALLOWED_DIRECTIONS.has(dir)) {
        errors.push(`${loc}.direction: 必须是 outgoing / incoming / any`);
      } else {
        normalized.direction = dir;
      }
    } else {
      normalized.direction = 'any';
    }
    if (node.source_entity_id !== undefined && node.source_entity_id !== null) {
      const id = Number(node.source_entity_id);
      if (!Number.isInteger(id) || id <= 0) {
        errors.push(`${loc}.source_entity_id: 必须是正整数`);
      } else {
        normalized.source_entity_id = id;
      }
    }
    if (node.source_path !== undefined) {
      normalized.source_path = validatePath(node.source_path, `${loc}.source_path`, errors);
    }
    if (node.target_entity_id !== undefined && node.target_entity_id !== null) {
      const id = Number(node.target_entity_id);
      if (!Number.isInteger(id) || id <= 0) {
        errors.push(`${loc}.target_entity_id: 必须是正整数`);
      } else {
        normalized.target_entity_id = id;
      }
    }
    if (node.target_path !== undefined) {
      normalized.target_path = validatePath(node.target_path, `${loc}.target_path`, errors);
    }
    if (node.target_entity_type !== undefined) {
      if (typeof node.target_entity_type !== 'string' || !node.target_entity_type.trim()) {
        errors.push(`${loc}.target_entity_type: 必须是非空字符串`);
      } else {
        normalized.target_entity_type = node.target_entity_type.trim();
      }
    }
    if (op === 'link_count') {
      const comparators = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'min', 'max'];
      let hasComparator = false;
      for (const cmp of comparators) {
        if (node[cmp] !== undefined) {
          hasComparator = true;
          if (typeof node[cmp] !== 'number' || !Number.isFinite(node[cmp])) {
            errors.push(`${loc}.${cmp}: 必须是有限数字`);
          } else {
            normalized[cmp] = node[cmp];
          }
        }
      }
      if (!hasComparator) {
        errors.push(`${loc}: "link_count" 必须至少提供一个比较字段（eq/neq/gt/gte/lt/lte/min/max）`);
      }
    }
    return normalized;
  }

  return null;
}

function validateCustomGuardConfig(config) {
  const errors = [];
  if (!isPlainObject(config)) {
    return { valid: false, errors: ['config 必须是 JSON 对象'], normalized: null };
  }

  for (const key of Object.keys(config)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(key) || !ALLOWED_TOP_KEYS.has(key)) {
      errors.push(`config 包含不允许的字段 "${key}"`);
    }
  }

  const version = config.version === undefined ? 1 : config.version;
  if (version !== 1) {
    errors.push('config.version 必须为 1');
  }

  const scope = config.scope === undefined ? 'both' : String(config.scope).trim();
  if (!ALLOWED_SCOPES.has(scope)) {
    errors.push('config.scope 必须是 event / audit / both');
  }

  const normalizedTarget = {};
  if (config.target !== undefined) {
    if (!isPlainObject(config.target)) {
      errors.push('config.target 必须是对象');
    } else {
      for (const key of Object.keys(config.target)) {
        if (FORBIDDEN_PATH_SEGMENTS.has(key) || !ALLOWED_TARGET_KEYS.has(key)) {
          errors.push(`config.target 包含不允许的字段 "${key}"`);
        }
      }
      if (config.target.change_kinds !== undefined) {
        normalizedTarget.change_kinds = validateStringArray(config.target.change_kinds, 'config.target.change_kinds', errors);
      }
      if (config.target.entity_types !== undefined) {
        normalizedTarget.entity_types = validateStringArray(config.target.entity_types, 'config.target.entity_types', errors);
      }
      if (config.target.field_keys !== undefined) {
        normalizedTarget.field_keys = validateStringArray(config.target.field_keys, 'config.target.field_keys', errors);
      }
    }
  }

  let violationMessage = '';
  if (config.violation_message !== undefined) {
    if (typeof config.violation_message !== 'string') {
      errors.push('config.violation_message 必须是字符串');
    } else {
      violationMessage = config.violation_message.trim();
    }
  }

  const hasWhen = config.when !== undefined;
  const hasAssert = config.assert !== undefined;
  if (!hasWhen && !hasAssert) {
    errors.push('config 必须至少包含 when 或 assert 谓词之一');
  }

  const state = { nodeCount: 0 };
  const normalizedWhen = hasWhen ? validateNode(config.when, 1, state, 'config.when', errors) : undefined;
  const normalizedAssert = hasAssert ? validateNode(config.assert, 1, state, 'config.assert', errors) : undefined;

  if (errors.length > 0) {
    return { valid: false, errors, normalized: null };
  }

  const normalized = {
    version: 1,
    scope,
    ...(Object.keys(normalizedTarget).length ? { target: normalizedTarget } : {}),
    ...(normalizedWhen ? { when: normalizedWhen } : {}),
    ...(normalizedAssert ? { assert: normalizedAssert } : {}),
    ...(violationMessage ? { violation_message: violationMessage } : {}),
  };
  return { valid: true, errors: [], normalized };
}

function resolvePath(context, pathStr) {
  if (typeof pathStr !== 'string' || !context || typeof context !== 'object') return undefined;
  const segments = pathStr.trim().split('.');
  if (segments.length < 2 || !ALLOWED_PATH_PREFIXES.has(segments[0])) return undefined;
  let current = context;
  for (const seg of segments) {
    if (!seg || FORBIDDEN_PATH_SEGMENTS.has(seg)) return undefined;
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    if (!hasOwn(current, seg)) return undefined;
    current = current[seg];
  }
  return current;
}

function parseNumericId(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const m = /^(?:character|entity|location|faction|item|rule|lore):(\d+)$/.exec(trimmed);
    if (m) return Number(m[1]);
  }
  if (typeof value === 'object' && value.id != null) {
    const n = Number(value.id);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return null;
}

function countMatchingLinks(node, context) {
  const allLinks = Array.isArray(context.links) ? context.links : [];
  const sourceId = node.source_entity_id !== undefined
    ? node.source_entity_id
    : (node.source_path ? parseNumericId(resolvePath(context, node.source_path)) : parseNumericId(context.subject?.id));
  const targetId = node.target_entity_id !== undefined
    ? node.target_entity_id
    : (node.target_path ? parseNumericId(resolvePath(context, node.target_path)) : null);
  const direction = node.direction || 'any';

  let count = 0;
  for (const link of allLinks) {
    if (!link || typeof link !== 'object') continue;
    if (node.link_type && link.link_type !== node.link_type) continue;

    const src = Number(link.source_entity_id);
    const tgt = Number(link.target_entity_id);
    const sym = Boolean(link.symmetric);

    let matchesDir = false;
    let otherId = null;
    let otherType = null;

    if (sourceId != null) {
      if (direction === 'outgoing') {
        if (src === sourceId) {
          matchesDir = true;
          otherId = tgt;
          otherType = link.target_entity_type || link.target_entity?.entity_type || null;
        } else if (sym && tgt === sourceId) {
          matchesDir = true;
          otherId = src;
          otherType = link.source_entity_type || link.source_entity?.entity_type || null;
        }
      } else if (direction === 'incoming') {
        if (tgt === sourceId) {
          matchesDir = true;
          otherId = src;
          otherType = link.source_entity_type || link.source_entity?.entity_type || null;
        } else if (sym && src === sourceId) {
          matchesDir = true;
          otherId = tgt;
          otherType = link.target_entity_type || link.target_entity?.entity_type || null;
        }
      } else {
        if (src === sourceId) {
          matchesDir = true;
          otherId = tgt;
          otherType = link.target_entity_type || link.target_entity?.entity_type || null;
        } else if (tgt === sourceId) {
          matchesDir = true;
          otherId = src;
          otherType = link.source_entity_type || link.source_entity?.entity_type || null;
        }
      }
      if (!matchesDir) continue;
      if (targetId != null && otherId !== targetId) continue;
      if (node.target_entity_type && otherType !== node.target_entity_type) continue;
    } else {
      if (targetId != null) {
        if (direction === 'outgoing' && tgt !== targetId && !(sym && src === targetId)) continue;
        if (direction === 'incoming' && src !== targetId && !(sym && tgt === targetId)) continue;
        if (direction === 'any' && src !== targetId && tgt !== targetId) continue;
      }
      if (node.target_entity_type) {
        const tType = link.target_entity_type || link.target_entity?.entity_type || null;
        const sType = link.source_entity_type || link.source_entity?.entity_type || null;
        if (direction === 'outgoing' && tType !== node.target_entity_type && !(sym && sType === node.target_entity_type)) continue;
        if (direction === 'incoming' && sType !== node.target_entity_type && !(sym && tType === node.target_entity_type)) continue;
        if (direction === 'any' && tType !== node.target_entity_type && sType !== node.target_entity_type) continue;
      }
    }
    count += 1;
  }
  return count;
}

function evaluatePredicate(node, context) {
  if (!node || typeof node !== 'object') return false;
  switch (node.op) {
    case 'all':
      return Array.isArray(node.conditions) && node.conditions.every(c => evaluatePredicate(c, context));
    case 'any':
      return Array.isArray(node.conditions) && node.conditions.some(c => evaluatePredicate(c, context));
    case 'not':
      return !evaluatePredicate(node.condition, context);
    case 'exists': {
      const val = resolvePath(context, node.path);
      return val !== undefined && val !== null && val !== '';
    }
    case 'eq': {
      const left = resolvePath(context, node.path);
      const right = hasOwn(node, 'value_path') ? resolvePath(context, node.value_path) : node.value;
      return left === right;
    }
    case 'neq': {
      const left = resolvePath(context, node.path);
      const right = hasOwn(node, 'value_path') ? resolvePath(context, node.value_path) : node.value;
      return left !== right;
    }
    case 'in': {
      const left = resolvePath(context, node.path);
      const list = Array.isArray(node.values) ? node.values : (Array.isArray(node.value) ? node.value : []);
      return list.includes(left);
    }
    case 'not_in': {
      const left = resolvePath(context, node.path);
      const list = Array.isArray(node.values) ? node.values : (Array.isArray(node.value) ? node.value : []);
      return !list.includes(left);
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const left = Number(resolvePath(context, node.path));
      const right = Number(hasOwn(node, 'value_path') ? resolvePath(context, node.value_path) : node.value);
      if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
      if (node.op === 'gt') return left > right;
      if (node.op === 'gte') return left >= right;
      if (node.op === 'lt') return left < right;
      return left <= right;
    }
    case 'contains': {
      const left = resolvePath(context, node.path);
      const needle = hasOwn(node, 'value_path') ? resolvePath(context, node.value_path) : node.value;
      if (Array.isArray(left)) return left.includes(needle);
      if (typeof left === 'string' && needle !== undefined && needle !== null) {
        return left.includes(String(needle));
      }
      return false;
    }
    case 'link_exists':
      return countMatchingLinks(node, context) > 0;
    case 'link_count': {
      const count = countMatchingLinks(node, context);
      if (node.eq !== undefined && count !== node.eq) return false;
      if (node.neq !== undefined && count === node.neq) return false;
      if (node.gt !== undefined && !(count > node.gt)) return false;
      if (node.gte !== undefined && !(count >= node.gte)) return false;
      if (node.lt !== undefined && !(count < node.lt)) return false;
      if (node.lte !== undefined && !(count <= node.lte)) return false;
      if (node.min !== undefined && !(count >= node.min)) return false;
      if (node.max !== undefined && !(count <= node.max)) return false;
      return true;
    }
    default:
      return false;
  }
}

function matchesTarget(target, context) {
  if (!target || typeof target !== 'object') return true;
  if (Array.isArray(target.change_kinds) && target.change_kinds.length > 0) {
    const kind = context.change?.change_kind;
    if (!kind || !target.change_kinds.includes(kind)) return false;
  }
  if (Array.isArray(target.entity_types) && target.entity_types.length > 0) {
    const entityType = context.subject?.entity_type || context.subject?.type;
    if (!entityType || !target.entity_types.includes(entityType)) return false;
  }
  if (Array.isArray(target.field_keys) && target.field_keys.length > 0) {
    const fieldKey = context.change?.field_key;
    if (fieldKey !== undefined && fieldKey !== null) {
      if (!target.field_keys.includes(fieldKey)) return false;
    } else if (context.state && typeof context.state === 'object') {
      const hasAnyField = target.field_keys.some(k => hasOwn(context.state, k));
      if (!hasAnyField) return false;
    } else {
      return false;
    }
  }
  return true;
}

function evaluateCustomGuard(config, context) {
  if (!config || typeof config !== 'object') {
    return { matched: false, violated: false, message: '' };
  }
  if (!matchesTarget(config.target, context)) {
    return { matched: false, violated: false, message: '' };
  }
  if (config.when !== undefined) {
    const whenMatched = evaluatePredicate(config.when, context);
    if (!whenMatched) {
      return { matched: false, violated: false, message: '' };
    }
  }
  if (config.assert !== undefined) {
    const assertionPassed = evaluatePredicate(config.assert, context);
    return {
      matched: true,
      violated: !assertionPassed,
      message: !assertionPassed ? (config.violation_message || '') : '',
    };
  }
  // No `assert`: `when` evaluating to true is itself a violation (forbid rule).
  return {
    matched: true,
    violated: true,
    message: config.violation_message || '',
  };
}

module.exports = {
  MAX_AST_DEPTH,
  MAX_NODE_COUNT,
  MAX_ARRAY_LENGTH,
  ALLOWED_OPS,
  ALLOWED_PATH_PREFIXES,
  validateCustomGuardConfig,
  resolvePath,
  evaluatePredicate,
  evaluateCustomGuard,
};
