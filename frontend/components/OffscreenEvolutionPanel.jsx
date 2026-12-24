// Issue #71 离场人物/势力演化分级（primary/secondary/background）、后台事件/线索发现与 A/B 对照工作台
import { useCallback, useEffect, useMemo, useState } from "react";
import {
	compareOffscreenEvolution,
	discoverOffscreenClues,
	listOffscreenClues,
	listOffscreenEvents,
	listOffscreenProfiles,
	listOffscreenWatermarks,
	listWorldEntities,
	runOffscreenEvolution,
	upsertOffscreenProfile,
} from "../lib/world-model-api.js";

const TIER_LABELS = {
	primary: "核心（primary · 高精度逐日）",
	secondary: "次要（secondary · 压缩周期）",
	background: "背景（background · 零LLM规则）",
};

const VISIBILITY_LABELS = {
	hidden: "隐蔽（hidden）",
	clue_only: "仅留线索（clue_only）",
	public: "公开（public）",
};

function fmtUsd(val) {
	const num = Number(val ?? 0);
	if (!Number.isFinite(num)) return "$0.0000";
	return `$${num.toFixed(4)}`;
}

export default function OffscreenEvolutionPanel({
	bookId,
	characters = [],
	branchId = "",
}) {
	const [expanded, setExpanded] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState(null);
	const [notice, setNotice] = useState(null);

	const [factions, setFactions] = useState([]);
	const [locations, setLocations] = useState([]);
	const [profiles, setProfiles] = useState([]);
	const [watermarks, setWatermarks] = useState([]);
	const [events, setEvents] = useState([]);
	const [clues, setClues] = useState([]);

	// Profile form
	const [actorType, setActorType] = useState("faction");
	const [actorId, setActorId] = useState("");
	const [importanceTier, setImportanceTier] = useState("secondary");
	const [profileEnabled, setProfileEnabled] = useState(true);
	const [plansText, setPlansText] = useState("");
	const [resourcesText, setResourcesText] = useState(
		'{"grain": 100, "budget": 500}',
	);

	// Run / Compare form
	const [fromDay, setFromDay] = useState("1");
	const [toDay, setToDay] = useState("30");
	const [scopeKey, setScopeKey] = useState("default");
	const [runEnabled, setRunEnabled] = useState(true);
	const [lastRunResult, setLastRunResult] = useState(null);
	const [compareResult, setCompareResult] = useState(null);

	// Discover form
	const [discoverCharId, setDiscoverCharId] = useState("");
	const [discoverLocationId, setDiscoverLocationId] = useState("");
	const [discoverDay, setDiscoverDay] = useState("30");
	const [discoverResult, setDiscoverResult] = useState(null);

	const loadOffscreenData = useCallback(async () => {
		if (!bookId) return;
		const params = branchId ? { branch_id: branchId } : undefined;
		try {
			const [entRes, profRes, wmRes, evtRes, clueRes] = await Promise.all([
				listWorldEntities(bookId).catch(() => ({ items: [] })),
				listOffscreenProfiles(bookId, params).catch(() => ({ items: [] })),
				listOffscreenWatermarks(bookId, params).catch(() => ({ items: [] })),
				listOffscreenEvents(bookId, params).catch(() => ({ items: [] })),
				listOffscreenClues(bookId, params).catch(() => ({ items: [] })),
			]);
			const allEntities = Array.isArray(entRes?.items)
				? entRes.items
				: Array.isArray(entRes?.entities)
					? entRes.entities
					: [];
			setFactions(
				allEntities.filter(
					(e) =>
						e.entity_type === "faction" ||
						e.entity_type === "organization" ||
						e.entity_type === "group",
				),
			);
			setLocations(
				allEntities.filter(
					(e) => e.entity_type === "location" || e.entity_type === "place",
				),
			);
			setProfiles(Array.isArray(profRes?.items) ? profRes.items : []);
			setWatermarks(Array.isArray(wmRes?.items) ? wmRes.items : []);
			setEvents(Array.isArray(evtRes?.items) ? evtRes.items : []);
			setClues(Array.isArray(clueRes?.items) ? clueRes.items : []);
		} catch (err) {
			setError(err?.message || "加载离场演化数据失败");
		}
	}, [bookId, branchId]);

	useEffect(() => {
		if (expanded) {
			loadOffscreenData();
		}
	}, [expanded, loadOffscreenData]);

	useEffect(() => {
		if (!discoverCharId && characters.length > 0) {
			setDiscoverCharId(String(characters[0].id));
		}
	}, [characters, discoverCharId]);

	const actorOptions = useMemo(
		() => (actorType === "character" ? characters : factions),
		[actorType, characters, factions],
	);

	useEffect(() => {
		if (
			actorOptions.length > 0 &&
			!actorOptions.some((a) => String(a.id) === String(actorId))
		) {
			setActorId(String(actorOptions[0].id));
		}
	}, [actorOptions, actorId]);

	async function handleSaveProfile(ev) {
		ev.preventDefault();
		if (!actorId) {
			setError("请选择要配置的离场角色或势力");
			return;
		}
		let parsedResources = {};
		if (resourcesText.trim()) {
			try {
				parsedResources = JSON.parse(resourcesText);
			} catch {
				setError('资源配置必须是合法 JSON 对象（例如 {"grain": 100}）');
				return;
			}
		}
		const plans = plansText
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.map((title, idx) => ({ id: `plan_${idx + 1}`, title }));

		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			await upsertOffscreenProfile(bookId, {
				actor_type: actorType,
				actor_id: Number(actorId),
				importance_tier: importanceTier,
				offscreen_enabled: profileEnabled,
				plans,
				resources: parsedResources,
				...(branchId ? { branch_id: Number(branchId) } : {}),
			});
			setNotice(
				`已保存 ${actorType === "character" ? "角色" : "势力"} #${actorId} 的离场演化分级（${importanceTier}）。`,
			);
			await loadOffscreenData();
		} catch (err) {
			setError(err?.message || "保存离场配置失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleRunOffscreen() {
		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			const res = await runOffscreenEvolution(bookId, {
				fromDay: Number(fromDay) || 1,
				toDay: Number(toDay) || 30,
				scopeKey: scopeKey.trim() || "default",
				offscreenEnabled: runEnabled,
				...(branchId ? { branchId: Number(branchId) } : {}),
			});
			setLastRunResult(res || null);
			if (res?.skipped_by_watermark) {
				setNotice("该时间窗口已由水印记录完成，本次跳过重复推进（幂等保护）。");
			} else if (res?.offscreen_enabled === false) {
				setNotice("后台演化已关闭，本次未执行离场推进（0 次 LLM 调用）。");
			} else {
				setNotice(
					`离场推进完成：生成 ${res?.events?.length ?? 0} 条后台事件、${res?.clues?.length ?? 0} 条可见线索（LLM 调用 ${res?.llm_calls ?? 0} 次，预估 ${fmtUsd(res?.estimated_cost_usd)}）。`,
				);
			}
			await loadOffscreenData();
		} catch (err) {
			setError(err?.message || "触发离场演化推进失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleDiscoverClues(ev) {
		ev.preventDefault();
		if (!discoverCharId) {
			setError("请选择回场发现线索的角色");
			return;
		}
		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			const res = await discoverOffscreenClues(bookId, {
				characterId: Number(discoverCharId),
				...(discoverLocationId
					? { locationId: Number(discoverLocationId) }
					: {}),
				currentDay: Number(discoverDay) || Number(toDay) || 30,
				...(branchId ? { branchId: Number(branchId) } : {}),
			});
			setDiscoverResult(res || null);
			setNotice(
				`主角回场线索发现完成：新发现 ${res?.discovered_count ?? 0} 条可见线索并同步更新主角认知（隐蔽事件保持隔离）。`,
			);
			await loadOffscreenData();
		} catch (err) {
			setError(err?.message || "执行线索发现失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleCompareAB() {
		setBusy(true);
		setError(null);
		try {
			const res = await compareOffscreenEvolution(bookId, {
				fromDay: Number(fromDay) || 1,
				toDay: Number(toDay) || 30,
				scopeKey: scopeKey.trim() || "compare",
				...(branchId ? { branchId: Number(branchId) } : {}),
			});
			setCompareResult(res || null);
		} catch (err) {
			setError(err?.message || "执行 A/B 对照评估失败");
		} finally {
			setBusy(false);
		}
	}

	return (
		<section
			className="director-offscreen-panel studio-card"
			data-offscreen-panel="1"
			aria-label="离场人物与势力演化工作台"
		>
			<div className="studio-detail-head">
				<div>
					<span className="workbench-kicker">
						OFFSCREEN EVOLUTION · LOD TIERS · A/B COST EVAL
					</span>
					<h3>离场人物/势力演化与 A/B 对照工作台</h3>
				</div>
				<div className="studio-row-actions">
					{expanded ? (
						<button
							type="button"
							className="btn btn-ghost btn-small"
							onClick={loadOffscreenData}
							disabled={busy}
						>
							刷新数据
						</button>
					) : null}
					<button
						type="button"
						className="btn btn-outline btn-small"
						data-offscreen-toggle="1"
						aria-expanded={expanded}
						onClick={() => setExpanded((v) => !v)}
					>
						{expanded ? "收起离场工作台" : "展开离场演化与 A/B 对照"}
					</button>
				</div>
			</div>

			{expanded ? (
				<div className="offscreen-body" data-offscreen-body="1">
					{error ? (
						<div className="workbench-error" role="alert">
							{error}
						</div>
					) : null}
					{notice ? (
						<div className="studio-notice" role="status">
							{notice}
						</div>
					) : null}

					{/* 1. 角色/势力重要性分级与计划/资源配置 */}
					<form className="offscreen-subsection" onSubmit={handleSaveProfile}>
						<h4>1. 角色 / 势力重要性分级（Importance Tiers）</h4>
						<div className="director-inline-fields">
							<label className="director-field">
								<span>对象类型</span>
								<select
									aria-label="离场对象类型"
									data-offscreen-actor-type="1"
									value={actorType}
									onChange={(e) => setActorType(e.target.value)}
								>
									<option value="faction">势力实体（faction）</option>
									<option value="character">角色（character）</option>
								</select>
							</label>
							<label className="director-field">
								<span>目标对象</span>
								<select
									aria-label="离场目标对象"
									data-offscreen-actor-id="1"
									value={actorId}
									onChange={(e) => setActorId(e.target.value)}
								>
									<option value="">选择对象…</option>
									{actorOptions.map((item) => (
										<option key={item.id} value={String(item.id)}>
											{item.name} (#{item.id})
										</option>
									))}
								</select>
							</label>
							<label className="director-field">
								<span>重要性分级</span>
								<select
									aria-label="重要性分级"
									data-offscreen-tier="1"
									value={importanceTier}
									onChange={(e) => setImportanceTier(e.target.value)}
								>
									{Object.entries(TIER_LABELS).map(([k, label]) => (
										<option key={k} value={k}>
											{label}
										</option>
									))}
								</select>
							</label>
							<label className="director-checkbox">
								<input
									type="checkbox"
									data-offscreen-profile-enabled="1"
									checked={profileEnabled}
									onChange={(e) => setProfileEnabled(e.target.checked)}
								/>
								<span>启用离场演化</span>
							</label>
						</div>
						<div className="director-inline-fields">
							<label className="director-field">
								<span>活跃计划（每行一条）</span>
								<textarea
									rows={2}
									data-offscreen-plans="1"
									placeholder="例如：采购军粮\n封锁渡口商路"
									value={plansText}
									onChange={(e) => setPlansText(e.target.value)}
								/>
							</label>
							<label className="director-field">
								<span>数值资源（JSON）</span>
								<textarea
									rows={2}
									data-offscreen-resources="1"
									value={resourcesText}
									onChange={(e) => setResourcesText(e.target.value)}
								/>
							</label>
						</div>
						<button
							type="submit"
							className="btn btn-primary btn-small"
							data-offscreen-save-profile="1"
							disabled={busy || !actorId}
						>
							保存离场配置
						</button>

						{profiles.length > 0 ? (
							<ul className="wb-compact-list" data-offscreen-profile-list="1">
								{profiles.map((p) => (
									<li key={p.id} data-offscreen-profile-item={p.id}>
										<strong>
											[{p.actor_type}] #{p.actor_id}
										</strong>{" "}
										<span
											className={`studio-badge is-tier-${p.importance_tier}`}
										>
											{p.importance_tier}
										</span>{" "}
										<span className="studio-badge">
											{p.offscreen_enabled ? "离场开启" : "离场关闭"}
										</span>{" "}
										<span className="field-hint">
											计划 {(p.plans || []).length} 项 · 资源{" "}
											<code>{JSON.stringify(p.resources || {})}</code> · 水印
											Day {p.last_tick_day ?? 0}
										</span>
									</li>
								))}
							</ul>
						) : (
							<p className="field-hint">尚未配置离场演化档案。</p>
						)}
					</form>

					{/* 2. 触发离场推进 & A/B 对照 */}
					<div className="offscreen-subsection">
						<h4>2. 离场时间窗口推进与 A/B 成本对照</h4>
						<div className="director-inline-fields">
							<label className="director-field">
								<span>起始日（fromDay）</span>
								<input
									type="number"
									min="1"
									data-offscreen-from-day="1"
									value={fromDay}
									onChange={(e) => setFromDay(e.target.value)}
								/>
							</label>
							<label className="director-field">
								<span>结束日（toDay）</span>
								<input
									type="number"
									min="1"
									data-offscreen-to-day="1"
									value={toDay}
									onChange={(e) => setToDay(e.target.value)}
								/>
							</label>
							<label className="director-field">
								<span>窗口作用域（scopeKey）</span>
								<input
									type="text"
									data-offscreen-scope="1"
									value={scopeKey}
									onChange={(e) => setScopeKey(e.target.value)}
								/>
							</label>
							<label className="director-checkbox">
								<input
									type="checkbox"
									data-offscreen-run-enabled="1"
									checked={runEnabled}
									onChange={(e) => setRunEnabled(e.target.checked)}
								/>
								<span>开启后台演化</span>
							</label>
						</div>
						<div className="studio-row-actions">
							<button
								type="button"
								className="btn btn-primary btn-small"
								data-offscreen-run-btn="1"
								disabled={busy}
								onClick={handleRunOffscreen}
							>
								触发离场推进
							</button>
							<button
								type="button"
								className="btn btn-outline btn-small"
								data-offscreen-compare-btn="1"
								disabled={busy}
								onClick={handleCompareAB}
							>
								运行开启/关闭 A/B 对照（只读回滚沙盒）
							</button>
						</div>

						{lastRunResult ? (
							<div className="studio-detail-box" data-offscreen-run-result="1">
								<strong>
									最近推进结果（Day {lastRunResult.from_day} → Day{" "}
									{lastRunResult.to_day}）
								</strong>
								<div className="studio-row-actions">
									<span className="studio-badge">
										事件：{(lastRunResult.events || []).length}
									</span>
									<span className="studio-badge">
										线索：{(lastRunResult.clues || []).length}
									</span>
									<span className="studio-badge">
										LLM 调用：{lastRunResult.llm_calls ?? 0}
									</span>
									<span className="studio-badge">
										预估费用：{fmtUsd(lastRunResult.estimated_cost_usd)}
									</span>
									{lastRunResult.skipped_by_watermark ? (
										<span className="studio-badge">水印幂等跳过</span>
									) : null}
								</div>
							</div>
						) : null}

						{compareResult ? (
							<div
								className="offscreen-ab-grid"
								data-offscreen-compare-result="1"
							>
								<div className="offscreen-ab-card">
									<h5>开启后台演化（Enabled）</h5>
									<p>
										事件：{compareResult.enabled?.event_count ?? 0} · 线索：
										{compareResult.enabled?.clue_count ?? 0}
									</p>
									<p>
										LLM 调用：{compareResult.enabled?.llm_calls ?? 0} ·
										预估费用：
										{fmtUsd(compareResult.enabled?.estimated_cost_usd)}
									</p>
								</div>
								<div className="offscreen-ab-card">
									<h5>关闭后台演化（Disabled）</h5>
									<p>
										事件：{compareResult.disabled?.event_count ?? 0} · 线索：
										{compareResult.disabled?.clue_count ?? 0}
									</p>
									<p>
										LLM 调用：{compareResult.disabled?.llm_calls ?? 0} ·
										预估费用：
										{fmtUsd(compareResult.disabled?.estimated_cost_usd)}
									</p>
								</div>
								<div className="offscreen-ab-card is-delta">
									<h5>A/B 差异摘要（Delta）</h5>
									<p>
										新增事件：+{compareResult.delta?.event_count_diff ?? 0} ·
										新增线索：+
										{compareResult.delta?.clue_count_diff ?? 0}
									</p>
									<p>
										LLM 增量：+{compareResult.delta?.llm_calls_diff ?? 0} ·
										费用增量：+
										{fmtUsd(compareResult.delta?.estimated_cost_usd_diff)}
									</p>
								</div>
							</div>
						) : null}

						{watermarks.length > 0 ? (
							<div className="field-hint" data-offscreen-watermarks="1">
								已提交水印：
								{watermarks
									.map(
										(w) =>
											`${w.scope_key}: Day ${w.last_processed_day} (Event #${w.last_event_id ?? "-"})`,
									)
									.join(" · ")}
							</div>
						) : null}
					</div>

					{/* 3. 后台事件、可见线索与主角回场线索发现 */}
					<div className="offscreen-subsection">
						<h4>
							3. 后台事件（{events.length}）与可见线索发现（{clues.length}）
						</h4>
						<form
							className="director-inline-fields"
							onSubmit={handleDiscoverClues}
						>
							<label className="director-field">
								<span>回场角色</span>
								<select
									aria-label="回场发现线索角色"
									data-offscreen-discover-char="1"
									value={discoverCharId}
									onChange={(e) => setDiscoverCharId(e.target.value)}
								>
									<option value="">选择角色…</option>
									{characters.map((c) => (
										<option key={c.id} value={String(c.id)}>
											{c.name}
										</option>
									))}
								</select>
							</label>
							<label className="director-field">
								<span>回场地点（可选）</span>
								<select
									aria-label="回场地点"
									data-offscreen-discover-loc="1"
									value={discoverLocationId}
									onChange={(e) => setDiscoverLocationId(e.target.value)}
								>
									<option value="">全部地点</option>
									{locations.map((loc) => (
										<option key={loc.id} value={String(loc.id)}>
											{loc.name}
										</option>
									))}
								</select>
							</label>
							<label className="director-field">
								<span>回场故事日</span>
								<input
									type="number"
									min="1"
									data-offscreen-discover-day="1"
									value={discoverDay}
									onChange={(e) => setDiscoverDay(e.target.value)}
								/>
							</label>
							<div className="director-field">
								<span>操作</span>
								<button
									type="submit"
									className="btn btn-outline btn-small"
									data-offscreen-discover-btn="1"
									disabled={busy || !discoverCharId}
								>
									触发主角回场线索发现
								</button>
							</div>
						</form>

						{discoverResult ? (
							<div
								className="studio-detail-box"
								data-offscreen-discover-result="1"
							>
								<strong>
									已为角色 #{discoverResult.character_id} 发现{" "}
									{discoverResult.discovered_count ?? 0} 条线索
								</strong>
							</div>
						) : null}

						<div className="offscreen-lists-grid">
							<div>
								<h5>后台演化事件（{events.length}）</h5>
								{events.length === 0 ? (
									<p className="field-hint">暂无后台事件。</p>
								) : (
									<ul
										className="wb-compact-list"
										data-offscreen-events-list="1"
									>
										{events.map((ev) => (
											<li key={ev.id}>
												<strong>Day {ev.occurred_day}</strong> · [
												{ev.actor_type}#{ev.actor_id}]{" "}
												<span className="studio-badge">
													{VISIBILITY_LABELS[ev.visibility] || ev.visibility}
												</span>{" "}
												<span>{ev.summary}</span>
											</li>
										))}
									</ul>
								)}
							</div>
							<div>
								<h5>可见线索（{clues.length}）</h5>
								{clues.length === 0 ? (
									<p className="field-hint">暂无可见线索。</p>
								) : (
									<ul className="wb-compact-list" data-offscreen-clues-list="1">
										{clues.map((cl) => (
											<li key={cl.id}>
												<strong>线索 #{cl.id}</strong>：{cl.clue_text}{" "}
												<span className="field-hint">
													{Array.isArray(cl.discovered_by) &&
													cl.discovered_by.length > 0
														? `已被角色 #${cl.discovered_by.join(", #")} 发现`
														: "尚未被发现"}
												</span>
											</li>
										))}
									</ul>
								)}
							</div>
						</div>
					</div>
				</div>
			) : null}
		</section>
	);
}
