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
  'add',
  'sub',
  'post_delta_gte',
  'post_delta_lte',
  'delta_non_negative',
  'path_exists',
  'travel_duration_lte',
]);
const ALLOWED_PATH_PREFIXES = new Set(['change', 'event', 'subject', 'state', 'links']);
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_DIRECTIONS = new Set(['outgoing', 'incoming', 'any']);
const ALLOWED_CONSEQUENCE_KINDS = new Set(['deterministic', 'optional_reaction']);
const ALLOWED_CONSEQUENCE_TOP_KEYS = new Set([
  'version',
  'consequence_kind',
  'target',
  'when',
  'traverse',
  'then',
  'description',
]);
const ALLOWED_TRAVERSE_KEYS = new Set([
  'link_type',
  'direction',
  'max_hops',
  'target_entity_type',
  'require_passable',
  'include_source',
]);
const ALLOWED_THEN_KEYS = new Set([
  'title_template',
  'summary_template',
  'delay_story_time',
  'importance',
  'event_agency',
  'change_template',
  'changes',
  'support_group',
  'precondition_key',
  'causal_edge_type',
  'dedupe_key_template',
]);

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
  add: new Set(['op', 'left_path', 'right', 'right_path', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte']),
  sub: new Set(['op', 'left_path', 'right', 'right_path', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte']),
  post_delta_gte: new Set(['op', 'path', 'delta', 'delta_path', 'value', 'value_path']),
  post_delta_lte: new Set(['op', 'path', 'delta', 'delta_path', 'value', 'value_path']),
  delta_non_negative: new Set(['op', 'path', 'delta', 'delta_path']),
  path_exists: new Set(['op', 'from_entity_id', 'from_path', 'to_entity_id', 'to_path', 'link_type', 'max_hops', 'require_passable']),
  travel_duration_lte: new Set(['op', 'from_entity_id', 'from_path', 'to_entity_id', 'to_path', 'link_type', 'max_duration', 'max_duration_path', 'require_passable']),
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

  if (op === 'add' || op === 'sub') {
    const normalized = { op };
    normalized.left_path = validatePath(node.left_path, `${loc}.left_path`, errors);
    const hasRight = hasOwn(node, 'right');
    const hasRightPath = hasOwn(node, 'right_path') && node.right_path !== undefined;
    if (!hasRight && !hasRightPath) {
      errors.push(`${loc}: "${op}" 必须提供 right 或 right_path`);
      return null;
    }
    if (hasRight && hasRightPath) {
      errors.push(`${loc}: "${op}" 不能同时提供 right 和 right_path`);
      return null;
    }
    if (hasRightPath) {
      normalized.right_path = validatePath(node.right_path, `${loc}.right_path`, errors);
    } else if (typeof node.right !== 'number' || !Number.isFinite(node.right)) {
      errors.push(`${loc}.right: 必须是有限数字`);
    } else {
      normalized.right = node.right;
    }
    const comparators = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'];
    let hasCmp = false;
    for (const cmp of comparators) {
      if (node[cmp] !== undefined) {
        hasCmp = true;
        if (typeof node[cmp] !== 'number' || !Number.isFinite(node[cmp])) {
          errors.push(`${loc}.${cmp}: 必须是有限数字`);
        } else {
          normalized[cmp] = node[cmp];
        }
      }
    }
    if (!hasCmp) {
      errors.push(`${loc}: "${op}" 必须至少提供一个比较字段（eq/neq/gt/gte/lt/lte）`);
    }
    return normalized;
  }

  if (op === 'post_delta_gte' || op === 'post_delta_lte' || op === 'delta_non_negative') {
    const normalized = { op };
    normalized.path = validatePath(node.path, `${loc}.path`, errors);
    const hasDelta = hasOwn(node, 'delta');
    const hasDeltaPath = hasOwn(node, 'delta_path') && node.delta_path !== undefined;
    if (hasDelta && hasDeltaPath) {
      errors.push(`${loc}: 不能同时提供 delta 和 delta_path`);
      return null;
    }
    if (hasDeltaPath) {
      normalized.delta_path = validatePath(node.delta_path, `${loc}.delta_path`, errors);
    } else if (hasDelta) {
      if (typeof node.delta !== 'number' || !Number.isFinite(node.delta)) {
        errors.push(`${loc}.delta: 必须是有限数字`);
      } else {
        normalized.delta = node.delta;
      }
    } else {
      normalized.delta = 0;
    }
    if (op === 'post_delta_gte' || op === 'post_delta_lte') {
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
        normalized.value_path = validatePath(node.value_path, `${loc}.value_path`, errors);
      } else if (typeof node.value !== 'number' || !Number.isFinite(node.value)) {
        errors.push(`${loc}.value: 必须是有限数字`);
      } else {
        normalized.value = node.value;
      }
    }
    return normalized;
  }

  if (op === 'path_exists' || op === 'travel_duration_lte') {
    const normalized = { op };
    if (node.from_entity_id !== undefined && node.from_entity_id !== null) {
      const id = Number(node.from_entity_id);
      if (!Number.isInteger(id) || id <= 0) errors.push(`${loc}.from_entity_id: 必须是正整数`);
      else normalized.from_entity_id = id;
    }
    if (node.from_path !== undefined) {
      normalized.from_path = validatePath(node.from_path, `${loc}.from_path`, errors);
    }
    if (node.to_entity_id !== undefined && node.to_entity_id !== null) {
      const id = Number(node.to_entity_id);
      if (!Number.isInteger(id) || id <= 0) errors.push(`${loc}.to_entity_id: 必须是正整数`);
      else normalized.to_entity_id = id;
    }
    if (node.to_path !== undefined) {
      normalized.to_path = validatePath(node.to_path, `${loc}.to_path`, errors);
    }
    if (node.link_type !== undefined) {
      if (typeof node.link_type !== 'string' || !node.link_type.trim()) {
        errors.push(`${loc}.link_type: 必须是非空字符串`);
      } else {
        normalized.link_type = node.link_type.trim();
      }
    }
    if (node.require_passable !== undefined) {
      normalized.require_passable = Boolean(node.require_passable);
    } else {
      normalized.require_passable = true;
    }
    if (op === 'path_exists' && node.max_hops !== undefined) {
      const mh = Number(node.max_hops);
      if (!Number.isInteger(mh) || mh <= 0 || mh > 64) {
        errors.push(`${loc}.max_hops: 必须是 1..64 的整数`);
      } else {
        normalized.max_hops = mh;
      }
    }
    if (op === 'travel_duration_lte') {
      const hasMax = hasOwn(node, 'max_duration');
      const hasMaxPath = hasOwn(node, 'max_duration_path') && node.max_duration_path !== undefined;
      if (!hasMax && !hasMaxPath) {
        errors.push(`${loc}: "travel_duration_lte" 必须提供 max_duration 或 max_duration_path`);
        return null;
      }
      if (hasMax && hasMaxPath) {
        errors.push(`${loc}: 不能同时提供 max_duration 和 max_duration_path`);
        return null;
      }
      if (hasMaxPath) {
        normalized.max_duration_path = validatePath(node.max_duration_path, `${loc}.max_duration_path`, errors);
      } else if (typeof node.max_duration !== 'number' || !Number.isFinite(node.max_duration) || node.max_duration < 0) {
        errors.push(`${loc}.max_duration: 必须是非负有限数字`);
      } else {
        normalized.max_duration = node.max_duration;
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

function validateConsequenceRuleConfig(config) {
  const errors = [];
  if (!isPlainObject(config)) {
    return { valid: false, errors: ['consequence_rule config 必须是 JSON 对象'], normalized: null };
  }
  for (const key of Object.keys(config)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(key) || !ALLOWED_CONSEQUENCE_TOP_KEYS.has(key)) {
      errors.push(`consequence_rule config 包含不允许的字段 "${key}"`);
    }
  }
  const version = config.version === undefined ? 1 : config.version;
  if (version !== 1) {
    errors.push('config.version 必须为 1');
  }
  const consequenceKind = config.consequence_kind === undefined
    ? 'deterministic'
    : String(config.consequence_kind).trim();
  if (!ALLOWED_CONSEQUENCE_KINDS.has(consequenceKind)) {
    errors.push('config.consequence_kind 必须是 deterministic 或 optional_reaction');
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

  const state = { nodeCount: 0 };
  const normalizedWhen = config.when !== undefined
    ? validateNode(config.when, 1, state, 'config.when', errors)
    : undefined;

  let normalizedTraverse;
  if (config.traverse !== undefined) {
    if (!isPlainObject(config.traverse)) {
      errors.push('config.traverse 必须是对象');
    } else {
      normalizedTraverse = {};
      for (const key of Object.keys(config.traverse)) {
        if (FORBIDDEN_PATH_SEGMENTS.has(key) || !ALLOWED_TRAVERSE_KEYS.has(key)) {
          errors.push(`config.traverse 包含不允许的字段 "${key}"`);
        }
      }
      if (config.traverse.link_type !== undefined) {
        if (typeof config.traverse.link_type !== 'string' || !config.traverse.link_type.trim()) {
          errors.push('config.traverse.link_type 必须是非空字符串');
        } else {
          normalizedTraverse.link_type = config.traverse.link_type.trim();
        }
      }
      if (config.traverse.direction !== undefined) {
        const dir = String(config.traverse.direction).trim();
        if (!ALLOWED_DIRECTIONS.has(dir)) {
          errors.push('config.traverse.direction 必须是 outgoing / incoming / any');
        } else {
          normalizedTraverse.direction = dir;
        }
      } else {
        normalizedTraverse.direction = 'outgoing';
      }
      if (config.traverse.max_hops !== undefined) {
        const mh = Number(config.traverse.max_hops);
        if (!Number.isInteger(mh) || mh < 1 || mh > 16) {
          errors.push('config.traverse.max_hops 必须是 1..16 的整数');
        } else {
          normalizedTraverse.max_hops = mh;
        }
      } else {
        normalizedTraverse.max_hops = 1;
      }
      if (config.traverse.target_entity_type !== undefined) {
        if (typeof config.traverse.target_entity_type !== 'string' || !config.traverse.target_entity_type.trim()) {
          errors.push('config.traverse.target_entity_type 必须是非空字符串');
        } else {
          normalizedTraverse.target_entity_type = config.traverse.target_entity_type.trim();
        }
      }
      if (config.traverse.require_passable !== undefined) {
        normalizedTraverse.require_passable = Boolean(config.traverse.require_passable);
      }
      if (config.traverse.include_source !== undefined) {
        normalizedTraverse.include_source = Boolean(config.traverse.include_source);
      }
    }
  }

  let normalizedThen = null;
  if (!isPlainObject(config.then)) {
    errors.push('config.then 必须是对象');
  } else {
    normalizedThen = {};
    for (const key of Object.keys(config.then)) {
      if (FORBIDDEN_PATH_SEGMENTS.has(key) || !ALLOWED_THEN_KEYS.has(key)) {
        errors.push(`config.then 包含不允许的字段 "${key}"`);
      }
    }
    if (config.then.title_template !== undefined) {
      if (typeof config.then.title_template !== 'string' || !config.then.title_template.trim()) {
        errors.push('config.then.title_template 必须是非空字符串');
      } else {
        normalizedThen.title_template = config.then.title_template.trim();
      }
    }
    if (config.then.summary_template !== undefined) {
      if (typeof config.then.summary_template !== 'string') {
        errors.push('config.then.summary_template 必须是字符串');
      } else {
        normalizedThen.summary_template = config.then.summary_template.trim();
      }
    }
    if (config.then.delay_story_time !== undefined) {
      const delay = Number(config.then.delay_story_time);
      if (!Number.isFinite(delay) || delay < 0) {
        errors.push('config.then.delay_story_time 必须是非负有限数字');
      } else {
        normalizedThen.delay_story_time = delay;
      }
    }
    if (config.then.importance !== undefined) {
      const imp = String(config.then.importance).trim();
      if (!['low', 'normal', 'high', 'critical'].includes(imp)) {
        errors.push('config.then.importance 无效');
      } else {
        normalizedThen.importance = imp;
      }
    }
    if (config.then.event_agency !== undefined) {
      const agency = String(config.then.event_agency).trim();
      if (!['intentional_action', 'natural_event', 'accidental_event', 'system_consequence'].includes(agency)) {
        errors.push('config.then.event_agency 无效');
      } else {
        normalizedThen.event_agency = agency;
      }
    }
    if (config.then.causal_edge_type !== undefined) {
      const et = String(config.then.causal_edge_type).trim();
      if (!['caused_by', 'enables', 'prevents', 'resolves'].includes(et)) {
        errors.push('config.then.causal_edge_type 无效');
      } else {
        normalizedThen.causal_edge_type = et;
      }
    }
    if (config.then.support_group !== undefined && config.then.support_group !== null) {
      normalizedThen.support_group = String(config.then.support_group).trim();
    }
    if (config.then.precondition_key !== undefined && config.then.precondition_key !== null) {
      normalizedThen.precondition_key = String(config.then.precondition_key).trim();
    }
    if (config.then.dedupe_key_template !== undefined && config.then.dedupe_key_template !== null) {
      normalizedThen.dedupe_key_template = String(config.then.dedupe_key_template).trim();
    }
    if (config.then.change_template !== undefined) {
      if (!isPlainObject(config.then.change_template)) {
        errors.push('config.then.change_template 必须是对象');
      } else {
        normalizedThen.change_template = { ...config.then.change_template };
      }
    }
    if (config.then.changes !== undefined) {
      if (!Array.isArray(config.then.changes) || config.then.changes.length > MAX_ARRAY_LENGTH) {
        errors.push(`config.then.changes 必须是长度不超过 ${MAX_ARRAY_LENGTH} 的数组`);
      } else {
        normalizedThen.changes = config.then.changes.map((c, idx) => {
          if (!isPlainObject(c)) {
            errors.push(`config.then.changes[${idx}] 必须是对象`);
            return null;
          }
          return { ...c };
        });
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, normalized: null };
  }
  return {
    valid: true,
    errors: [],
    normalized: {
      version: 1,
      consequence_kind: consequenceKind,
      ...(Object.keys(normalizedTarget).length ? { target: normalizedTarget } : {}),
      ...(normalizedWhen ? { when: normalizedWhen } : {}),
      ...(normalizedTraverse ? { traverse: normalizedTraverse } : {}),
      then: normalizedThen,
      ...(typeof config.description === 'string' && config.description.trim()
        ? { description: config.description.trim() }
        : {}),
    },
  };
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

function findShortestPassablePath(links, fromEntityId, toEntityId, options = {}) {
  const fromId = parseNumericId(fromEntityId);
  const toId = parseNumericId(toEntityId);
  if (fromId === null || toId === null) {
    return { reachable: false, duration: null, hops: null, path: [], edges: [] };
  }
  if (fromId === toId) {
    return { reachable: true, duration: 0, hops: 0, path: [fromId], edges: [] };
  }
  const allLinks = Array.isArray(links) ? links : [];
  const requirePassable = options.requirePassable !== false;
  const linkTypeFilter = options.linkType ? String(options.linkType).trim() : null;
  const maxHops = Number.isInteger(options.maxHops) && options.maxHops > 0 ? options.maxHops : 64;

  const adjacency = new Map();
  const addEdge = (u, v, weight, link) => {
    if (!adjacency.has(u)) adjacency.set(u, []);
    adjacency.get(u).push({ to: v, weight, link });
  };

  for (const link of allLinks) {
    if (!link || typeof link !== 'object') continue;
    if (linkTypeFilter && link.link_type !== linkTypeFilter) continue;
    const meta = (link.metadata && typeof link.metadata === 'object') ? link.metadata : {};
    if (requirePassable && meta.passable === false) continue;
    const rawDuration = meta.travel_duration !== undefined
      ? Number(meta.travel_duration)
      : (meta.travel_days !== undefined ? Number(meta.travel_days) : 1);
    const weight = Number.isFinite(rawDuration) && rawDuration >= 0 ? rawDuration : 1;
    const src = Number(link.source_entity_id);
    const tgt = Number(link.target_entity_id);
    if (!Number.isInteger(src) || !Number.isInteger(tgt)) continue;
    addEdge(src, tgt, weight, link);
    if (link.symmetric) {
      addEdge(tgt, src, weight, link);
    }
  }

  // Dijkstra with hop tracking
  const bestDist = new Map([[fromId, 0]]);
  const parent = new Map();
  const visited = new Set();
  const queue = [{ id: fromId, dist: 0, hops: 0 }];

  while (queue.length > 0) {
    queue.sort((a, b) => (a.dist - b.dist) || (a.hops - b.hops) || (a.id - b.id));
    const curr = queue.shift();
    if (visited.has(curr.id)) continue;
    visited.add(curr.id);
    if (curr.id === toId) {
      const path = [];
      const edges = [];
      let cursor = toId;
      while (cursor !== undefined) {
        path.push(cursor);
        const p = parent.get(cursor);
        if (!p) break;
        edges.push(p.link);
        cursor = p.from;
      }
      path.reverse();
      edges.reverse();
      return {
        reachable: true,
        duration: curr.dist,
        hops: edges.length,
        path,
        edges,
      };
    }
    if (curr.hops >= maxHops) continue;
    const neighbors = adjacency.get(curr.id) || [];
    for (const edge of neighbors) {
      if (visited.has(edge.to)) continue;
      const nextDist = curr.dist + edge.weight;
      const prevBest = bestDist.get(edge.to);
      if (prevBest === undefined || nextDist < prevBest) {
        bestDist.set(edge.to, nextDist);
        parent.set(edge.to, { from: curr.id, link: edge.link });
        queue.push({ id: edge.to, dist: nextDist, hops: curr.hops + 1 });
      }
    }
  }
  return { reachable: false, duration: null, hops: null, path: [], edges: [] };
}

function compareNumeric(actual, node) {
  if (!Number.isFinite(actual)) return false;
  if (node.eq !== undefined && actual !== node.eq) return false;
  if (node.neq !== undefined && actual === node.neq) return false;
  if (node.gt !== undefined && !(actual > node.gt)) return false;
  if (node.gte !== undefined && !(actual >= node.gte)) return false;
  if (node.lt !== undefined && !(actual < node.lt)) return false;
  if (node.lte !== undefined && !(actual <= node.lte)) return false;
  return true;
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
    case 'add':
    case 'sub': {
      const left = Number(resolvePath(context, node.left_path));
      const right = Number(hasOwn(node, 'right_path') ? resolvePath(context, node.right_path) : node.right);
      if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
      const computed = node.op === 'add' ? left + right : left - right;
      return compareNumeric(computed, node);
    }
    case 'post_delta_gte':
    case 'post_delta_lte':
    case 'delta_non_negative': {
      const base = Number(resolvePath(context, node.path));
      const delta = Number(hasOwn(node, 'delta_path') ? resolvePath(context, node.delta_path) : (node.delta ?? 0));
      if (!Number.isFinite(base) || !Number.isFinite(delta)) return false;
      const post = base + delta;
      if (node.op === 'delta_non_negative') return post >= 0;
      const bound = Number(hasOwn(node, 'value_path') ? resolvePath(context, node.value_path) : node.value);
      if (!Number.isFinite(bound)) return false;
      return node.op === 'post_delta_gte' ? post >= bound : post <= bound;
    }
    case 'path_exists': {
      const fromId = node.from_entity_id !== undefined
        ? node.from_entity_id
        : parseNumericId(node.from_path ? resolvePath(context, node.from_path) : context.change?.old_value);
      const toId = node.to_entity_id !== undefined
        ? node.to_entity_id
        : parseNumericId(node.to_path ? resolvePath(context, node.to_path) : context.change?.new_value);
      const res = findShortestPassablePath(context.links, fromId, toId, {
        linkType: node.link_type,
        maxHops: node.max_hops,
        requirePassable: node.require_passable !== false,
      });
      return res.reachable;
    }
    case 'travel_duration_lte': {
      const fromId = node.from_entity_id !== undefined
        ? node.from_entity_id
        : parseNumericId(node.from_path ? resolvePath(context, node.from_path) : context.change?.old_value);
      const toId = node.to_entity_id !== undefined
        ? node.to_entity_id
        : parseNumericId(node.to_path ? resolvePath(context, node.to_path) : context.change?.new_value);
      const maxDuration = Number(
        hasOwn(node, 'max_duration_path') ? resolvePath(context, node.max_duration_path) : node.max_duration
      );
      if (!Number.isFinite(maxDuration) || maxDuration < 0) return false;
      const res = findShortestPassablePath(context.links, fromId, toId, {
        linkType: node.link_type,
        requirePassable: node.require_passable !== false,
      });
      return res.reachable && res.duration <= maxDuration;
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
  ALLOWED_CONSEQUENCE_KINDS,
  validateCustomGuardConfig,
  validateConsequenceRuleConfig,
  findShortestPassablePath,
  resolvePath,
  evaluatePredicate,
  evaluateCustomGuard,
};
