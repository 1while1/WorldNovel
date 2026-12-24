// World Studio 提案评审纯逻辑模块（零 DOM、零 fetch）：
// - 7 大本体域标签与主体名称解析（零 人物#<id> 误标）
// - 字段冲突检测与分组
// - 依赖感知拓扑排序（sortProposalsForBatchAccept）
// - 规范证据锚点派生

export const CHANGE_KIND_META = {
	character_state: { label: "人物状态", badgeClass: "is-character" },
	state: { label: "人物状态", badgeClass: "is-character" },
	relation: { label: "人物关系", badgeClass: "is-relation" },
	world_entity_state: { label: "世界实体", badgeClass: "is-world-entity" },
	thread_transition: { label: "故事线", badgeClass: "is-thread" },
	plot_event: { label: "剧情事件", badgeClass: "is-plot-event" },
};

export const PROPOSAL_SOURCE_LABELS = {
	history_backfill: "回填",
	chapter_summary: "章总结",
	chapter_lock: "定稿抽取",
	ai_extract: "正文抽取",
	advisor: "顾问",
	simulation: "导演沙盘",
	branch_promotion: "分支晋升",
	manual: "手动",
};

export const PROPOSAL_STATUS_LABELS = {
	pending: "待审",
	stale: "已失效",
	accepted: "已接受",
	rejected: "已拒绝",
	merged: "已合并",
};

export const WITNESS_ROLE_LABELS = {
	direct: "亲历",
	indirect: "旁听",
	hearsay: "传闻",
	participant: "参与",
};

export function normalizeChangeKind(kind) {
	const raw = String(kind || "").trim();
	if (raw === "state") return "character_state";
	if (CHANGE_KIND_META[raw]) return raw;
	return raw || "character_state";
}

export function changeKindLabel(kind) {
	return (
		CHANGE_KIND_META[kind]?.label ||
		CHANGE_KIND_META[normalizeChangeKind(kind)]?.label ||
		"事实变更"
	);
}

export function fmtProposalValue(v) {
	if (v === null || v === undefined || v === "") return "（空）";
	if (Array.isArray(v)) {
		return v.length ? `[${v.map(fmtProposalValue).join("、")}]` : "（空）";
	}
	if (typeof v === "object") {
		try {
			return JSON.stringify(v);
		} catch {
			return String(v);
		}
	}
	return String(v);
}

/**
 * 按 change_kind 严格分域解析主体名称，绝不把 world_entity_state / thread_transition / plot_event 误标为 人物#<id>。
 */
export function resolveChangeSubject(change, lookups = {}) {
	const c = change || {};
	const kind = normalizeChangeKind(c.change_kind);
	const ref = c.subject_ref != null ? String(c.subject_ref) : "";
	const charNames = lookups.charNames || {};
	const entityNames = lookups.entityNames || {};
	const threadNames = lookups.threadNames || {};

	if (kind === "world_entity_state") {
		return (
			c.subject_name ||
			c.metadata?.entity_name ||
			entityNames[ref] ||
			(ref ? `实体#${ref}` : "世界实体")
		);
	}
	if (kind === "thread_transition") {
		return (
			c.subject_name ||
			c.metadata?.thread_title ||
			threadNames[ref] ||
			(ref ? `故事线#${ref}` : "故事线")
		);
	}
	if (kind === "plot_event") {
		return (
			c.subject_name ||
			c.metadata?.event_subject ||
			(c.field_key && c.field_key !== "plot" ? c.field_key : "剧情事件")
		);
	}
	if (kind === "relation") {
		if (c.subject_name) return c.subject_name;
		const aId = c.metadata?.endpoint_a ?? c.metadata?.from_character_id;
		const bId = c.metadata?.endpoint_b ?? c.metadata?.to_character_id;
		if (aId != null && bId != null) {
			const aName = charNames[String(aId)] || `人物#${aId}`;
			const bName = charNames[String(bId)] || `人物#${bId}`;
			return `${aName} ↔ ${bName}`;
		}
		if (ref.includes(":")) {
			const parts = ref.split(":").filter(Boolean);
			if (
				parts.length === 2 &&
				/^\d+$/.test(parts[0]) &&
				/^\d+$/.test(parts[1])
			) {
				const aName = charNames[parts[0]] || `人物#${parts[0]}`;
				const bName = charNames[parts[1]] || `人物#${parts[1]}`;
				return `${aName} ↔ ${bName}`;
			}
		}
		return "关系";
	}
	return (
		c.subject_name || charNames[ref] || (ref ? `人物#${ref}` : "未指定人物")
	);
}

/**
 * 返回提案涉及的主本体域集合（覆盖 5 类 change_kind + 空变更 plot_event）。
 */
export function getProposalDomains(proposal) {
	const p = proposal || {};
	const kinds = new Set();
	for (const c of p.changes || []) {
		kinds.add(normalizeChangeKind(c.change_kind));
	}
	if (kinds.size === 0) {
		kinds.add("plot_event");
	}
	return [...kinds];
}

export function resolveWitnessList(proposal, charNames = {}) {
	const list = Array.isArray(proposal?.witnesses) ? proposal.witnesses : [];
	return list.map((w) => {
		const id = w?.character_id != null ? String(w.character_id) : "";
		const name =
			w?.character_name || charNames[id] || (id ? `人物#${id}` : "未知目击者");
		const role =
			WITNESS_ROLE_LABELS[w?.witness_role] || w?.witness_role || "亲历";
		return {
			character_id: w?.character_id ?? null,
			name,
			role,
			note: w?.note || "",
		};
	});
}

export function deriveEvidenceAnchor(proposal) {
	if (!proposal || typeof proposal !== "object") return null;
	if (
		typeof proposal.evidence_anchor === "string" &&
		proposal.evidence_anchor.trim()
	) {
		return proposal.evidence_anchor.trim();
	}
	const chId = proposal.chapter_id;
	const pIdx =
		proposal.paragraph_index ??
		proposal.source_paragraph_index ??
		proposal.metadata?.paragraph_index;
	if (chId != null && Number.isInteger(Number(pIdx)) && Number(pIdx) >= 0) {
		return `ch:${chId}:p${Number(pIdx)}`;
	}
	if (chId != null && proposal.source_quote) {
		return `ch:${chId}:p0`;
	}
	return null;
}

export function detectProposalConflicts(items) {
	const fieldOwners = new Map();
	for (const item of items || []) {
		for (const c of item.changes || []) {
			const fkey = `${normalizeChangeKind(c.change_kind)}:${c.subject_ref}:${c.field_key}`;
			if (!fieldOwners.has(fkey)) fieldOwners.set(fkey, []);
			fieldOwners.get(fkey).push(item.id);
		}
	}
	const conflictsByField = new Map();
	const conflictsByProposal = new Map();
	for (const [fkey, ids] of fieldOwners.entries()) {
		const uniq = [...new Set(ids)];
		if (uniq.length > 1) {
			conflictsByField.set(fkey, uniq);
			for (const id of uniq) {
				if (!conflictsByProposal.has(id)) conflictsByProposal.set(id, []);
				conflictsByProposal.get(id).push({
					fieldKey: fkey,
					otherIds: uniq.filter((x) => x !== id),
				});
			}
		}
	}
	return { conflictsByField, conflictsByProposal };
}

function stableCompareValues(a, b) {
	if (a === b) return true;
	if (a == null || b == null) return false;
	return JSON.stringify(a) === JSON.stringify(b);
}

function hasSceneOrPlotCreation(proposal) {
	if (
		proposal?.suggested_scene &&
		typeof proposal.suggested_scene === "object"
	) {
		return true;
	}
	const changes = proposal?.changes || [];
	return changes.some(
		(c) => normalizeChangeKind(c.change_kind) === "plot_event",
	);
}

function numericOrInf(v) {
	if (v === null || v === undefined || v === "")
		return Number.POSITIVE_INFINITY;
	const n = Number(v);
	return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
}

/**
 * 依赖感知拓扑排序（用于按正确依赖顺序提交 batch-review accept）：
 * 1) 显式因果边 causal_edges（引用 proposal:<id>）
 * 2) 同一字段的顺序状态跃迁（A.new_value === B.old_value => A 在 B 前）
 * 3) 同章/同场景内 suggested_scene / plot_event 创建优先于普通状态变更
 * 4) 叙事/故事时序（chapter_id, story_time_order）与确定性 id 兜底
 * 若出现环，安全打破环并返回完整集合，不丢弃任何提案。
 */
export function sortProposalsForBatchAccept(proposals) {
	if (!Array.isArray(proposals) || proposals.length <= 1) {
		return Array.isArray(proposals) ? proposals.slice() : [];
	}

	const byId = new Map();
	const originalIndex = new Map();
	proposals.forEach((p, idx) => {
		byId.set(String(p.id), p);
		originalIndex.set(String(p.id), idx);
	});

	const adj = new Map();
	const inDegree = new Map();
	for (const p of proposals) {
		const k = String(p.id);
		adj.set(k, new Set());
		inDegree.set(k, 0);
	}

	function addEdge(fromKey, toKey) {
		if (!fromKey || !toKey || fromKey === toKey) return;
		if (!adj.has(fromKey) || !adj.has(toKey)) return;
		const targets = adj.get(fromKey);
		if (!targets.has(toKey)) {
			targets.add(toKey);
			inDegree.set(toKey, (inDegree.get(toKey) || 0) + 1);
		}
	}

	// 1) 显式 proposal:<id> 因果边
	for (const p of proposals) {
		const pKey = String(p.id);
		const edges = Array.isArray(p.causal_edges) ? p.causal_edges : [];
		for (const edge of edges) {
			if (!edge || typeof edge !== "object") continue;
			const rel = String(
				edge.relation || edge.edge_type || edge.type || "caused_by",
			);
			const refRaw = String(
				edge.target_ref ||
					edge.source_ref ||
					edge.from_ref ||
					edge.to_ref ||
					"",
			).trim();
			const match = /^proposal:(\d+)$/.exec(refRaw);
			if (!match) continue;
			const otherKey = match[1];
			if (!byId.has(otherKey)) continue;
			// caused_by / depends_on / resolves: otherKey 必须先于 pKey
			// enables / causes: pKey 必须先于 otherKey
			if (rel === "enables" || rel === "causes") {
				addEdge(pKey, otherKey);
			} else {
				addEdge(otherKey, pKey);
			}
		}
	}

	// 2) 顺序字段状态跃迁（A.new_value === B.old_value，且非自反）
	for (let i = 0; i < proposals.length; i++) {
		const a = proposals[i];
		const aKey = String(a.id);
		for (let j = 0; j < proposals.length; j++) {
			if (i === j) continue;
			const b = proposals[j];
			const bKey = String(b.id);
			let aBeforeB = false;
			for (const ca of a.changes || []) {
				const fka = `${normalizeChangeKind(ca.change_kind)}:${ca.subject_ref}:${ca.field_key}`;
				for (const cb of b.changes || []) {
					const fkb = `${normalizeChangeKind(cb.change_kind)}:${cb.subject_ref}:${cb.field_key}`;
					if (fka !== fkb) continue;
					if (
						ca.new_value != null &&
						cb.old_value != null &&
						stableCompareValues(ca.new_value, cb.old_value) &&
						!stableCompareValues(ca.old_value, cb.new_value)
					) {
						aBeforeB = true;
						break;
					}
				}
				if (aBeforeB) break;
			}
			if (aBeforeB) addEdge(aKey, bKey);
		}
	}

	// 3) 同章内的 suggested_scene / plot_event 创建先于同章其他变更
	for (let i = 0; i < proposals.length; i++) {
		const a = proposals[i];
		if (!hasSceneOrPlotCreation(a)) continue;
		const aKey = String(a.id);
		for (let j = 0; j < proposals.length; j++) {
			if (i === j) continue;
			const b = proposals[j];
			if (hasSceneOrPlotCreation(b)) continue;
			if (
				a.chapter_id != null &&
				b.chapter_id != null &&
				Number(a.chapter_id) === Number(b.chapter_id)
			) {
				addEdge(aKey, String(b.id));
			}
		}
	}

	// 优先级比较器：按 chapter_id -> story_time_order -> scene/plot 创建 -> 原始顺序
	function comparePriority(keyA, keyB) {
		const a = byId.get(keyA);
		const b = byId.get(keyB);
		const chA = numericOrInf(a?.chapter_id);
		const chB = numericOrInf(b?.chapter_id);
		if (chA !== chB) return chA - chB;
		const stA = numericOrInf(a?.story_time_order);
		const stB = numericOrInf(b?.story_time_order);
		if (stA !== stB) return stA - stB;
		const createA = hasSceneOrPlotCreation(a) ? 0 : 1;
		const createB = hasSceneOrPlotCreation(b) ? 0 : 1;
		if (createA !== createB) return createA - createB;
		return (originalIndex.get(keyA) ?? 0) - (originalIndex.get(keyB) ?? 0);
	}

	// Kahn 算法（每次取当前入度为 0 且优先级最高的节点）
	const ready = [];
	for (const [k, deg] of inDegree.entries()) {
		if (deg === 0) ready.push(k);
	}
	ready.sort(comparePriority);

	const orderedKeys = [];
	const visited = new Set();

	while (orderedKeys.length < proposals.length) {
		if (ready.length === 0) {
			// 存在环：按优先级挑一个未访问节点安全破环
			const remaining = [...inDegree.keys()]
				.filter((k) => !visited.has(k))
				.sort(comparePriority);
			if (!remaining.length) break;
			ready.push(remaining[0]);
		}
		const curr = ready.shift();
		if (visited.has(curr)) continue;
		visited.add(curr);
		orderedKeys.push(curr);
		for (const next of adj.get(curr) || []) {
			if (visited.has(next)) continue;
			const nextDeg = Math.max(0, (inDegree.get(next) || 0) - 1);
			inDegree.set(next, nextDeg);
			if (nextDeg === 0) {
				ready.push(next);
				ready.sort(comparePriority);
			}
		}
	}

	return orderedKeys.map((k) => byId.get(k));
}

export function groupProposals(
	items,
	groupBy,
	conflictsByProposal = new Map(),
) {
	const list = Array.isArray(items) ? items : [];
	if (groupBy === "none") {
		return [{ key: "all", label: "全部提案", items: list }];
	}
	const buckets = new Map();
	for (const item of list) {
		let key;
		let label;
		if (groupBy === "source") {
			key = item.source_type || "unknown";
			label = PROPOSAL_SOURCE_LABELS[key] || key || "未知来源";
		} else if (groupBy === "conflict") {
			const hasConflict = (conflictsByProposal.get(item.id) || []).length > 0;
			key = hasConflict ? "conflict" : "clean";
			label = hasConflict ? "存在字段冲突" : "无字段冲突";
		} else {
			// chapter
			key = item.chapter_id != null ? `ch:${item.chapter_id}` : "ch:none";
			label =
				item.chapter_title ||
				(item.chapter_id != null ? `第 ${item.chapter_id} 章` : "未关联章节");
		}
		if (!buckets.has(key)) buckets.set(key, { key, label, items: [] });
		buckets.get(key).items.push(item);
	}
	return [...buckets.values()];
}
