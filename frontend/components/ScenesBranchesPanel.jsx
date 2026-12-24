// 场景、时间线分支与双时态台账面板（Scenes, Branches & Temporal Ledger）：
// 对接 /api/books/:bookId/scenes、/api/books/:bookId/branches 与 /api/books/:bookId/ledger/as-of，
// 支持场景编排、What-if 分支创建/切换/对比/晋升/归档，以及按章节/场景/故事时序/分支回放历史世界状态。
import { useEffect, useState } from "react";
import { getApp } from "../lib/app-runtime.js";
import {
	archiveBranch,
	createBranch,
	createScene,
	deleteScene,
	getAsOfState,
	getBranchDiff,
	listBranches,
	listScenes,
	promoteBranchEvents,
} from "../lib/world-model-api.js";
import {
	getNarrativeScope,
	setNarrativeScope,
	subscribeNarrativeScope,
} from "../lib/writing-prefs.js";

function fmtStateValue(val) {
	if (val === null || val === undefined || val === "") return "（空）";
	if (typeof val === "object") return JSON.stringify(val);
	return String(val);
}

export default function ScenesBranchesPanel({ bookId }) {
	const [chapters, setChapters] = useState([]);
	const [characters, setCharacters] = useState([]);
	const [scenes, setScenes] = useState([]);
	const [branches, setBranches] = useState([]);
	const [orderBy, setOrderBy] = useState("narrative");
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState(null);
	const [notice, setNotice] = useState(null);
	const [busy, setBusy] = useState(false);

	// 新建场景表单
	const [sceneTitle, setSceneTitle] = useState("");
	const [sceneChapterId, setSceneChapterId] = useState("");
	const [scenePovId, setScenePovId] = useState("");
	const [sceneLocation, setSceneLocation] = useState("");
	const [sceneStoryTime, setSceneStoryTime] = useState("");
	const [sceneTimeLabel, setSceneTimeLabel] = useState("");

	// 新建分支表单
	const [branchName, setBranchName] = useState("");
	const [branchDesc, setBranchDesc] = useState("");
	const [forkChapterId, setForkChapterId] = useState("");

	// 活跃游标与 As-Of 快照（与共享写作叙事范围双向同步）
	const initialScope = getNarrativeScope(bookId);
	const [activeBranchId, setActiveBranchId] = useState(
		initialScope.branchId != null ? String(initialScope.branchId) : "",
	);
	const [asOfChapterId, setAsOfChapterId] = useState("");
	const [asOfSceneId, setAsOfSceneId] = useState(
		initialScope.sceneId != null ? String(initialScope.sceneId) : "",
	);
	const [asOfStoryTime, setAsOfStoryTime] = useState("");
	const [asOfState, setAsOfState] = useState(null);
	const [asOfLoading, setAsOfLoading] = useState(false);
	const [branchDiff, setBranchDiff] = useState(null);
	const [selectedDiffEventIds, setSelectedDiffEventIds] = useState([]);

	function selectSharedBranch(nextVal) {
		const str = nextVal ? String(nextVal) : "";
		setActiveBranchId(str);
		if (bookId != null) {
			setNarrativeScope(bookId, { branchId: str ? Number(str) : null });
		}
	}

	function selectSharedScene(nextVal, sceneObj) {
		const str = nextVal ? String(nextVal) : "";
		setAsOfSceneId(str);
		if (bookId != null) {
			const match =
				sceneObj ||
				(str ? scenes.find((s) => String(s.id) === String(str)) : null);
			const patch =
				str && match?.pov_character_id
					? {
							sceneId: Number(str),
							viewerCharacterId: Number(match.pov_character_id),
							povCharacterId: Number(match.pov_character_id),
							epistemicMode: "pov",
						}
					: { sceneId: str ? Number(str) : null };
			setNarrativeScope(bookId, patch);
		}
	}

	useEffect(() => {
		const syncFromShared = () => {
			const sc = getNarrativeScope(bookId);
			setActiveBranchId(sc.branchId != null ? String(sc.branchId) : "");
			setAsOfSceneId(sc.sceneId != null ? String(sc.sceneId) : "");
		};
		syncFromShared();
		return subscribeNarrativeScope(syncFromShared);
	}, [bookId]);

	async function loadAll(aliveRef) {
		if (!bookId) return;
		setLoading(true);
		setError(null);
		try {
			const app = getApp();
			const [chRes, charRes, scRes, brRes] = await Promise.all([
				app
					.api("GET", `/api/books/${encodeURIComponent(bookId)}/chapters`)
					.catch(() => ({ chapters: [] })),
				app
					.api(
						"GET",
						`/api/books/${encodeURIComponent(bookId)}/characters?limit=100`,
					)
					.catch(() => ({ characters: [] })),
				listScenes(
					bookId,
					orderBy === "story_time" ? { order_by: "story_time" } : undefined,
				),
				listBranches(bookId),
			]);
			if (aliveRef && !aliveRef.alive) return;
			const chList = chRes?.chapters || chRes?.items || [];
			setChapters(chList);
			setCharacters(charRes?.characters || charRes?.items || []);
			setScenes(scRes?.items || []);
			setBranches(brRes?.items || []);
			setSceneChapterId(
				(prev) => prev || (chList[0] ? String(chList[0].id) : ""),
			);
		} catch (err) {
			if (aliveRef && !aliveRef.alive) return;
			setError(err?.message || "加载场景与时间线分支失败");
		} finally {
			if (!aliveRef || aliveRef.alive) setLoading(false);
		}
	}

	// biome-ignore lint/correctness/useExhaustiveDependencies: bookId 或排序方式变化时重载场景与分支
	useEffect(() => {
		const ref = { alive: true };
		loadAll(ref);
		return () => {
			ref.alive = false;
		};
	}, [bookId, orderBy]);

	async function loadAsOfSnapshot(overrides = {}) {
		if (!bookId) return;
		setAsOfLoading(true);
		setError(null);
		try {
			const query = {
				as_of_chapter:
					overrides.as_of_chapter !== undefined
						? overrides.as_of_chapter
						: asOfChapterId,
				as_of_scene:
					overrides.as_of_scene !== undefined
						? overrides.as_of_scene
						: asOfSceneId,
				as_of_story_time:
					overrides.as_of_story_time !== undefined
						? overrides.as_of_story_time
						: asOfStoryTime,
				branch_id:
					overrides.branch_id !== undefined
						? overrides.branch_id
						: activeBranchId,
			};
			const res = await getAsOfState(bookId, query);
			setAsOfState(res?.state || null);
		} catch (err) {
			setError(err?.message || "查询双时态快照失败");
		} finally {
			setAsOfLoading(false);
		}
	}

	// biome-ignore lint/correctness/useExhaustiveDependencies: 初始进入或切换活跃分支时自动拉取 as-of 快照
	useEffect(() => {
		if (!bookId) return;
		loadAsOfSnapshot({ branch_id: activeBranchId });
	}, [bookId, activeBranchId]);

	async function handleCreateScene(ev) {
		ev.preventDefault();
		if (!sceneChapterId || !sceneTitle.trim()) return;
		setBusy(true);
		setError(null);
		try {
			await createScene(bookId, {
				chapter_id: Number(sceneChapterId),
				title: sceneTitle.trim(),
				pov_character_id: scenePovId ? Number(scenePovId) : undefined,
				location_label: sceneLocation.trim() || undefined,
				story_time_order:
					sceneStoryTime !== "" ? Number(sceneStoryTime) : undefined,
				story_time_label: sceneTimeLabel.trim() || undefined,
			});
			setSceneTitle("");
			setSceneLocation("");
			setSceneStoryTime("");
			setSceneTimeLabel("");
			setNotice("场景已创建。");
			await loadAll();
		} catch (err) {
			setError(err?.message || "创建场景失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleDeleteScene(sceneId) {
		setBusy(true);
		setError(null);
		try {
			await deleteScene(bookId, sceneId);
			setScenes((prev) => prev.filter((s) => s.id !== sceneId));
			if (String(asOfSceneId) === String(sceneId)) selectSharedScene("");
			setNotice(`已删除场景 #${sceneId}。`);
		} catch (err) {
			setError(err?.message || "删除场景失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleCreateBranch(ev) {
		ev.preventDefault();
		if (!branchName.trim()) return;
		setBusy(true);
		setError(null);
		try {
			const res = await createBranch(bookId, {
				name: branchName.trim(),
				description: branchDesc.trim(),
				fork_chapter_id: forkChapterId ? Number(forkChapterId) : undefined,
			});
			setBranchName("");
			setBranchDesc("");
			setNotice(`已创建 What-if 分支「${res?.branch?.name || branchName}」。`);
			await loadAll();
			if (res?.branch?.id) selectSharedBranch(String(res.branch.id));
		} catch (err) {
			setError(err?.message || "创建时间线分支失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleArchiveBranch(branchId) {
		setBusy(true);
		setError(null);
		try {
			await archiveBranch(bookId, branchId);
			if (String(activeBranchId) === String(branchId)) selectSharedBranch("");
			setNotice(`已归档分支 #${branchId}。`);
			await loadAll();
		} catch (err) {
			setError(err?.message || "归档分支失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleInspectBranchDiff(branchId) {
		setBusy(true);
		setError(null);
		try {
			const res = await getBranchDiff(bookId, branchId);
			const diff = res?.diff || res;
			setBranchDiff({ branchId, diff });
			const deltaList = diff?.delta_events || diff?.events || [];
			setSelectedDiffEventIds(
				Array.isArray(deltaList)
					? deltaList.filter((ev) => ev?.id != null).map((ev) => ev.id)
					: [],
			);
		} catch (err) {
			setError(err?.message || "获取分支差异失败");
		} finally {
			setBusy(false);
		}
	}

	async function handlePromoteBranch(branchId, explicitEventIds = null) {
		setBusy(true);
		setError(null);
		try {
			const payload =
				Array.isArray(explicitEventIds) && explicitEventIds.length > 0
					? { event_ids: explicitEventIds }
					: {};
			await promoteBranchEvents(bookId, branchId, payload);
			setNotice(
				payload.event_ids
					? `分支 #${branchId} 的 ${payload.event_ids.length} 条选定事件已晋升为待审提案。`
					: `分支 #${branchId} 的增量事件已晋升为待审提案。`,
			);
			await loadAll();
		} catch (err) {
			setError(err?.message || "晋升分支事件失败");
		} finally {
			setBusy(false);
		}
	}

	const diffDeltaEvents = Array.isArray(branchDiff?.diff?.delta_events)
		? branchDiff.diff.delta_events
		: Array.isArray(branchDiff?.diff?.events)
			? branchDiff.diff.events
			: [];
	const proposalReviewHref = bookId
		? `#/book/${encodeURIComponent(bookId)}/workbench/proposals?source_type=branch_promotion`
		: "#/workbench/proposals";

	return (
		<section className="studio-panel" aria-label="场景、分支与双时态台账">
			<header className="studio-panel-head">
				<div>
					<span className="workbench-kicker">
						SCENES · BRANCHES · BI-TEMPORAL LEDGER
					</span>
					<h2>场景编排、时间线分支与历史状态回放</h2>
				</div>
				<div className="studio-row-actions">
					<a
						href={proposalReviewHref}
						className="btn btn-outline btn-small"
						data-open-proposal-review="1"
					>
						前往提案评审台
					</a>
					<button
						type="button"
						className={`world-cat-pill${orderBy === "narrative" ? " active" : ""}`}
						data-scene-order="narrative"
						onClick={() => setOrderBy("narrative")}
					>
						叙事顺序
					</button>
					<button
						type="button"
						className={`world-cat-pill${orderBy === "story_time" ? " active" : ""}`}
						data-scene-order="story_time"
						onClick={() => setOrderBy("story_time")}
					>
						故事时序
					</button>
				</div>
			</header>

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

			{loading ? (
				<div className="workbench-loading">正在加载场景与时间线分支…</div>
			) : (
				<>
					<div className="studio-two-col">
						<div className="studio-card">
							<h3>场景列表（{scenes.length}）</h3>
							<form className="studio-inline-form" onSubmit={handleCreateScene}>
								<select
									aria-label="场景所属章节"
									data-scene-chapter="1"
									value={sceneChapterId}
									onChange={(e) => setSceneChapterId(e.target.value)}
								>
									<option value="">选择章节…</option>
									{chapters.map((ch) => (
										<option key={ch.id} value={String(ch.id)}>
											{ch.title || `章节 #${ch.id}`}
										</option>
									))}
								</select>
								<input
									type="text"
									data-scene-title-input="1"
									placeholder="场景标题"
									value={sceneTitle}
									onChange={(e) => setSceneTitle(e.target.value)}
								/>
								<select
									aria-label="场景 POV 角色"
									value={scenePovId}
									onChange={(e) => setScenePovId(e.target.value)}
								>
									<option value="">POV 角色（可选）</option>
									{characters.map((c) => (
										<option key={c.id} value={String(c.id)}>
											{c.name}
										</option>
									))}
								</select>
								<input
									type="text"
									placeholder="地点（可选）"
									value={sceneLocation}
									onChange={(e) => setSceneLocation(e.target.value)}
								/>
								<input
									type="number"
									placeholder="故事时序数值"
									value={sceneStoryTime}
									onChange={(e) => setSceneStoryTime(e.target.value)}
								/>
								<input
									type="text"
									placeholder="时间标签（如：第三夜）"
									value={sceneTimeLabel}
									onChange={(e) => setSceneTimeLabel(e.target.value)}
								/>
								<button
									type="submit"
									className="btn btn-primary btn-small"
									data-scene-create="1"
									disabled={busy || !sceneChapterId || !sceneTitle.trim()}
								>
									+ 新建场景
								</button>
							</form>

							{scenes.length === 0 ? (
								<div className="workbench-empty-card">暂无场景记录。</div>
							) : (
								<ul className="studio-rule-list">
									{scenes.map((sc) => (
										<li
											key={sc.id}
											data-scene-item={sc.id}
											className="studio-rule-item"
										>
											<div>
												<strong>{sc.title || `场景 #${sc.id}`}</strong>
												<div className="studio-meta-row">
													<span>
														{sc.chapter_title || `章 #${sc.chapter_id}`}
													</span>
													{sc.pov_character_name ? (
														<span className="studio-badge">
															POV: {sc.pov_character_name}
														</span>
													) : null}
													{sc.location_entity_name || sc.location_label ? (
														<span className="studio-badge">
															{sc.location_entity_name || sc.location_label}
														</span>
													) : null}
													{sc.story_time_order != null ? (
														<span className="studio-badge">
															T={sc.story_time_order}
															{sc.story_time_label
																? ` (${sc.story_time_label})`
																: ""}
														</span>
													) : null}
												</div>
											</div>
											<div className="studio-row-actions">
												<button
													type="button"
													className="btn btn-outline btn-small"
													data-scene-inspect={sc.id}
													onClick={() => {
														selectSharedScene(String(sc.id), sc);
														loadAsOfSnapshot({ as_of_scene: String(sc.id) });
													}}
												>
													以此回放
												</button>
												<button
													type="button"
													className="btn btn-ghost btn-small"
													data-scene-delete={sc.id}
													disabled={busy}
													onClick={() => handleDeleteScene(sc.id)}
												>
													删除
												</button>
											</div>
										</li>
									))}
								</ul>
							)}
						</div>

						<div className="studio-card">
							<h3>时间线分支（{branches.length}）</h3>
							<form
								className="studio-inline-form"
								onSubmit={handleCreateBranch}
							>
								<input
									type="text"
									data-branch-name-input="1"
									placeholder="分支名称（如：假如渡口突围失败）"
									value={branchName}
									onChange={(e) => setBranchName(e.target.value)}
								/>
								<input
									type="text"
									data-branch-desc-input="1"
									placeholder="分支假设说明"
									value={branchDesc}
									onChange={(e) => setBranchDesc(e.target.value)}
								/>
								<select
									aria-label="分叉章节"
									value={forkChapterId}
									onChange={(e) => setForkChapterId(e.target.value)}
								>
									<option value="">从最新正典分叉</option>
									{chapters.map((ch) => (
										<option key={ch.id} value={String(ch.id)}>
											分叉点：{ch.title || `章节 #${ch.id}`}
										</option>
									))}
								</select>
								<button
									type="submit"
									className="btn btn-primary btn-small"
									data-branch-create="1"
									disabled={busy || !branchName.trim()}
								>
									+ 创建分支
								</button>
							</form>

							<div className="studio-branch-switcher">
								<button
									type="button"
									data-branch-select="canon"
									className={`world-cat-pill${activeBranchId === "" ? " active" : ""}`}
									onClick={() => selectSharedBranch("")}
								>
									正典主线
								</button>
								{branches.map((br) => (
									<button
										key={br.id}
										type="button"
										data-branch-select={br.id}
										className={`world-cat-pill${String(activeBranchId) === String(br.id) ? " active" : ""}`}
										onClick={() => selectSharedBranch(String(br.id))}
									>
										{br.name} ({br.status})
									</button>
								))}
							</div>

							{branches.length === 0 ? (
								<div className="workbench-empty-card">
									暂无 What-if 时间线分支。
								</div>
							) : (
								<ul className="studio-rule-list">
									{branches.map((br) => (
										<li
											key={br.id}
											data-branch-item={br.id}
											className="studio-rule-item"
										>
											<div>
												<strong>{br.name}</strong>
												<div className="studio-meta-row">
													<span className="studio-badge">{br.status}</span>
													<span>增量事件 {br.delta_event_count || 0}</span>
													<span>遮蔽正典 {br.tombstone_count || 0}</span>
												</div>
												{br.description ? <p>{br.description}</p> : null}
											</div>
											<div className="studio-row-actions">
												<button
													type="button"
													className="btn btn-outline btn-small"
													data-branch-diff={br.id}
													disabled={busy}
													onClick={() => handleInspectBranchDiff(br.id)}
												>
													对比差异
												</button>
												{br.status === "active" ? (
													<>
														<button
															type="button"
															className="btn btn-primary btn-small"
															data-branch-promote={br.id}
															disabled={busy}
															onClick={() => handlePromoteBranch(br.id)}
														>
															晋升提案
														</button>
														<button
															type="button"
															className="btn btn-ghost btn-small"
															data-branch-archive={br.id}
															disabled={busy}
															onClick={() => handleArchiveBranch(br.id)}
														>
															归档
														</button>
													</>
												) : null}
											</div>
										</li>
									))}
								</ul>
							)}

							{branchDiff ? (
								<div className="studio-detail-box" data-branch-diff-box="1">
									<div className="studio-detail-head">
										<h4>分支 #{branchDiff.branchId} 与正典差异</h4>
										{diffDeltaEvents.length > 0 ? (
											<button
												type="button"
												className="btn btn-primary btn-small"
												data-branch-promote-selected="1"
												disabled={busy || selectedDiffEventIds.length === 0}
												onClick={() =>
													handlePromoteBranch(
														branchDiff.branchId,
														selectedDiffEventIds,
													)
												}
											>
												晋升所选事件（{selectedDiffEventIds.length}）
											</button>
										) : null}
									</div>
									{diffDeltaEvents.length > 0 ? (
										<ul className="studio-kv-list">
											{diffDeltaEvents.map((ev, idx) => (
												<li key={ev.id ?? idx}>
													{ev.id != null ? (
														<label>
															<input
																type="checkbox"
																data-diff-event-select={ev.id}
																checked={selectedDiffEventIds.includes(ev.id)}
																onChange={() =>
																	setSelectedDiffEventIds((prev) =>
																		prev.includes(ev.id)
																			? prev.filter((id) => id !== ev.id)
																			: [...prev, ev.id],
																	)
																}
															/>{" "}
															<strong>
																{ev.title || ev.summary || `事件 #${ev.id}`}
															</strong>
														</label>
													) : (
														<strong>
															{ev.title || ev.summary || `事件 #${idx + 1}`}
														</strong>
													)}
												</li>
											))}
										</ul>
									) : null}
									<pre className="studio-json-preview">
										{JSON.stringify(branchDiff.diff, null, 2)}
									</pre>
								</div>
							) : null}
						</div>
					</div>

					<section
						className="studio-card studio-as-of-box"
						aria-label="双时态历史状态回放"
					>
						<div className="studio-detail-head">
							<div>
								<h3>双时态历史状态回放（As-Of Temporal Ledger）</h3>
								<p className="field-hint">
									按章节、场景、故事时序或所选分支重放历史世界状态。
								</p>
							</div>
							<button
								type="button"
								className="btn btn-primary btn-small"
								data-asof-query="1"
								disabled={asOfLoading}
								onClick={() => loadAsOfSnapshot()}
							>
								{asOfLoading ? "回放中…" : "查询历史快照"}
							</button>
						</div>

						<div className="studio-inline-form">
							<select
								aria-label="回放截止章节"
								data-asof-chapter="1"
								value={asOfChapterId}
								onChange={(e) => setAsOfChapterId(e.target.value)}
							>
								<option value="">全部章节（最新）</option>
								{chapters.map((ch) => (
									<option key={ch.id} value={String(ch.id)}>
										截至：{ch.title || `章节 #${ch.id}`}
									</option>
								))}
							</select>
							<select
								aria-label="回放截止场景"
								data-asof-scene="1"
								value={asOfSceneId}
								onChange={(e) => selectSharedScene(e.target.value)}
							>
								<option value="">不按场景截断</option>
								{scenes.map((sc) => (
									<option key={sc.id} value={String(sc.id)}>
										场景：{sc.title || `#${sc.id}`}
									</option>
								))}
							</select>
							<input
								type="number"
								data-asof-story-time="1"
								placeholder="故事时序截断点（如 10）"
								value={asOfStoryTime}
								onChange={(e) => setAsOfStoryTime(e.target.value)}
							/>
						</div>

						{asOfState ? (
							<div className="studio-asof-result" data-asof-snapshot="1">
								<div className="studio-meta-row">
									<span className="studio-badge">模式：{asOfState.mode}</span>
									<span className="studio-badge">
										重放事件：{asOfState.event_count ?? 0}
									</span>
									{asOfState.cutoff?.branch_id ? (
										<span className="studio-badge">
											分支 #{asOfState.cutoff.branch_id}
										</span>
									) : (
										<span className="studio-badge">正典主线</span>
									)}
								</div>
								<div className="studio-three-col">
									<div>
										<h4>人物状态（{(asOfState.characters || []).length}）</h4>
										<ul className="studio-kv-list">
											{(asOfState.characters || []).map((c) => {
												const stateEntries = Object.entries(c.states || {});
												return (
													<li key={c.id}>
														<strong>{c.name}</strong>：
														{stateEntries.length
															? stateEntries
																	.map(
																		([k, v]) =>
																			`${k}=${fmtStateValue(v?.value ?? v)}`,
																	)
																	.join("；")
															: "无状态变更"}
													</li>
												);
											})}
										</ul>
									</div>
									<div>
										<h4>关系快照（{(asOfState.relations || []).length}）</h4>
										<ul className="studio-kv-list">
											{(asOfState.relations || []).map((r, idx) => (
												<li key={r.public_id || idx}>
													<strong>
														{r.a_name || r.endpoint_a} ↔{" "}
														{r.b_name || r.endpoint_b}
													</strong>{" "}
													· {r.forward_label || r.relation_type || "关联"}（强度{" "}
													{r.strength ?? "-"}）
												</li>
											))}
										</ul>
									</div>
									<div>
										<h4>
											世界实体（{(asOfState.world_entities || []).length}）
										</h4>
										<ul className="studio-kv-list">
											{(asOfState.world_entities || []).map((ent) => {
												const stEntries = Object.entries(ent.states || {});
												return (
													<li key={ent.id}>
														<strong>{ent.name}</strong>：
														{stEntries.length
															? stEntries
																	.map(
																		([k, v]) =>
																			`${k}=${fmtStateValue(v?.value ?? v)}`,
																	)
																	.join("；")
															: ent.summary || "无动态状态"}
													</li>
												);
											})}
										</ul>
									</div>
								</div>
							</div>
						) : null}
					</section>
				</>
			)}
		</section>
	);
}
