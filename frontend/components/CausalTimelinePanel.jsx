// 跨人物因果时间线面板：展示 GET /api/books/:bookId/ledger/events 故事事件与状态增量，
// 并与 RelationMap 的边/人物选择及 as_of_chapter 时间滑块双向联动。
import { useEffect, useMemo, useState } from "react";
import { getApp } from "../lib/app-runtime.js";

function fmtDeltaValue(v) {
	if (v === null || v === undefined || v === "") return "（空）";
	if (typeof v === "object") return JSON.stringify(v);
	return String(v);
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
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState(null);
	const [onlyLinked, setOnlyLinked] = useState(false);
	const [query, setQuery] = useState("");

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
		const qs = asOfChapter
			? `?limit=60&as_of_chapter=${encodeURIComponent(asOfChapter)}`
			: "?limit=60";
		Promise.all([
			getApp().api(
				"GET",
				`/api/books/${encodeURIComponent(bookId)}/ledger/events${qs}`,
			),
			getApp()
				.api(
					"GET",
					`/api/books/${encodeURIComponent(bookId)}/ledger/causal-edges`,
				)
				.catch(() => ({ items: [] })),
		])
			.then(([evRes, edgeRes]) => {
				if (!alive) return;
				setEvents(evRes?.items || []);
				setCausalEdges(edgeRes?.items || []);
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
	}, [bookId, asOfChapter]);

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
				if (!map.has(from)) map.set(from, { causes: [], effects: [] });
				map.get(from).effects.push(to);
			}
			if (to) {
				if (!map.has(to)) map.set(to, { causes: [], effects: [] });
				map.get(to).causes.push(from);
			}
		}
		return map;
	}, [causalEdges]);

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
					<h3>跨人物因果时间线</h3>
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
						return (
							<li
								key={ev.id}
								data-causal-event-id={ev.id}
								className={`causal-event-item${highlighted ? " is-highlighted" : ""}${selected ? " is-selected" : ""}`}
							>
								<button
									type="button"
									className="causal-event-btn"
									onClick={() => onSelectEvent?.(ev)}
								>
									<div className="causal-event-meta">
										<span>{ev.chapter_title || "未绑定章节"}</span>
										<span>{ev.importance || "normal"}</span>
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
							</li>
						);
					})}
				</ol>
			)}
		</section>
	);
}
