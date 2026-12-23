// 世界本体与规则面板（World Ontology & Rules）：
// 对接 /api/books/:bookId/world/entities 与 /api/books/:bookId/world/rules，
// 支持结构化实体的筛选/创建/编辑/归档与当前状态查看，以及声明式世界规则的创建/启停/删除。
import { useEffect, useState } from "react";
import {
	archiveWorldEntity,
	createWorldEntity,
	createWorldRule,
	deleteWorldRule,
	getWorldEntity,
	listWorldEntities,
	listWorldRules,
	updateWorldEntity,
	updateWorldRule,
} from "../lib/world-model-api.js";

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

export default function WorldOntologyPanel({ bookId }) {
	const [entities, setEntities] = useState([]);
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

	// 新建规则表单
	const [ruleKey, setRuleKey] = useState("");
	const [ruleName, setRuleName] = useState("");
	const [ruleType, setRuleType] = useState("unique_item_owner");
	const [ruleEnforcement, setRuleEnforcement] = useState("block");
	const [ruleSeverity, setRuleSeverity] = useState("high");
	const [ruleDesc, setRuleDesc] = useState("");

	async function loadAll(aliveRef) {
		if (!bookId) return;
		setLoading(true);
		setError(null);
		try {
			const [entRes, ruleRes] = await Promise.all([
				listWorldEntities(
					bookId,
					typeFilter === "all" ? undefined : { entity_type: typeFilter },
				),
				listWorldRules(bookId),
			]);
			if (aliveRef && !aliveRef.alive) return;
			const entItems = entRes?.items || [];
			setEntities(entItems);
			setRules(ruleRes?.items || []);
			setSelectedEntity((prev) => {
				if (!prev) return entItems[0] || null;
				return entItems.find((e) => e.id === prev.id) || entItems[0] || null;
			});
		} catch (err) {
			if (aliveRef && !aliveRef.alive) return;
			setError(err?.message || "加载世界本体与规则失败");
		} finally {
			if (!aliveRef || aliveRef.alive) setLoading(false);
		}
	}

	// biome-ignore lint/correctness/useExhaustiveDependencies: bookId 与 typeFilter 变化时重载实体和规则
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
			setError(err?.message || "创建世界实体失败");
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
			setError(err?.message || "保存世界实体失败");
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
			setError(err?.message || "归档世界实体失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleCreateRule(ev) {
		ev.preventDefault();
		if (!ruleKey.trim() || !ruleName.trim()) return;
		setBusy(true);
		setError(null);
		try {
			await createWorldRule(bookId, {
				rule_key: ruleKey.trim(),
				name: ruleName.trim(),
				rule_type: ruleType,
				enforcement: ruleEnforcement,
				severity: ruleSeverity,
				description: ruleDesc.trim(),
				enabled: true,
			});
			setRuleKey("");
			setRuleName("");
			setRuleDesc("");
			await loadAll();
		} catch (err) {
			setError(err?.message || "创建世界规则失败");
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
			setError(err?.message || "切换规则状态失败");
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
		} catch (err) {
			setError(err?.message || "删除世界规则失败");
		} finally {
			setBusy(false);
		}
	}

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
					</div>

					<div className="studio-card">
						<h3>世界规则（{rules.length}）</h3>
						<form className="studio-inline-form" onSubmit={handleCreateRule}>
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
								value={ruleType}
								onChange={(e) => setRuleType(e.target.value)}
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
						</form>

						{rules.length === 0 ? (
							<div className="workbench-empty-card">暂无声明式世界规则。</div>
						) : (
							<ul className="studio-rule-list">
								{rules.map((rule) => (
									<li
										key={rule.id}
										data-world-rule={rule.id}
										className={`studio-rule-item${rule.enabled ? "" : " is-disabled"}`}
									>
										<div>
											<strong>{rule.name}</strong> <code>{rule.rule_key}</code>
											<div className="studio-meta-row">
												<span className="studio-badge">{rule.rule_type}</span>
												<span className="studio-badge">{rule.enforcement}</span>
												<span className="studio-badge">{rule.severity}</span>
											</div>
											{rule.description ? <p>{rule.description}</p> : null}
										</div>
										<div className="studio-row-actions">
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
									</li>
								))}
							</ul>
						)}
					</div>
				</div>
			)}
		</section>
	);
}
