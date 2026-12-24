// 世界本体与规则面板（World Ontology & Rules）：
// 对接 /api/books/:bookId/world/entities、/world/entity-links 与 /world/rules（含 /rules/test），
// 支持结构化实体的筛选/创建/编辑/归档与当前状态查看、多对多实体关系图管理（出边/入边/双向/全书视图），
// 以及声明式世界规则（含 custom_guard JSON-AST 编辑器、试运行测试与已有规则编辑）。
import { useEffect, useMemo, useState } from "react";
import {
	CUSTOM_GUARD_TEMPLATES,
	ENTITY_LINK_PRESETS,
	filterEntityLinks,
	formatApiError,
	getLinkTypePreset,
	partitionEntityLinks,
	validateCustomGuardConfig,
} from "../lib/ontology-helpers.js";
import {
	archiveWorldEntity,
	createWorldEntity,
	createWorldEntityLink,
	createWorldRule,
	deleteWorldEntityLink,
	deleteWorldRule,
	getWorldEntity,
	listWorldEntities,
	listWorldEntityLinks,
	listWorldRules,
	updateWorldEntity,
	updateWorldEntityLink,
	updateWorldRule,
} from "../lib/world-model-api.js";
import CustomGuardEditor from "./CustomGuardEditor.jsx";

const ENTITY_TYPES = [
	{ key: "all", label: "全部类型" },
	{ key: "location", label: "地点" },
	{ key: "faction", label: "势力" },
	{ key: "item", label: "器物" },
	{ key: "rule", label: "规则" },
	{ key: "lore", label: "背景" },
];

const ENTITY_TYPE_LABELS = Object.fromEntries(
	ENTITY_TYPES.map((t) => [t.key, t.label]),
);

const RULE_TYPES = [
	{ key: "enum_membership", label: "枚举值约束" },
	{ key: "unique_item_owner", label: "唯一器物归属" },
	{ key: "entity_ref_exists", label: "实体引用存在" },
	{ key: "life_status_guard", label: "生死状态守卫" },
	{ key: "custom_guard", label: "自定义规则" },
];

const DEFAULT_GUARD_CONFIG_TEXT = JSON.stringify(
	CUSTOM_GUARD_TEMPLATES[0].config,
	null,
	2,
);

function parseRuleConfigText(rule) {
	if (!rule) return DEFAULT_GUARD_CONFIG_TEXT;
	if (rule.config && typeof rule.config === "object") {
		return JSON.stringify(rule.config, null, 2);
	}
	if (typeof rule.config_json === "string" && rule.config_json.trim()) {
		try {
			return JSON.stringify(JSON.parse(rule.config_json), null, 2);
		} catch {
			return rule.config_json;
		}
	}
	return DEFAULT_GUARD_CONFIG_TEXT;
}

export default function WorldOntologyPanel({ bookId }) {
	const [entities, setEntities] = useState([]);
	const [allEntities, setAllEntities] = useState([]);
	const [entityLinks, setEntityLinks] = useState([]);
	const [rules, setRules] = useState([]);
	const [typeFilter, setTypeFilter] = useState("all");
	const [selectedEntity, setSelectedEntity] = useState(null);
	const [entityStates, setEntityStates] = useState([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState(null);
	const [busy, setBusy] = useState(false);

	// 新建实体表单
	const [newEntityName, setNewEntityName] = useState("");
	const [newEntityType, setNewEntityType] = useState("location");
	const [newEntitySummary, setNewEntitySummary] = useState("");
	const [newEntityUnique, setNewEntityUnique] = useState(false);

	// 编辑实体表单
	const [editName, setEditName] = useState("");
	const [editType, setEditType] = useState("location");
	const [editSummary, setEditSummary] = useState("");

	// 实体关系边 UI 状态
	const [linkViewMode, setLinkViewMode] = useState("entity"); // "entity" | "book"
	const [linkTypeFilter, setLinkTypeFilter] = useState("all");
	const [linkSearchQuery, setLinkSearchQuery] = useState("");
	const [linkError, setLinkError] = useState(null);

	// 新建关系边表单
	const [newLinkTargetId, setNewLinkTargetId] = useState("");
	const [newLinkPreset, setNewLinkPreset] = useState("allied_with");
	const [newLinkCustomType, setNewLinkCustomType] = useState("");
	const [newLinkLabel, setNewLinkLabel] = useState("");
	const [newLinkSymmetric, setNewLinkSymmetric] = useState(true);
	const [newLinkNote, setNewLinkNote] = useState("");

	// 编辑关系边状态
	const [editingLinkId, setEditingLinkId] = useState(null);
	const [editLinkType, setEditLinkType] = useState("");
	const [editLinkLabel, setEditLinkLabel] = useState("");
	const [editLinkSymmetric, setEditLinkSymmetric] = useState(false);
	const [editLinkNote, setEditLinkNote] = useState("");

	// 新建规则表单
	const [ruleKey, setRuleKey] = useState("");
	const [ruleName, setRuleName] = useState("");
	const [ruleType, setRuleType] = useState("unique_item_owner");
	const [ruleEnforcement, setRuleEnforcement] = useState("block");
	const [ruleSeverity, setRuleSeverity] = useState("high");
	const [ruleDesc, setRuleDesc] = useState("");
	const [ruleConfigText, setRuleConfigText] = useState(
		DEFAULT_GUARD_CONFIG_TEXT,
	);
	const [ruleFormError, setRuleFormError] = useState(null);

	// 编辑已有规则状态
	const [editingRuleId, setEditingRuleId] = useState(null);
	const [editRuleName, setEditRuleName] = useState("");
	const [editRuleDesc, setEditRuleDesc] = useState("");
	const [editRuleEnforcement, setEditRuleEnforcement] = useState("block");
	const [editRuleSeverity, setEditRuleSeverity] = useState("high");
	const [editRuleConfigText, setEditRuleConfigText] = useState(
		DEFAULT_GUARD_CONFIG_TEXT,
	);
	const [editRuleError, setEditRuleError] = useState(null);

	const entityById = useMemo(() => {
		const map = new Map();
		for (const e of allEntities) {
			map.set(Number(e.id), e);
		}
		for (const e of entities) {
			if (!map.has(Number(e.id))) map.set(Number(e.id), e);
		}
		return map;
	}, [allEntities, entities]);

	const entityNameMap = useMemo(() => {
		const out = {};
		for (const [id, ent] of entityById.entries()) {
			out[String(id)] = ent.name;
		}
		return out;
	}, [entityById]);

	const availableLinkTypes = useMemo(() => {
		const set = new Set(ENTITY_LINK_PRESETS.map((p) => p.key));
		for (const l of entityLinks) {
			if (l?.link_type) set.add(l.link_type);
		}
		return [...set];
	}, [entityLinks]);

	const filteredLinks = useMemo(
		() =>
			filterEntityLinks(
				entityLinks,
				{ linkType: linkTypeFilter, query: linkSearchQuery },
				entityNameMap,
			),
		[entityLinks, linkTypeFilter, linkSearchQuery, entityNameMap],
	);

	const selectedEntityLinks = useMemo(
		() => partitionEntityLinks(filteredLinks, selectedEntity?.id),
		[filteredLinks, selectedEntity?.id],
	);

	const targetEntityCandidates = useMemo(() => {
		const list = allEntities.length > 0 ? allEntities : entities;
		return list.filter((e) => Number(e.id) !== Number(selectedEntity?.id));
	}, [allEntities, entities, selectedEntity?.id]);

	async function loadAll(aliveRef) {
		if (!bookId) return;
		setLoading(true);
		setError(null);
		try {
			const requests = [
				listWorldEntities(
					bookId,
					typeFilter === "all" ? undefined : { entity_type: typeFilter },
				),
				listWorldRules(bookId),
				listWorldEntityLinks(bookId).catch(() => ({ items: [] })),
			];
			if (typeFilter !== "all") {
				requests.push(listWorldEntities(bookId).catch(() => ({ items: [] })));
			}
			const [entRes, ruleRes, linkRes, allEntRes] = await Promise.all(requests);
			if (aliveRef && !aliveRef.alive) return;
			const entItems = entRes?.items || [];
			const allItems = allEntRes ? allEntRes?.items || entItems : entItems;
			setEntities(entItems);
			setAllEntities(allItems);
			setRules(ruleRes?.items || []);
			setEntityLinks(linkRes?.items || []);
			setSelectedEntity((prev) => {
				if (!prev) return entItems[0] || null;
				return entItems.find((e) => e.id === prev.id) || entItems[0] || null;
			});
		} catch (err) {
			if (aliveRef && !aliveRef.alive) return;
			setError(formatApiError(err, "加载世界本体与规则失败"));
		} finally {
			if (!aliveRef || aliveRef.alive) setLoading(false);
		}
	}

	// biome-ignore lint/correctness/useExhaustiveDependencies: bookId 与 typeFilter 变化时重载实体、关系边和规则
	useEffect(() => {
		const ref = { alive: true };
		loadAll(ref);
		return () => {
			ref.alive = false;
		};
	}, [bookId, typeFilter]);

	useEffect(() => {
		if (!bookId || !selectedEntity?.id) {
			setEntityStates([]);
			return;
		}
		setEditName(selectedEntity.name || "");
		setEditType(selectedEntity.entity_type || "location");
		setEditSummary(selectedEntity.summary || "");
		let alive = true;
		getWorldEntity(bookId, selectedEntity.id)
			.then((res) => {
				if (!alive) return;
				setEntityStates(res?.states || []);
			})
			.catch(() => {
				if (alive) setEntityStates([]);
			});
		return () => {
			alive = false;
		};
	}, [
		bookId,
		selectedEntity?.id,
		selectedEntity?.name,
		selectedEntity?.entity_type,
		selectedEntity?.summary,
	]);

	function handleJumpToEntity(entityId) {
		const target = entityById.get(Number(entityId));
		if (!target) return;
		if (typeFilter !== "all" && target.entity_type !== typeFilter) {
			setTypeFilter("all");
		}
		setSelectedEntity(target);
		setLinkViewMode("entity");
	}

	async function handleCreateEntity(ev) {
		ev.preventDefault();
		const name = newEntityName.trim();
		if (!name) return;
		setBusy(true);
		setError(null);
		try {
			const res = await createWorldEntity(bookId, {
				name,
				entity_type: newEntityType,
				summary: newEntitySummary.trim(),
				is_unique: newEntityUnique,
			});
			setNewEntityName("");
			setNewEntitySummary("");
			setNewEntityUnique(false);
			await loadAll();
			if (res?.entity) setSelectedEntity(res.entity);
		} catch (err) {
			setError(formatApiError(err, "创建世界实体失败"));
		} finally {
			setBusy(false);
		}
	}

	async function handleUpdateEntity(ev) {
		ev.preventDefault();
		if (!selectedEntity?.id) return;
		setBusy(true);
		setError(null);
		try {
			const res = await updateWorldEntity(bookId, selectedEntity.id, {
				name: editName.trim(),
				entity_type: editType,
				summary: editSummary.trim(),
			});
			await loadAll();
			if (res?.entity) setSelectedEntity(res.entity);
		} catch (err) {
			setError(formatApiError(err, "保存世界实体失败"));
		} finally {
			setBusy(false);
		}
	}

	async function handleArchiveEntity(entityId) {
		setBusy(true);
		setError(null);
		try {
			await archiveWorldEntity(bookId, entityId);
			setSelectedEntity(null);
			await loadAll();
		} catch (err) {
			setError(formatApiError(err, "归档世界实体失败"));
		} finally {
			setBusy(false);
		}
	}

	function handleLinkPresetChange(presetKey) {
		setNewLinkPreset(presetKey);
		if (presetKey !== "__custom__") {
			const preset = getLinkTypePreset(presetKey);
			if (preset) setNewLinkSymmetric(Boolean(preset.symmetric));
		}
	}

	async function handleCreateLink(ev) {
		ev.preventDefault();
		if (!selectedEntity?.id) return;
		const targetId = Number(newLinkTargetId);
		const resolvedLinkType =
			newLinkPreset === "__custom__" ? newLinkCustomType.trim() : newLinkPreset;
		if (!targetId || !resolvedLinkType) {
			setLinkError("请选择目标实体并填写关系类型。");
			return;
		}
		setBusy(true);
		setLinkError(null);
		try {
			const res = await createWorldEntityLink(bookId, {
				source_entity_id: selectedEntity.id,
				target_entity_id: targetId,
				link_type: resolvedLinkType,
				label: newLinkLabel.trim() || undefined,
				symmetric: newLinkSymmetric,
				note: newLinkNote.trim() || undefined,
			});
			setNewLinkTargetId("");
			setNewLinkCustomType("");
			setNewLinkLabel("");
			setNewLinkNote("");
			if (res?.link) {
				setEntityLinks((prev) => [res.link, ...prev]);
			} else {
				await loadAll();
			}
		} catch (err) {
			setLinkError(formatApiError(err, "创建实体关系边失败"));
		} finally {
			setBusy(false);
		}
	}

	function startEditLink(link) {
		setEditingLinkId(link.id);
		setEditLinkType(link.link_type || "");
		setEditLinkLabel(link.label || "");
		setEditLinkSymmetric(Boolean(link.symmetric));
		setEditLinkNote(link.note || "");
		setLinkError(null);
	}

	async function handleSaveLink(ev, linkId) {
		ev.preventDefault();
		if (!editLinkType.trim()) {
			setLinkError("关系类型不能为空。");
			return;
		}
		setBusy(true);
		setLinkError(null);
		try {
			const res = await updateWorldEntityLink(bookId, linkId, {
				link_type: editLinkType.trim(),
				label: editLinkLabel.trim(),
				symmetric: editLinkSymmetric,
				note: editLinkNote.trim(),
			});
			setEntityLinks((prev) =>
				prev.map((l) =>
					l.id === linkId
						? res?.link || {
								...l,
								link_type: editLinkType.trim(),
								label: editLinkLabel.trim(),
								symmetric: editLinkSymmetric,
								note: editLinkNote.trim(),
							}
						: l,
				),
			);
			setEditingLinkId(null);
		} catch (err) {
			setLinkError(formatApiError(err, "更新实体关系边失败"));
		} finally {
			setBusy(false);
		}
	}

	async function handleDeleteLink(linkId) {
		setBusy(true);
		setLinkError(null);
		try {
			await deleteWorldEntityLink(bookId, linkId);
			setEntityLinks((prev) => prev.filter((l) => l.id !== linkId));
			if (editingLinkId === linkId) setEditingLinkId(null);
		} catch (err) {
			setLinkError(formatApiError(err, "删除实体关系边失败"));
		} finally {
			setBusy(false);
		}
	}

	async function handleCreateRule(ev) {
		ev.preventDefault();
		if (!ruleKey.trim() || !ruleName.trim()) return;
		setRuleFormError(null);

		const payload = {
			rule_key: ruleKey.trim(),
			name: ruleName.trim(),
			rule_type: ruleType,
			enforcement: ruleEnforcement,
			severity: ruleSeverity,
			description: ruleDesc.trim(),
			enabled: true,
		};

		if (ruleType === "custom_guard") {
			const check = validateCustomGuardConfig(ruleConfigText);
			if (!check.valid || !check.config) {
				setRuleFormError(check.errors.join("；"));
				return;
			}
			payload.config = check.config;
		}

		setBusy(true);
		setError(null);
		try {
			await createWorldRule(bookId, payload);
			setRuleKey("");
			setRuleName("");
			setRuleDesc("");
			if (ruleType === "custom_guard") {
				setRuleConfigText(DEFAULT_GUARD_CONFIG_TEXT);
			}
			await loadAll();
		} catch (err) {
			const msg = formatApiError(err, "创建世界规则失败");
			setRuleFormError(msg);
			setError(msg);
		} finally {
			setBusy(false);
		}
	}

	function startEditRule(rule) {
		setEditingRuleId(rule.id);
		setEditRuleName(rule.name || "");
		setEditRuleDesc(rule.description || "");
		setEditRuleEnforcement(rule.enforcement || "block");
		setEditRuleSeverity(rule.severity || "high");
		setEditRuleConfigText(parseRuleConfigText(rule));
		setEditRuleError(null);
	}

	async function handleSaveRule(ev, rule) {
		ev.preventDefault();
		if (!editRuleName.trim()) {
			setEditRuleError("规则名称不能为空。");
			return;
		}
		setEditRuleError(null);

		const payload = {
			name: editRuleName.trim(),
			description: editRuleDesc.trim(),
			enforcement: editRuleEnforcement,
			severity: editRuleSeverity,
		};

		if (rule.rule_type === "custom_guard") {
			const check = validateCustomGuardConfig(editRuleConfigText);
			if (!check.valid || !check.config) {
				setEditRuleError(check.errors.join("；"));
				return;
			}
			payload.config = check.config;
		}

		setBusy(true);
		setError(null);
		try {
			const res = await updateWorldRule(bookId, rule.id, payload);
			setRules((prev) =>
				prev.map((r) =>
					r.id === rule.id ? res?.rule || { ...r, ...payload } : r,
				),
			);
			setEditingRuleId(null);
		} catch (err) {
			const msg = formatApiError(err, "保存世界规则失败");
			setEditRuleError(msg);
		} finally {
			setBusy(false);
		}
	}

	async function handleToggleRule(rule) {
		setBusy(true);
		setError(null);
		try {
			const res = await updateWorldRule(bookId, rule.id, {
				enabled: !rule.enabled,
			});
			setRules((prev) =>
				prev.map((r) =>
					r.id === rule.id ? res.rule || { ...r, enabled: !r.enabled } : r,
				),
			);
		} catch (err) {
			setError(formatApiError(err, "切换规则状态失败"));
		} finally {
			setBusy(false);
		}
	}

	async function handleDeleteRule(ruleId) {
		setBusy(true);
		setError(null);
		try {
			await deleteWorldRule(bookId, ruleId);
			setRules((prev) => prev.filter((r) => r.id !== ruleId));
			if (editingRuleId === ruleId) setEditingRuleId(null);
		} catch (err) {
			setError(formatApiError(err, "删除世界规则失败"));
		} finally {
			setBusy(false);
		}
	}

	function resolveEntityLabel(entityId, embeddedEntity) {
		if (embeddedEntity?.name) return embeddedEntity.name;
		return entityNameMap[String(entityId)] || `实体 #${entityId}`;
	}

	function renderLinkRow(link, mode) {
		const isEditing = editingLinkId === link.id;
		const srcName = resolveEntityLabel(
			link.source_entity_id,
			link.source_entity,
		);
		const dstName = resolveEntityLabel(
			link.target_entity_id,
			link.target_entity,
		);
		const peerId = link.peer_entity_id;
		const peerName = peerId
			? resolveEntityLabel(peerId, link.peer_entity)
			: dstName;

		if (isEditing) {
			return (
				<li
					key={link.id}
					className="ontology-link-row is-editing"
					data-entity-link={link.id}
				>
					<form
						className="studio-inline-form"
						onSubmit={(e) => handleSaveLink(e, link.id)}
					>
						<input
							type="text"
							aria-label="编辑关系类型"
							data-link-edit-type={link.id}
							placeholder="link_type"
							value={editLinkType}
							onChange={(e) => setEditLinkType(e.target.value)}
						/>
						<input
							type="text"
							aria-label="编辑关系标签"
							data-link-edit-label={link.id}
							placeholder="展示标签（可选）"
							value={editLinkLabel}
							onChange={(e) => setEditLinkLabel(e.target.value)}
						/>
						<input
							type="text"
							aria-label="编辑关系备注"
							data-link-edit-note={link.id}
							placeholder="备注（可选）"
							value={editLinkNote}
							onChange={(e) => setEditLinkNote(e.target.value)}
						/>
						<label className="director-checkbox">
							<input
								type="checkbox"
								data-link-edit-symmetric={link.id}
								checked={editLinkSymmetric}
								onChange={(e) => setEditLinkSymmetric(e.target.checked)}
							/>
							<span>双向</span>
						</label>
						<button
							type="submit"
							className="btn btn-primary btn-small"
							data-link-save={link.id}
							disabled={busy}
						>
							保存
						</button>
						<button
							type="button"
							className="btn btn-ghost btn-small"
							onClick={() => setEditingLinkId(null)}
						>
							取消
						</button>
					</form>
				</li>
			);
		}

		return (
			<li
				key={link.id}
				className="ontology-link-row"
				data-entity-link={link.id}
			>
				<div className="ontology-link-main">
					<div className="studio-meta-row">
						{mode === "book" ? (
							<>
								<button
									type="button"
									className="ontology-entity-jump"
									data-link-jump={link.source_entity_id}
									onClick={() => handleJumpToEntity(link.source_entity_id)}
								>
									{srcName}
								</button>
								<span className="ontology-link-arrow">
									{link.symmetric ? "↔" : "→"}
								</span>
								<button
									type="button"
									className="ontology-entity-jump"
									data-link-jump={link.target_entity_id}
									onClick={() => handleJumpToEntity(link.target_entity_id)}
								>
									{dstName}
								</button>
							</>
						) : (
							<button
								type="button"
								className="ontology-entity-jump"
								data-link-jump={peerId}
								onClick={() => handleJumpToEntity(peerId)}
							>
								{peerName}
							</button>
						)}
						<span className="studio-badge">{link.link_type}</span>
						{link.label ? (
							<span className="studio-badge is-ok">{link.label}</span>
						) : null}
						{link.symmetric ? <span className="studio-badge">双向</span> : null}
					</div>
					{link.note ? <p className="ontology-link-note">{link.note}</p> : null}
				</div>
				<div className="studio-row-actions">
					<button
						type="button"
						className="btn btn-outline btn-small"
						data-link-edit={link.id}
						disabled={busy}
						onClick={() => startEditLink(link)}
					>
						编辑
					</button>
					<button
						type="button"
						className="btn btn-ghost btn-small"
						data-link-delete={link.id}
						disabled={busy}
						onClick={() => handleDeleteLink(link.id)}
					>
						删除
					</button>
				</div>
			</li>
		);
	}

	const totalSelectedLinks =
		selectedEntityLinks.symmetric.length +
		selectedEntityLinks.outgoing.length +
		selectedEntityLinks.incoming.length;

	return (
		<section className="studio-panel" aria-label="世界本体与声明式规则">
			<header className="studio-panel-head">
				<div>
					<span className="workbench-kicker">WORLD ONTOLOGY &amp; RULES</span>
					<h2>结构化世界本体与规则</h2>
				</div>
				<div
					className="world-category-pills"
					role="tablist"
					aria-label="本体类型筛选"
				>
					{ENTITY_TYPES.map((t) => (
						<button
							key={t.key}
							type="button"
							role="tab"
							data-ontology-filter={t.key}
							aria-selected={typeFilter === t.key}
							className={`world-cat-pill${typeFilter === t.key ? " active" : ""}`}
							onClick={() => setTypeFilter(t.key)}
						>
							{t.label}
						</button>
					))}
				</div>
			</header>

			{error ? (
				<div className="workbench-error" role="alert">
					{error}
				</div>
			) : null}

			{loading ? (
				<div className="workbench-loading">正在加载世界实体与规则…</div>
			) : (
				<div className="studio-two-col">
					<div className="studio-card">
						<h3>世界实体（{entities.length}）</h3>
						<form className="studio-inline-form" onSubmit={handleCreateEntity}>
							<input
								type="text"
								data-entity-name-input="1"
								placeholder="新实体名称（如：青铜古印）"
								value={newEntityName}
								onChange={(e) => setNewEntityName(e.target.value)}
							/>
							<select
								aria-label="新实体类型"
								value={newEntityType}
								onChange={(e) => setNewEntityType(e.target.value)}
							>
								{ENTITY_TYPES.filter((t) => t.key !== "all").map((t) => (
									<option key={t.key} value={t.key}>
										{t.label}
									</option>
								))}
							</select>
							<input
								type="text"
								data-entity-summary-input="1"
								placeholder="简要说明"
								value={newEntitySummary}
								onChange={(e) => setNewEntitySummary(e.target.value)}
							/>
							<label className="director-checkbox">
								<input
									type="checkbox"
									checked={newEntityUnique}
									onChange={(e) => setNewEntityUnique(e.target.checked)}
								/>
								<span>唯一器物</span>
							</label>
							<button
								type="submit"
								className="btn btn-primary btn-small"
								data-entity-create="1"
								disabled={busy || !newEntityName.trim()}
							>
								+ 添加实体
							</button>
						</form>

						{entities.length === 0 ? (
							<div className="workbench-empty-card">暂无结构化世界实体。</div>
						) : (
							<ul className="studio-list">
								{entities.map((ent) => (
									<li key={ent.id}>
										<button
											type="button"
											data-ontology-entity={ent.id}
											className={`studio-list-row${selectedEntity?.id === ent.id ? " active" : ""}`}
											onClick={() => setSelectedEntity(ent)}
										>
											<strong>{ent.name}</strong>
											<span className="studio-badge">
												{ENTITY_TYPE_LABELS[ent.entity_type] || ent.entity_type}
											</span>
											{ent.is_unique ? (
												<span className="studio-badge">唯一</span>
											) : null}
										</button>
									</li>
								))}
							</ul>
						)}

						{selectedEntity ? (
							<form
								className="studio-detail-box"
								data-entity-editor={selectedEntity.id}
								onSubmit={handleUpdateEntity}
							>
								<div className="studio-detail-head">
									<h4>编辑实体 #{selectedEntity.id}</h4>
									<button
										type="button"
										className="btn btn-ghost btn-small"
										data-entity-archive={selectedEntity.id}
										disabled={busy}
										onClick={() => handleArchiveEntity(selectedEntity.id)}
									>
										归档实体
									</button>
								</div>
								<label className="director-field">
									<span>名称</span>
									<input
										type="text"
										data-entity-edit-name="1"
										value={editName}
										onChange={(e) => setEditName(e.target.value)}
									/>
								</label>
								<label className="director-field">
									<span>类型</span>
									<select
										aria-label="编辑实体类型"
										value={editType}
										onChange={(e) => setEditType(e.target.value)}
									>
										{ENTITY_TYPES.filter((t) => t.key !== "all").map((t) => (
											<option key={t.key} value={t.key}>
												{t.label}
											</option>
										))}
									</select>
								</label>
								<label className="director-field">
									<span>描述</span>
									<textarea
										rows={3}
										data-entity-edit-summary="1"
										value={editSummary}
										onChange={(e) => setEditSummary(e.target.value)}
									/>
								</label>
								<button
									type="submit"
									className="btn btn-primary btn-small"
									data-entity-save="1"
									disabled={busy}
								>
									保存实体
								</button>

								<div className="studio-sub-block">
									<h5>当前状态值（{entityStates.length}）</h5>
									{entityStates.length === 0 ? (
										<p className="field-hint">暂无动态状态记录。</p>
									) : (
										<ul className="studio-kv-list">
											{entityStates.map((st, idx) => (
												<li key={st.field_key || idx}>
													<strong>{st.label || st.field_key}</strong>：
													<span>
														{typeof st.value === "object"
															? JSON.stringify(st.value)
															: String(st.value ?? st.value_json ?? "")}
													</span>
												</li>
											))}
										</ul>
									)}
								</div>
							</form>
						) : null}

						<div
							className="studio-detail-box ontology-links-box"
							data-entity-links-section="1"
						>
							<div className="studio-detail-head">
								<h4>
									实体关系图（
									{linkViewMode === "entity" && selectedEntity
										? `${selectedEntity.name} · ${totalSelectedLinks}`
										: `全书 · ${filteredLinks.length}`}
									）
								</h4>
								<div className="studio-row-actions">
									<button
										type="button"
										className={`btn btn-small ${linkViewMode === "entity" ? "btn-primary" : "btn-outline"}`}
										data-links-view-entity="1"
										onClick={() => setLinkViewMode("entity")}
									>
										当前实体关系
									</button>
									<button
										type="button"
										className={`btn btn-small ${linkViewMode === "book" ? "btn-primary" : "btn-outline"}`}
										data-links-view-book="1"
										onClick={() => setLinkViewMode("book")}
									>
										全书关系图览（{entityLinks.length}）
									</button>
								</div>
							</div>

							<div className="studio-inline-form">
								<select
									aria-label="按关系类型筛选"
									data-link-type-filter="1"
									value={linkTypeFilter}
									onChange={(e) => setLinkTypeFilter(e.target.value)}
								>
									<option value="all">全部关系类型</option>
									{availableLinkTypes.map((lt) => {
										const preset = getLinkTypePreset(lt);
										return (
											<option key={lt} value={lt}>
												{preset ? preset.label : lt}
											</option>
										);
									})}
								</select>
								<input
									type="text"
									aria-label="搜索关系边"
									data-link-search-input="1"
									placeholder="搜索实体名、关系类型、标签或备注…"
									value={linkSearchQuery}
									onChange={(e) => setLinkSearchQuery(e.target.value)}
								/>
							</div>

							{linkError ? (
								<div
									className="workbench-error"
									role="alert"
									data-link-error="1"
								>
									{linkError}
								</div>
							) : null}

							{selectedEntity ? (
								<form
									className="ontology-link-create-form"
									data-link-create-form="1"
									onSubmit={handleCreateLink}
								>
									<div className="studio-inline-form">
										<select
											aria-label="目标实体"
											data-link-target-select="1"
											value={newLinkTargetId}
											onChange={(e) => setNewLinkTargetId(e.target.value)}
										>
											<option value="">选择目标实体…</option>
											{targetEntityCandidates.map((ent) => (
												<option key={ent.id} value={ent.id}>
													{ent.name}（
													{ENTITY_TYPE_LABELS[ent.entity_type] ||
														ent.entity_type}
													）
												</option>
											))}
										</select>
										<select
											aria-label="关系类型预设"
											data-link-type-select="1"
											value={newLinkPreset}
											onChange={(e) => handleLinkPresetChange(e.target.value)}
										>
											{ENTITY_LINK_PRESETS.map((p) => (
												<option key={p.key} value={p.key}>
													{p.label}
												</option>
											))}
											<option value="__custom__">自定义关系类型…</option>
										</select>
										{newLinkPreset === "__custom__" ? (
											<input
												type="text"
												aria-label="自定义关系类型"
												data-link-custom-type-input="1"
												placeholder="自定义 link_type（如 seals）"
												value={newLinkCustomType}
												onChange={(e) => setNewLinkCustomType(e.target.value)}
											/>
										) : null}
									</div>
									<div className="studio-inline-form">
										<input
											type="text"
											data-link-label-input="1"
											placeholder="展示标签（可选，如：秘密同盟）"
											value={newLinkLabel}
											onChange={(e) => setNewLinkLabel(e.target.value)}
										/>
										<input
											type="text"
											data-link-note-input="1"
											placeholder="关系备注（可选）"
											value={newLinkNote}
											onChange={(e) => setNewLinkNote(e.target.value)}
										/>
										<label className="director-checkbox">
											<input
												type="checkbox"
												data-link-symmetric-toggle="1"
												checked={newLinkSymmetric}
												onChange={(e) => setNewLinkSymmetric(e.target.checked)}
											/>
											<span>双向对称</span>
										</label>
										<button
											type="submit"
											className="btn btn-primary btn-small"
											data-link-create-btn="1"
											disabled={
												busy ||
												!newLinkTargetId ||
												(newLinkPreset === "__custom__" &&
													!newLinkCustomType.trim())
											}
										>
											+ 添加关系边
										</button>
									</div>
								</form>
							) : (
								<p className="field-hint">
									选择左侧任意实体后，即可为其添加多对多关系边。
								</p>
							)}

							{linkViewMode === "book" ? (
								filteredLinks.length === 0 ? (
									<p className="field-hint">暂无符合条件的实体关系边。</p>
								) : (
									<ul className="studio-list" data-book-links-list="1">
										{filteredLinks.map((link) => renderLinkRow(link, "book"))}
									</ul>
								)
							) : !selectedEntity ? (
								<p className="field-hint">请先选择一个实体查看其关联边。</p>
							) : totalSelectedLinks === 0 ? (
								<p className="field-hint">
									当前实体暂无关系边，可在上方表单添加。
								</p>
							) : (
								<div className="ontology-link-groups">
									{selectedEntityLinks.symmetric.length > 0 ? (
										<div
											className="ontology-link-group"
											data-links-group="symmetric"
										>
											<h5>
												双向关系（{selectedEntityLinks.symmetric.length}）
											</h5>
											<ul className="studio-list">
												{selectedEntityLinks.symmetric.map((link) =>
													renderLinkRow(link, "entity"),
												)}
											</ul>
										</div>
									) : null}
									{selectedEntityLinks.outgoing.length > 0 ? (
										<div
											className="ontology-link-group"
											data-links-group="outgoing"
										>
											<h5>
												出边 · 指向其他实体（
												{selectedEntityLinks.outgoing.length}）
											</h5>
											<ul className="studio-list">
												{selectedEntityLinks.outgoing.map((link) =>
													renderLinkRow(link, "entity"),
												)}
											</ul>
										</div>
									) : null}
									{selectedEntityLinks.incoming.length > 0 ? (
										<div
											className="ontology-link-group"
											data-links-group="incoming"
										>
											<h5>
												入边 · 来自其他实体（
												{selectedEntityLinks.incoming.length}）
											</h5>
											<ul className="studio-list">
												{selectedEntityLinks.incoming.map((link) =>
													renderLinkRow(link, "entity"),
												)}
											</ul>
										</div>
									) : null}
								</div>
							)}
						</div>
					</div>

					<div className="studio-card">
						<h3>世界规则（{rules.length}）</h3>
						<form className="ontology-rule-form" onSubmit={handleCreateRule}>
							<div className="studio-inline-form">
								<input
									type="text"
									data-rule-key-input="1"
									placeholder="rule_key（如 unique_sword）"
									value={ruleKey}
									onChange={(e) => setRuleKey(e.target.value)}
								/>
								<input
									type="text"
									data-rule-name-input="1"
									placeholder="规则名称"
									value={ruleName}
									onChange={(e) => setRuleName(e.target.value)}
								/>
								<select
									aria-label="规则类型"
									data-rule-type-select="1"
									value={ruleType}
									onChange={(e) => {
										setRuleType(e.target.value);
										setRuleFormError(null);
									}}
								>
									{RULE_TYPES.map((r) => (
										<option key={r.key} value={r.key}>
											{r.label}
										</option>
									))}
								</select>
								<select
									aria-label="执行级别"
									value={ruleEnforcement}
									onChange={(e) => setRuleEnforcement(e.target.value)}
								>
									<option value="block">阻断（block）</option>
									<option value="warn">告警（warn）</option>
								</select>
								<select
									aria-label="严重度"
									value={ruleSeverity}
									onChange={(e) => setRuleSeverity(e.target.value)}
								>
									<option value="high">高（high）</option>
									<option value="medium">中（medium）</option>
									<option value="low">低（low）</option>
								</select>
								<input
									type="text"
									data-rule-desc-input="1"
									placeholder="规则说明"
									value={ruleDesc}
									onChange={(e) => setRuleDesc(e.target.value)}
								/>
								<button
									type="submit"
									className="btn btn-primary btn-small"
									data-rule-create="1"
									disabled={busy || !ruleKey.trim() || !ruleName.trim()}
								>
									+ 添加规则
								</button>
							</div>

							{ruleType === "custom_guard" ? (
								<CustomGuardEditor
									bookId={bookId}
									configText={ruleConfigText}
									onChangeConfigText={setRuleConfigText}
									ruleMeta={{
										rule_key: ruleKey.trim(),
										name: ruleName.trim(),
										enforcement: ruleEnforcement,
										severity: ruleSeverity,
									}}
									idPrefix="create"
								/>
							) : null}

							{ruleFormError ? (
								<div
									className="workbench-error"
									role="alert"
									data-rule-form-error="1"
								>
									{ruleFormError}
								</div>
							) : null}
						</form>

						{rules.length === 0 ? (
							<div className="workbench-empty-card">暂无声明式世界规则。</div>
						) : (
							<ul className="studio-rule-list">
								{rules.map((rule) => {
									const isEditingRule = editingRuleId === rule.id;
									return (
										<li
											key={rule.id}
											data-world-rule={rule.id}
											className={`studio-rule-item ontology-rule-card${rule.enabled ? "" : " is-disabled"}`}
										>
											{isEditingRule ? (
												<form
													className="ontology-rule-edit-form"
													data-rule-edit-form={rule.id}
													onSubmit={(e) => handleSaveRule(e, rule)}
												>
													<div className="studio-detail-head">
														<strong>
															编辑规则 <code>{rule.rule_key}</code>（
															{rule.rule_type}）
														</strong>
														<div className="studio-row-actions">
															<button
																type="submit"
																className="btn btn-primary btn-small"
																data-rule-edit-save={rule.id}
																disabled={busy}
															>
																保存规则
															</button>
															<button
																type="button"
																className="btn btn-ghost btn-small"
																onClick={() => setEditingRuleId(null)}
															>
																取消
															</button>
														</div>
													</div>
													<div className="studio-inline-form">
														<input
															type="text"
															aria-label="编辑规则名称"
															data-rule-edit-name={rule.id}
															value={editRuleName}
															onChange={(e) => setEditRuleName(e.target.value)}
														/>
														<select
															aria-label="编辑执行级别"
															data-rule-edit-enforcement={rule.id}
															value={editRuleEnforcement}
															onChange={(e) =>
																setEditRuleEnforcement(e.target.value)
															}
														>
															<option value="block">阻断（block）</option>
															<option value="warn">告警（warn）</option>
														</select>
														<select
															aria-label="编辑严重度"
															data-rule-edit-severity={rule.id}
															value={editRuleSeverity}
															onChange={(e) =>
																setEditRuleSeverity(e.target.value)
															}
														>
															<option value="high">高（high）</option>
															<option value="medium">中（medium）</option>
															<option value="low">低（low）</option>
														</select>
													</div>
													<input
														type="text"
														aria-label="编辑规则说明"
														data-rule-edit-desc={rule.id}
														placeholder="规则说明"
														value={editRuleDesc}
														onChange={(e) => setEditRuleDesc(e.target.value)}
													/>
													{rule.rule_type === "custom_guard" ? (
														<CustomGuardEditor
															bookId={bookId}
															configText={editRuleConfigText}
															onChangeConfigText={setEditRuleConfigText}
															ruleMeta={{
																rule_key: rule.rule_key,
																name: editRuleName.trim(),
																enforcement: editRuleEnforcement,
																severity: editRuleSeverity,
															}}
															idPrefix={`edit-${rule.id}`}
														/>
													) : null}
													{editRuleError ? (
														<div
															className="workbench-error"
															role="alert"
															data-rule-edit-error={rule.id}
														>
															{editRuleError}
														</div>
													) : null}
												</form>
											) : (
												<>
													<div className="ontology-rule-body">
														<strong>{rule.name}</strong>{" "}
														<code>{rule.rule_key}</code>
														<div className="studio-meta-row">
															<span className="studio-badge">
																{rule.rule_type}
															</span>
															<span className="studio-badge">
																{rule.enforcement}
															</span>
															<span className="studio-badge">
																{rule.severity}
															</span>
														</div>
														{rule.description ? (
															<p>{rule.description}</p>
														) : null}
														{rule.rule_type === "custom_guard" &&
														(rule.config || rule.config_json) ? (
															<pre className="studio-json-preview ontology-rule-config-preview">
																{parseRuleConfigText(rule)}
															</pre>
														) : null}
													</div>
													<div className="studio-row-actions">
														<button
															type="button"
															className="btn btn-outline btn-small"
															data-rule-edit={rule.id}
															disabled={busy}
															onClick={() => startEditRule(rule)}
														>
															编辑
														</button>
														<button
															type="button"
															className="btn btn-outline btn-small"
															data-rule-toggle={rule.id}
															disabled={busy}
															onClick={() => handleToggleRule(rule)}
														>
															{rule.enabled ? "停用" : "启用"}
														</button>
														<button
															type="button"
															className="btn btn-ghost btn-small"
															data-rule-delete={rule.id}
															disabled={busy}
															onClick={() => handleDeleteRule(rule.id)}
														>
															删除
														</button>
													</div>
												</>
											)}
										</li>
									);
								})}
							</ul>
						)}
					</div>
				</div>
			)}
		</section>
	);
}
