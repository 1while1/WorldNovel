// 跨人物因果时间线面板：展示 GET /api/books/:bookId/ledger/events 故事事件与状态增量，
// 透传 branch_id 拉取 causal-edges、branch causal-invalidations 与 causal-propagation/runs，
// 渲染 edge_type 溯源、IPOCL 标注（event_agency / preconditions / 可选 actor_intentions）与分支失效消解，
// 并与 RelationMap 的边/人物选择及 as_of_chapter 时间滑块双向联动。
import { useEffect, useMemo, useState } from "react";
import { getApp } from "../lib/app-runtime.js";
import {
	cancelCausalPropagationRun,
	listBranchCausalInvalidations,
	listCausalPropagationRuns,
	pauseCausalPropagationRun,
	resolveBranchCausalInvalidation,
	resumeCausalPropagationRun,
} from "../lib/world-model-api.js";
import {
	getNarrativeScope,
	subscribeNarrativeScope,
} from "../lib/writing-prefs.js";

const EDGE_TYPE_LABELS = {
	caused_by: "因果导致（caused_by）",
	enables: "前置使能（enables）",
	prevents: "阻断抑制（prevents）",
	resolves: "化解消除（resolves）",
};

const CONSEQUENCE_KIND_LABELS = {
	necessary: "必然后果",
	deterministic: "必然后果",
	optional: "可选反应",
	optional_reaction: "可选反应",
	character_choice: "角色可选反应",
};

const EVENT_AGENCY_LABELS = {
	intentional_action: "有意行动（intentional_action）",
	natural_event: "自然事件（natural_event）",
	accidental_event: "偶发事件（accidental_event）",
	system_consequence: "系统连锁（system_consequence）",
};

const PROPAGATION_STATUS_LABELS = {
	running: "传播中",
	paused_budget: "预算暂停（paused_budget）",
	paused: "已暂停",
	completed: "已完成",
	stopped_cycle: "检测到环已停止",
	cancelled: "已取消",
};

function fmtDeltaValue(v) {
	if (v === null || v === undefined || v === "") return "（空）";
	if (typeof v === "object") return JSON.stringify(v);
	return String(v);
}

function parseJsonList(raw) {
	if (raw == null || raw === "") return [];
	if (Array.isArray(raw)) return raw.filter((x) => x != null && x !== "");
	if (typeof raw === "string") {
		try {
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed))
				return parsed.filter((x) => x != null && x !== "");
			if (parsed && typeof parsed === "object") return [parsed];
			return parsed ? [parsed] : [];
		} catch {
			return raw.trim() ? [raw.trim()] : [];
		}
	}
	if (typeof raw === "object") return [raw];
	return [];
}

function formatIpoclEntry(item) {
	if (item == null) return "";
	if (typeof item === "string" || typeof item === "number") return String(item);
	if (typeof item === "object") {
		const parts = [
			item.key || item.field_key || item.goal || item.intent || item.title,
			item.character_name ||
				(item.character_id != null ? `角色#${item.character_id}` : ""),
			item.summary || item.description || item.reason || item.value,
		].filter((p) => p !== undefined && p !== null && p !== "");
		return parts.length > 0 ? parts.join(" · ") : JSON.stringify(item);
	}
	return String(item);
}

export function eventMatchesCharacters(event, charIds) {
	if (!charIds?.length) return false;
	const set = new Set(charIds.map((id) => String(id)));
	for (const change of event.changes || []) {
		if (set.has(String(change.subject_ref))) return true;
		for (const val of [change.new_value, change.old_value]) {
			if (val && typeof val === "object") {
				if (
					set.has(String(val.endpoint_a)) ||
					set.has(String(val.endpoint_b))
				) {
					return true;
				}
			}
		}
	}
	return false;
}

export default function CausalTimelinePanel({
	bookId,
	branchId,
	asOfChapter,
	selectedCharacterIds,
	selectedEdge,
	selectedEventId,
	onSelectEvent,
	characters,
	compact = false,
}) {
	const [events, setEvents] = useState([]);
	const [causalEdges, setCausalEdges] = useState([]);
	const [invalidations, setInvalidations] = useState([]);
	const [propagationRuns, setPropagationRuns] = useState([]);
	const [sharedBranchId, setSharedBranchId] = useState(() => {
		const sc = getNarrativeScope(bookId);
		return sc?.branchId ?? null;
	});
	const [loading, setLoading] = useState(true);
	const [actionBusy, setActionBusy] = useState(false);
	const [error, setError] = useState(null);
	const [onlyLinked, setOnlyLinked] = useState(false);
	const [query, setQuery] = useState("");

	useEffect(() => {
		const sync = () => {
			const sc = getNarrativeScope(bookId);
			setSharedBranchId(sc?.branchId ?? null);
		};
		sync();
		return subscribeNarrativeScope(sync);
	}, [bookId]);

	const effectiveBranchId =
		branchId !== undefined
			? branchId === "" || branchId === null
				? null
				: branchId
			: sharedBranchId;

	const charNameMap = useMemo(() => {
		const map = new Map();
		for (const c of characters || []) {
			if (c?.id != null) map.set(String(c.id), c.name || `人物#${c.id}`);
		}
		return map;
	}, [characters]);

	useEffect(() => {
		if (!bookId) return;
		let alive = true;
		setLoading(true);
		setError(null);
		const evParams = new URLSearchParams({ limit: "60" });
		if (asOfChapter) evParams.set("as_of_chapter", String(asOfChapter));
		if (effectiveBranchId != null)
			evParams.set("branch_id", String(effectiveBranchId));
		const edgeQs =
			effectiveBranchId != null
				? `?branch_id=${encodeURIComponent(effectiveBranchId)}`
				: "";
		const propParams =
			effectiveBranchId != null ? { branch_id: effectiveBranchId } : undefined;

		Promise.all([
			getApp().api(
				"GET",
				`/api/books/${encodeURIComponent(bookId)}/ledger/events?${evParams.toString()}`,
			),
			getApp()
				.api(
					"GET",
					`/api/books/${encodeURIComponent(bookId)}/ledger/causal-edges${edgeQs}`,
				)
				.catch(() => ({ items: [] })),
			effectiveBranchId != null
				? listBranchCausalInvalidations(bookId, effectiveBranchId).catch(
						() => ({ items: [] }),
					)
				: Promise.resolve({ items: [] }),
			listCausalPropagationRuns(bookId, propParams).catch(() => ({
				items: [],
			})),
		])
			.then(([evRes, edgeRes, invRes, propRes]) => {
				if (!alive) return;
				setEvents(evRes?.items || []);
				setCausalEdges(edgeRes?.items || []);
				setInvalidations(Array.isArray(invRes?.items) ? invRes.items : []);
				setPropagationRuns(Array.isArray(propRes?.items) ? propRes.items : []);
				setLoading(false);
			})
			.catch((err) => {
				if (!alive) return;
				setError(err?.message || "因果时间线加载失败");
				setLoading(false);
			});
		return () => {
			alive = false;
		};
	}, [bookId, asOfChapter, effectiveBranchId]);

	const edgeCharIds = useMemo(() => {
		const out = [];
		if (selectedEdge?.endpoint_a?.id != null)
			out.push(String(selectedEdge.endpoint_a.id));
		if (selectedEdge?.endpoint_b?.id != null)
			out.push(String(selectedEdge.endpoint_b.id));
		for (const id of selectedCharacterIds || []) {
			if (id != null && !out.includes(String(id))) out.push(String(id));
		}
		return out;
	}, [selectedEdge, selectedCharacterIds]);

	const causalMap = useMemo(() => {
		const map = new Map();
		for (const edge of causalEdges) {
			const from = String(
				edge.source_event_id ?? edge.cause_event_id ?? edge.from_event_id ?? "",
			);
			const to = String(
				edge.target_event_id ?? edge.effect_event_id ?? edge.to_event_id ?? "",
			);
			if (from) {
				if (!map.has(from)) {
					map.set(from, {
						causes: [],
						effects: [],
						incomingEdges: [],
						outgoingEdges: [],
					});
				}
				map.get(from).effects.push(to);
				map.get(from).outgoingEdges.push({ ...edge, peerId: to });
			}
			if (to) {
				if (!map.has(to)) {
					map.set(to, {
						causes: [],
						effects: [],
						incomingEdges: [],
						outgoingEdges: [],
					});
				}
				map.get(to).causes.push(from);
				map.get(to).incomingEdges.push({ ...edge, peerId: from });
			}
		}
		return map;
	}, [causalEdges]);

	const invalidationByEventId = useMemo(() => {
		const map = new Map();
		for (const inv of invalidations) {
			if (inv?.target_event_id != null) {
				map.set(String(inv.target_event_id), inv);
			}
		}
		return map;
	}, [invalidations]);

	const activePropagationRuns = useMemo(
		() =>
			propagationRuns.filter(
				(r) =>
					r &&
					(r.status === "running" ||
						r.status === "paused_budget" ||
						r.status === "paused"),
			),
		[propagationRuns],
	);

	async function handleResolveInvalidation(targetEventId) {
		if (!bookId || effectiveBranchId == null) return;
		setActionBusy(true);
		setError(null);
		try {
			const res = await resolveBranchCausalInvalidation(
				bookId,
				effectiveBranchId,
				targetEventId,
				{},
			);
			const updated = res?.invalidation || {
				target_event_id: targetEventId,
				status: "resolved",
				invalidation_status: "resolved",
			};
			setInvalidations((prev) =>
				prev.map((item) =>
					String(item.target_event_id) === String(targetEventId)
						? {
								...item,
								...updated,
								status: "resolved",
								invalidation_status: "resolved",
							}
						: item,
				),
			);
		} catch (err) {
			setError(err?.message || "消解分支因果失效失败");
		} finally {
			setActionBusy(false);
		}
	}

	async function handlePropagationAction(runId, action) {
		if (!bookId || !runId) return;
		setActionBusy(true);
		setError(null);
		try {
			let res = null;
			if (action === "pause") {
				res = await pauseCausalPropagationRun(bookId, runId);
			} else if (action === "resume") {
				res = await resumeCausalPropagationRun(bookId, runId, {});
			} else if (action === "cancel") {
				res = await cancelCausalPropagationRun(bookId, runId);
			}
			const updatedRun = res?.run || res;
			if (updatedRun && updatedRun.id != null) {
				setPropagationRuns((prev) =>
					prev.map((r) =>
						String(r.id) === String(runId) ? { ...r, ...updatedRun } : r,
					),
				);
			} else {
				const propParams =
					effectiveBranchId != null
						? { branch_id: effectiveBranchId }
						: undefined;
				const refreshed = await listCausalPropagationRuns(
					bookId,
					propParams,
				).catch(() => ({ items: [] }));
				setPropagationRuns(
					Array.isArray(refreshed?.items) ? refreshed.items : [],
				);
			}
		} catch (err) {
			setError(err?.message || "连锁传播任务操作失败");
		} finally {
			setActionBusy(false);
		}
	}

	const visibleEvents = useMemo(() => {
		const q = query.trim().toLowerCase();
		return events.filter((ev) => {
			if (
				onlyLinked &&
				edgeCharIds.length &&
				!eventMatchesCharacters(ev, edgeCharIds)
			) {
				return false;
			}
			if (!q) return true;
			return `${ev.title || ""} ${ev.summary || ""} ${ev.chapter_title || ""}`
				.toLowerCase()
				.includes(q);
		});
	}, [events, onlyLinked, edgeCharIds, query]);

	return (
		<section
			className={`causal-timeline-panel${compact ? " is-compact" : ""}`}
			aria-label="跨人物因果时间线"
		>
			<div className="causal-timeline-head">
				<div>
					<span className="workbench-kicker">CAUSAL TIMELINE</span>
					<h3>
						跨人物因果时间线
						{effectiveBranchId != null ? (
							<span
								className="studio-badge"
								data-timeline-branch={effectiveBranchId}
							>
								分支 #{effectiveBranchId}
							</span>
						) : null}
					</h3>
				</div>
				<div className="causal-timeline-controls">
					<input
						type="search"
						className="causal-search-input"
						placeholder="筛选事件或章节…"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
					/>
					{edgeCharIds.length > 0 ? (
						<label className="causal-filter-toggle">
							<input
								type="checkbox"
								checked={onlyLinked}
								onChange={(e) => setOnlyLinked(e.target.checked)}
							/>
							<span>仅看选中关系</span>
						</label>
					) : null}
				</div>
			</div>

			{activePropagationRuns.length > 0 ? (
				<div
					className="causal-propagation-banner"
					data-propagation-runs="1"
					role="status"
				>
					<div className="causal-propagation-title">
						<strong>
							连锁因果传播任务（{activePropagationRuns.length} 个活跃/暂停）
						</strong>
					</div>
					<ul className="causal-propagation-list">
						{activePropagationRuns.map((run) => {
							const isPaused =
								run.status === "paused_budget" || run.status === "paused";
							return (
								<li
									key={run.id}
									data-prop-run-item={run.id}
									className="causal-propagation-item"
								>
									<div>
										<strong>传播任务 #{run.id}</strong>{" "}
										<span
											className={`studio-badge is-prop-${run.status}`}
											data-prop-run-status={run.status}
										>
											{PROPAGATION_STATUS_LABELS[run.status] || run.status}
										</span>
										{run.events_created != null ? (
											<span className="studio-badge">
												生成事件 {run.events_created}
											</span>
										) : null}
									</div>
									<div className="studio-row-actions">
										{run.status === "running" ? (
											<button
												type="button"
												className="btn btn-outline btn-small"
												data-prop-run-pause={run.id}
												disabled={actionBusy}
												onClick={() => handlePropagationAction(run.id, "pause")}
											>
												暂停传播
											</button>
										) : null}
										{isPaused ? (
											<button
												type="button"
												className="btn btn-primary btn-small"
												data-prop-run-resume={run.id}
												disabled={actionBusy}
												onClick={() =>
													handlePropagationAction(run.id, "resume")
												}
											>
												恢复传播
											</button>
										) : null}
										<button
											type="button"
											className="btn btn-ghost btn-small"
											data-prop-run-cancel={run.id}
											disabled={actionBusy}
											onClick={() => handlePropagationAction(run.id, "cancel")}
										>
											取消传播
										</button>
									</div>
								</li>
							);
						})}
					</ul>
				</div>
			) : null}

			{selectedEdge ? (
				<div className="causal-sync-banner" role="status">
					已联动关系：{selectedEdge.endpoint_a?.name || "人物A"} ↔{" "}
					{selectedEdge.endpoint_b?.name || "人物B"}（
					{selectedEdge.relation_type?.label_from_focus ||
						selectedEdge.relation_type?.forward_label ||
						"关系"}
					）
				</div>
			) : null}

			{loading ? (
				<div className="workbench-loading">正在加载因果时间线…</div>
			) : error ? (
				<div className="workbench-error">{error}</div>
			) : visibleEvents.length === 0 ? (
				<div className="workbench-empty-card">
					{onlyLinked ? "选中关系暂无关联事件。" : "暂无故事事件记录。"}
				</div>
			) : (
				<ol className="causal-event-list">
					{visibleEvents.map((ev) => {
						const highlighted =
							edgeCharIds.length > 0 && eventMatchesCharacters(ev, edgeCharIds);
						const selected = String(selectedEventId) === String(ev.id);
						const links = causalMap.get(String(ev.id));
						const inv = invalidationByEventId.get(String(ev.id)) || null;
						const invStatus = inv
							? inv.invalidation_status || inv.status
							: null;
						const preconditions = parseJsonList(
							ev.preconditions ?? ev.preconditions_json,
						);
						const actorIntentions = parseJsonList(
							ev.actor_intentions ?? ev.actor_intentions_json,
						);
						const detailedEdges = [
							...(links?.incomingEdges || []).map((edge) => ({
								...edge,
								direction: "in",
							})),
							...(links?.outgoingEdges || []).map((edge) => ({
								...edge,
								direction: "out",
							})),
						].filter(
							(edge) =>
								edge.edge_type ||
								edge.trigger_rule_id != null ||
								edge.consequence_kind ||
								edge.actor_character_id != null ||
								edge.choice_ref,
						);

						return (
							<li
								key={ev.id}
								data-causal-event-id={ev.id}
								className={`causal-event-item${highlighted ? " is-highlighted" : ""}${selected ? " is-selected" : ""}${invStatus === "invalidated" ? " is-invalidated" : ""}`}
							>
								<button
									type="button"
									className="causal-event-btn"
									onClick={() => onSelectEvent?.(ev)}
								>
									<div className="causal-event-meta">
										<span>{ev.chapter_title || "未绑定章节"}</span>
										<span>{ev.importance || "normal"}</span>
										{ev.event_agency ? (
											<span
												className={`causal-agency-badge is-${ev.event_agency}`}
												data-event-agency={ev.event_agency}
											>
												{EVENT_AGENCY_LABELS[ev.event_agency] ||
													ev.event_agency}
											</span>
										) : null}
										{highlighted ? (
											<span className="causal-match-badge">关系关联</span>
										) : null}
										{links?.causes?.length ? (
											<span className="causal-link-badge">
												{`因 #${links.causes.join(", #")}`}
											</span>
										) : null}
										{links?.effects?.length ? (
											<span className="causal-link-badge">
												{`果 #${links.effects.join(", #")}`}
											</span>
										) : null}
									</div>
									<h4>{ev.title}</h4>
									{ev.summary ? <p>{ev.summary}</p> : null}

									{detailedEdges.length > 0 ? (
										<ul
											className="causal-provenance-list"
											data-causal-provenance={ev.id}
										>
											{detailedEdges.map((edge, eIdx) => {
												const edgeType = edge.edge_type || "";
												const actorName =
													edge.actor_character_id != null
														? charNameMap.get(
																String(edge.actor_character_id),
															) || `角色#${edge.actor_character_id}`
														: "";
												const kindLabel = edge.consequence_kind
													? CONSEQUENCE_KIND_LABELS[edge.consequence_kind] ||
														edge.consequence_kind
													: "";
												return (
													<li
														key={
															edge.id ??
															`${edge.direction}-${edge.peerId}-${eIdx}`
														}
														data-causal-edge-type={edgeType || undefined}
													>
														<span className="studio-badge">
															{edge.direction === "in"
																? `← #${edge.peerId}`
																: `→ #${edge.peerId}`}
														</span>
														{edgeType ? (
															<span
																className={`studio-badge is-edge-${edgeType}`}
															>
																{EDGE_TYPE_LABELS[edgeType] || edgeType}
															</span>
														) : null}
														{kindLabel ? (
															<span
																className="studio-badge"
																data-consequence-kind={edge.consequence_kind}
															>
																{kindLabel}
															</span>
														) : null}
														{edge.trigger_rule_id != null ? (
															<span className="studio-badge">
																规则 #{edge.trigger_rule_id}
															</span>
														) : null}
														{actorName ? (
															<span className="studio-badge">
																选择主体：{actorName}
															</span>
														) : null}
														{edge.choice_ref ? (
															<span className="studio-badge">
																选项：{edge.choice_ref}
															</span>
														) : null}
													</li>
												);
											})}
										</ul>
									) : null}

									{preconditions.length > 0 ? (
										<div
											className="causal-ipocl-block"
											data-event-preconditions={ev.id}
										>
											<strong>前置条件（Preconditions）：</strong>
											<span>
												{preconditions.map(formatIpoclEntry).join("；")}
											</span>
										</div>
									) : null}

									{actorIntentions.length > 0 ? (
										<div
											className="causal-ipocl-block"
											data-event-intentions={ev.id}
										>
											<strong>角色意图（Actor Intentions）：</strong>
											<span>
												{actorIntentions.map(formatIpoclEntry).join("；")}
											</span>
										</div>
									) : null}

									{(ev.changes || []).length > 0 ? (
										<ul className="causal-delta-list">
											{(ev.changes || []).map((c, idx) => {
												const who =
													c.change_kind === "relation"
														? "关系"
														: charNameMap.get(String(c.subject_ref)) ||
															`人物#${c.subject_ref}`;
												return (
													<li
														// biome-ignore lint/suspicious/noArrayIndexKey: 事件增量列表无唯一 id
														key={`${c.change_kind}:${c.subject_ref}:${c.field_key}:${idx}`}
													>
														<strong>{who}</strong> · {c.field_key}：
														<s>{fmtDeltaValue(c.old_value)}</s> →{" "}
														<span>{fmtDeltaValue(c.new_value)}</span>
													</li>
												);
											})}
										</ul>
									) : null}
								</button>

								{inv ? (
									<div
										className={`causal-invalidation-bar is-${invStatus}`}
										data-invalidation-card={ev.id}
										data-invalidation-status={invStatus}
									>
										<div className="causal-invalidation-info">
											{invStatus === "invalidated" ? (
												<>
													<span className="causal-invalidation-badge is-invalidated">
														分支因果失效（invalidated）
													</span>
													{Array.isArray(inv.missing_cause_event_ids) &&
													inv.missing_cause_event_ids.length > 0 ? (
														<span>
															缺失起因：#
															{inv.missing_cause_event_ids.join(", #")}
														</span>
													) : null}
												</>
											) : invStatus === "supported_by_alternative_cause" ? (
												<>
													<span className="causal-invalidation-badge is-supported">
														替代充分原因支撑（supported_by_alternative_cause）
													</span>
													{Array.isArray(
														inv.alternative_cause_event_ids ||
															inv.supporting_event_ids,
													) &&
													(
														inv.alternative_cause_event_ids ||
														inv.supporting_event_ids
													).length > 0 ? (
														<span>
															存活替代原因：#
															{(
																inv.alternative_cause_event_ids ||
																inv.supporting_event_ids
															).join(", #")}
														</span>
													) : null}
												</>
											) : (
												<span className="causal-invalidation-badge is-resolved">
													已核对/消解（resolved）
												</span>
											)}
											{inv.reason ? <span>说明：{inv.reason}</span> : null}
										</div>
										{invStatus !== "resolved" && effectiveBranchId != null ? (
											<button
												type="button"
												className="btn btn-outline btn-small"
												data-resolve-invalidation={ev.id}
												disabled={actionBusy}
												onClick={() => handleResolveInvalidation(ev.id)}
											>
												已核对/消解（Resolve）
											</button>
										) : null}
									</div>
								) : null}
							</li>
						);
					})}
				</ol>
			)}
		</section>
	);
}
