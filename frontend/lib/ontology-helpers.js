// 世界本体关系边与自定义守卫规则（custom_guard）纯辅助模块（零 DOM、零 fetch）：
// - 常见多对多实体关系类型预设（方向/对称默认）
// - 实体关系边按当前选中实体分区（outgoing / incoming / symmetric）与筛选
// - custom_guard 声明式 JSON-AST 模板、结构化与 JSON 互转及客户端即时校验

export const ENTITY_LINK_PRESETS = [
	{ key: "allied_with", label: "结盟（allied_with）", symmetric: true },
	{ key: "rival_of", label: "敌对（rival_of）", symmetric: true },
	{ key: "controls", label: "控制（controls）", symmetric: false },
	{ key: "located_in", label: "位于（located_in）", symmetric: false },
	{ key: "sealed_in", label: "封印于（sealed_in）", symmetric: false },
	{ key: "adjacent_to", label: "毗邻（adjacent_to）", symmetric: true },
	{ key: "member_of", label: "隶属于（member_of）", symmetric: false },
	{ key: "governs", label: "管辖（governs）", symmetric: false },
	{ key: "related_to", label: "关联（related_to）", symmetric: true },
];

export const ENTITY_LINK_PRESET_MAP = Object.fromEntries(
	ENTITY_LINK_PRESETS.map((p) => [p.key, p]),
);

export function getLinkTypePreset(linkType) {
	const key = String(linkType || "").trim();
	return ENTITY_LINK_PRESET_MAP[key] || null;
}

export const CUSTOM_GUARD_SCOPES = [
	{ key: "event", label: "仅事件提交（event）" },
	{ key: "audit", label: "仅状态审计（audit）" },
	{ key: "both", label: "事件与审计（both）" },
];

export const CUSTOM_GUARD_OPERATORS = [
	"all",
	"any",
	"not",
	"eq",
	"neq",
	"in",
	"not_in",
	"gt",
	"gte",
	"lt",
	"lte",
	"exists",
	"contains",
	"link_exists",
	"link_count",
];

const ALLOWED_OPERATOR_SET = new Set(CUSTOM_GUARD_OPERATORS);

export const CUSTOM_GUARD_PATH_PREFIXES = [
	"change.",
	"event.",
	"subject.",
	"state.",
	"links.",
];

export const CUSTOM_GUARD_LIMITS = {
	maxDepth: 6,
	maxNodes: 64,
	maxArraySize: 100,
};

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_TOP_LEVEL_KEYS = new Set([
	"version",
	"scope",
	"target",
	"when",
	"assert",
	"violation_message",
]);
const ALLOWED_TARGET_KEYS = new Set([
	"change_kinds",
	"entity_types",
	"field_keys",
]);
const ALLOWED_SCOPES = new Set(["event", "audit", "both"]);

const LOGICAL_MULTI_OPS = new Set(["all", "any"]);
const COMPARISON_OPS = new Set([
	"eq",
	"neq",
	"in",
	"not_in",
	"gt",
	"gte",
	"lt",
	"lte",
	"exists",
	"contains",
]);
const LINK_OPS = new Set(["link_exists", "link_count"]);

export const CUSTOM_GUARD_TEMPLATES = [
	{
		key: "forbid_state_jump",
		label: "禁止某状态直接跳转",
		description: "拦截人物或实体状态从初始阶段越级直跳到高阶状态",
		config: {
			version: 1,
			scope: "event",
			target: {
				change_kinds: ["character_state"],
				field_keys: ["realm"],
			},
			when: {
				op: "eq",
				path: "change.old_value",
				value: "炼气",
			},
			assert: {
				op: "not_in",
				path: "change.new_value",
				value: ["元婴", "化神"],
			},
			violation_message: "禁止从炼气期直接越级突破至元婴或化神期",
		},
	},
	{
		key: "require_entity_link",
		label: "实体变更需具备指定关系边 (link_exists)",
		description: "要求世界实体状态发生变更时必须存在指定类型的关系边",
		config: {
			version: 1,
			scope: "both",
			target: {
				change_kinds: ["world_entity_state"],
				entity_types: ["item"],
			},
			when: {
				op: "exists",
				path: "change.new_value",
			},
			assert: {
				op: "link_exists",
				link_type: "controls",
			},
			violation_message: "器物状态变更前必须存在 controls 掌控关系边",
		},
	},
	{
		key: "forbid_attribute_combo",
		label: "禁止特定属性组合",
		description: "当满足前置状态条件时禁止同时出现互斥属性值",
		config: {
			version: 1,
			scope: "both",
			target: {
				change_kinds: ["character_state", "world_entity_state"],
			},
			when: {
				op: "eq",
				path: "state.faction",
				value: "正道盟",
			},
			assert: {
				op: "neq",
				path: "state.title",
				value: "魔尊",
			},
			violation_message: "正道盟成员不可同时拥有魔尊头衔",
		},
	},
];

export const DEFAULT_DRY_RUN_SAMPLE = {
	event: {
		title: "试运行样例事件",
		summary: "用于验证 custom_guard 规则命中与违例输出",
	},
	changes: [
		{
			change_kind: "character_state",
			subject_ref: "1",
			field_key: "realm",
			old_value: "炼气",
			new_value: "元婴",
		},
	],
};

export function cloneJson(value) {
	return JSON.parse(JSON.stringify(value));
}

function isPlainObject(val) {
	return val !== null && typeof val === "object" && !Array.isArray(val);
}

function hasForbiddenPathSegment(pathStr) {
	return pathStr.split(".").some((seg) => FORBIDDEN_KEYS.has(seg.trim()));
}

function isValidContextPath(pathStr) {
	if (typeof pathStr !== "string" || !pathStr.trim()) return false;
	const trimmed = pathStr.trim();
	if (hasForbiddenPathSegment(trimmed)) return false;
	return CUSTOM_GUARD_PATH_PREFIXES.some(
		(prefix) => trimmed.startsWith(prefix) && trimmed.length > prefix.length,
	);
}

function scanPrototypeKeys(value, location, errors, seen = new Set()) {
	if (!value || typeof value !== "object") return;
	if (seen.has(value)) return;
	seen.add(value);
	if (Array.isArray(value)) {
		if (value.length > CUSTOM_GUARD_LIMITS.maxArraySize) {
			errors.push(
				`${location} 数组长度（${value.length}）超过上限 ${CUSTOM_GUARD_LIMITS.maxArraySize}`,
			);
		}
		for (let i = 0; i < value.length; i++) {
			scanPrototypeKeys(value[i], `${location}[${i}]`, errors, seen);
		}
		return;
	}
	for (const key of Object.keys(value)) {
		if (FORBIDDEN_KEYS.has(key)) {
			errors.push(`${location} 包含禁止的原型链键 "${key}"`);
			continue;
		}
		scanPrototypeKeys(value[key], `${location}.${key}`, errors, seen);
	}
}

function validatePredicateNode(node, location, depth, stats, errors) {
	if (depth > stats.maxDepth) stats.maxDepth = depth;
	if (depth > CUSTOM_GUARD_LIMITS.maxDepth) {
		errors.push(
			`${location} 嵌套深度（${depth}）超过上限 ${CUSTOM_GUARD_LIMITS.maxDepth}`,
		);
		return;
	}
	if (!isPlainObject(node)) {
		errors.push(`${location} 必须是谓词对象`);
		return;
	}
	stats.nodeCount += 1;
	if (stats.nodeCount > CUSTOM_GUARD_LIMITS.maxNodes) {
		errors.push(`AST 节点总数超过上限 ${CUSTOM_GUARD_LIMITS.maxNodes}`);
		return;
	}

	const op = node.op;
	if (typeof op !== "string" || !ALLOWED_OPERATOR_SET.has(op)) {
		errors.push(
			`${location}.op 不受支持："${String(op ?? "")}"（仅允许 ${CUSTOM_GUARD_OPERATORS.join(", ")}）`,
		);
		return;
	}

	if (LOGICAL_MULTI_OPS.has(op)) {
		const children = node.conditions ?? node.args;
		if (!Array.isArray(children) || children.length === 0) {
			errors.push(`${location}（${op}）必须提供非空 conditions 数组`);
			return;
		}
		if (children.length > CUSTOM_GUARD_LIMITS.maxArraySize) {
			errors.push(
				`${location}.conditions 长度超过上限 ${CUSTOM_GUARD_LIMITS.maxArraySize}`,
			);
			return;
		}
		for (let i = 0; i < children.length; i++) {
			validatePredicateNode(
				children[i],
				`${location}.conditions[${i}]`,
				depth + 1,
				stats,
				errors,
			);
		}
		return;
	}

	if (op === "not") {
		const child = node.condition ?? node.arg;
		if (!isPlainObject(child)) {
			errors.push(`${location}（not）必须提供 condition 子节点`);
			return;
		}
		validatePredicateNode(
			child,
			`${location}.condition`,
			depth + 1,
			stats,
			errors,
		);
		return;
	}

	if (COMPARISON_OPS.has(op)) {
		const fieldPath = node.path ?? node.field;
		if (!isValidContextPath(fieldPath)) {
			errors.push(
				`${location}.path 非法："${String(fieldPath ?? "")}"（须以 ${CUSTOM_GUARD_PATH_PREFIXES.join(" / ")} 开头且不得含原型链键）`,
			);
		}
		if (op === "in" || op === "not_in") {
			if (!Array.isArray(node.value)) {
				errors.push(`${location}.value（${op}）必须是数组`);
			} else if (node.value.length > CUSTOM_GUARD_LIMITS.maxArraySize) {
				errors.push(
					`${location}.value 数组长度（${node.value.length}）超过上限 ${CUSTOM_GUARD_LIMITS.maxArraySize}`,
				);
			}
		} else if (op !== "exists" && node.value === undefined) {
			errors.push(`${location}.value 缺失（操作符 ${op} 需要比较值）`);
		}
		return;
	}

	if (LINK_OPS.has(op)) {
		if (node.path !== undefined && !isValidContextPath(node.path)) {
			errors.push(`${location}.path 非法："${String(node.path)}"`);
		}
		if (
			node.link_type !== undefined &&
			(typeof node.link_type !== "string" || !node.link_type.trim())
		) {
			errors.push(`${location}.link_type 必须为非空字符串`);
		}
		if (
			node.direction !== undefined &&
			!["outgoing", "incoming", "any", "both"].includes(String(node.direction))
		) {
			errors.push(
				`${location}.direction 仅支持 outgoing / incoming / any / both`,
			);
		}
	}
}

/**
 * 客户端即时校验 custom_guard 配置（支持 JSON 字符串或普通对象）。
 */
export function validateCustomGuardConfig(configOrJson) {
	const errors = [];
	const stats = { nodeCount: 0, maxDepth: 0 };
	let parsed = configOrJson;

	if (typeof configOrJson === "string") {
		const raw = configOrJson.trim();
		if (!raw) {
			return {
				valid: false,
				errors: ["配置 JSON 不能为空"],
				config: null,
				stats,
			};
		}
		try {
			parsed = JSON.parse(raw);
		} catch (err) {
			return {
				valid: false,
				errors: [`JSON 语法错误：${err?.message || "无法解析"}`],
				config: null,
				stats,
			};
		}
	}

	if (!isPlainObject(parsed)) {
		return {
			valid: false,
			errors: ["custom_guard 配置根节点必须是 JSON 对象"],
			config: null,
			stats,
		};
	}

	scanPrototypeKeys(parsed, "config", errors);

	for (const key of Object.keys(parsed)) {
		if (!FORBIDDEN_KEYS.has(key) && !ALLOWED_TOP_LEVEL_KEYS.has(key)) {
			errors.push(`未知顶层字段 "${key}"`);
		}
	}

	if (parsed.version !== 1) {
		errors.push("config.version 必须为 1");
	}

	if (parsed.scope !== undefined && !ALLOWED_SCOPES.has(parsed.scope)) {
		errors.push('config.scope 必须为 "event"、"audit" 或 "both"');
	}

	if (parsed.target !== undefined) {
		if (!isPlainObject(parsed.target)) {
			errors.push("config.target 必须是对象");
		} else {
			for (const tKey of Object.keys(parsed.target)) {
				if (!FORBIDDEN_KEYS.has(tKey) && !ALLOWED_TARGET_KEYS.has(tKey)) {
					errors.push(`config.target 包含未知字段 "${tKey}"`);
				}
				const arr = parsed.target[tKey];
				if (arr !== undefined) {
					if (!Array.isArray(arr)) {
						errors.push(`config.target.${tKey} 必须是字符串数组`);
					} else if (
						arr.some((item) => typeof item !== "string" || !item.trim())
					) {
						errors.push(`config.target.${tKey} 的每一项必须为非空字符串`);
					}
				}
			}
		}
	}

	if (parsed.when === undefined && parsed.assert === undefined) {
		errors.push("config 至少需要提供 when 或 assert 条件节点");
	}

	if (parsed.when !== undefined) {
		validatePredicateNode(parsed.when, "config.when", 1, stats, errors);
	}
	if (parsed.assert !== undefined) {
		validatePredicateNode(parsed.assert, "config.assert", 1, stats, errors);
	}

	if (
		parsed.violation_message !== undefined &&
		typeof parsed.violation_message !== "string"
	) {
		errors.push("config.violation_message 必须是字符串");
	}

	return {
		valid: errors.length === 0,
		errors,
		config: errors.length === 0 ? parsed : null,
		stats,
	};
}

/**
 * 将关系边列表按选中实体分区为 outgoing（出边）、incoming（入边）和 symmetric（双向）。
 */
export function partitionEntityLinks(links, entityId) {
	const result = { outgoing: [], incoming: [], symmetric: [] };
	if (!Array.isArray(links) || entityId == null || entityId === "") {
		return result;
	}
	const targetId = Number(entityId);
	if (!Number.isFinite(targetId)) return result;

	for (const link of links) {
		if (!link || typeof link !== "object") continue;
		const srcId = Number(link.source_entity_id);
		const dstId = Number(link.target_entity_id);
		const isSource = srcId === targetId;
		const isTarget = dstId === targetId;
		if (!isSource && !isTarget) continue;

		if (link.symmetric) {
			result.symmetric.push({
				...link,
				peer_entity_id: isSource ? dstId : srcId,
				peer_entity: isSource
					? link.target_entity || null
					: link.source_entity || null,
			});
		} else if (isSource) {
			result.outgoing.push({
				...link,
				peer_entity_id: dstId,
				peer_entity: link.target_entity || null,
			});
		} else {
			result.incoming.push({
				...link,
				peer_entity_id: srcId,
				peer_entity: link.source_entity || null,
			});
		}
	}
	return result;
}

/**
 * 按 link_type 与关键词过滤实体关系边。
 */
export function filterEntityLinks(
	links,
	{ linkType = "all", query = "" } = {},
	entityNameMap = {},
) {
	if (!Array.isArray(links)) return [];
	const typeFilter = String(linkType || "all").trim();
	const q = String(query || "")
		.trim()
		.toLowerCase();

	return links.filter((link) => {
		if (!link || typeof link !== "object") return false;
		if (typeFilter && typeFilter !== "all" && link.link_type !== typeFilter) {
			return false;
		}
		if (!q) return true;
		const srcName =
			link.source_entity?.name ||
			entityNameMap[String(link.source_entity_id)] ||
			"";
		const dstName =
			link.target_entity?.name ||
			entityNameMap[String(link.target_entity_id)] ||
			"";
		const haystack = [link.link_type, link.label, link.note, srcName, dstName]
			.filter(Boolean)
			.join(" ")
			.toLowerCase();
		return haystack.includes(q);
	});
}

function splitCsv(text) {
	return String(text || "")
		.split(/[,，\s]+/)
		.map((s) => s.trim())
		.filter(Boolean);
}

function parseScalarOrList(op, rawValue) {
	const raw = String(rawValue ?? "").trim();
	if (op === "in" || op === "not_in") {
		if (raw.startsWith("[")) {
			try {
				const arr = JSON.parse(raw);
				if (Array.isArray(arr)) return arr;
			} catch {
				// fallback to csv
			}
		}
		return splitCsv(raw);
	}
	if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
		const n = Number(raw);
		return Number.isFinite(n) && raw !== "" ? n : raw;
	}
	if (raw === "true") return true;
	if (raw === "false") return false;
	return raw;
}

function buildClauseNode(clause) {
	if (!clause?.enabled) return undefined;
	const op = clause.op || "eq";
	if (op === "link_exists") {
		const node = { op: "link_exists" };
		if (clause.link_type?.trim()) node.link_type = clause.link_type.trim();
		if (clause.direction && clause.direction !== "any") {
			node.direction = clause.direction;
		}
		return node;
	}
	if (op === "link_count") {
		const node = { op: "link_count" };
		if (clause.link_type?.trim()) node.link_type = clause.link_type.trim();
		const minNum = Number(clause.value);
		if (Number.isFinite(minNum) && String(clause.value ?? "").trim() !== "") {
			node.gte = minNum;
		}
		return node;
	}
	if (op === "exists") {
		return {
			op: "exists",
			path: (clause.path || "change.new_value").trim(),
		};
	}
	return {
		op,
		path: (clause.path || "change.new_value").trim(),
		value: parseScalarOrList(op, clause.value),
	};
}

/**
 * 将结构化表单状态转换为合法的 custom_guard JSON-AST 对象。
 */
export function buildStructuredGuardConfig(form) {
	const f = form || {};
	const config = {
		version: 1,
		scope: ALLOWED_SCOPES.has(f.scope) ? f.scope : "event",
	};

	const target = {};
	const changeKinds = splitCsv(f.changeKinds);
	const entityTypes = splitCsv(f.entityTypes);
	const fieldKeys = splitCsv(f.fieldKeys);
	if (changeKinds.length) target.change_kinds = changeKinds;
	if (entityTypes.length) target.entity_types = entityTypes;
	if (fieldKeys.length) target.field_keys = fieldKeys;
	if (Object.keys(target).length) config.target = target;

	const whenNode = buildClauseNode(f.when);
	if (whenNode) config.when = whenNode;

	const assertNode = buildClauseNode(f.assert);
	if (assertNode) config.assert = assertNode;

	if (f.violationMessage?.trim()) {
		config.violation_message = f.violationMessage.trim();
	}
	return config;
}

function extractSimpleClause(node, fallbackPath) {
	if (!isPlainObject(node)) {
		return {
			enabled: false,
			op: "eq",
			path: fallbackPath,
			value: "",
			link_type: "controls",
			direction: "any",
		};
	}
	const op = ALLOWED_OPERATOR_SET.has(node.op) ? node.op : "eq";
	let valueStr = "";
	if (Array.isArray(node.value)) {
		valueStr = node.value.join(", ");
	} else if (node.value !== undefined) {
		valueStr = String(node.value);
	} else if (node.gte !== undefined) {
		valueStr = String(node.gte);
	}
	return {
		enabled: true,
		op: LOGICAL_MULTI_OPS.has(op) || op === "not" ? "eq" : op,
		path: node.path || node.field || fallbackPath,
		value: valueStr,
		link_type: node.link_type || "controls",
		direction: node.direction || "any",
	};
}

/**
 * 将 custom_guard JSON-AST 对象回填到结构化表单状态。
 */
export function parseGuardConfigToStructured(config) {
	const c = isPlainObject(config) ? config : CUSTOM_GUARD_TEMPLATES[0].config;
	return {
		scope: ALLOWED_SCOPES.has(c.scope) ? c.scope : "event",
		changeKinds: Array.isArray(c.target?.change_kinds)
			? c.target.change_kinds.join(", ")
			: "",
		entityTypes: Array.isArray(c.target?.entity_types)
			? c.target.entity_types.join(", ")
			: "",
		fieldKeys: Array.isArray(c.target?.field_keys)
			? c.target.field_keys.join(", ")
			: "",
		when: extractSimpleClause(c.when, "change.old_value"),
		assert: extractSimpleClause(c.assert, "change.new_value"),
		violationMessage:
			typeof c.violation_message === "string" ? c.violation_message : "",
	};
}

/**
 * 提取后端 API 错误信息（含 400 VALIDATION_ERROR 的 details 列表）。
 */
export function formatApiError(err, fallback = "操作失败") {
	if (!err) return fallback;
	const base = err.message || fallback;
	const details = err.details ?? err.data?.details;
	if (Array.isArray(details) && details.length > 0) {
		const joined = details
			.map((d) =>
				typeof d === "string"
					? d
					: d?.message ||
						(d?.path ? `${d.path}: ${d.error || ""}` : JSON.stringify(d)),
			)
			.filter(Boolean)
			.join("；");
		if (joined) return `${base}（${joined}）`;
	} else if (typeof details === "string" && details.trim()) {
		return `${base}（${details.trim()}）`;
	}
	return base;
}
