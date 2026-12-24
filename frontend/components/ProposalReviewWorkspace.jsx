// World Studio 事实提案评审台（ProposalReviewWorkspace）：
// - 支持 7 大本体域（character_state / relation / world_entity_state / thread_transition / plot_event / witnesses / belief_changes / causal_edges）与双时态元数据
// - 单一统一差异表（无重复 ul.proposal-changes）
// - 后端筛选（status / chapter_id / source_type / change_kind）、分页、分组与「已失效」专项评审视图
// - 行内编辑（PATCH）、重复合并（POST /merge）、可点击规范证据锚点解析与跳转、预检（/verify）
// - 409 CONSISTENCY_VIOLATION (allow_retcon) 与 409 SOURCE_CHANGED 恢复抽屉 + 持久化逐项批量错误诊断面板
// - 依赖感知拓扑排序批量接受（sortProposalsForBatchAccept）

import { useEffect, useMemo, useRef, useState } from "react";
import { getApp } from "../lib/app-runtime.js";
import {
	CHANGE_KIND_META,
	changeKindLabel,
	deriveEvidenceAnchor,
	detectProposalConflicts,
	fmtProposalValue,
	getProposalDomains,
	groupProposals,
	normalizeChangeKind,
	PROPOSAL_SOURCE_LABELS,
	PROPOSAL_STATUS_LABELS,
	resolveChangeSubject,
	resolveWitnessList,
	sortProposalsForBatchAccept,
} from "../lib/proposal-review.js";
import { getWorkspaceState } from "../lib/workspace-state.js";
import {
	acceptProposal as acceptProposalApi,
	batchReviewProposals as batchReviewProposalsApi,
	extractChapterProposals,
	listProposals,
	listWorldEntities,
	mergeProposal as mergeProposalApi,
	rejectProposal as rejectProposalApi,
	resolveEvidenceAnchor,
	updateProposal as updateProposalApi,
	verifyProposal as verifyProposalApi,
} from "../lib/world-model-api.js";
import ListPager from "./ListPager.jsx";

function isVersionConflict(err) {
	const msg = String(err?.message || err || "");
	const code = String(err?.code || "");
	return (
		code === "VERSION_CONFLICT" ||
		code === "REVISION_CONFLICT" ||
		/版本|VERSION|revision|并发/i.test(msg)
	);
}

function isConsistencyViolation(err) {
	const code = String(err?.code || "");
	const msg = String(err?.message || err || "");
	return code === "CONSISTENCY_VIOLATION" || /CONSISTENCY_VIOLATION/i.test(msg);
}

function isSourceChanged(err) {
	const code = String(err?.code || "");
	const msg = String(err?.message || err || "");
	return (
		code === "SOURCE_CHANGED" ||
		/SOURCE_CHANGED|正文已变化|源文件已变更/i.test(msg)
	);
}

function formatConfidence(value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	const pct = value <= 1 ? Math.round(value * 100) : Math.round(value);
	return `置信度 ${pct}%`;
}

function buildEditDraft(item) {
	if (!item) return null;
	return {
		id: item.id,
		revision: item.revision,
		title: item.title || "",
		summary: item.summary || "",
		importance: item.importance || "normal",
		scene_id: item.scene_id != null ? String(item.scene_id) : "",
		story_time_order:
			item.story_time_order != null ? String(item.story_time_order) : "",
		story_time_label: item.story_time_label || "",
		changes: (item.changes || []).map((c) => ({
			...c,
			_editValue:
				c.new_value === null || c.new_value === undefined
					? ""
					: typeof c.new_value === "object"
						? JSON.stringify(c.new_value)
						: String(c.new_value),
		})),
	};
}

export default function ProposalReviewWorkspace({
	bookId,
	route = null,
	embedded = false,
	initialStatus = null,
	initialFilters = null,
	onLookupsLoaded = null,
}) {
	const initQuery = useMemo(() => {
		const out = {
			status:
				initialStatus ||
				route?.status ||
				(route?.tab === "stale" ? "stale" : "pending"),
			chapter_id: initialFilters?.chapter_id ?? route?.chapterId ?? "",
			source_type: initialFilters?.source_type ?? route?.sourceType ?? "",
			change_kind: initialFilters?.change_kind ?? route?.changeKind ?? "",
		};
		return out;
	}, [initialStatus, initialFilters, route]);

	const [statusFilter, setStatusFilter] = useState(
		initQuery.status || "pending",
	);
	const [chapterFilter, setChapterFilter] = useState(
		initQuery.chapter_id ? String(initQuery.chapter_id) : "",
	);
	const [sourceFilter, setSourceFilter] = useState(initQuery.source_type || "");
	const [kindFilter, setKindFilter] = useState(initQuery.change_kind || "");
	const [groupBy, setGroupBy] = useState("chapter");

	const [items, setItems] = useState([]);
	const [pager, setPager] = useState({ page: 1, pageSize: 20, total: 0 });
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState(null);

	const [selectedIds, setSelectedIds] = useState(() => new Set());
	const [activeId, setActiveId] = useState(null);
	const [drawerMode, setDrawerMode] = useState("edit"); // edit | merge
	const [editDraft, setEditDraft] = useState(null);
	const [mergeTargetId, setMergeTargetId] = useState("");
	const [mergeTitle, setMergeTitle] = useState("");
	const [mergeSummary, setMergeSummary] = useState("");

	const [busy, setBusy] = useState(false);
	const [impactByProposal, setImpactByProposal] = useState({});
	const [verifyByProposal, setVerifyByProposal] = useState({});
	const [anchorByProposal, setAnchorByProposal] = useState({});
	const [conflictDialog, setConflictDialog] = useState(null);
	const [retconReason, setRetconReason] = useState("");
	const [batchErrors, setBatchErrors] = useState([]);

	// 查找表（按挂载缓存一次，翻页不重拉）
	const lookupsLoadedRef = useRef(false);
	const [lookups, setLookups] = useState({
		charNames: {},
		characters: [],
		entityNames: {},
		threadNames: {},
		chapters: [],
	});

	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	async function ensureLookups() {
		if (lookupsLoadedRef.current) return lookups;
		lookupsLoadedRef.current = true;
		const app = getApp();
		const encoded = encodeURIComponent(String(bookId));
		const [charsRes, entitiesRes, threadsRes, chaptersRes] = await Promise.all([
			app
				.api("GET", `/api/books/${encoded}/characters?limit=200`)
				.catch(() => null),
			listWorldEntities(bookId, { limit: 200 }).catch(() => null),
			app.api("GET", `/api/books/${encoded}/ledger/threads`).catch(() => null),
			app.api("GET", `/api/books/${encoded}/chapters`).catch(() => null),
		]);
		const charList = charsRes?.characters || charsRes?.items || [];
		const charNames = {};
		for (const c of charList) {
			if (c?.id != null) charNames[String(c.id)] = c.name;
		}
		const entityList = entitiesRes?.items || entitiesRes?.entities || [];
		const entityNames = {};
		for (const e of entityList) {
			if (e?.id != null) entityNames[String(e.id)] = e.name || e.title;
		}
		const threadList = threadsRes?.items || threadsRes?.threads || [];
		const threadNames = {};
		for (const t of threadList) {
			if (t?.id != null) threadNames[String(t.id)] = t.title || t.name;
		}
		const chapters = chaptersRes?.chapters || chaptersRes?.items || [];
		const next = {
			charNames,
			characters: charList,
			entityNames,
			threadNames,
			chapters,
		};
		if (mountedRef.current) {
			setLookups(next);
			onLookupsLoaded?.(next);
		}
		return next;
	}

	async function loadPage(nextPage = pager.page, overrides = null) {
		if (!bookId) return;
		const st = overrides?.status ?? statusFilter;
		const ch = overrides?.chapter_id ?? chapterFilter;
		const src = overrides?.source_type ?? sourceFilter;
		const kind = overrides?.change_kind ?? kindFilter;

		const w = getWorkspaceState();
		const token = w?.beginRequest
			? w.beginRequest("proposal-review", `${bookId}|${st}|${nextPage}`)
			: null;

		setLoading(true);
		setError(null);
		try {
			const params = {
				status: st || "pending",
				limit: pager.pageSize,
				offset: (nextPage - 1) * pager.pageSize,
			};
			if (ch) params.chapter_id = ch;
			if (src) params.source_type = src;
			if (kind) params.change_kind = kind;

			const res = await listProposals(bookId, params);
			const list = Array.isArray(res?.items) ? res.items : [];
			const total =
				res?.page && res.page.total != null ? res.page.total : list.length;

			if (!list.length && nextPage > 1) {
				return loadPage(nextPage - 1, overrides);
			}

			await ensureLookups();

			if (!mountedRef.current) return;
			if (token && w?.isCurrent && !w.isCurrent(token)) return;

			setItems(list);
			setPager((prev) => ({ ...prev, page: nextPage, total }));
			setSelectedIds(new Set());
			setActiveId((prev) => {
				if (prev != null && list.some((p) => p.id === prev)) return prev;
				return list[0]?.id ?? null;
			});
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err);
		} finally {
			if (mountedRef.current) setLoading(false);
		}
	}

	// biome-ignore lint/correctness/useExhaustiveDependencies: 筛选条件变化时重置到第 1 页并拉取
	useEffect(() => {
		loadPage(1, {
			status: statusFilter,
			chapter_id: chapterFilter,
			source_type: sourceFilter,
			change_kind: kindFilter,
		});
	}, [bookId, statusFilter, chapterFilter, sourceFilter, kindFilter]);

	const activeItem = useMemo(
		() => items.find((p) => p.id === activeId) || items[0] || null,
		[items, activeId],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: 切换选中提案时同步编辑器草稿与合并目标
	useEffect(() => {
		if (!activeItem) {
			setEditDraft(null);
			return;
		}
		setEditDraft(buildEditDraft(activeItem));
		const other = items.find((p) => p.id !== activeItem.id);
		setMergeTargetId(other ? String(other.id) : "");
		setMergeTitle(activeItem.title || "");
		setMergeSummary(activeItem.summary || "");
	}, [activeItem?.id, activeItem?.revision]);

	const { conflictsByField, conflictsByProposal } = useMemo(
		() => detectProposalConflicts(items),
		[items],
	);

	const grouped = useMemo(
		() => groupProposals(items, groupBy, conflictsByProposal),
		[items, groupBy, conflictsByProposal],
	);

	const selectedCount = useMemo(
		() => items.filter((p) => selectedIds.has(p.id)).length,
		[items, selectedIds],
	);

	function toggleSelect(id) {
		setSelectedIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	}

	function toggleSelectAll() {
		const allIds = items.map((p) => p.id);
		const allSelected =
			allIds.length > 0 && allIds.every((id) => selectedIds.has(id));
		setSelectedIds(allSelected ? new Set() : new Set(allIds));
	}

	async function handleVerify(item) {
		setBusy(true);
		try {
			const res = await verifyProposalApi(bookId, item.id);
			if (!mountedRef.current) return;
			const findings = Array.isArray(res?.findings) ? res.findings : [];
			setVerifyByProposal((prev) => ({
				...prev,
				[item.id]: {
					ok: res?.ok !== false && !res?.blocked,
					blocked: Boolean(res?.blocked),
					findings,
				},
			}));
			setActiveId(item.id);
			getApp().toast(
				findings.length
					? `预检完成：发现 ${findings.length} 项一致性提示`
					: "预检通过：未发现正典冲突",
			);
		} catch (err) {
			getApp().toast(`预检失败：${err.message}`);
		} finally {
			if (mountedRef.current) setBusy(false);
		}
	}

	async function handleAccept(item, extraPayload = {}) {
		setBusy(true);
		try {
			await acceptProposalApi(bookId, item.id, {
				expected_revision: item.revision,
				...extraPayload,
			});
			setConflictDialog(null);
			setRetconReason("");
			await loadPage(pager.page);
		} catch (err) {
			if (isConsistencyViolation(err)) {
				setActiveId(item.id);
				setConflictDialog({
					kind: "CONSISTENCY_VIOLATION",
					proposal: item,
					message: err.message || "存在正典一致性冲突",
					findings: err.details?.findings || err.findings || [],
				});
				return;
			}
			if (isSourceChanged(err)) {
				setActiveId(item.id);
				setConflictDialog({
					kind: "SOURCE_CHANGED",
					proposal: item,
					message: err.message || "关联章节正文已变更，提案已过期",
				});
				return;
			}
			getApp().toast(
				isVersionConflict(err)
					? "提案已被并发修改（版本冲突），已为你刷新列表"
					: `接受失败：${err.message}`,
			);
			await loadPage(pager.page);
		} finally {
			if (mountedRef.current) setBusy(false);
		}
	}

	function handleReject(item) {
		getApp().openModal({
			title: `拒绝提案：${item.title || ""}`,
			okText: "确认拒绝",
			bodyHTML:
				'<label>拒绝理由（必填，会随提案留档）<textarea id="reject-note" rows="3" placeholder="例如：与第 12 章剧情矛盾"></textarea></label>',
			onOk: async (body) => {
				const note = (body.querySelector("#reject-note")?.value || "").trim();
				if (!note) {
					getApp().toast(
						"拒绝必须填写理由：留档后作者/Agent 才能知道为什么被拒",
					);
					return false;
				}
				try {
					await rejectProposalApi(bookId, item.id, {
						review_note: note,
						expected_revision: item.revision,
					});
				} catch (err) {
					getApp().toast(
						isVersionConflict(err)
							? "提案已被并发修改（版本冲突），已为你刷新列表"
							: `拒绝失败：${err.message}`,
					);
					await loadPage(pager.page);
					return false;
				}
				await loadPage(pager.page);
			},
		});
	}

	async function handleReextractChapter(item) {
		if (!item?.chapter_id) {
			getApp().toast("该提案未关联章节，无法重新抽取");
			return;
		}
		setBusy(true);
		try {
			const res = await extractChapterProposals(bookId, item.chapter_id, {
				force: true,
			});
			const count = res?.created ?? res?.proposals?.length ?? 0;
			getApp().toast(
				res?.busy || res?.status === "busy"
					? "该章节正在抽取中，请稍候刷新"
					: `已重新触发第 ${item.chapter_id} 章抽取（生成 ${count} 条提案）`,
			);
			setConflictDialog(null);
			await loadPage(pager.page);
		} catch (err) {
			getApp().toast(`重新抽取失败：${err.message}`);
		} finally {
			if (mountedRef.current) setBusy(false);
		}
	}

	async function handleSaveEdit(ev) {
		ev.preventDefault();
		if (!editDraft || !activeItem) return;
		setBusy(true);
		try {
			const updatedChanges = (editDraft.changes || []).map((c) => {
				let parsedNew = c._editValue;
				if (
					typeof c.new_value === "object" &&
					c.new_value !== null &&
					c._editValue.trim()
				) {
					try {
						parsedNew = JSON.parse(c._editValue);
					} catch {
						parsedNew = c._editValue;
					}
				}
				const { _editValue, ...rest } = c;
				return { ...rest, new_value: parsedNew };
			});
			const payload = {
				title: editDraft.title.trim(),
				summary: editDraft.summary.trim(),
				importance: editDraft.importance,
				changes: updatedChanges,
				expected_revision: activeItem.revision,
			};
			if (editDraft.scene_id !== "")
				payload.scene_id = Number(editDraft.scene_id);
			if (editDraft.story_time_order !== "")
				payload.story_time_order = Number(editDraft.story_time_order);
			if (editDraft.story_time_label.trim())
				payload.story_time_label = editDraft.story_time_label.trim();
			if (Array.isArray(activeItem.witnesses))
				payload.witnesses = activeItem.witnesses;
			if (Array.isArray(activeItem.belief_changes))
				payload.belief_changes = activeItem.belief_changes;
			if (Array.isArray(activeItem.causal_edges))
				payload.causal_edges = activeItem.causal_edges;
			if (activeItem.suggested_scene)
				payload.suggested_scene = activeItem.suggested_scene;

			await updateProposalApi(bookId, activeItem.id, payload);
			getApp().toast("提案修改已保存");
			await loadPage(pager.page);
		} catch (err) {
			getApp().toast(
				isVersionConflict(err)
					? "提案已被并发修改（版本冲突），已为你刷新列表"
					: `保存提案失败：${err.message}`,
			);
			if (isVersionConflict(err)) await loadPage(pager.page);
		} finally {
			if (mountedRef.current) setBusy(false);
		}
	}

	async function handleMergeSubmit(ev) {
		ev.preventDefault();
		if (!activeItem || !mergeTargetId) {
			getApp().toast("请选择要合并的目标提案");
			return;
		}
		const target = items.find((p) => String(p.id) === String(mergeTargetId));
		setBusy(true);
		try {
			await mergeProposalApi(bookId, activeItem.id, {
				target_proposal_id: Number(mergeTargetId),
				merged: {
					title: mergeTitle.trim() || activeItem.title,
					summary: mergeSummary.trim() || activeItem.summary,
				},
				expected_revision: target?.revision,
				expected_source_revision: activeItem.revision,
			});
			getApp().toast(`已将提案 #${activeItem.id} 合并至 #${mergeTargetId}`);
			await loadPage(pager.page);
		} catch (err) {
			getApp().toast(
				isVersionConflict(err)
					? "合并冲突：提案版本已变更，已为你刷新列表"
					: `合并失败：${err.message}`,
			);
			if (isVersionConflict(err)) await loadPage(pager.page);
		} finally {
			if (mountedRef.current) setBusy(false);
		}
	}

	async function handleResolveAnchor(item, anchor) {
		setAnchorByProposal((prev) => ({
			...prev,
			[item.id]: { loading: true, anchor, data: null, error: null },
		}));
		try {
			const res = await resolveEvidenceAnchor(bookId, anchor);
			if (!mountedRef.current) return;
			setAnchorByProposal((prev) => ({
				...prev,
				[item.id]: { loading: false, anchor, data: res, error: null },
			}));
		} catch (err) {
			if (!mountedRef.current) return;
			setAnchorByProposal((prev) => ({
				...prev,
				[item.id]: {
					loading: false,
					anchor,
					data: null,
					error: err?.message || "解析证据锚点失败",
				},
			}));
		}
	}

	function handleJumpToChapter(chapterId, paragraphIndex) {
		if (!chapterId) return;
		const ws = getWorkspaceState();
		const targetHash = `#/book/${encodeURIComponent(String(bookId))}`;
		if (ws?.apply) {
			window.location.hash = targetHash;
			ws.apply({
				workspace: "writing",
				bookId: String(bookId),
				chapterId: Number(chapterId),
				paragraphIndex,
			}).catch(() => {});
		} else {
			window.location.hash = targetHash;
		}
	}

	async function loadImpactPreview(item) {
		const id = item.id;
		if (impactByProposal[id]?.open) {
			setImpactByProposal((prev) => ({
				...prev,
				[id]: { ...prev[id], open: false },
			}));
			return;
		}
		const subjects = [
			...new Set(
				(item.changes || []).map(
					(c) => `${resolveChangeSubject(c, lookups)}.${c.field_key}`,
				),
			),
		];
		let downstream = [];
		if (item.supersedes_event_id) {
			try {
				const res = await getApp().api(
					"GET",
					`/api/books/${encodeURIComponent(String(bookId))}/ledger/events/${item.supersedes_event_id}/impact`,
				);
				downstream = res?.impact?.events || res?.impact?.downstream || [];
			} catch {
				downstream = [];
			}
		}
		setImpactByProposal((prev) => ({
			...prev,
			[id]: { open: true, subjects, downstream },
		}));
	}

	async function executeBatchReview(
		action,
		selectedList,
		reviewNote,
		extra = {},
	) {
		setBusy(true);
		try {
			const ordered =
				action === "accept"
					? sortProposalsForBatchAccept(selectedList)
					: selectedList;
			const ids = ordered.map((p) => p.id);
			const expectedRevisions = {};
			for (const p of ordered) {
				if (p.revision != null) expectedRevisions[p.id] = p.revision;
			}
			const payload = {
				action,
				proposal_ids: ids,
				expected_revisions: expectedRevisions,
				...extra,
			};
			if (action === "reject") payload.review_note = reviewNote;
			const res = await batchReviewProposalsApi(bookId, payload);
			const results = Array.isArray(res?.results) ? res.results : [];
			const failures = results
				.filter((r) => !r.ok)
				.map((r) => ({
					proposal_id: r.proposal_id ?? r.id,
					code: r.code || r.error_code || "",
					error:
						typeof r.error === "string"
							? r.error
							: r.error?.message || r.message || "未知错误",
				}));
			setBatchErrors(failures);
			const okCount = results.filter((r) => r.ok).length;
			const failCount = failures.length;
			setSelectedIds(new Set());
			getApp().toast(
				failCount > 0
					? `批量${action === "accept" ? "接受" : "拒绝"}完成：成功 ${okCount} 项，失败 ${failCount} 项`
					: `已批量${action === "accept" ? "接受" : "拒绝"} ${okCount || ids.length} 项提案`,
			);
			await loadPage(pager.page);
		} catch (err) {
			getApp().toast(`批量评审失败：${err.message}`);
		} finally {
			if (mountedRef.current) setBusy(false);
		}
	}

	function handleBatchReview(action) {
		const selectedList = items.filter((p) => selectedIds.has(p.id));
		if (!selectedList.length) {
			getApp().toast("请先勾选至少一条待审提案");
			return;
		}
		if (action === "reject") {
			getApp().openModal({
				title: `批量拒绝 ${selectedList.length} 条提案`,
				okText: "确认批量拒绝",
				bodyHTML:
					'<label>拒绝理由（必填，会随提案留档）<textarea id="batch-reject-note" rows="3" placeholder="例如：与正文剧情不符"></textarea></label>',
				onOk: async (body) => {
					const note = (
						body.querySelector("#batch-reject-note")?.value || ""
					).trim();
					if (!note) {
						getApp().toast(
							"拒绝必须填写理由：留档后作者/Agent 才能知道为什么被拒",
						);
						return false;
					}
					await executeBatchReview("reject", selectedList, note);
				},
			});
			return;
		}
		const extra = statusFilter === "stale" ? { allow_stale: true } : {};
		executeBatchReview("accept", selectedList, "", extra);
	}

	const isStaleMode = statusFilter === "stale";
	const activeVerify = activeItem ? verifyByProposal[activeItem.id] : null;
	const otherProposals = items.filter((p) => p.id !== activeItem?.id);

	return (
		<section
			className={`proposal-review-workspace${embedded ? " is-embedded" : ""}`}
			aria-label="事实提案评审台"
		>
			{/* 1. Compact Header + Pending/Stale Tabs */}
			<header className="prw-header">
				<div className="prw-header-title">
					{!embedded ? (
						<span className="workbench-kicker">
							WORLD STUDIO · PROPOSAL REVIEW
						</span>
					) : null}
					<h2>事实提案评审台</h2>
					<span className="prw-total-badge">{pager.total} 项</span>
				</div>
				<div
					className="prw-status-tabs"
					role="tablist"
					aria-label="提案状态视图"
				>
					<button
						type="button"
						role="tab"
						aria-selected={statusFilter === "pending"}
						data-review-tab="pending"
						className={`prw-tab-btn${statusFilter === "pending" ? " active" : ""}`}
						onClick={() => setStatusFilter("pending")}
					>
						待审{statusFilter === "pending" ? ` (${pager.total})` : ""}
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={statusFilter === "stale"}
						data-review-tab="stale"
						className={`prw-tab-btn${statusFilter === "stale" ? " active" : ""}`}
						onClick={() => setStatusFilter("stale")}
					>
						已失效{statusFilter === "stale" ? ` (${pager.total})` : ""}
					</button>
				</div>
			</header>

			{/* 2. Single-row Filter, Grouping & Sticky Batch Action Toolbar */}
			<div className="prw-toolbar">
				<div className="prw-filters">
					<select
						aria-label="状态筛选"
						data-filter-status="1"
						value={statusFilter}
						onChange={(e) => setStatusFilter(e.target.value)}
					>
						{Object.entries(PROPOSAL_STATUS_LABELS).map(([k, label]) => (
							<option key={k} value={k}>
								状态：{label}
							</option>
						))}
					</select>
					<select
						aria-label="章节筛选"
						data-filter-chapter="1"
						value={chapterFilter}
						onChange={(e) => setChapterFilter(e.target.value)}
					>
						<option value="">全部章节</option>
						{lookups.chapters.map((ch) => (
							<option key={ch.id} value={String(ch.id)}>
								{ch.title || `第 ${ch.id} 章`}
							</option>
						))}
					</select>
					<select
						aria-label="来源筛选"
						data-filter-source="1"
						value={sourceFilter}
						onChange={(e) => setSourceFilter(e.target.value)}
					>
						<option value="">全部来源</option>
						{Object.entries(PROPOSAL_SOURCE_LABELS).map(([k, label]) => (
							<option key={k} value={k}>
								{label}
							</option>
						))}
					</select>
					<select
						aria-label="本体类型筛选"
						data-filter-kind="1"
						value={kindFilter}
						onChange={(e) => setKindFilter(e.target.value)}
					>
						<option value="">全部类型</option>
						<option value="character_state">人物状态</option>
						<option value="relation">人物关系</option>
						<option value="world_entity_state">世界实体</option>
						<option value="thread_transition">故事线</option>
						<option value="plot_event">剧情事件</option>
					</select>
					<select
						aria-label="分组方式"
						data-filter-group="1"
						value={groupBy}
						onChange={(e) => setGroupBy(e.target.value)}
					>
						<option value="chapter">按章节分组</option>
						<option value="source">按来源分组</option>
						<option value="conflict">按冲突分组</option>
						<option value="none">平铺列表</option>
					</select>
				</div>

				<div className="prw-batch-bar ledger-batch-bar">
					<button
						type="button"
						className="btn btn-ghost btn-small"
						data-batch-select-all="1"
						onClick={toggleSelectAll}
						disabled={items.length === 0}
					>
						{items.length > 0 && selectedCount === items.length
							? "取消全选"
							: "全选本页"}
					</button>
					<span className="ledger-batch-count" data-selected-count="1">
						{`已选 ${selectedCount} 项`}
					</span>
					<button
						type="button"
						className="btn btn-primary btn-small"
						data-batch-accept="1"
						disabled={busy || selectedCount === 0}
						onClick={() => handleBatchReview("accept")}
					>
						{isStaleMode ? "按过期批量接受" : "按依赖顺序批量接受"}
					</button>
					<button
						type="button"
						className="btn btn-ghost btn-small"
						data-batch-reject="1"
						disabled={busy || selectedCount === 0}
						onClick={() => handleBatchReview("reject")}
					>
						批量拒绝
					</button>
				</div>
			</div>

			{error ? (
				<div className="workbench-error" role="alert">
					{error.message || String(error)}
				</div>
			) : null}

			{/* 3. Two-pane Split Layout (65% Left Cards + 35% Right Docked Drawer) */}
			<div className="prw-split">
				<div className="prw-list-pane">
					{loading && items.length === 0 ? (
						<div className="workbench-loading">正在加载提案…</div>
					) : items.length === 0 ? (
						<div className="workbench-empty-card">
							{isStaleMode ? "当前没有已失效提案。" : "收件箱已清空。"}
						</div>
					) : (
						grouped.map((group) => (
							<div
								key={group.key}
								className="prw-group"
								data-group-key={group.key}
							>
								{groupBy !== "none" ? (
									<div className="prw-group-head">
										<h3>{group.label}</h3>
										<span className="studio-badge">
											{group.items.length} 条提案
										</span>
									</div>
								) : null}

								<div className="ledger-card-list">
									{group.items.map((item) => {
										const src =
											PROPOSAL_SOURCE_LABELS[item.source_type] ||
											item.source_type ||
											"提案";
										const domains = getProposalDomains(item);
										const itemConflicts =
											conflictsByProposal.get(item.id) || [];
										const impact = impactByProposal[item.id];
										const verifyRes = verifyByProposal[item.id];
										const anchor = deriveEvidenceAnchor(item);
										const anchorState = anchorByProposal[item.id];
										const witnesses = resolveWitnessList(
											item,
											lookups.charNames,
										);
										const beliefChanges = Array.isArray(item.belief_changes)
											? item.belief_changes
											: [];
										const causalEdges = Array.isArray(item.causal_edges)
											? item.causal_edges
											: [];
										const confidenceText = formatConfidence(item.confidence);
										const isSelectedCard = activeItem?.id === item.id;
										const changesList = Array.isArray(item.changes)
											? item.changes
											: [];

										return (
											<article
												key={item.id}
												className={`proposal-card prw-card${itemConflicts.length ? " has-conflict" : ""}${isSelectedCard ? " is-active" : ""}`}
												data-proposal-id={item.id}
											>
												<div className="prw-card-body">
													<div className="proposal-card-top">
														<label className="proposal-select-box">
															<input
																type="checkbox"
																data-select-proposal={item.id}
																checked={selectedIds.has(item.id)}
																onChange={() => toggleSelect(item.id)}
															/>
															<span className="proposal-kind">
																{src}
																{item.chapter_title
																	? ` · ${item.chapter_title}`
																	: ""}
																{` · v${item.revision || 1} · `}
																{item.supersedes_event_id ? (
																	<span
																		className="proposal-supersede"
																		title="该提案用于替换一条既有事件"
																	>
																		{`修正事件 #${item.supersedes_event_id}`}
																	</span>
																) : null}
																{item.supersedes_event_id ? " · " : ""}
																{item.importance || "normal"}
															</span>
														</label>

														<div className="prw-badges">
															{domains.map((dom) => (
																<span
																	key={dom}
																	className={`prw-domain-badge ${CHANGE_KIND_META[dom]?.badgeClass || ""}`}
																	data-domain-badge={dom}
																>
																	{changeKindLabel(dom)}
																</span>
															))}
															{confidenceText ? (
																<span
																	className="studio-badge is-ok"
																	data-confidence="1"
																>
																	{confidenceText}
																</span>
															) : null}
															{itemConflicts.length ? (
																<span
																	className="proposal-conflict-badge"
																	role="status"
																>
																	{`字段冲突 (${itemConflicts.length})`}
																</span>
															) : null}
															{verifyRes?.findings?.length ? (
																<span
																	className="studio-badge is-danger"
																	data-verify-warning="1"
																>
																	{`预检警告 (${verifyRes.findings.length})`}
																</span>
															) : null}
															{anchor ? (
																<button
																	type="button"
																	className="studio-anchor-chip prw-anchor-btn"
																	data-evidence-anchor={anchor}
																	onClick={(e) => {
																		e.stopPropagation();
																		handleResolveAnchor(item, anchor);
																	}}
																>
																	{anchorState?.loading
																		? "解析中…"
																		: anchorState?.data
																			? `${anchor} · ${anchorState.data.stale ? "原文已过期" : "原文有效"}`
																			: `${anchor} · 核验原文`}
																</button>
															) : null}
														</div>
													</div>

													<h3>{item.title}</h3>
													{item.summary ? <p>{item.summary}</p> : null}

													{/* 双时态元数据行 */}
													{item.scene_id ||
													item.suggested_scene ||
													item.story_time_order != null ||
													item.story_time_label ||
													item.source_branch_id ? (
														<div
															className="prw-bitemporal-meta"
															data-bitemporal-meta="1"
														>
															{item.scene_id ? (
																<span className="studio-badge">
																	场景 #{item.scene_id}
																</span>
															) : null}
															{item.suggested_scene ? (
																<span className="studio-badge">
																	建议场景：
																	{item.suggested_scene.title ||
																		item.suggested_scene.location_label ||
																		"新场景"}
																</span>
															) : null}
															{item.story_time_order != null ||
															item.story_time_label ? (
																<span className="studio-badge">
																	故事时序：
																	{[
																		item.story_time_label,
																		item.story_time_order != null
																			? `#${item.story_time_order}`
																			: "",
																	]
																		.filter(Boolean)
																		.join(" ")}
																</span>
															) : null}
															{item.source_branch_id ? (
																<span className="studio-badge">
																	来源分支 #{item.source_branch_id}
																</span>
															) : null}
														</div>
													) : null}

													{/* 目击者 / 信念变更 / 因果边 */}
													{witnesses.length > 0 ? (
														<div className="prw-extra-meta" data-witnesses="1">
															<strong>目击者：</strong>
															{witnesses
																.map((w) => `${w.name}（${w.role}）`)
																.join("、")}
														</div>
													) : null}
													{beliefChanges.length > 0 ? (
														<div
															className="prw-extra-meta"
															data-belief-changes="1"
														>
															<strong>信念变更：</strong>
															{beliefChanges
																.map((b) => {
																	const who =
																		b.character_name ||
																		lookups.charNames[String(b.character_id)] ||
																		`人物#${b.character_id}`;
																	return `${who} · ${b.fact_key} → ${b.status || "known"}`;
																})
																.join("；")}
														</div>
													) : null}
													{causalEdges.length > 0 ? (
														<div
															className="prw-extra-meta"
															data-causal-edges="1"
														>
															<strong>因果边：</strong>
															{causalEdges
																.map(
																	(e) =>
																		`${e.relation || e.edge_type || "caused_by"} ${e.target_ref || e.source_ref || ""}`,
																)
																.join("、")}
														</div>
													) : null}

													{item.source_quote ? (
														<blockquote className="proposal-quote">
															{item.source_quote}
														</blockquote>
													) : null}

													{/* 实时解析后的证据锚点卡片 */}
													{anchorState?.data ? (
														<div
															className={`prw-resolved-anchor${anchorState.data.stale ? " is-stale" : ""}`}
															data-resolved-anchor={item.id}
														>
															<div className="prw-resolved-anchor-head">
																<span
																	className={`studio-badge${anchorState.data.stale ? " is-danger" : " is-ok"}`}
																>
																	{anchorState.data.stale
																		? "原文已过期"
																		: "原文有效"}
																</span>
																<code>{anchorState.anchor}</code>
																{item.chapter_id ? (
																	<button
																		type="button"
																		className="btn btn-ghost btn-small"
																		data-jump-chapter={item.chapter_id}
																		onClick={(e) => {
																			e.stopPropagation();
																			handleJumpToChapter(
																				item.chapter_id,
																				anchorState.data.paragraph_index,
																			);
																		}}
																	>
																		跳转正文 →
																	</button>
																) : null}
															</div>
															{anchorState.data.quote ||
															anchorState.data.text ? (
																<p className="prw-resolved-quote">
																	{anchorState.data.quote ||
																		anchorState.data.text}
																</p>
															) : null}
														</div>
													) : anchorState?.error ? (
														<div className="workbench-error">
															{anchorState.error}
														</div>
													) : null}

													{/* 单一统一 4 列差异表（移除旧版重复的 ul.proposal-changes） */}
													{changesList.length > 0 ? (
														<table
															className="proposal-diff-table"
															aria-label="字段变更对比"
														>
															<thead>
																<tr>
																	<th>主体</th>
																	<th>字段</th>
																	<th>旧值</th>
																	<th>新值</th>
																</tr>
															</thead>
															<tbody>
																{changesList.map((c, idx) => {
																	const kind = normalizeChangeKind(
																		c.change_kind,
																	);
																	const who = resolveChangeSubject(c, lookups);
																	const fkey = `${kind}:${c.subject_ref}:${c.field_key}`;
																	const conflictIds = (
																		conflictsByField.get(fkey) || []
																	).filter((id) => id !== item.id);
																	return (
																		<tr
																			// biome-ignore lint/suspicious/noArrayIndexKey: proposal changes may share field_key without row id
																			key={`diff:${kind}:${c.subject_ref}:${c.field_key}:${idx}`}
																			className={
																				conflictIds.length ? "is-conflict" : ""
																			}
																		>
																			<td>
																				<span className="proposal-change-who">
																					{who}
																				</span>
																				<span className="prw-kind-sub">
																					{changeKindLabel(kind)}
																				</span>
																			</td>
																			<td>
																				{c.field_key}
																				{conflictIds.length ? (
																					<span className="proposal-conflict-tag">
																						{`与提案 #${conflictIds.join(", #")} 冲突`}
																					</span>
																				) : null}
																			</td>
																			<td className="diff-old">
																				{fmtProposalValue(c.old_value)}
																			</td>
																			<td className="diff-new">
																				{fmtProposalValue(c.new_value)}
																			</td>
																		</tr>
																	);
																})}
															</tbody>
														</table>
													) : (
														<div
															className="prw-plot-empty"
															data-empty-plot-event="1"
														>
															<span className="prw-domain-badge is-plot-event">
																剧情事件
															</span>
															<span>
																无直接字段变更（纯剧情节点 / 分支撤销事件）
															</span>
														</div>
													)}

													{impact?.open ? (
														<div
															className="proposal-impact-box"
															data-impact-preview={item.id}
														>
															<strong>因果影响预览</strong>
															<p>
																涉及状态：
																{impact.subjects.length
																	? impact.subjects.join("、")
																	: "无直接字段变更"}
															</p>
															{impact.downstream.length > 0 ? (
																<p>
																	下游受影响事件：
																	{impact.downstream
																		.map((e) => e.title || `#${e.id}`)
																		.join("、")}
																</p>
															) : (
																<p>下游受影响事件：未检测到下游级联冲突。</p>
															)}
														</div>
													) : null}
												</div>

												<div className="proposal-actions">
													<button
														className="btn btn-ghost btn-small"
														type="button"
														data-verify={item.id}
														disabled={busy}
														onClick={() => handleVerify(item)}
													>
														预检
													</button>
													<button
														className="btn btn-ghost btn-small"
														type="button"
														data-impact={item.id}
														onClick={() => loadImpactPreview(item)}
													>
														{impact?.open ? "收起影响" : "影响预览"}
													</button>
													{!isStaleMode ? (
														<>
															<button
																className="btn btn-ghost btn-small"
																type="button"
																data-edit={item.id}
																onClick={() => {
																	setActiveId(item.id);
																	setDrawerMode("edit");
																}}
															>
																编辑
															</button>
															<button
																className="btn btn-ghost btn-small"
																type="button"
																data-merge={item.id}
																onClick={() => {
																	setActiveId(item.id);
																	setDrawerMode("merge");
																}}
															>
																合并
															</button>
															<button
																className="btn btn-primary btn-small"
																type="button"
																data-accept={item.id}
																disabled={busy}
																onClick={() => handleAccept(item)}
															>
																接受
															</button>
														</>
													) : (
														<>
															<button
																className="btn btn-outline btn-small"
																type="button"
																data-reextract={item.id}
																disabled={busy || !item.chapter_id}
																onClick={() => handleReextractChapter(item)}
															>
																重新抽取
															</button>
															<button
																className="btn btn-primary btn-small"
																type="button"
																data-accept-stale={item.id}
																disabled={busy}
																onClick={() =>
																	handleAccept(item, { allow_stale: true })
																}
															>
																仍按过期接受
															</button>
														</>
													)}
													<button
														className="btn btn-ghost btn-small"
														type="button"
														data-reject={item.id}
														disabled={busy}
														onClick={() => handleReject(item)}
													>
														拒绝
													</button>
												</div>
											</article>
										);
									})}
								</div>
							</div>
						))
					)}

					<div id="ledger-pager-slot">
						<ListPager
							st={pager}
							onChange={(nextPg) => loadPage(nextPg?.page ?? pager.page)}
						/>
					</div>
				</div>

				{/* Right Pane (35%) — Docked Inspector, Edit/Merge & Consistency Recovery Drawer */}
				<aside className="prw-drawer-pane" aria-label="提案编辑与冲突恢复面板">
					<div className="prw-drawer-card">
						<div className="prw-drawer-head">
							<div>
								<h3>编辑字段 / 合并重复</h3>
								<p className="field-hint">
									{activeItem
										? `当前选中：#${activeItem.id} · ${activeItem.title || "未命名"}`
										: "请点击左侧任意提案卡片以检查或编辑"}
								</p>
							</div>
							<div className="prw-drawer-tabs">
								<button
									type="button"
									className={`world-cat-pill${drawerMode === "edit" ? " active" : ""}`}
									data-drawer-mode="edit"
									onClick={() => setDrawerMode("edit")}
								>
									编辑
								</button>
								<button
									type="button"
									className={`world-cat-pill${drawerMode === "merge" ? " active" : ""}`}
									data-drawer-mode="merge"
									onClick={() => setDrawerMode("merge")}
								>
									合并
								</button>
							</div>
						</div>

						{!activeItem ? (
							<div className="workbench-empty-card">暂无选中提案。</div>
						) : drawerMode === "edit" && editDraft ? (
							<form
								className="prw-drawer-form"
								data-edit-form="1"
								onSubmit={handleSaveEdit}
							>
								<label>
									<span>标题</span>
									<input
										type="text"
										data-edit-title="1"
										value={editDraft.title}
										onChange={(e) =>
											setEditDraft({ ...editDraft, title: e.target.value })
										}
									/>
								</label>
								<label>
									<span>摘要</span>
									<textarea
										rows={2}
										data-edit-summary="1"
										value={editDraft.summary}
										onChange={(e) =>
											setEditDraft({ ...editDraft, summary: e.target.value })
										}
									/>
								</label>
								<div className="prw-drawer-row">
									<label>
										<span>重要性</span>
										<select
											data-edit-importance="1"
											value={editDraft.importance}
											onChange={(e) =>
												setEditDraft({
													...editDraft,
													importance: e.target.value,
												})
											}
										>
											<option value="low">low</option>
											<option value="normal">normal</option>
											<option value="high">high</option>
											<option value="critical">critical</option>
										</select>
									</label>
									<label>
										<span>故事时序标签</span>
										<input
											type="text"
											data-edit-story-time-label="1"
											value={editDraft.story_time_label}
											onChange={(e) =>
												setEditDraft({
													...editDraft,
													story_time_label: e.target.value,
												})
											}
											placeholder="如：寒江夜渡"
										/>
									</label>
								</div>
								{editDraft.changes.map((c, idx) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: editable change rows preserve stable form order
									<label key={`edit-ch-${c.field_key}-${idx}`}>
										<span>
											{`${resolveChangeSubject(c, lookups)} · ${c.field_key}`}
										</span>
										<input
											type="text"
											data-edit-change={idx}
											value={c._editValue}
											onChange={(e) => {
												const nextChanges = editDraft.changes.slice();
												nextChanges[idx] = {
													...nextChanges[idx],
													_editValue: e.target.value,
												};
												setEditDraft({ ...editDraft, changes: nextChanges });
											}}
										/>
									</label>
								))}
								<div className="prw-drawer-actions">
									<button
										type="submit"
										className="btn btn-primary btn-small"
										data-edit-save="1"
										disabled={busy}
									>
										保存修改
									</button>
								</div>
							</form>
						) : (
							<form
								className="prw-drawer-form"
								data-merge-form="1"
								onSubmit={handleMergeSubmit}
							>
								<label>
									<span>合并目标提案</span>
									<select
										data-merge-target="1"
										value={mergeTargetId}
										onChange={(e) => setMergeTargetId(e.target.value)}
									>
										<option value="">请选择目标提案…</option>
										{otherProposals.map((p) => (
											<option key={p.id} value={String(p.id)}>
												{`#${p.id} · ${p.title || "未命名"} (v${p.revision || 1})`}
											</option>
										))}
									</select>
								</label>
								<label>
									<span>合并后标题</span>
									<input
										type="text"
										data-merge-title="1"
										value={mergeTitle}
										onChange={(e) => setMergeTitle(e.target.value)}
									/>
								</label>
								<label>
									<span>合并后摘要</span>
									<textarea
										rows={2}
										data-merge-summary="1"
										value={mergeSummary}
										onChange={(e) => setMergeSummary(e.target.value)}
									/>
								</label>
								<div className="prw-drawer-actions">
									<button
										type="submit"
										className="btn btn-primary btn-small"
										data-merge-submit="1"
										disabled={busy || !mergeTargetId}
									>
										确认合并
									</button>
								</div>
							</form>
						)}
					</div>

					{/* Section 2: Consistency Verification, 409 Recovery & Persistent Batch Errors */}
					<div
						className={`prw-recovery-card${conflictDialog || batchErrors.length || activeVerify?.findings?.length ? " has-alert" : ""}`}
						data-recovery-panel="1"
					>
						<div className="prw-recovery-head">
							<h3>一致性与批量结果</h3>
							{conflictDialog ? (
								<span className="studio-badge is-danger">
									{conflictDialog.kind === "CONSISTENCY_VIOLATION"
										? "409 一致性冲突"
										: "409 原文已变更"}
								</span>
							) : batchErrors.length ? (
								<span className="studio-badge is-danger">
									{batchErrors.length} 项失败
								</span>
							) : (
								<span className="studio-badge is-ok">正常</span>
							)}
						</div>

						{conflictDialog?.kind === "CONSISTENCY_VIOLATION" ? (
							<div className="prw-conflict-box" data-retcon-dialog="1">
								<p>
									<strong>提案 #{conflictDialog.proposal.id}：</strong>
									{conflictDialog.message}
								</p>
								{conflictDialog.findings?.length ? (
									<ul className="prw-finding-list">
										{conflictDialog.findings.map((f, i) => (
											// biome-ignore lint/suspicious/noArrayIndexKey: 冲突列表按返回序展示
											<li key={i}>{f.message || f.rule || String(f)}</li>
										))}
									</ul>
								) : null}
								<label className="prw-retcon-field">
									<span>覆写理由（Retcon Reason）</span>
									<input
										type="text"
										data-retcon-reason="1"
										value={retconReason}
										onChange={(e) => setRetconReason(e.target.value)}
										placeholder="例如：剧情刻意反转，以本章为准"
									/>
								</label>
								<div className="prw-drawer-actions">
									<button
										type="button"
										className="btn btn-ghost btn-small"
										onClick={() => setConflictDialog(null)}
									>
										取消
									</button>
									<button
										type="button"
										className="btn btn-danger btn-small"
										data-retcon-confirm="1"
										disabled={busy}
										onClick={() =>
											handleAccept(conflictDialog.proposal, {
												allow_retcon: true,
												retcon_reason: retconReason.trim() || "作者确认覆写",
											})
										}
									>
										允许覆写 (Retcon)
									</button>
								</div>
							</div>
						) : conflictDialog?.kind === "SOURCE_CHANGED" ? (
							<div className="prw-conflict-box" data-source-changed-dialog="1">
								<p>
									<strong>提案 #{conflictDialog.proposal.id}：</strong>
									{conflictDialog.message}
								</p>
								<div className="prw-drawer-actions">
									<button
										type="button"
										className="btn btn-outline btn-small"
										data-source-reextract="1"
										disabled={busy || !conflictDialog.proposal.chapter_id}
										onClick={() =>
											handleReextractChapter(conflictDialog.proposal)
										}
									>
										重新抽取本章
									</button>
									<button
										type="button"
										className="btn btn-primary btn-small"
										data-source-accept-stale="1"
										disabled={busy}
										onClick={() =>
											handleAccept(conflictDialog.proposal, {
												allow_stale: true,
											})
										}
									>
										仍按过期接受
									</button>
								</div>
							</div>
						) : null}

						{activeVerify?.findings?.length ? (
							<div className="prw-verify-box" data-verify-findings="1">
								<strong>预检结果（提案 #{activeItem?.id}）</strong>
								<ul className="prw-finding-list">
									{activeVerify.findings.map((f, idx) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: 预检结果按返回序展示
										<li key={idx}>
											{f.severity ? `[${f.severity}] ` : ""}
											{f.message || f.rule || String(f)}
										</li>
									))}
								</ul>
							</div>
						) : null}

						{batchErrors.length > 0 ? (
							<div
								className="prw-batch-errors"
								data-batch-errors="1"
								role="alert"
							>
								<div className="prw-batch-errors-head">
									<strong>批量评审失败明细</strong>
									<button
										type="button"
										className="btn btn-ghost btn-small"
										onClick={() => setBatchErrors([])}
									>
										清除
									</button>
								</div>
								<ul className="prw-finding-list">
									{batchErrors.map((errItem) => (
										<li key={`be-${errItem.proposal_id}`}>
											<strong>#{errItem.proposal_id}</strong>：
											{errItem.code ? `[${errItem.code}] ` : ""}
											{errItem.error}
										</li>
									))}
								</ul>
							</div>
						) : !conflictDialog && !activeVerify?.findings?.length ? (
							<p className="field-hint">
								点击提案卡片的「预检」或执行「批量接受」后，冲突与逐项诊断将固定展示在此处。
							</p>
						) : null}
					</div>
				</aside>
			</div>
		</section>
	);
}
