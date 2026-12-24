// 角色建世设定编辑与回读区 + 跨会话心智只读摘要（#67 AC1 & #68）
// 对接 Wave 1 接口：
// - GET/PUT /api/books/:bookId/characters/:characterId/worldbuilding-setup
// - GET /api/books/:bookId/characters/:characterId/mental-state
import { useCallback, useEffect, useState } from "react";
import { getApp } from "../lib/app-runtime.js";
import {
	getCharacterMentalState,
	getCharacterWorldbuildingSetup,
	saveCharacterWorldbuildingSetup,
} from "../lib/world-model-api.js";

const MENTAL_STATUS_LABELS = {
	active: "进行中",
	completed: "已完成",
	fulfilled: "已履约",
	expired: "已失效",
	abandoned: "已放弃",
	broken: "已违约",
	superseded: "已被替代",
};

const PLAN_DECISION_LABELS = {
	continue: "继续执行",
	adjust: "调整计划",
	abandon: "放弃计划",
	complete: "标记完成",
};

function joinList(list) {
	if (!Array.isArray(list) || list.length === 0) return "";
	return list
		.map((item) =>
			typeof item === "string"
				? item
				: item?.name || item?.title || String(item ?? ""),
		)
		.filter(Boolean)
		.join("、");
}

function splitList(raw) {
	return String(raw || "")
		.split(/[\r\n,，、;；]+/)
		.map((item) => item.trim())
		.filter(Boolean);
}

function normalizeGoalRow(goal, idx) {
	if (typeof goal === "string") {
		return {
			item_id: `goal_${idx + 1}`,
			title: goal,
			priority: 50,
			target_ref: "",
			abandon_condition: "",
			status: "active",
		};
	}
	return {
		item_id: goal?.item_id || goal?.id || `goal_${idx + 1}`,
		title: String(goal?.title || ""),
		priority:
			goal?.priority !== undefined && goal?.priority !== null
				? Number(goal.priority)
				: 50,
		target_ref: String(goal?.target_ref || ""),
		abandon_condition: String(goal?.abandon_condition || ""),
		status: String(goal?.status || "active"),
	};
}

function formatBeliefLine(belief) {
	if (!belief || typeof belief !== "object") return String(belief ?? "");
	const key = belief.fact_key || belief.factKey || "";
	const claim = belief.belief_claim || belief.beliefClaim || belief.claim || "";
	if (key && claim) return `${key}：${claim}`;
	return claim || key || JSON.stringify(belief);
}

export default function CharacterWorldbuildingSection({
	bookId,
	characterId,
	characters = [],
	onSaved,
}) {
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const [setupError, setSetupError] = useState(null);
	const [saveNotice, setSaveNotice] = useState(null);

	// Editable form state
	const [personality, setPersonality] = useState("");
	const [traitsText, setTraitsText] = useState("");
	const [valuesText, setValuesText] = useState("");
	const [camp, setCamp] = useState("");
	const [loyaltyTargetId, setLoyaltyTargetId] = useState("");
	const [goals, setGoals] = useState([]);
	const [resourcesText, setResourcesText] = useState("");
	const [capabilitiesText, setCapabilitiesText] = useState("");
	const [constraintsText, setConstraintsText] = useState("");

	// Read-only overviews from worldbuilding-setup (author full view)
	const [relations, setRelations] = useState([]);
	const [knownBeliefs, setKnownBeliefs] = useState([]);
	const [misbeliefs, setMisbeliefs] = useState([]);
	const [suspectedBeliefs, setSuspectedBeliefs] = useState([]);
	const [secondOrderBeliefs, setSecondOrderBeliefs] = useState([]);

	// Cross-session mental state (read-only)
	const [mentalState, setMentalState] = useState(null);
	const [mentalLoading, setMentalLoading] = useState(false);
	const [mentalError, setMentalError] = useState(null);

	const applySetupResponse = useCallback((res) => {
		const data = res && typeof res === "object" ? res : {};
		setPersonality(String(data.personality || ""));
		setTraitsText(joinList(data.traits));
		setValuesText(joinList(data.values));
		setCamp(data.camp != null ? String(data.camp) : "");
		setLoyaltyTargetId(
			data.loyalty_target_id != null ? String(data.loyalty_target_id) : "",
		);
		setGoals(
			Array.isArray(data.goals)
				? data.goals.map((g, idx) => normalizeGoalRow(g, idx))
				: [],
		);
		const resList =
			Array.isArray(data.resources) && data.resources.length > 0
				? data.resources
				: Array.isArray(data.possession)
					? data.possession
					: [];
		setResourcesText(joinList(resList));
		setCapabilitiesText(joinList(data.capabilities));
		setConstraintsText(joinList(data.constraints));
		setRelations(Array.isArray(data.relations) ? data.relations : []);
		setKnownBeliefs(Array.isArray(data.known) ? data.known : []);
		setMisbeliefs(Array.isArray(data.misbeliefs) ? data.misbeliefs : []);
		setSuspectedBeliefs(Array.isArray(data.suspected) ? data.suspected : []);
		setSecondOrderBeliefs(
			Array.isArray(data.second_order_beliefs) ? data.second_order_beliefs : [],
		);
	}, []);

	const loadMentalState = useCallback(async () => {
		if (!bookId || !characterId) return;
		setMentalLoading(true);
		setMentalError(null);
		try {
			const res = await getCharacterMentalState(bookId, characterId);
			setMentalState(res && typeof res === "object" ? res : null);
		} catch (err) {
			setMentalError(err?.message || "加载跨会话心智摘要失败");
		} finally {
			setMentalLoading(false);
		}
	}, [bookId, characterId]);

	const loadSetup = useCallback(async () => {
		if (!bookId || !characterId) return;
		setLoading(true);
		setSetupError(null);
		try {
			const res = await getCharacterWorldbuildingSetup(bookId, characterId);
			applySetupResponse(res);
		} catch (err) {
			setSetupError(err?.message || "加载建世设定失败");
		} finally {
			setLoading(false);
		}
	}, [bookId, characterId, applySetupResponse]);

	useEffect(() => {
		let alive = true;
		(async () => {
			if (!bookId || !characterId) return;
			setLoading(true);
			setMentalLoading(true);
			setSetupError(null);
			setMentalError(null);
			setSaveNotice(null);
			const [setupRes, mentalRes] = await Promise.allSettled([
				getCharacterWorldbuildingSetup(bookId, characterId),
				getCharacterMentalState(bookId, characterId),
			]);
			if (!alive) return;
			if (setupRes.status === "fulfilled") {
				applySetupResponse(setupRes.value);
			} else {
				setSetupError(setupRes.reason?.message || "加载建世设定失败");
			}
			if (mentalRes.status === "fulfilled") {
				setMentalState(
					mentalRes.value && typeof mentalRes.value === "object"
						? mentalRes.value
						: null,
				);
			} else {
				setMentalError(mentalRes.reason?.message || "加载跨会话心智摘要失败");
			}
			setLoading(false);
			setMentalLoading(false);
		})();
		return () => {
			alive = false;
		};
	}, [bookId, characterId, applySetupResponse]);

	function handleAddGoal() {
		setGoals((prev) => [
			...prev,
			{
				item_id: `goal_${Date.now()}_${prev.length + 1}`,
				title: "",
				priority: 50,
				target_ref: "",
				abandon_condition: "",
				status: "active",
			},
		]);
	}

	function handleUpdateGoal(idx, patch) {
		setGoals((prev) =>
			prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)),
		);
	}

	function handleRemoveGoal(idx) {
		setGoals((prev) => prev.filter((_, i) => i !== idx));
	}

	async function handleSaveSetup(e) {
		if (e && typeof e.preventDefault === "function") e.preventDefault();
		if (!bookId || !characterId) return;
		setSaving(true);
		setSetupError(null);
		setSaveNotice(null);

		const cleanedGoals = goals
			.map((g, idx) => ({
				item_id: g.item_id || `goal_${idx + 1}`,
				title: String(g.title || "").trim(),
				priority: Number.isFinite(Number(g.priority))
					? Math.round(Number(g.priority))
					: 50,
				target_ref: String(g.target_ref || "").trim(),
				abandon_condition: String(g.abandon_condition || "").trim(),
				status: g.status || "active",
			}))
			.filter((g) => g.title);

		const resourcesList = splitList(resourcesText);
		const payload = {
			personality: personality.trim(),
			traits: splitList(traitsText),
			values: splitList(valuesText),
			camp: camp.trim() || null,
			loyalty_target_id: loyaltyTargetId ? Number(loyaltyTargetId) : null,
			goals: cleanedGoals,
			resources: resourcesList,
			possession: resourcesList,
			capabilities: splitList(capabilitiesText),
			constraints: splitList(constraintsText),
		};

		try {
			const saved = await saveCharacterWorldbuildingSetup(
				bookId,
				characterId,
				payload,
			);
			if (saved && typeof saved === "object" && saved.character_id) {
				applySetupResponse(saved);
			}
			// Re-fetch to verify persisted readback
			await loadSetup();
			await loadMentalState();
			setSaveNotice("建世设定已保存并完成回读。");
			getApp()?.toast?.("角色建世设定已保存");
			onSaved?.(saved);
		} catch (err) {
			setSetupError(err?.message || "保存建世设定失败");
			getApp()?.toast?.(`保存建世设定失败：${err?.message || "未知错误"}`);
		} finally {
			setSaving(false);
		}
	}

	const loyaltyCandidates = (characters || []).filter(
		(c) => String(c.id) !== String(characterId),
	);
	const charNameById = new Map(
		(characters || []).map((c) => [String(c.id), c.name]),
	);

	const activeGoals = Array.isArray(mentalState?.active_goals)
		? mentalState.active_goals
		: [];
	const commitments = Array.isArray(mentalState?.commitments)
		? mentalState.commitments
		: [];
	const emotions = Array.isArray(mentalState?.emotions)
		? mentalState.emotions
		: [];
	const inactiveItems = Array.isArray(mentalState?.inactive_items)
		? mentalState.inactive_items
		: [];
	const recentRevisions = Array.isArray(mentalState?.recent_revisions)
		? mentalState.recent_revisions
		: [];

	return (
		<div className="wb-character-panels">
			<section
				className="wb-setup-section"
				data-worldbuilding-setup="1"
				aria-label="角色建世设定"
			>
				<div className="wb-section-head">
					<div>
						<span className="workbench-kicker">WORLDBUILDING SETUP</span>
						<h3>建世设定与初始心智配置</h3>
					</div>
					<button
						type="button"
						className="btn btn-primary btn-small"
						data-wb-save="1"
						disabled={saving || loading}
						onClick={handleSaveSetup}
					>
						{saving ? "保存中…" : "保存建世设定"}
					</button>
				</div>

				{setupError ? (
					<div className="workbench-error" role="alert" data-wb-error="1">
						{setupError}
					</div>
				) : null}
				{saveNotice ? (
					<div className="studio-notice" role="status" data-wb-notice="1">
						{saveNotice}
					</div>
				) : null}

				{loading ? (
					<p className="field-hint">正在加载建世设定…</p>
				) : (
					<div className="wb-setup-body">
						<div className="wb-setup-grid">
							<label className="field">
								<span className="field-label">
									性格与决策倾向（personality）
								</span>
								<textarea
									rows={2}
									data-wb-personality="1"
									value={personality}
									onChange={(e) => setPersonality(e.target.value)}
									placeholder="例如：重义轻利但谨守商会规矩，面对两难易陷入犹豫…"
								/>
							</label>
							<label className="field">
								<span className="field-label">
									性格特质标签（traits，顿号/逗号分隔）
								</span>
								<input
									type="text"
									data-wb-traits="1"
									value={traitsText}
									onChange={(e) => setTraitsText(e.target.value)}
									placeholder="谨慎、守信、护短"
								/>
							</label>
							<label className="field">
								<span className="field-label">
									核心价值观（values，顿号/逗号分隔）
								</span>
								<input
									type="text"
									data-wb-values="1"
									value={valuesText}
									onChange={(e) => setValuesText(e.target.value)}
									placeholder="契约精神、袍泽情义"
								/>
							</label>
							<label className="field">
								<span className="field-label">所属阵营（camp）</span>
								<input
									type="text"
									data-wb-camp="1"
									value={camp}
									onChange={(e) => setCamp(e.target.value)}
									placeholder="例如：南岸商会、巡防营"
								/>
							</label>
							<label className="field">
								<span className="field-label">
									忠诚对象（loyalty_target_id）
								</span>
								<select
									aria-label="忠诚对象"
									data-wb-loyalty-target="1"
									value={loyaltyTargetId}
									onChange={(e) => setLoyaltyTargetId(e.target.value)}
								>
									<option value="">无特定忠诚对象</option>
									{loyaltyCandidates.map((c) => (
										<option key={c.id} value={String(c.id)}>
											{c.name}（#{c.id}）
										</option>
									))}
								</select>
							</label>
						</div>

						<div className="wb-goals-block" data-wb-goals-block="1">
							<div className="wb-subhead">
								<h4>长期目标（Goals · {goals.length}）</h4>
								<button
									type="button"
									className="btn btn-outline btn-small"
									data-wb-add-goal="1"
									onClick={handleAddGoal}
								>
									+ 添加目标
								</button>
							</div>
							{goals.length > 0 ? (
								<ul className="wb-goals-list">
									{goals.map((goal, idx) => (
										<li
											key={goal.item_id || idx}
											className="wb-goal-row"
											data-wb-goal-row={idx}
										>
											<input
												type="text"
												aria-label={`目标 ${idx + 1} 标题`}
												data-wb-goal-title={idx}
												value={goal.title}
												onChange={(e) =>
													handleUpdateGoal(idx, { title: e.target.value })
												}
												placeholder="目标标题（如：守住渡口账册）"
											/>
											<input
												type="number"
												min={0}
												max={100}
												aria-label={`目标 ${idx + 1} 优先级`}
												data-wb-goal-priority={idx}
												value={goal.priority}
												onChange={(e) =>
													handleUpdateGoal(idx, {
														priority: Number(e.target.value) || 0,
													})
												}
												title="优先级（0-100）"
											/>
											<input
												type="text"
												aria-label={`目标 ${idx + 1} 目标对象`}
												data-wb-goal-target={idx}
												value={goal.target_ref}
												onChange={(e) =>
													handleUpdateGoal(idx, { target_ref: e.target.value })
												}
												placeholder="目标对象（如 character:6）"
											/>
											<input
												type="text"
												aria-label={`目标 ${idx + 1} 放弃条件`}
												data-wb-goal-abandon={idx}
												value={goal.abandon_condition}
												onChange={(e) =>
													handleUpdateGoal(idx, {
														abandon_condition: e.target.value,
													})
												}
												placeholder="放弃条件（如：雇主身亡）"
											/>
											<button
												type="button"
												className="btn btn-ghost btn-small"
												data-wb-goal-remove={idx}
												onClick={() => handleRemoveGoal(idx)}
											>
												删除
											</button>
										</li>
									))}
								</ul>
							) : (
								<p className="field-hint">
									暂未配置长期目标；添加目标后将在首次推演前自动注入角色动机。
								</p>
							)}
						</div>

						<div className="wb-setup-grid">
							<label className="field">
								<span className="field-label">
									初始资源 / 持有物（resources / possession）
								</span>
								<input
									type="text"
									data-wb-resources="1"
									value={resourcesText}
									onChange={(e) => setResourcesText(e.target.value)}
									placeholder="渡口通行令、五十两银票"
								/>
							</label>
							<label className="field">
								<span className="field-label">能力清单（capabilities）</span>
								<input
									type="text"
									data-wb-capabilities="1"
									value={capabilitiesText}
									onChange={(e) => setCapabilitiesText(e.target.value)}
									placeholder="辨识伪印、夜间巡逻、近身格斗"
								/>
							</label>
							<label className="field">
								<span className="field-label">
									行为约束与禁区（constraints）
								</span>
								<input
									type="text"
									data-wb-constraints="1"
									value={constraintsText}
									onChange={(e) => setConstraintsText(e.target.value)}
									placeholder="不得擅离职守、不可主动伤及平民"
								/>
							</label>
						</div>

						<div className="wb-overview-grid">
							<div className="wb-overview-card" data-wb-relations-overview="1">
								<h4>社会关系（作者完整视图 · {relations.length}）</h4>
								{relations.length > 0 ? (
									<ul className="wb-compact-list">
										{relations.map((rel, idx) => {
											const other =
												Number(rel.endpoint_a?.id) === Number(characterId)
													? rel.endpoint_b
													: rel.endpoint_a;
											const isSecret = rel.secrecy === "secret";
											return (
												<li
													key={rel.public_id || idx}
													data-wb-relation-secret={isSecret ? "1" : "0"}
												>
													<strong>{other?.name || "未知对象"}</strong>
													<span>
														{" "}
														·{" "}
														{rel.relation_type?.label_from_focus ||
															rel.relation_type?.forward_label ||
															"关系"}{" "}
														({rel.strength ?? "-"}/5)
													</span>
													{isSecret ? (
														<span className="wb-badge is-secret">秘密关系</span>
													) : (
														<span className="wb-badge">公开</span>
													)}
												</li>
											);
										})}
									</ul>
								) : (
									<p className="field-hint">暂无社会关系记录。</p>
								)}
							</div>

							<div className="wb-overview-card" data-wb-epistemic-overview="1">
								<h4>
									初始认知与误解概览（已知 {knownBeliefs.length} · 误信{" "}
									{misbeliefs.length}）
								</h4>
								{knownBeliefs.length +
									misbeliefs.length +
									suspectedBeliefs.length +
									secondOrderBeliefs.length ===
								0 ? (
									<p className="field-hint">
										暂无初始认知/误信记录，可在视角认知隔离面板配置。
									</p>
								) : (
									<div className="wb-epistemic-groups">
										{knownBeliefs.length > 0 ? (
											<div>
												<span className="wb-badge is-known">已知</span>
												<ul className="wb-compact-list">
													{knownBeliefs.map((b, i) => (
														<li key={`k-${b.id ?? b.fact_key ?? i}`}>
															{formatBeliefLine(b)}
														</li>
													))}
												</ul>
											</div>
										) : null}
										{misbeliefs.length > 0 ? (
											<div>
												<span className="wb-badge is-misbelief">误信</span>
												<ul className="wb-compact-list">
													{misbeliefs.map((b, i) => (
														<li key={`m-${b.id ?? b.fact_key ?? i}`}>
															{formatBeliefLine(b)}
														</li>
													))}
												</ul>
											</div>
										) : null}
										{suspectedBeliefs.length > 0 ? (
											<div>
												<span className="wb-badge">怀疑</span>
												<ul className="wb-compact-list">
													{suspectedBeliefs.map((b, i) => (
														<li key={`s-${b.id ?? b.fact_key ?? i}`}>
															{formatBeliefLine(b)}
														</li>
													))}
												</ul>
											</div>
										) : null}
										{secondOrderBeliefs.length > 0 ? (
											<div>
												<span className="wb-badge">二阶认知</span>
												<ul className="wb-compact-list">
													{secondOrderBeliefs.map((b, i) => (
														<li key={`s2-${b.id ?? b.fact_key ?? i}`}>
															{formatBeliefLine(b)}
														</li>
													))}
												</ul>
											</div>
										) : null}
									</div>
								)}
							</div>
						</div>
					</div>
				)}
			</section>

			<section
				className="wb-mental-section"
				data-mental-state-summary="1"
				aria-label="跨会话长期心智摘要"
			>
				<div className="wb-section-head">
					<div>
						<span className="workbench-kicker">CROSS-SESSION MENTAL STATE</span>
						<h3>跨会话长期心智只读摘要</h3>
					</div>
					<button
						type="button"
						className="btn btn-ghost btn-small"
						data-mental-refresh="1"
						disabled={mentalLoading}
						onClick={loadMentalState}
					>
						{mentalLoading ? "刷新中…" : "刷新心智"}
					</button>
				</div>

				{mentalError ? (
					<div className="workbench-error" role="alert">
						{mentalError}
					</div>
				) : null}

				{mentalLoading && !mentalState ? (
					<p className="field-hint">正在重放跨会话长期心智…</p>
				) : (
					<div className="wb-mental-grid">
						<div className="wb-overview-card" data-mental-active-goals="1">
							<h4>当前有效目标（{activeGoals.length}）</h4>
							{activeGoals.length > 0 ? (
								<ul className="wb-compact-list">
									{activeGoals.map((g, idx) => (
										<li key={g.item_id || idx}>
											<strong>{g.title || g.item_id}</strong>
											<span className="wb-badge">
												优先级 {g.priority ?? 50}
											</span>
											{g.progress != null ? (
												<span className="field-hint">
													{" "}
													· 进度 {g.progress}%
												</span>
											) : null}
										</li>
									))}
								</ul>
							) : (
								<p className="field-hint">暂无有效长期目标。</p>
							)}
						</div>

						<div className="wb-overview-card" data-mental-commitments="1">
							<h4>未完成承诺（{commitments.length}）</h4>
							{commitments.length > 0 ? (
								<ul className="wb-compact-list">
									{commitments.map((c, idx) => {
										const counterpartyName =
											c.counterparty_id != null
												? charNameById.get(String(c.counterparty_id)) ||
													`角色#${c.counterparty_id}`
												: "";
										return (
											<li key={c.commitment_id || idx}>
												<strong>
													{c.title || c.description || c.commitment_id}
												</strong>
												{counterpartyName ? (
													<span> → {counterpartyName}</span>
												) : null}
												{c.due_condition ? (
													<span className="field-hint">
														{" "}
														（到期：{c.due_condition}）
													</span>
												) : null}
											</li>
										);
									})}
								</ul>
							) : (
								<p className="field-hint">暂无未完成承诺。</p>
							)}
						</div>

						<div className="wb-overview-card" data-mental-emotions="1">
							<h4>情绪延续（{emotions.length}）</h4>
							{emotions.length > 0 ? (
								<ul className="wb-compact-list">
									{emotions.map((em, idx) => (
										<li key={em.item_id || idx}>
											<strong>
												{em.emotional_state || em.title || em.item_id}
											</strong>
											{em.description ? <span> — {em.description}</span> : null}
										</li>
									))}
								</ul>
							) : (
								<p className="field-hint">情绪平稳 / 无延续记录。</p>
							)}
						</div>

						<div className="wb-overview-card" data-mental-inactive="1">
							<h4>已失效 / 已完成项（{inactiveItems.length}）</h4>
							{inactiveItems.length > 0 ? (
								<ul className="wb-compact-list">
									{inactiveItems.map((item, idx) => (
										<li
											key={`${item.entity_type || "item"}-${item.item_id || item.commitment_id || idx}`}
										>
											<strong>
												{item.title ||
													item.description ||
													item.item_id ||
													item.commitment_id}
											</strong>{" "}
											<span className="wb-badge">
												{MENTAL_STATUS_LABELS[item.status] || item.status}
											</span>
											{item.auto_transition_reason ? (
												<span className="field-hint">
													{" "}
													（{item.auto_transition_reason}）
												</span>
											) : null}
										</li>
									))}
								</ul>
							) : (
								<p className="field-hint">暂无已失效或已完成项。</p>
							)}
						</div>

						<div
							className="wb-overview-card wb-mental-revisions"
							data-mental-revisions="1"
						>
							<h4>最近计划修订理由（{recentRevisions.length}）</h4>
							{recentRevisions.length > 0 ? (
								<ul className="wb-compact-list">
									{recentRevisions.map((rev, idx) => (
										<li key={rev.id || idx}>
											<span className="wb-badge">
												{PLAN_DECISION_LABELS[rev.decision] || rev.decision}
											</span>{" "}
											<strong>{rev.plan_id || "计划修订"}</strong>：
											{rev.rationale || "无修订说明"}
											{Array.isArray(rev.evidence_refs) &&
											rev.evidence_refs.length > 0 ? (
												<span className="field-hint">
													{" "}
													[证据：{rev.evidence_refs.join("、")}]
												</span>
											) : null}
										</li>
									))}
								</ul>
							) : (
								<p className="field-hint">暂无计划修订记录。</p>
							)}
						</div>
					</div>
				)}
			</section>
		</div>
	);
}
