// 场景、时间线分支与双时态台账面板（Scenes, Branches & Temporal Ledger）：
// 对接 /api/books/:bookId/scenes、/api/books/:bookId/branches 与 /api/books/:bookId/ledger/as-of，
// 支持场景编排、What-if 分支创建/切换/对比/晋升/归档，以及按章节/场景/故事时序/分支回放历史世界状态。
import { useEffect, useState } from "react";
import { getApp } from "../lib/app-runtime.js";
import {
	advanceWorldClock,
	archiveBranch,
	cancelScheduledEvent,
	createBranch,
	createScene,
	createScheduledEvent,
	deleteScene,
	getAsOfState,
	getBranchDiff,
	getWorldClock,
	listBranches,
	listScenes,
	listScheduledEvents,
	pauseWorldClock,
	previewBranchTimeSkip,
	previewWorldClockSkip,
	promoteBranchEvents,
	rescheduleScheduledEvent,
	resumeWorldClock,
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

const SCHEDULED_STATUS_LABELS = {
	pending: "待触发",
	triggered: "已触发",
	rescheduled: "已延期",
	cancelled: "已取消",
	invalidated: "前置失效",
};

const CLOCK_STATUS_LABELS = {
	running: "运行中",
	paused: "已暂停",
};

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

	// 分支/正典世界时钟、定时事件队列与只读跳时预览 (#69)
	const [branchClock, setBranchClock] = useState(null);
	const [scheduledEvents, setScheduledEvents] = useState([]);
	const [clockBusy, setClockBusy] = useState(false);
	const [schedTitle, setSchedTitle] = useState("");
	const [schedDueTime, setSchedDueTime] = useState("");
	const [schedEventType, setSchedEventType] = useState("world_event");
	const [schedPriority, setSchedPriority] = useState("100");
	const [rescheduleDrafts, setRescheduleDrafts] = useState({});
	const [previewMode, setPreviewMode] = useState("days");
	const [previewDays, setPreviewDays] = useState("10");
	const [previewTargetTime, setPreviewTargetTime] = useState("");
	const [previewResult, setPreviewResult] = useState(null);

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

	// biome-ignore lint/correctness/useExhaustiveDependencies: 初始进入或切换活跃分支时自动拉取 as-of 快照与时钟/定时队列
	useEffect(() => {
		if (!bookId) return;
		loadAsOfSnapshot({ branch_id: activeBranchId });
		loadClockAndQueue(activeBranchId);
		setPreviewResult(null);
	}, [bookId, activeBranchId]);

	async function loadClockAndQueue(branchScopeId = activeBranchId) {
		if (!bookId) return;
		const params = branchScopeId ? { branch_id: branchScopeId } : undefined;
		try {
			const [clockRes, schedRes] = await Promise.all([
				getWorldClock(bookId, params).catch(() => ({})),
				listScheduledEvents(bookId, params).catch(() => ({ items: [] })),
			]);
			if (clockRes?.clock) {
				setBranchClock(clockRes.clock);
			} else {
				setBranchClock({
					current_story_time: 0,
					story_time_label: "第0日",
					status: "running",
					calendar_unit: "day",
					branch_id: branchScopeId ? Number(branchScopeId) : null,
					persisted: false,
				});
			}
			setScheduledEvents(Array.isArray(schedRes?.items) ? schedRes.items : []);
		} catch {
			// 保持优雅降级
		}
	}

	async function handleToggleBranchClock() {
		if (!bookId) return;
		setClockBusy(true);
		setError(null);
		try {
			const payload = activeBranchId
				? { branch_id: Number(activeBranchId) }
				: {};
			const isPaused = branchClock?.status === "paused";
			const res = isPaused
				? await resumeWorldClock(bookId, payload)
				: await pauseWorldClock(bookId, payload);
			if (res?.clock) setBranchClock(res.clock);
			setNotice(
				isPaused ? "当前时间线世界时钟已恢复。" : "当前时间线世界时钟已暂停。",
			);
		} catch (err) {
			setError(err?.message || "切换世界时钟状态失败");
		} finally {
			setClockBusy(false);
		}
	}

	async function handleAdvanceBranchClock(deltaDays = 1) {
		if (!bookId) return;
		setClockBusy(true);
		setError(null);
		try {
			const payload = {
				days: Number(deltaDays) || 1,
				...(activeBranchId ? { branch_id: Number(activeBranchId) } : {}),
			};
			const res = await advanceWorldClock(bookId, payload);
			if (res?.clock) setBranchClock(res.clock);
			await loadClockAndQueue(activeBranchId);
			setNotice(
				`已推进世界时钟 ${payload.days} 单位（触发 ${(res?.triggered || []).length} 条定时事件）。`,
			);
		} catch (err) {
			setError(err?.message || "推进世界时钟失败");
		} finally {
			setClockBusy(false);
		}
	}

	async function handleCreateScheduledEvent(ev) {
		ev.preventDefault();
		const title = schedTitle.trim();
		const due = Number(schedDueTime);
		if (!bookId || !title || !Number.isFinite(due)) return;
		setClockBusy(true);
		setError(null);
		try {
			await createScheduledEvent(bookId, {
				title,
				due_story_time: due,
				event_type: schedEventType.trim() || "world_event",
				priority: Number(schedPriority) || 100,
				...(activeBranchId ? { branch_id: Number(activeBranchId) } : {}),
			});
			setSchedTitle("");
			setSchedDueTime("");
			setNotice(`已新增定时事件「${title}」（T=${due}）。`);
			await loadClockAndQueue(activeBranchId);
		} catch (err) {
			setError(err?.message || "新增定时事件失败");
		} finally {
			setClockBusy(false);
		}
	}

	async function handleCancelScheduledEvent(eventId) {
		if (!bookId) return;
		setClockBusy(true);
		setError(null);
		try {
			await cancelScheduledEvent(bookId, eventId, {
				reason: "作者在分支面板取消",
				...(activeBranchId ? { branch_id: Number(activeBranchId) } : {}),
			});
			setNotice(`已取消定时事件 #${eventId}。`);
			await loadClockAndQueue(activeBranchId);
		} catch (err) {
			setError(err?.message || "取消定时事件失败");
		} finally {
			setClockBusy(false);
		}
	}

	async function handleRescheduleScheduledEvent(eventId) {
		if (!bookId) return;
		const nextDue = Number(rescheduleDrafts[eventId]);
		if (!Number.isFinite(nextDue)) {
			setError("请输入有效的改期目标故事时间");
			return;
		}
		setClockBusy(true);
		setError(null);
		try {
			await rescheduleScheduledEvent(bookId, eventId, {
				due_story_time: nextDue,
				...(activeBranchId ? { branch_id: Number(activeBranchId) } : {}),
			});
			setRescheduleDrafts((prev) => {
				const next = { ...prev };
				delete next[eventId];
				return next;
			});
			setNotice(`已将定时事件 #${eventId} 改期至 T=${nextDue}。`);
			await loadClockAndQueue(activeBranchId);
		} catch (err) {
			setError(err?.message || "定时事件改期失败");
		} finally {
			setClockBusy(false);
		}
	}

	async function handleRunPreviewSkip(ev) {
		if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
		if (!bookId) return;
		const payload = {};
		if (previewMode === "target_story_time") {
			const target = Number(previewTargetTime);
			if (!Number.isFinite(target)) {
				setError("请输入有效的目标故事时间");
				return;
			}
			payload.target_story_time = target;
		} else {
			const days = Number(previewDays);
			if (!Number.isFinite(days) || days < 0) {
				setError("请输入有效的跳时天数");
				return;
			}
			payload.days = days;
		}
		setClockBusy(true);
		setError(null);
		try {
			const res = activeBranchId
				? await previewBranchTimeSkip(bookId, activeBranchId, payload)
				: await previewWorldClockSkip(bookId, payload);
			setPreviewResult(res || null);
		} catch (err) {
			setError(err?.message || "跳时只读预览失败");
		} finally {
			setClockBusy(false);
		}
	}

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
						className="studio-card studio-clock-queue-box"
						data-branch-clock-section="1"
						aria-label="分支世界时钟、定时事件队列与跳时只读预览"
					>
						<div className="studio-detail-head">
							<div>
								<h3>
									世界时钟与定时事件队列（
									{activeBranchId ? `分支 #${activeBranchId}` : "正典主线"}）
								</h3>
								<p className="field-hint">
									新增、取消、改期与跳时操作仅作用于当前选中的分支或正典时间线，绝不污染其他分支。
								</p>
							</div>
							{branchClock ? (
								<div className="studio-row-actions">
									<span className="studio-badge" data-branch-clock-readout="1">
										T={branchClock.current_story_time ?? 0}
										{branchClock.story_time_label
											? ` · ${branchClock.story_time_label}`
											: ""}
									</span>
									<span
										className={`studio-badge is-clock-${branchClock.status || "running"}`}
										data-branch-clock-status={branchClock.status || "running"}
									>
										{CLOCK_STATUS_LABELS[branchClock.status] ||
											branchClock.status ||
											"running"}
									</span>
									<button
										type="button"
										className="btn btn-outline btn-small"
										data-branch-clock-toggle="1"
										disabled={clockBusy}
										onClick={handleToggleBranchClock}
									>
										{branchClock.status === "paused" ? "恢复时钟" : "暂停时钟"}
									</button>
									<button
										type="button"
										className="btn btn-outline btn-small"
										data-branch-clock-advance="1"
										disabled={clockBusy || branchClock.status === "paused"}
										onClick={() => handleAdvanceBranchClock(1)}
									>
										+1 推进
									</button>
								</div>
							) : null}
						</div>

						<form
							className="studio-inline-form"
							onSubmit={handleCreateScheduledEvent}
						>
							<input
								type="text"
								data-sched-title-input="1"
								placeholder="定时事件标题（如：商队抵达北城）"
								value={schedTitle}
								onChange={(e) => setSchedTitle(e.target.value)}
							/>
							<input
								type="number"
								data-sched-due-input="1"
								placeholder="触发故事时间（如 8）"
								value={schedDueTime}
								onChange={(e) => setSchedDueTime(e.target.value)}
							/>
							<input
								type="text"
								data-sched-type-input="1"
								placeholder="事件类型"
								value={schedEventType}
								onChange={(e) => setSchedEventType(e.target.value)}
							/>
							<input
								type="number"
								data-sched-priority-input="1"
								placeholder="优先级（默认 100）"
								value={schedPriority}
								onChange={(e) => setSchedPriority(e.target.value)}
							/>
							<button
								type="submit"
								className="btn btn-primary btn-small"
								data-sched-create="1"
								disabled={
									clockBusy || !schedTitle.trim() || schedDueTime === ""
								}
							>
								+ 新增定时事件
							</button>
						</form>

						{scheduledEvents.length === 0 ? (
							<div className="workbench-empty-card">
								当前时间线暂无定时事件。
							</div>
						) : (
							<ul className="studio-rule-list" data-sched-event-list="1">
								{scheduledEvents.map((ev) => {
									const canMutate =
										ev.status === "pending" || ev.status === "rescheduled";
									return (
										<li
											key={ev.id}
											data-sched-event-item={ev.id}
											className="studio-rule-item"
										>
											<div>
												<strong>{ev.title}</strong>
												<div className="studio-meta-row">
													<span className="studio-badge">
														T={ev.due_story_time}
													</span>
													<span className="studio-badge">
														优先级 {ev.priority ?? 100}
													</span>
													<span
														className={`studio-badge is-sched-${ev.status}`}
														data-sched-status={ev.status}
													>
														{SCHEDULED_STATUS_LABELS[ev.status] || ev.status}
													</span>
													{ev.branch_id != null ? (
														<span className="studio-badge">
															分支覆盖 #{ev.branch_id}
														</span>
													) : (
														<span className="studio-badge">正典继承</span>
													)}
												</div>
												{ev.invalidation_reason ? (
													<p className="field-hint">
														说明：{ev.invalidation_reason}
													</p>
												) : null}
											</div>
											{canMutate ? (
												<div className="studio-row-actions">
													<input
														type="number"
														className="studio-compact-number"
														aria-label={`事件 ${ev.title} 改期时间`}
														data-sched-reschedule-input={ev.id}
														placeholder="新时间"
														value={rescheduleDrafts[ev.id] ?? ""}
														onChange={(e) =>
															setRescheduleDrafts((prev) => ({
																...prev,
																[ev.id]: e.target.value,
															}))
														}
													/>
													<button
														type="button"
														className="btn btn-outline btn-small"
														data-sched-reschedule={ev.id}
														disabled={
															clockBusy ||
															rescheduleDrafts[ev.id] === undefined ||
															rescheduleDrafts[ev.id] === ""
														}
														onClick={() =>
															handleRescheduleScheduledEvent(ev.id)
														}
													>
														改期
													</button>
													<button
														type="button"
														className="btn btn-ghost btn-small"
														data-sched-cancel={ev.id}
														disabled={clockBusy}
														onClick={() => handleCancelScheduledEvent(ev.id)}
													>
														取消
													</button>
												</div>
											) : null}
										</li>
									);
								})}
							</ul>
						)}

						<div className="studio-detail-box" data-branch-preview-skip-box="1">
							<div className="studio-detail-head">
								<h4>
									跳时只读预览（Dry-Run Preview ·{" "}
									{activeBranchId ? `分支 #${activeBranchId}` : "正典主线"}）
								</h4>
							</div>
							<form
								className="studio-inline-form"
								onSubmit={handleRunPreviewSkip}
							>
								<select
									aria-label="预览输入模式"
									data-preview-skip-mode="1"
									value={previewMode}
									onChange={(e) => setPreviewMode(e.target.value)}
								>
									<option value="days">按跳时天数（days）</option>
									<option value="target_story_time">
										按目标故事时间（target_story_time）
									</option>
								</select>
								{previewMode === "target_story_time" ? (
									<input
										type="number"
										data-preview-skip-target="1"
										placeholder="目标故事时间（如 13）"
										value={previewTargetTime}
										onChange={(e) => setPreviewTargetTime(e.target.value)}
									/>
								) : (
									<input
										type="number"
										min="0"
										data-preview-skip-days="1"
										placeholder="跳时天数（如 10）"
										value={previewDays}
										onChange={(e) => setPreviewDays(e.target.value)}
									/>
								)}
								<button
									type="submit"
									className="btn btn-primary btn-small"
									data-preview-skip-run="1"
									disabled={clockBusy}
								>
									运行只读预览
								</button>
							</form>

							{previewResult ? (
								<div
									className="clock-preview-summary"
									data-preview-skip-result="1"
								>
									<div className="studio-meta-row">
										<span className="studio-badge">
											T={previewResult.from_story_time} → T=
											{previewResult.target_story_time}
										</span>
										<span className="studio-badge">只读模拟（零落库）</span>
										{previewResult.capped ? (
											<span className="studio-badge">已达步数上限</span>
										) : null}
									</div>
									<div className="clock-preview-grid">
										<div data-preview-category="triggered">
											<h5>
												已触发（{(previewResult.triggered || []).length}）
											</h5>
											<ul>
												{(previewResult.triggered || []).map((it, idx) => (
													<li key={it.scheduled_event_id ?? idx}>
														{it.title}（T={it.due_story_time}）
													</li>
												))}
											</ul>
										</div>
										<div data-preview-category="rescheduled">
											<h5>
												已延期（{(previewResult.rescheduled || []).length}）
											</h5>
											<ul>
												{(previewResult.rescheduled || []).map((it, idx) => (
													<li key={it.scheduled_event_id ?? idx}>
														{it.title}（T={it.from_story_time} → T=
														{it.rescheduled_to_time}）
														{it.reason ? `：${it.reason}` : ""}
													</li>
												))}
											</ul>
										</div>
										<div data-preview-category="invalidated">
											<h5>
												前置失效（{(previewResult.invalidated || []).length}）
											</h5>
											<ul>
												{(previewResult.invalidated || []).map((it, idx) => (
													<li key={it.scheduled_event_id ?? idx}>
														{it.title}
														{it.reason ? `：${it.reason}` : ""}
													</li>
												))}
											</ul>
										</div>
										<div data-preview-category="unexecuted">
											<h5>
												未执行（{(previewResult.unexecuted || []).length}）
											</h5>
											<ul>
												{(previewResult.unexecuted || []).map((it, idx) => (
													<li key={it.scheduled_event_id ?? idx}>
														{it.title}（T={it.due_story_time}）
													</li>
												))}
											</ul>
										</div>
									</div>
								</div>
							) : null}
						</div>
					</section>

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
