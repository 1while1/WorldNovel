// 视角认知隔离与心智矩阵工作台（Epistemic Cognitive Matrix Workbench）：
// 对接 /api/books/:bookId/epistemic/* 全套接口，提供：
// 1) 一阶/二阶心智理论（Theory of Mind）认知矩阵、章节/故事时序回放与戏剧反差标注；
// 2) 单元格点击溯源抽屉（Belief Provenance Drawer）查看版本演化链；
// 3) 事件见证管理（Witness Management）增删查；
// 4) 听众感知视角保密门禁（Interlocutor-Aware Disclosure Gate）；
// 5) 零自动写正典（Zero-Auto-Canon）：所有信念编辑、揭示与删除默认暂存为待审提案。
import { useCallback, useEffect, useMemo, useState } from "react";
import { getApp } from "../lib/app-runtime.js";
import {
	checkDisclosure,
	deleteBelief,
	deleteWitness,
	getDramaticIrony,
	getEpistemicGaps,
	getEpistemicMatrix,
	listBeliefHistory,
	listBeliefs,
	listBranches,
	listSecondOrderBeliefs,
	listWitnesses,
	recordWitness,
	revealFact,
	upsertBelief,
	upsertSecondOrderBelief,
} from "../lib/world-model-api.js";
import {
	getNarrativeScope,
	setNarrativeScope,
	subscribeNarrativeScope,
} from "../lib/writing-prefs.js";
import EpistemicPropagationSection from "./EpistemicPropagationSection.jsx";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "./ui/dialog.jsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.jsx";

const STATUS_LABELS = {
	known: "已知",
	suspected: "怀疑",
	false_belief: "误信",
	unknown: "未知",
};

const WITNESS_ROLE_LABELS = {
	direct: "亲历目击（direct）",
	overheard: "暗中偷听（overheard）",
	reported: "他人转述（reported）",
	inferred: "推理获知（inferred）",
};

const VISIBILITY_LABELS = {
	public: "公开（public）",
	covert: "隐蔽（covert）",
	private: "私密（private）",
};

const VIOLATION_TYPE_LABELS = {
	first_order_leak: "一阶信息泄露",
	interlocutor_concealment: "对听众隐瞒违规",
	premature_shared_knowledge: "过早共享认知",
	false_belief_contradiction: "误信自相矛盾",
};

function parseOptionalNumber(raw) {
	if (raw === undefined || raw === null || String(raw).trim() === "") {
		return undefined;
	}
	const num = Number(raw);
	return Number.isFinite(num) ? num : undefined;
}

function formatConfidence(value) {
	if (value === undefined || value === null) return "100%";
	const num = Number(value);
	if (!Number.isFinite(num)) return "100%";
	return `${Math.round(num * 100)}%`;
}

export default function EpistemicInspectorPanel({ bookId }) {
	const [activeTab, setActiveTab] = useState("matrix");
	const [matrixOrder, setMatrixOrder] = useState("1");
	const [matrix, setMatrix] = useState({ characters: [], facts: [] });
	const [bookCharacters, setBookCharacters] = useState([]);
	const [chapters, setChapters] = useState([]);
	const [branches, setBranches] = useState([]);
	const [secondOrderBeliefs, setSecondOrderBeliefs] = useState([]);
	const [epistemicGaps, setEpistemicGaps] = useState(null);
	const [dramaticIrony, setDramaticIrony] = useState(null);

	const initialScope = getNarrativeScope(bookId);
	const [viewerFilter, setViewerFilter] = useState(
		initialScope.epistemicMode === "pov" &&
			initialScope.viewerCharacterId != null
			? String(initialScope.viewerCharacterId)
			: "",
	);
	const [chapterFilter, setChapterFilter] = useState("");
	const [storyTimeFilter, setStoryTimeFilter] = useState("");
	const [branchFilter, setBranchFilter] = useState(
		initialScope.branchId != null ? String(initialScope.branchId) : "",
	);
	const [observerCharId, setObserverCharId] = useState("");

	const [loading, setLoading] = useState(true);
	const [error, setError] = useState(null);
	const [notice, setNotice] = useState(null);
	const [stagedProposal, setStagedProposal] = useState(null);
	const [busy, setBusy] = useState(false);

	// 溯源抽屉（Provenance Drawer）
	const [provenanceOpen, setProvenanceOpen] = useState(false);
	const [provenanceTarget, setProvenanceTarget] = useState(null);
	const [provenanceItems, setProvenanceItems] = useState([]);
	const [provenanceLoading, setProvenanceLoading] = useState(false);

	// 揭示附加选项（支持告知者与共同知识）
	const [revealRevealerId, setRevealRevealerId] = useState("");
	const [revealMutualKnowledge, setRevealMutualKnowledge] = useState(true);

	// 扩展信念创建/编辑表单（支持 1 阶 & 2 阶）
	const [beliefOrder, setBeliefOrder] = useState("1");
	const [beliefCharId, setBeliefCharId] = useState("");
	const [beliefAboutCharId, setBeliefAboutCharId] = useState("");
	const [beliefAttributedStatus, setBeliefAttributedStatus] =
		useState("unknown");
	const [beliefFactKey, setBeliefFactKey] = useState("");
	const [beliefStatus, setBeliefStatus] = useState("false_belief");
	const [beliefClaim, setBeliefClaim] = useState("");
	const [beliefKeywords, setBeliefKeywords] = useState("");
	const [beliefEffectiveChapterId, setBeliefEffectiveChapterId] = useState("");
	const [beliefStoryTime, setBeliefStoryTime] = useState("");
	const [beliefConfidence, setBeliefConfidence] = useState("1");
	const [beliefSourceEventId, setBeliefSourceEventId] = useState("");

	// 见证管理（Witness Management）
	const [witnesses, setWitnesses] = useState([]);
	const [witnessesLoading, setWitnessesLoading] = useState(false);
	const [witnessEventId, setWitnessEventId] = useState("");
	const [witnessCharId, setWitnessCharId] = useState("");
	const [witnessRole, setWitnessRole] = useState("direct");
	const [witnessVisibility, setWitnessVisibility] = useState("public");
	const [witnessChapterId, setWitnessChapterId] = useState("");
	const [witnessNote, setWitnessNote] = useState("");
	const [witnessAsProposal, setWitnessAsProposal] = useState(false);

	// 听众感知保密门禁测试表单（Disclosure Gate）
	const [checkCharId, setCheckCharId] = useState("");
	const [checkListenerIds, setCheckListenerIds] = useState([]);
	const [checkChapterId, setCheckChapterId] = useState("");
	const [checkEnableLlm, setCheckEnableLlm] = useState(false);
	const [checkText, setCheckText] = useState("");
	const [checkResult, setCheckResult] = useState(null);

	function selectSharedViewer(nextVal) {
		const str = nextVal ? String(nextVal) : "";
		setViewerFilter(str);
		if (bookId != null) {
			setNarrativeScope(
				bookId,
				str
					? {
							viewerCharacterId: Number(str),
							povCharacterId: Number(str),
							epistemicMode: "pov",
						}
					: {
							viewerCharacterId: null,
							povCharacterId: null,
							epistemicMode: "omniscient",
						},
			);
		}
	}

	useEffect(() => {
		const syncFromShared = () => {
			const sc = getNarrativeScope(bookId);
			setViewerFilter(
				sc.epistemicMode === "pov" && sc.viewerCharacterId != null
					? String(sc.viewerCharacterId)
					: "",
			);
			setBranchFilter(sc.branchId != null ? String(sc.branchId) : "");
		};
		syncFromShared();
		return subscribeNarrativeScope(syncFromShared);
	}, [bookId]);

	// 加载章节、分支与人物元数据（用于时间滑块与选择器）
	useEffect(() => {
		if (!bookId) return;
		let alive = true;
		const app = getApp();
		Promise.all([
			app
				.api("GET", `/api/books/${encodeURIComponent(bookId)}/chapters`)
				.catch(() => ({ chapters: [] })),
			listBranches(bookId).catch(() => ({ items: [] })),
			app
				.api(
					"GET",
					`/api/books/${encodeURIComponent(bookId)}/characters?limit=100`,
				)
				.catch(() => ({ characters: [] })),
		]).then(([chRes, brRes, charRes]) => {
			if (!alive) return;
			setChapters(chRes?.chapters || chRes?.items || []);
			setBranches(brRes?.items || []);
			const loadedChars = charRes?.characters || charRes?.items || [];
			if (loadedChars.length > 0) {
				setBookCharacters(loadedChars);
			}
		});
		return () => {
			alive = false;
		};
	}, [bookId]);

	const buildTemporalParams = useCallback(() => {
		const params = {};
		if (chapterFilter) params.chapter_id = chapterFilter;
		const sto = parseOptionalNumber(storyTimeFilter);
		if (sto !== undefined) params.story_time_order = sto;
		if (branchFilter) params.branch_id = branchFilter;
		return params;
	}, [chapterFilter, storyTimeFilter, branchFilter]);

	const loadMatrix = useCallback(
		async (aliveRef) => {
			if (!bookId) return;
			setLoading(true);
			setError(null);
			try {
				const params = {
					...buildTemporalParams(),
					include_second_order: true,
					include_gaps: true,
				};
				if (viewerFilter) params.character_id = viewerFilter;

				const res = await getEpistemicMatrix(bookId, params);
				if (aliveRef && !aliveRef.alive) return;
				const chars = res?.characters || [];
				const facts = res?.facts || [];
				setMatrix({ characters: chars, facts });
				if (Array.isArray(res?.second_order_beliefs)) {
					setSecondOrderBeliefs(res.second_order_beliefs);
				} else {
					setSecondOrderBeliefs([]);
				}
				setEpistemicGaps(res?.epistemic_gaps || null);
				setDramaticIrony(res?.dramatic_irony || null);

				if (chars.length > 0) {
					setBeliefCharId((prev) => prev || String(chars[0].id));
					setCheckCharId((prev) => prev || String(chars[0].id));
					setWitnessCharId((prev) => prev || String(chars[0].id));
					setObserverCharId((prev) => prev || String(chars[0].id));
					if (chars.length > 1) {
						setBeliefAboutCharId((prev) => prev || String(chars[1].id));
					}
				}
			} catch (err) {
				if (aliveRef && !aliveRef.alive) return;
				setError(err?.message || "加载视角认知矩阵失败");
			} finally {
				if (!aliveRef || aliveRef.alive) setLoading(false);
			}
		},
		[bookId, viewerFilter, buildTemporalParams],
	);

	useEffect(() => {
		const ref = { alive: true };
		loadMatrix(ref);
		return () => {
			ref.alive = false;
		};
	}, [loadMatrix]);

	const loadWitnessList = useCallback(async () => {
		if (!bookId) return;
		setWitnessesLoading(true);
		try {
			const params = branchFilter ? { branch_id: branchFilter } : undefined;
			const res = await listWitnesses(bookId, params);
			setWitnesses(res?.items || []);
		} catch (err) {
			setError(err?.message || "加载事件见证记录失败");
		} finally {
			setWitnessesLoading(false);
		}
	}, [bookId, branchFilter]);

	useEffect(() => {
		if (activeTab === "witnesses") {
			loadWitnessList();
		}
	}, [activeTab, loadWitnessList]);

	const allCharacters = useMemo(() => {
		const byId = new Map();
		for (const c of bookCharacters) byId.set(Number(c.id), c);
		for (const c of matrix.characters || []) {
			if (!byId.has(Number(c.id))) byId.set(Number(c.id), c);
		}
		return [...byId.values()];
	}, [bookCharacters, matrix.characters]);

	const charNameById = useMemo(() => {
		const map = new Map();
		for (const c of allCharacters) map.set(Number(c.id), c.name);
		return map;
	}, [allCharacters]);

	const chapterTitleById = useMemo(() => {
		const map = new Map();
		for (const ch of chapters) {
			map.set(Number(ch.id), ch.title || `第 ${ch.id} 章`);
		}
		return map;
	}, [chapters]);

	const matrixCharacters = matrix.characters || [];
	const facts = matrix.facts || [];
	const eventFacts = useMemo(
		() => facts.filter((f) => f.subject_kind === "event"),
		[facts],
	);

	const effectiveObserverId =
		observerCharId ||
		viewerFilter ||
		(allCharacters[0] ? String(allCharacters[0].id) : "");

	const secondOrderTargets = useMemo(() => {
		if (allCharacters.length <= 1) return allCharacters;
		return allCharacters.filter(
			(c) => String(c.id) !== String(effectiveObserverId),
		);
	}, [allCharacters, effectiveObserverId]);

	const secondOrderIndex = useMemo(() => {
		const map = new Map();
		for (const b of secondOrderBeliefs) {
			if (Number(b.belief_order || 2) !== 2) continue;
			map.set(`${b.character_id}:${b.about_character_id}:${b.fact_key}`, b);
		}
		return map;
	}, [secondOrderBeliefs]);

	const secondOrderFacts = useMemo(() => {
		const list = [...facts];
		const seen = new Set(facts.map((f) => f.fact_key));
		for (const b of secondOrderBeliefs) {
			if (!b.fact_key || seen.has(b.fact_key)) continue;
			seen.add(b.fact_key);
			list.push({
				fact_key: b.fact_key,
				subject_kind: b.subject_kind || "fact",
				subject_ref: b.subject_ref || b.fact_key,
				title: b.fact_key,
				summary: b.belief_claim || b.fact_key,
				states: {},
			});
		}
		return list;
	}, [facts, secondOrderBeliefs]);

	const factIronyMap = useMemo(() => {
		const map = new Map();
		for (const item of dramaticIrony?.items || []) {
			if (!item.fact_key) continue;
			const prev = map.get(item.fact_key) || [];
			prev.push(item);
			map.set(item.fact_key, prev);
		}
		for (const gap of epistemicGaps?.gaps || []) {
			if (!gap.fact_key) continue;
			const prev = map.get(gap.fact_key) || [];
			if (!prev.some((p) => p.irony_type === gap.gap_type)) {
				prev.push({ irony_type: gap.gap_type, ...gap });
				map.set(gap.fact_key, prev);
			}
		}
		for (const fact of facts) {
			if (map.has(fact.fact_key)) continue;
			const states = Object.values(fact.states || {});
			const hasKnown = states.some((s) => s.status === "known");
			const hasFalse = states.some((s) => s.status === "false_belief");
			const hasIgnorant = states.some(
				(s) => s.status === "unknown" || s.status === "false_belief",
			);
			if (hasFalse) {
				map.set(fact.fact_key, [
					{ irony_type: "first_order_false_belief", fact_key: fact.fact_key },
				]);
			} else if (hasKnown && hasIgnorant) {
				map.set(fact.fact_key, [
					{ irony_type: "asymmetric_secret", fact_key: fact.fact_key },
				]);
			}
		}
		return map;
	}, [dramaticIrony, epistemicGaps, facts]);

	const proposalsTabHref = bookId
		? `#/book/${encodeURIComponent(bookId)}/workbench/proposals`
		: "#/workbench/proposals";

	function recordStagedResult(res, fallbackMessage) {
		if (res?.proposal || res?.staged) {
			setStagedProposal(res.proposal || { id: null, title: fallbackMessage });
			setNotice(
				`${fallbackMessage}${res?.proposal?.id ? `（提案 #${res.proposal.id}）` : ""}。请前往账本「待审提案」标签审核后生效（正典尚未修改）。`,
			);
		} else {
			setStagedProposal(null);
			setNotice(fallbackMessage);
		}
	}

	async function handleSwitchMatrixOrder(nextOrder) {
		setMatrixOrder(nextOrder);
		if (nextOrder === "2" && bookId) {
			try {
				const res = await listSecondOrderBeliefs(bookId, buildTemporalParams());
				if (Array.isArray(res?.items) && res.items.length > 0) {
					setSecondOrderBeliefs(res.items);
				}
			} catch (_err) {
				// 保留矩阵已加载的二阶认知数据
			}
		}
	}

	async function handleRefreshIronyAnalysis() {
		if (!bookId) return;
		setBusy(true);
		setError(null);
		try {
			const params = buildTemporalParams();
			const [gapRes, ironyRes] = await Promise.all([
				getEpistemicGaps(bookId, params),
				getDramaticIrony(bookId, params),
			]);
			setEpistemicGaps(gapRes || null);
			setDramaticIrony(ironyRes || null);
			setNotice("已刷新认知缺口与戏剧反差分析。");
		} catch (err) {
			setError(err?.message || "刷新戏剧反差分析失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleOpenProvenance({
		factKey,
		factTitle,
		characterId,
		beliefOrder: order = 1,
		aboutCharacterId = null,
	}) {
		if (!bookId || !factKey || !characterId) return;
		setProvenanceTarget({
			factKey,
			factTitle: factTitle || factKey,
			characterId: Number(characterId),
			characterName:
				charNameById.get(Number(characterId)) || `角色 #${characterId}`,
			beliefOrder: Number(order),
			aboutCharacterId:
				aboutCharacterId != null ? Number(aboutCharacterId) : null,
			aboutCharacterName:
				aboutCharacterId != null
					? charNameById.get(Number(aboutCharacterId)) ||
						`角色 #${aboutCharacterId}`
					: null,
		});
		setProvenanceOpen(true);
		setProvenanceLoading(true);
		setProvenanceItems([]);
		try {
			const query = {
				character_id: Number(characterId),
				fact_key: factKey,
				belief_order: Number(order),
				...(aboutCharacterId != null
					? { about_character_id: Number(aboutCharacterId) }
					: {}),
				...(branchFilter ? { branch_id: branchFilter } : {}),
			};
			const [histRes, listRes] = await Promise.all([
				listBeliefHistory(bookId, query).catch(() => ({ items: [] })),
				listBeliefs(bookId, query).catch(() => ({ items: [] })),
			]);
			const historyItems = Array.isArray(histRes?.items) ? histRes.items : [];
			const fallbackItems = Array.isArray(listRes?.items) ? listRes.items : [];
			const items = historyItems.length > 0 ? historyItems : fallbackItems;
			items.sort((a, b) => {
				const va = Number(a.version || 0);
				const vb = Number(b.version || 0);
				if (va !== vb) return va - vb;
				return Number(a.id || 0) - Number(b.id || 0);
			});
			setProvenanceItems(items);
		} catch (err) {
			setError(err?.message || "加载信念溯源历史失败");
		} finally {
			setProvenanceLoading(false);
		}
	}

	async function handleUpsertBelief(ev) {
		ev.preventDefault();
		if (!beliefCharId || !beliefFactKey.trim()) return;
		if (beliefOrder === "2" && !beliefAboutCharId) {
			setError("二阶心智推断必须选择目标人物（about_character_id）");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const effectiveChapterId = parseOptionalNumber(beliefEffectiveChapterId);
			const storyTimeOrder = parseOptionalNumber(beliefStoryTime);
			const confidence = parseOptionalNumber(beliefConfidence);
			const sourceEventId = parseOptionalNumber(beliefSourceEventId);
			const keywords = beliefKeywords.trim()
				? beliefKeywords
						.split(/[,，、]+/)
						.map((s) => s.trim())
						.filter(Boolean)
				: undefined;

			let res;
			if (beliefOrder === "2") {
				res = await upsertSecondOrderBelief(
					bookId,
					{
						character_id: Number(beliefCharId),
						about_character_id: Number(beliefAboutCharId),
						attributed_status: beliefAttributedStatus,
						belief_order: 2,
						fact_key: beliefFactKey.trim(),
						status: "known",
						belief_claim: beliefClaim.trim(),
						effective_chapter_id: effectiveChapterId,
						story_time_order: storyTimeOrder,
						confidence,
						source_event_id: sourceEventId,
						branch_id: branchFilter ? Number(branchFilter) : undefined,
					},
					{ mode: "proposal" },
				);
			} else {
				res = await upsertBelief(
					bookId,
					{
						character_id: Number(beliefCharId),
						belief_order: 1,
						fact_key: beliefFactKey.trim(),
						status: beliefStatus,
						belief_claim: beliefClaim.trim(),
						secret_keywords: keywords,
						effective_chapter_id: effectiveChapterId,
						story_time_order: storyTimeOrder,
						confidence,
						source_event_id: sourceEventId,
						branch_id: branchFilter ? Number(branchFilter) : undefined,
					},
					{ mode: "proposal" },
				);
			}
			setBeliefFactKey("");
			setBeliefClaim("");
			setBeliefKeywords("");
			setBeliefSourceEventId("");
			recordStagedResult(
				res,
				beliefOrder === "2"
					? "二阶心智认知更新提案已暂存"
					: "角色主观信念更新提案已暂存",
			);
			await loadMatrix();
		} catch (err) {
			setError(err?.message || "暂存角色信念提案失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleReveal(fact, characterId) {
		setBusy(true);
		setError(null);
		try {
			const res = await revealFact(
				bookId,
				{
					character_id: characterId,
					event_id:
						fact.subject_kind === "event"
							? Number(fact.subject_ref)
							: undefined,
					subject_kind: fact.subject_kind,
					subject_ref: fact.subject_ref,
					fact_key: fact.fact_key,
					belief_claim: fact.summary || fact.title,
					chapter_id: chapterFilter ? Number(chapterFilter) : undefined,
					story_time_order: parseOptionalNumber(storyTimeFilter),
					branch_id: branchFilter ? Number(branchFilter) : undefined,
					revealer_character_id: revealRevealerId
						? Number(revealRevealerId)
						: undefined,
					mutual_knowledge: revealMutualKnowledge,
				},
				{ mode: "proposal" },
			);
			const charName =
				charNameById.get(Number(characterId)) || `角色 #${characterId}`;
			recordStagedResult(
				res,
				`已暂存向「${charName}」揭示「${fact.title}」的提案`,
			);
			await loadMatrix();
		} catch (err) {
			setError(err?.message || "暂存揭示事实提案失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleDeleteBelief(beliefId) {
		if (!beliefId) return;
		setBusy(true);
		setError(null);
		try {
			const res = await deleteBelief(bookId, beliefId, { mode: "proposal" });
			recordStagedResult(res, `已暂存清除信念记录 #${beliefId} 的提案`);
			await loadMatrix();
		} catch (err) {
			setError(err?.message || "暂存删除信念提案失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleRecordWitness(ev) {
		ev.preventDefault();
		if (!witnessEventId || !witnessCharId) return;
		setBusy(true);
		setError(null);
		try {
			const payload = {
				event_id: Number(witnessEventId),
				character_id: Number(witnessCharId),
				witness_role: witnessRole,
				visibility: witnessVisibility,
				chapter_id: witnessChapterId ? Number(witnessChapterId) : undefined,
				note: witnessNote.trim(),
			};
			const res = await recordWitness(
				bookId,
				payload,
				witnessAsProposal ? { mode: "proposal" } : undefined,
			);
			setWitnessNote("");
			if (witnessAsProposal || res?.staged) {
				recordStagedResult(res, `已暂存事件 #${witnessEventId} 的见证记录提案`);
			} else {
				setStagedProposal(null);
				setNotice(
					`已记录事件 #${witnessEventId} 的见证人（${witnessRole} / ${witnessVisibility}）。`,
				);
			}
			await loadWitnessList();
			await loadMatrix();
		} catch (err) {
			setError(err?.message || "记录事件见证失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleDeleteWitness(witnessId) {
		if (!witnessId) return;
		setBusy(true);
		setError(null);
		try {
			await deleteWitness(bookId, witnessId);
			setNotice(`已移除事件见证记录 #${witnessId}。`);
			await loadWitnessList();
			await loadMatrix();
		} catch (err) {
			setError(err?.message || "删除事件见证失败");
		} finally {
			setBusy(false);
		}
	}

	function toggleListener(charId) {
		const id = Number(charId);
		setCheckListenerIds((prev) =>
			prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
		);
	}

	async function handleDisclosureCheck(ev) {
		ev.preventDefault();
		if (!checkCharId || !checkText.trim()) return;
		setBusy(true);
		setError(null);
		try {
			const effectiveChapter = checkChapterId || chapterFilter;
			const payload = {
				viewer_character_id: Number(checkCharId),
				text: checkText.trim(),
				enable_llm_check: checkEnableLlm,
			};
			if (checkListenerIds.length > 0) {
				payload.listener_character_ids = checkListenerIds;
			}
			if (effectiveChapter) {
				payload.chapter_id = Number(effectiveChapter);
			}
			const sto = parseOptionalNumber(storyTimeFilter);
			if (sto !== undefined) {
				payload.story_time_order = sto;
			}
			if (branchFilter) {
				payload.branch_id = Number(branchFilter);
			}
			const res = await checkDisclosure(bookId, payload);
			setCheckResult(res);
		} catch (err) {
			setError(err?.message || "视角泄密检查失败");
		} finally {
			setBusy(false);
		}
	}

	const ironyTotal = dramaticIrony?.summary?.total ?? factIronyMap.size;
	const gapTotal = epistemicGaps?.summary?.total ?? 0;

	return (
		<section className="studio-panel" aria-label="视角认知与保密边界">
			<header className="studio-panel-head">
				<div>
					<span className="workbench-kicker">
						EPISTEMIC PARTITIONING · COGNITIVE MATRIX · DISCLOSURE GATE
					</span>
					<h2>角色视角认知矩阵与保密边界</h2>
				</div>
				<div className="epistemic-scrubber-bar">
					<label className="studio-inline-select">
						<span>筛选角色视角：</span>
						<select
							aria-label="筛选角色视角"
							data-epistemic-viewer-filter="1"
							value={viewerFilter}
							onChange={(e) => selectSharedViewer(e.target.value)}
						>
							<option value="">全部角色</option>
							{allCharacters.map((c) => (
								<option key={c.id} value={String(c.id)}>
									{c.name}
								</option>
							))}
						</select>
					</label>
					<label className="studio-inline-select">
						<span>章节截止：</span>
						<select
							aria-label="认知矩阵章节截止"
							data-epistemic-chapter-scrubber="1"
							value={chapterFilter}
							onChange={(e) => setChapterFilter(e.target.value)}
						>
							<option value="">最新进度</option>
							{chapters.map((ch) => (
								<option key={ch.id} value={String(ch.id)}>
									{ch.title || `第 ${ch.id} 章`}
								</option>
							))}
						</select>
					</label>
					<label className="studio-inline-select">
						<span>故事时序：</span>
						<input
							type="number"
							className="epistemic-time-input"
							aria-label="故事时序截点"
							data-epistemic-story-time="1"
							placeholder="story_time_order"
							value={storyTimeFilter}
							onChange={(e) => setStoryTimeFilter(e.target.value)}
						/>
					</label>
					{branches.length > 0 ? (
						<label className="studio-inline-select">
							<span>分支：</span>
							<select
								aria-label="认知矩阵时间线分支"
								data-epistemic-branch-filter="1"
								value={branchFilter}
								onChange={(e) => setBranchFilter(e.target.value)}
							>
								<option value="">正典主干</option>
								{branches.map((b) => (
									<option key={b.id} value={String(b.id)}>
										{b.name}
									</option>
								))}
							</select>
						</label>
					) : null}
					{chapterFilter || storyTimeFilter || branchFilter ? (
						<button
							type="button"
							className="btn btn-ghost btn-small"
							data-epistemic-reset-time="1"
							onClick={() => {
								setChapterFilter("");
								setStoryTimeFilter("");
								setBranchFilter("");
							}}
						>
							重置时序
						</button>
					) : null}
				</div>
			</header>

			{error ? (
				<div className="workbench-error" role="alert">
					{error}
				</div>
			) : null}
			{notice ? (
				<div
					className="studio-notice epistemic-proposal-banner"
					role="status"
					data-epistemic-notice="1"
				>
					<span>{notice}</span>
					{stagedProposal ? (
						<a
							className="epistemic-proposal-link"
							href={proposalsTabHref}
							data-open-proposals-tab="1"
						>
							前往「待审提案」审核 →
						</a>
					) : null}
				</div>
			) : null}

			<Tabs value={activeTab} onValueChange={setActiveTab}>
				<TabsList aria-label="认知工作台视图切换">
					<TabsTrigger value="matrix" data-epistemic-tab="matrix">
						认知矩阵
					</TabsTrigger>
					<TabsTrigger value="witnesses" data-epistemic-tab="witnesses">
						见证管理
					</TabsTrigger>
					<TabsTrigger value="disclosure" data-epistemic-tab="disclosure">
						保密门禁
					</TabsTrigger>
					<TabsTrigger value="propagation" data-epistemic-tab="propagation">
						传播与信任/记忆衰减
					</TabsTrigger>
				</TabsList>

				<TabsContent value="matrix">
					{loading ? (
						<div className="workbench-loading">正在加载角色认知矩阵…</div>
					) : (
						<>
							<div className="studio-card">
								<div className="epistemic-matrix-toolbar">
									<fieldset
										className="epistemic-order-toggle"
										aria-label="认知阶次切换"
									>
										<button
											type="button"
											className={`btn btn-small ${matrixOrder === "1" ? "btn-primary" : "btn-ghost"}`}
											data-matrix-order="1"
											aria-pressed={matrixOrder === "1"}
											onClick={() => handleSwitchMatrixOrder("1")}
										>
											一阶矩阵（1st-Order）
										</button>
										<button
											type="button"
											className={`btn btn-small ${matrixOrder === "2" ? "btn-primary" : "btn-ghost"}`}
											data-matrix-order="2"
											aria-pressed={matrixOrder === "2"}
											onClick={() => handleSwitchMatrixOrder("2")}
										>
											二阶心智（2nd-Order）
										</button>
									</fieldset>

									<div className="epistemic-toolbar-meta">
										<span className="studio-badge" data-irony-summary="1">
											戏剧反差：{ironyTotal}
										</span>
										<span className="studio-badge" data-gap-summary="1">
											认知缺口：{gapTotal}
										</span>
										<button
											type="button"
											className="btn btn-ghost btn-small"
											data-refresh-irony="1"
											disabled={busy}
											onClick={handleRefreshIronyAnalysis}
										>
											刷新反差分析
										</button>
									</div>
								</div>

								<div className="epistemic-reveal-options">
									<label className="studio-inline-select">
										<span>揭示告知者（可选）：</span>
										<select
											aria-label="揭示告知者"
											data-reveal-revealer="1"
											value={revealRevealerId}
											onChange={(e) => setRevealRevealerId(e.target.value)}
										>
											<option value="">无特定告知者</option>
											{allCharacters.map((c) => (
												<option key={c.id} value={String(c.id)}>
													{c.name}
												</option>
											))}
										</select>
									</label>
									<label className="director-checkbox">
										<input
											type="checkbox"
											data-reveal-mutual="1"
											checked={revealMutualKnowledge}
											onChange={(e) =>
												setRevealMutualKnowledge(e.target.checked)
											}
										/>
										<span>揭示时建立双向共同知识（2nd-Order）</span>
									</label>
								</div>

								{matrixOrder === "1" ? (
									<>
										<h3>
											一阶知识与秘密矩阵（{facts.length} 项事实 ·
											点击单元格查看溯源）
										</h3>
										{facts.length === 0 || matrixCharacters.length === 0 ? (
											<div className="workbench-empty-card">
												暂无保密关系、事件或角色信念数据。可在下方暂存角色信念提案。
											</div>
										) : (
											<div className="studio-table-wrap">
												<table
													className="studio-matrix-table"
													aria-label="视角知识矩阵"
												>
													<thead>
														<tr>
															<th>事实 / 秘密</th>
															{matrixCharacters.map((c) => (
																<th key={c.id}>{c.name}</th>
															))}
														</tr>
													</thead>
													<tbody>
														{facts.map((fact) => {
															const rowIrony =
																factIronyMap.get(fact.fact_key) || [];
															const hasFalseIrony = rowIrony.some(
																(i) =>
																	i.irony_type === "first_order_false_belief" ||
																	i.irony_type ===
																		"false_second_order_attribution",
															);
															return (
																<tr
																	key={fact.fact_key}
																	data-fact-row={fact.fact_key}
																>
																	<td>
																		<strong>{fact.title}</strong>
																		<div className="field-hint">
																			<code>{fact.fact_key}</code>
																			{fact.secrecy === "secret"
																				? " · 保密"
																				: ""}
																		</div>
																		{rowIrony.length > 0 ? (
																			<span
																				className={`epistemic-irony-badge${hasFalseIrony ? " is-high" : ""}`}
																				data-row-irony-badge={fact.fact_key}
																				title={
																					hasFalseIrony
																						? "存在误信或二阶心智反差（戏剧反差）"
																						: "角色间存在知识不对称（秘密隔离）"
																				}
																			>
																				{hasFalseIrony
																					? "⚡ 戏剧反差"
																					: "⚡ 知识不对称"}
																			</span>
																		) : null}
																	</td>
																	{matrixCharacters.map((c) => {
																		const cell = fact.states?.[c.id] || {
																			status: "unknown",
																		};
																		return (
																			<td
																				key={c.id}
																				data-matrix-cell={`${fact.fact_key}:${c.id}`}
																			>
																				<div className="studio-matrix-cell">
																					<button
																						type="button"
																						className="epistemic-cell-trigger"
																						data-cell-provenance={`${fact.fact_key}:${c.id}`}
																						onClick={() =>
																							handleOpenProvenance({
																								factKey: fact.fact_key,
																								factTitle: fact.title,
																								characterId: c.id,
																								beliefOrder: 1,
																							})
																						}
																					>
																						<div className="epistemic-pill-row">
																							<span
																								className={`epistemic-pill is-${cell.status}`}
																							>
																								{STATUS_LABELS[cell.status] ||
																									cell.status}
																							</span>
																							{cell.version > 0 ? (
																								<span
																									className="epistemic-version-badge"
																									data-cell-version={`${fact.fact_key}:${c.id}`}
																								>
																									v{cell.version}
																								</span>
																							) : null}
																						</div>
																						{cell.witness_role ? (
																							<span className="field-hint">
																								见证：{cell.witness_role}
																								{cell.visibility &&
																								cell.visibility !== "public"
																									? `（${cell.visibility}）`
																									: ""}
																							</span>
																						) : null}
																						{cell.belief_claim ? (
																							<span className="field-hint">
																								{cell.belief_claim}
																							</span>
																						) : null}
																					</button>
																					<div className="studio-cell-actions">
																						{cell.status !== "known" ? (
																							<button
																								type="button"
																								className="btn btn-ghost btn-small"
																								data-reveal-cell={`${fact.fact_key}:${c.id}`}
																								disabled={busy}
																								onClick={(e) => {
																									e.stopPropagation();
																									handleReveal(fact, c.id);
																								}}
																							>
																								揭示
																							</button>
																						) : null}
																						{cell.belief_id ? (
																							<button
																								type="button"
																								className="btn btn-ghost btn-small"
																								data-delete-belief={
																									cell.belief_id
																								}
																								disabled={busy}
																								onClick={(e) => {
																									e.stopPropagation();
																									handleDeleteBelief(
																										cell.belief_id,
																									);
																								}}
																							>
																								清除
																							</button>
																						) : null}
																					</div>
																				</div>
																			</td>
																		);
																	})}
																</tr>
															);
														})}
													</tbody>
												</table>
											</div>
										)}
									</>
								) : (
									<div data-second-order-panel="1">
										<div className="epistemic-observer-bar">
											<h3>二阶心智矩阵（Observer × Target × Fact）</h3>
											<label className="studio-inline-select">
												<span>观察者（Observer）：</span>
												<select
													aria-label="二阶心智观察者"
													data-second-order-observer="1"
													value={effectiveObserverId}
													onChange={(e) => setObserverCharId(e.target.value)}
												>
													{allCharacters.map((c) => (
														<option key={c.id} value={String(c.id)}>
															{c.name}
														</option>
													))}
												</select>
											</label>
										</div>

										{secondOrderFacts.length === 0 ||
										secondOrderTargets.length === 0 ? (
											<div className="workbench-empty-card">
												暂无可用于二阶心智对比的事实或目标角色。请在下方选择「二阶心智推断」暂存信念提案。
											</div>
										) : (
											<>
												{secondOrderBeliefs.length === 0 ? (
													<div className="workbench-empty-card">
														当前尚无二阶心智推断记录（A 认为 B
														知道什么）。可在下方表单切换「二阶心智推断」并提交提案。
													</div>
												) : null}
												<div className="studio-table-wrap">
													<table
														className="studio-matrix-table"
														aria-label="二阶心智认知矩阵"
													>
														<thead>
															<tr>
																<th>事实 / 秘密</th>
																{secondOrderTargets.map((target) => (
																	<th key={target.id}>
																		{charNameById.get(
																			Number(effectiveObserverId),
																		) || "观察者"}{" "}
																		→ {target.name}
																	</th>
																))}
															</tr>
														</thead>
														<tbody>
															{secondOrderFacts.map((fact) => (
																<tr
																	key={fact.fact_key}
																	data-second-order-row={fact.fact_key}
																>
																	<td>
																		<strong>{fact.title}</strong>
																		<div className="field-hint">
																			<code>{fact.fact_key}</code>
																		</div>
																	</td>
																	{secondOrderTargets.map((target) => {
																		const b2 = secondOrderIndex.get(
																			`${effectiveObserverId}:${target.id}:${fact.fact_key}`,
																		);
																		const actualStatus =
																			fact.states?.[target.id]?.status ||
																			"unknown";
																		const attributedStatus =
																			b2?.attributed_status || null;
																		const hasDivergence = Boolean(
																			b2 &&
																				attributedStatus &&
																				attributedStatus !== actualStatus,
																		);
																		const observerName =
																			charNameById.get(
																				Number(effectiveObserverId),
																			) || `角色#${effectiveObserverId}`;
																		const divergenceTooltip = hasDivergence
																			? `戏剧反差：${observerName}认为${target.name}「${STATUS_LABELS[attributedStatus] || attributedStatus}」，实际为「${STATUS_LABELS[actualStatus] || actualStatus}」`
																			: "";
																		return (
																			<td
																				key={target.id}
																				data-second-order-cell={`${fact.fact_key}:${effectiveObserverId}:${target.id}`}
																			>
																				<div className="studio-matrix-cell">
																					<button
																						type="button"
																						className="epistemic-cell-trigger"
																						data-cell-provenance={`2nd:${fact.fact_key}:${effectiveObserverId}:${target.id}`}
																						onClick={() =>
																							handleOpenProvenance({
																								factKey: fact.fact_key,
																								factTitle: fact.title,
																								characterId:
																									Number(effectiveObserverId),
																								beliefOrder: 2,
																								aboutCharacterId: target.id,
																							})
																						}
																					>
																						{b2 ? (
																							<>
																								<div className="epistemic-pill-row">
																									<span
																										className={`epistemic-pill is-${attributedStatus || "unknown"}`}
																									>
																										推断：
																										{STATUS_LABELS[
																											attributedStatus
																										] ||
																											attributedStatus ||
																											"未知"}
																									</span>
																									{b2.version > 0 ? (
																										<span className="epistemic-version-badge">
																											v{b2.version}
																										</span>
																									) : null}
																								</div>
																								{b2.belief_claim ? (
																									<span className="field-hint">
																										{b2.belief_claim}
																									</span>
																								) : null}
																								{hasDivergence ? (
																									<span
																										className="epistemic-irony-badge is-high"
																										data-irony-divergence={`${fact.fact_key}:${effectiveObserverId}:${target.id}`}
																										title={divergenceTooltip}
																									>
																										⚡ 戏剧反差（实际：
																										{STATUS_LABELS[
																											actualStatus
																										] || actualStatus}
																										）
																									</span>
																								) : null}
																							</>
																						) : (
																							<span className="field-hint">
																								未记录推断（实际：
																								{STATUS_LABELS[actualStatus] ||
																									actualStatus}
																								）
																							</span>
																						)}
																					</button>
																					{b2?.id ? (
																						<div className="studio-cell-actions">
																							<button
																								type="button"
																								className="btn btn-ghost btn-small"
																								data-delete-belief={b2.id}
																								disabled={busy}
																								onClick={(e) => {
																									e.stopPropagation();
																									handleDeleteBelief(b2.id);
																								}}
																							>
																								清除
																							</button>
																						</div>
																					) : null}
																				</div>
																			</td>
																		);
																	})}
																</tr>
															))}
														</tbody>
													</table>
												</div>
											</>
										)}
									</div>
								)}
							</div>

							<form
								className="studio-card"
								onSubmit={handleUpsertBelief}
								data-epistemic-belief-form="1"
							>
								<h3>暂存角色认知更新提案（支持 1 阶 / 2 阶心智）</h3>
								<p className="field-hint">
									遵守零自动写正典护栏：提交后将生成待审提案（mode:
									proposal），经「待审提案」审核采纳后才会写入正式台账。
								</p>
								<div className="director-inline-fields">
									<label className="director-field">
										<span>认知阶次（belief_order）</span>
										<select
											aria-label="认知阶次"
											data-epistemic-belief-order="1"
											value={beliefOrder}
											onChange={(e) => setBeliefOrder(e.target.value)}
										>
											<option value="1">一阶信念（1st-Order）</option>
											<option value="2">二阶心智推断（2nd-Order）</option>
										</select>
									</label>
									<label className="director-field">
										<span>
											{beliefOrder === "2" ? "观察者角色" : "目标角色"}
										</span>
										<select
											aria-label="信念目标角色"
											data-belief-char="1"
											value={beliefCharId}
											onChange={(e) => setBeliefCharId(e.target.value)}
										>
											<option value="">选择角色…</option>
											{allCharacters.map((c) => (
												<option key={c.id} value={String(c.id)}>
													{c.name}
												</option>
											))}
										</select>
									</label>
									{beliefOrder === "2" ? (
										<>
											<label className="director-field">
												<span>推断对象（about_character_id）</span>
												<select
													aria-label="二阶推断对象"
													data-epistemic-about-char="1"
													value={beliefAboutCharId}
													onChange={(e) => setBeliefAboutCharId(e.target.value)}
												>
													<option value="">选择目标人物…</option>
													{allCharacters
														.filter(
															(c) => String(c.id) !== String(beliefCharId),
														)
														.map((c) => (
															<option key={c.id} value={String(c.id)}>
																{c.name}
															</option>
														))}
												</select>
											</label>
											<label className="director-field">
												<span>推断对方认知（attributed_status）</span>
												<select
													aria-label="推断对方认知状态"
													data-epistemic-attributed-status="1"
													value={beliefAttributedStatus}
													onChange={(e) =>
														setBeliefAttributedStatus(e.target.value)
													}
												>
													<option value="known">已知（known）</option>
													<option value="suspected">怀疑（suspected）</option>
													<option value="false_belief">
														误信（false_belief）
													</option>
													<option value="unknown">未知（unknown）</option>
												</select>
											</label>
										</>
									) : (
										<label className="director-field">
											<span>认知状态</span>
											<select
												aria-label="认知状态"
												data-epistemic-status="1"
												value={beliefStatus}
												onChange={(e) => setBeliefStatus(e.target.value)}
											>
												<option value="known">已知（known）</option>
												<option value="suspected">怀疑（suspected）</option>
												<option value="false_belief">
													误信（false_belief）
												</option>
												<option value="unknown">未知（unknown）</option>
											</select>
										</label>
									)}
								</div>

								<div className="director-inline-fields">
									<label className="director-field">
										<span>事实标识（fact_key）</span>
										<input
											type="text"
											data-epistemic-fact-key="1"
											placeholder="如：secret_key_location 或 event:3"
											value={beliefFactKey}
											onChange={(e) => setBeliefFactKey(e.target.value)}
										/>
									</label>
									<label className="director-field">
										<span>主观认知内容</span>
										<input
											type="text"
											data-epistemic-claim="1"
											placeholder="例如：误以为密道钥匙已被销毁"
											value={beliefClaim}
											onChange={(e) => setBeliefClaim(e.target.value)}
										/>
									</label>
									{beliefOrder === "1" ? (
										<label className="director-field">
											<span>保密关键词（逗号分隔，可选）</span>
											<input
												type="text"
												data-epistemic-keywords="1"
												placeholder="如：青铜钥匙, 北门暗道"
												value={beliefKeywords}
												onChange={(e) => setBeliefKeywords(e.target.value)}
											/>
										</label>
									) : null}
								</div>

								<div className="director-inline-fields">
									<label className="director-field">
										<span>生效章节（effective_chapter_id）</span>
										<select
											aria-label="生效章节"
											data-epistemic-effective-chapter="1"
											value={beliefEffectiveChapterId}
											onChange={(e) =>
												setBeliefEffectiveChapterId(e.target.value)
											}
										>
											<option value="">不限定章节</option>
											{chapters.map((ch) => (
												<option key={ch.id} value={String(ch.id)}>
													{ch.title || `第 ${ch.id} 章`}
												</option>
											))}
										</select>
									</label>
									<label className="director-field">
										<span>故事时序（story_time_order）</span>
										<input
											type="number"
											data-epistemic-form-story-time="1"
											placeholder="如：10"
											value={beliefStoryTime}
											onChange={(e) => setBeliefStoryTime(e.target.value)}
										/>
									</label>
									<label className="director-field">
										<span>置信度（0–1）</span>
										<input
											type="number"
											min="0"
											max="1"
											step="0.1"
											data-epistemic-confidence="1"
											value={beliefConfidence}
											onChange={(e) => setBeliefConfidence(e.target.value)}
										/>
									</label>
									<label className="director-field">
										<span>来源事件 ID（source_event_id）</span>
										<input
											type="number"
											data-epistemic-source-event="1"
											placeholder="可选"
											value={beliefSourceEventId}
											onChange={(e) => setBeliefSourceEventId(e.target.value)}
										/>
									</label>
								</div>

								<button
									type="submit"
									className="btn btn-primary btn-small"
									data-epistemic-belief-submit="1"
									disabled={
										busy ||
										!beliefCharId ||
										!beliefFactKey.trim() ||
										(beliefOrder === "2" && !beliefAboutCharId)
									}
								>
									暂存信念提案
								</button>
							</form>
						</>
					)}
				</TabsContent>

				<TabsContent value="witnesses">
					<div className="studio-two-col">
						<div className="studio-card">
							<div className="studio-detail-head">
								<h3>事件见证列表（{witnesses.length} 条）</h3>
								<button
									type="button"
									className="btn btn-ghost btn-small"
									disabled={witnessesLoading}
									onClick={loadWitnessList}
								>
									刷新
								</button>
							</div>
							{witnessesLoading ? (
								<div className="workbench-loading">正在加载见证记录…</div>
							) : witnesses.length === 0 ? (
								<div className="workbench-empty-card">
									暂无事件见证记录。可在右侧表单登记角色对事件的目击或偷听。
								</div>
							) : (
								<div className="studio-table-wrap">
									<table
										className="studio-matrix-table"
										data-witness-table="1"
										aria-label="事件见证记录表"
									>
										<thead>
											<tr>
												<th>事件</th>
												<th>见证人</th>
												<th>方式 / 可见度</th>
												<th>备注</th>
												<th>操作</th>
											</tr>
										</thead>
										<tbody>
											{witnesses.map((w) => (
												<tr key={w.id} data-witness-row={w.id}>
													<td>
														<strong>
															{w.event_title || `事件 #${w.event_id}`}
														</strong>
														<div className="field-hint">#{w.event_id}</div>
													</td>
													<td>
														{w.character_name ||
															charNameById.get(Number(w.character_id)) ||
															`角色 #${w.character_id}`}
													</td>
													<td>
														<span className="epistemic-pill is-known">
															{w.witness_role}
														</span>{" "}
														<span className="studio-badge">
															{w.visibility || "public"}
														</span>
													</td>
													<td>{w.note || "—"}</td>
													<td>
														<button
															type="button"
															className="btn btn-ghost btn-small"
															data-delete-witness={w.id}
															disabled={busy}
															onClick={() => handleDeleteWitness(w.id)}
														>
															移除
														</button>
													</td>
												</tr>
											))}
										</tbody>
									</table>
								</div>
							)}
						</div>

						<form
							className="studio-card"
							onSubmit={handleRecordWitness}
							data-witness-form="1"
						>
							<h3>登记事件见证人</h3>
							<label className="director-field">
								<span>事件 ID（event_id）</span>
								<input
									type="number"
									data-witness-event="1"
									list="epistemic-event-list"
									placeholder="输入事件 ID"
									value={witnessEventId}
									onChange={(e) => setWitnessEventId(e.target.value)}
								/>
								<datalist id="epistemic-event-list">
									{eventFacts.map((ef) => (
										<option key={ef.subject_ref} value={ef.subject_ref}>
											{ef.title}
										</option>
									))}
								</datalist>
							</label>
							<label className="director-field">
								<span>见证角色</span>
								<select
									aria-label="见证角色"
									data-witness-char="1"
									value={witnessCharId}
									onChange={(e) => setWitnessCharId(e.target.value)}
								>
									<option value="">选择角色…</option>
									{allCharacters.map((c) => (
										<option key={c.id} value={String(c.id)}>
											{c.name}
										</option>
									))}
								</select>
							</label>
							<label className="director-field">
								<span>见证方式（witness_role）</span>
								<select
									aria-label="见证方式"
									data-witness-role="1"
									value={witnessRole}
									onChange={(e) => setWitnessRole(e.target.value)}
								>
									{Object.entries(WITNESS_ROLE_LABELS).map(([k, label]) => (
										<option key={k} value={k}>
											{label}
										</option>
									))}
								</select>
							</label>
							<label className="director-field">
								<span>可见度（visibility）</span>
								<select
									aria-label="见证可见度"
									data-witness-visibility="1"
									value={witnessVisibility}
									onChange={(e) => setWitnessVisibility(e.target.value)}
								>
									{Object.entries(VISIBILITY_LABELS).map(([k, label]) => (
										<option key={k} value={k}>
											{label}
										</option>
									))}
								</select>
							</label>
							<label className="director-field">
								<span>所属章节（可选）</span>
								<select
									aria-label="见证章节"
									data-witness-chapter="1"
									value={witnessChapterId}
									onChange={(e) => setWitnessChapterId(e.target.value)}
								>
									<option value="">跟随事件章节</option>
									{chapters.map((ch) => (
										<option key={ch.id} value={String(ch.id)}>
											{ch.title || `第 ${ch.id} 章`}
										</option>
									))}
								</select>
							</label>
							<label className="director-field">
								<span>备注</span>
								<input
									type="text"
									data-witness-note="1"
									placeholder="如：躲在屏风后偷听到盟约细节"
									value={witnessNote}
									onChange={(e) => setWitnessNote(e.target.value)}
								/>
							</label>
							<label className="director-checkbox">
								<input
									type="checkbox"
									data-witness-proposal-mode="1"
									checked={witnessAsProposal}
									onChange={(e) => setWitnessAsProposal(e.target.checked)}
								/>
								<span>以待审提案暂存（mode: proposal）</span>
							</label>
							<button
								type="submit"
								className="btn btn-primary btn-small"
								data-witness-submit="1"
								disabled={busy || !witnessEventId || !witnessCharId}
							>
								{witnessAsProposal ? "暂存见证提案" : "记录见证人"}
							</button>
						</form>
					</div>
				</TabsContent>

				<TabsContent value="disclosure">
					<form className="studio-card" onSubmit={handleDisclosureCheck}>
						<h3>视角泄密检查（Interlocutor-Aware Disclosure Gate）</h3>
						<div className="director-inline-fields">
							<label className="director-field">
								<span>发言 / 视角角色</span>
								<select
									aria-label="泄密检查角色"
									data-disclosure-char="1"
									value={checkCharId}
									onChange={(e) => setCheckCharId(e.target.value)}
								>
									<option value="">选择角色…</option>
									{allCharacters.map((c) => (
										<option key={c.id} value={String(c.id)}>
											{c.name}
										</option>
									))}
								</select>
							</label>
							<label className="director-field">
								<span>检测章节（chapter_id）</span>
								<select
									aria-label="泄密检查章节"
									data-disclosure-chapter="1"
									value={checkChapterId}
									onChange={(e) => setCheckChapterId(e.target.value)}
								>
									<option value="">
										{chapterFilter
											? `沿用顶部截止（#${chapterFilter}）`
											: "最新进度"}
									</option>
									{chapters.map((ch) => (
										<option key={ch.id} value={String(ch.id)}>
											{ch.title || `第 ${ch.id} 章`}
										</option>
									))}
								</select>
							</label>
							<label className="director-checkbox">
								<input
									type="checkbox"
									data-disclosure-llm-check="1"
									checked={checkEnableLlm}
									onChange={(e) => setCheckEnableLlm(e.target.checked)}
								/>
								<span>启用 LLM 语义核查（enable_llm_check）</span>
							</label>
						</div>

						<fieldset
							className="director-char-picker"
							aria-label="在场听众 / 对话对象"
						>
							<span className="director-picker-label">
								在场听众（listener_character_ids）：
							</span>
							{allCharacters
								.filter((c) => String(c.id) !== String(checkCharId))
								.map((c) => {
									const checked = checkListenerIds.includes(Number(c.id));
									return (
										<label
											key={c.id}
											className={`director-char-chip${checked ? " is-selected" : ""}`}
										>
											<input
												type="checkbox"
												data-disclosure-listener={c.id}
												checked={checked}
												onChange={() => toggleListener(c.id)}
											/>
											<span>{c.name}</span>
										</label>
									);
								})}
						</fieldset>

						<label className="director-field">
							<span>待检测台词或段落</span>
							<textarea
								rows={4}
								data-disclosure-text="1"
								placeholder="输入该角色即将说出的台词或心理描写，检测是否泄露其未知秘密或违反对听众的隐瞒边界…"
								value={checkText}
								onChange={(e) => setCheckText(e.target.value)}
							/>
						</label>
						<button
							type="submit"
							className="btn btn-primary btn-small"
							data-disclosure-submit="1"
							disabled={busy || !checkCharId || !checkText.trim()}
						>
							检测视角泄密
						</button>

						{checkResult ? (
							<div
								className={`studio-detail-box${checkResult.blocked ? " is-danger" : " is-ok"}`}
								data-disclosure-result="1"
							>
								<strong>
									{checkResult.passed
										? "✓ 未检测到视角泄密"
										: "⚠ 触发视角保密门禁（已拦截）"}
								</strong>
								{checkResult.leakedFactIds?.length ? (
									<p>泄露事实 ID：{checkResult.leakedFactIds.join("、")}</p>
								) : null}
								{checkResult.violations?.length ? (
									<ul className="studio-kv-list">
										{checkResult.violations.map((v, idx) => {
											const vType = v.violationType || "first_order_leak";
											const vLabel = VIOLATION_TYPE_LABELS[vType] || vType;
											const targetLabel =
												v.targetCharacterName ||
												(v.targetCharacterId != null
													? charNameById.get(Number(v.targetCharacterId)) ||
														`角色 #${v.targetCharacterId}`
													: null);
											return (
												<li
													key={`${v.factId || idx}-${vType}-${v.targetCharacterId || ""}`}
													data-violation-type={vType}
												>
													<span className="epistemic-irony-badge is-high">
														{vLabel}（{vType}）
													</span>{" "}
													{targetLabel ? (
														<span
															className="studio-badge"
															data-violation-target={
																v.targetCharacterId ?? targetLabel
															}
														>
															听众：{targetLabel}
														</span>
													) : null}{" "}
													<span>
														{v.reason || v.matchedKeyword || JSON.stringify(v)}
													</span>
												</li>
											);
										})}
									</ul>
								) : null}
							</div>
						) : null}
					</form>
				</TabsContent>

				<TabsContent value="propagation">
					<EpistemicPropagationSection
						bookId={bookId}
						characters={allCharacters}
						branchId={branchFilter}
						onDataChanged={loadMatrix}
					/>
				</TabsContent>
			</Tabs>

			<Dialog open={provenanceOpen} onOpenChange={setProvenanceOpen}>
				<DialogContent data-provenance-drawer="1">
					<DialogHeader>
						<DialogTitle>
							信念溯源历史 · {provenanceTarget?.factTitle || ""}
						</DialogTitle>
						<DialogDescription>
							{provenanceTarget
								? provenanceTarget.beliefOrder === 2
									? `二阶心智：${provenanceTarget.characterName} → ${provenanceTarget.aboutCharacterName}（${provenanceTarget.factKey}）`
									: `一阶信念：${provenanceTarget.characterName}（${provenanceTarget.factKey}）`
								: ""}
						</DialogDescription>
					</DialogHeader>
					{provenanceLoading ? (
						<div className="workbench-loading">正在加载信念版本链…</div>
					) : provenanceItems.length === 0 ? (
						<div className="workbench-empty-card">
							暂无该单元格的历史信念版本记录（当前为默认未知态或仅通过事件见证推导）。
						</div>
					) : (
						<ol className="epistemic-provenance-list">
							{provenanceItems.map((item) => {
								const displayStatus =
									item.belief_order === 2
										? item.attributed_status || item.status
										: item.status;
								const chapterLabel =
									item.effective_chapter_id != null
										? chapterTitleById.get(Number(item.effective_chapter_id)) ||
											`章节 #${item.effective_chapter_id}`
										: "未指定章节";
								const sourceCharLabel =
									item.source_character_id != null
										? charNameById.get(Number(item.source_character_id)) ||
											`角色 #${item.source_character_id}`
										: null;
								return (
									<li
										key={item.id || `${item.version}-${item.fact_key}`}
										className="epistemic-provenance-item"
										data-provenance-version={item.version ?? 1}
									>
										<div className="epistemic-pill-row">
											<span className="epistemic-version-badge">
												v{item.version ?? 1}
											</span>
											<span
												className={`epistemic-pill is-${displayStatus || "unknown"}`}
											>
												{STATUS_LABELS[displayStatus] || displayStatus}
											</span>
											<span className="field-hint">
												置信度：{formatConfidence(item.confidence)}
											</span>
										</div>
										{item.belief_claim ? (
											<p className="epistemic-provenance-claim">
												{item.belief_claim}
											</p>
										) : null}
										<div className="epistemic-provenance-meta">
											<span>生效章节：{chapterLabel}</span>
											{item.story_time_order != null ? (
												<span>故事时序：{item.story_time_order}</span>
											) : null}
											{item.revision_reason ? (
												<span>变更原因：{item.revision_reason}</span>
											) : null}
											{sourceCharLabel ? (
												<span>消息来源：{sourceCharLabel}</span>
											) : null}
											{item.source_event_id != null ? (
												<span>来源事件：#{item.source_event_id}</span>
											) : null}
											{item.supersedes_belief_id != null ? (
												<span>替代版本：#{item.supersedes_belief_id}</span>
											) : null}
											{item.contradicted_by_event_id != null ? (
												<span>反证事件：#{item.contradicted_by_event_id}</span>
											) : null}
											{item.adoption_outcome ? (
												<span>采信结果：{item.adoption_outcome}</span>
											) : null}
											{item.trust_score_at_adoption != null ? (
												<span>
													采信信任度：
													{Number(item.trust_score_at_adoption).toFixed(2)}
												</span>
											) : null}
											{item.salience != null ? (
												<span>
													记忆显著性：{formatConfidence(item.salience)}
												</span>
											) : null}
										</div>
									</li>
								);
							})}
						</ol>
					)}
				</DialogContent>
			</Dialog>
		</section>
	);
}
