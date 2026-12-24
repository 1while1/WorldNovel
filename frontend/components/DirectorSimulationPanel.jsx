// 导演模拟沙盘（Director Simulation Sandbox）：
// 对接真实无头多角色推演后端（POST /api/books/:bookId/simulations、
// GET /api/books/:bookId/simulations/:simId/stream SSE、cancel、promote、
// characters/:characterId/states BDI、intervene、resume、render/renders/export），
// 复用 chat-event-hub 多路复用事件流存储（按 (runId, actorId) 隔离并发角色通道），
// 支持 BDI 心智状态检查器与折叠内心独白、节拍表编排与实时进度、每回合 Critic 裁决流与实时介入/原地续演、
// 以及文风对齐散文渲染预览与零自动写正典显式导出。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getApp } from "../lib/app-runtime.js";
import {
	createStreamStore,
	getDefaultStreamStore,
} from "../lib/chat-event-hub.js";
import {
	advanceWorldClock,
	cancelSimulation,
	exportSimulationRender,
	getSimulation,
	getSimulationCharacterStates,
	getWorldClock,
	interveneSimulation,
	listBranches,
	listRenderVerifications,
	listScenes,
	listSimulationRenders,
	listSimulationStorylines,
	listSimulations,
	pauseSimulation,
	pauseWorldClock,
	planSimulationStoryline,
	previewBranchTimeSkip,
	previewWorldClockSkip,
	promoteSimulationProposals,
	renderSimulationProse,
	resumeSimulation,
	resumeWorldClock,
	revealFact,
	startSimulation,
	streamSimulation,
	updateSimulationStoryline,
	upsertBelief,
	validateSimulationSetup,
	verifySimulationRender,
} from "../lib/world-model-api.js";
import OffscreenEvolutionPanel from "./OffscreenEvolutionPanel.jsx";
import ProseFactVerificationSection, {
	isBlockingDispute,
} from "./ProseFactVerificationSection.jsx";
import SimulationControlPanel from "./SimulationControlPanel.jsx";
import SimulationPreviewDiffPanel from "./SimulationPreviewDiffPanel.jsx";
import StorylinePlannerSection from "./StorylinePlannerSection.jsx";

const STATUS_LABELS = {
	idle: "待命",
	starting: "启动中…",
	running: "推演进行中",
	paused: "已暂停（可介入/续演）",
	finished: "推演完成",
	cancelled: "已取消",
	failed: "推演失败",
};

const BEAT_STATUS_LABELS = {
	pending: "待开始",
	active: "进行中",
	completed: "已完成",
	skipped: "已跳过",
};

const BEAT_REASON_LABELS = {
	condition_met: "条件达成",
	max_turns_reached: "达到回合上限",
};

const CRITIC_ACTION_LABELS = {
	approve: "通过（Approve）",
	steer_next_turn: "引导下回合（Steer）",
	retry_turn: "重演本回合（Retry）",
	pause_for_author: "暂停等待导演（Pause）",
};

const ACTION_TYPE_LABELS = {
	act: "行动（Act）",
	wait: "等待（Wait）",
	abandon: "放弃（Abandon）",
	replan: "重规划（Replan）",
};

const CLOCK_STATUS_LABELS = {
	running: "运行中",
	paused: "已暂停",
};

function fmtStructuredValue(v) {
	if (v === null || v === undefined || v === "") return "（空）";
	if (typeof v === "object") return JSON.stringify(v);
	return String(v);
}

function normalizeTurnObservations(raw) {
	if (!raw) return [];
	if (Array.isArray(raw)) {
		return raw.filter(Boolean).map((item, idx) =>
			typeof item === "string"
				? { key: `obs-${idx}`, label: `观察 #${idx + 1}`, text: item }
				: {
						key: String(item.character_id ?? item.characterId ?? idx),
						characterId: item.character_id ?? item.characterId ?? null,
						label:
							item.character_name ||
							item.characterName ||
							(item.character_id != null
								? `角色 #${item.character_id}`
								: item.characterId != null
									? `角色 #${item.characterId}`
									: `观察 #${idx + 1}`),
						text:
							item.observation ??
							item.text ??
							item.summary ??
							item.content ??
							fmtStructuredValue(item),
					},
		);
	}
	if (typeof raw === "object") {
		return Object.entries(raw).map(([k, val]) => ({
			key: String(k),
			characterId: Number.isFinite(Number(k)) ? Number(k) : null,
			label: Number.isFinite(Number(k)) ? `角色 #${k}` : k,
			text:
				typeof val === "string"
					? val
					: (val?.observation ??
						val?.text ??
						val?.summary ??
						fmtStructuredValue(val)),
		}));
	}
	return [];
}

const TERMINAL_SSE_TYPES = new Set([
	"simulation_finished",
	"simulation_error",
	"simulation_cancelled",
	"simulation_paused",
]);

function actorKey(characterId) {
	return `char-${characterId}`;
}

function safeJsonParse(raw, fallback) {
	if (raw == null) return fallback;
	if (typeof raw !== "string") return raw;
	try {
		return JSON.parse(raw);
	} catch {
		return fallback;
	}
}

function normalizeBdiList(raw) {
	const parsed = safeJsonParse(raw, []);
	if (Array.isArray(parsed)) return parsed;
	if (parsed && typeof parsed === "object") {
		return Object.entries(parsed).map(([k, v]) =>
			typeof v === "string" ? `${k}: ${v}` : { key: k, ...v },
		);
	}
	return typeof raw === "string" && raw.trim() ? [raw.trim()] : [];
}

function formatBdiItem(item) {
	if (item == null) return "";
	if (typeof item === "string" || typeof item === "number") return String(item);
	if (typeof item === "object") {
		const parts = [
			item.factKey || item.fact_key || item.key || item.title || item.id,
			item.status,
			item.claim ||
				item.belief_claim ||
				item.beliefClaim ||
				item.summary ||
				item.description ||
				item.text ||
				item.goal,
		].filter(Boolean);
		return parts.length > 0 ? parts.join(" · ") : JSON.stringify(item);
	}
	return String(item);
}

function hasMonologueSecretWarning(disclosureMeta) {
	if (!disclosureMeta || typeof disclosureMeta !== "object") return false;
	if (
		disclosureMeta.monologueBlocked ||
		disclosureMeta.privateBlocked ||
		disclosureMeta.blocked ||
		disclosureMeta.warning ||
		disclosureMeta.hasWarning ||
		disclosureMeta.secretWarning ||
		disclosureMeta.leaked
	) {
		return true;
	}
	const leakedLists = [
		disclosureMeta.monologueLeakedFactIds,
		disclosureMeta.leakedFactIds,
		disclosureMeta.leaked_fact_ids,
		disclosureMeta.violations,
	];
	return leakedLists.some((list) => Array.isArray(list) && list.length > 0);
}

function getDisclosureWarningFacts(disclosureMeta) {
	if (!disclosureMeta || typeof disclosureMeta !== "object") return [];
	const candidates = [
		disclosureMeta.monologueLeakedFactIds,
		disclosureMeta.leakedFactIds,
		disclosureMeta.leaked_fact_ids,
	];
	for (const list of candidates) {
		if (Array.isArray(list) && list.length > 0) return list;
	}
	if (Array.isArray(disclosureMeta.violations)) {
		return disclosureMeta.violations
			.map((v) => v?.factId || v?.fact_id || v?.factKey || v?.message)
			.filter(Boolean);
	}
	return [];
}

function normalizeBdiState(raw) {
	if (!raw || typeof raw !== "object") return null;
	const src =
		raw.state && typeof raw.state === "object" ? { ...raw, ...raw.state } : raw;
	const characterId = src.characterId ?? src.character_id;
	if (characterId == null) return null;
	const turn = Number(src.turn ?? 0);
	const disclosureMeta = safeJsonParse(
		src.disclosureMeta ?? src.disclosure_meta ?? src.disclosure_meta_json,
		null,
	);
	const planState = safeJsonParse(
		src.planState ?? src.plan_state ?? src.plan_state_json,
		null,
	);
	const provenance = safeJsonParse(src.provenance ?? src.provenance_json, null);
	return {
		characterId: Number(characterId),
		characterName: src.characterName || src.character_name || "",
		turn: Number.isFinite(turn) ? turn : 0,
		beliefs: normalizeBdiList(src.beliefs ?? src.beliefs_json),
		desires: normalizeBdiList(src.desires ?? src.desires_json),
		intentions: normalizeBdiList(src.intentions ?? src.intentions_json),
		emotionalState: String(
			src.emotionalState ?? src.emotional_state ?? "",
		).trim(),
		innerMonologue: String(
			src.innerMonologue ??
				src.inner_monologue ??
				src.privateThought ??
				src.private_thought ??
				"",
		),
		publicAction: String(
			src.publicAction ?? src.public_action ?? src.action ?? "",
		),
		actionType: String(src.actionType ?? src.action_type ?? "").trim(),
		provenance,
		planState,
		blocked: Boolean(
			src.blocked || planState?.blocked || planState?.status === "blocked",
		),
		blockedReason: String(
			src.blockedReason ??
				src.blocked_reason ??
				planState?.blockedReason ??
				planState?.blocked_reason ??
				"",
		).trim(),
		disclosureMeta,
	};
}

function mergeBdiStateMap(prevMap, incomingList) {
	const next = { ...prevMap };
	let changed = false;
	for (const item of incomingList) {
		const norm = normalizeBdiState(item);
		if (!norm) continue;
		const key = String(norm.characterId);
		const existing = Array.isArray(next[key]) ? [...next[key]] : [];
		const idx = existing.findIndex((s) => s.turn === norm.turn);
		if (idx >= 0) {
			const merged = {
				...existing[idx],
				...norm,
				beliefs: norm.beliefs.length > 0 ? norm.beliefs : existing[idx].beliefs,
				desires: norm.desires.length > 0 ? norm.desires : existing[idx].desires,
				intentions:
					norm.intentions.length > 0
						? norm.intentions
						: existing[idx].intentions,
				emotionalState: norm.emotionalState || existing[idx].emotionalState,
				innerMonologue: norm.innerMonologue || existing[idx].innerMonologue,
				publicAction: norm.publicAction || existing[idx].publicAction,
				actionType: norm.actionType || existing[idx].actionType,
				provenance: norm.provenance || existing[idx].provenance,
				planState: norm.planState || existing[idx].planState,
				blocked: norm.blocked || existing[idx].blocked,
				blockedReason: norm.blockedReason || existing[idx].blockedReason,
				disclosureMeta: norm.disclosureMeta || existing[idx].disclosureMeta,
			};
			existing[idx] = merged;
		} else {
			existing.push(norm);
		}
		existing.sort((a, b) => a.turn - b.turn);
		next[key] = existing;
		changed = true;
	}
	return changed ? next : prevMap;
}

function extractSimCharacterStates(sim) {
	const raw = sim?.characterStates ?? sim?.character_states;
	if (!raw) return [];
	if (Array.isArray(raw)) return raw;
	if (typeof raw === "object") {
		const out = [];
		for (const [charId, val] of Object.entries(raw)) {
			if (Array.isArray(val)) {
				for (const entry of val) {
					out.push({ characterId: Number(charId), ...entry });
				}
			} else if (val && typeof val === "object") {
				out.push({ characterId: Number(charId), ...val });
			}
		}
		return out;
	}
	return [];
}

function parseAbstractActToBeats(scene) {
	if (!scene) return [];
	const rawText = String(scene.abstract_act || scene.abstractAct || "").trim();
	const sceneTitle = String(scene.title || `场景 #${scene.id}`).trim();
	if (!rawText) {
		return [
			{
				id: `beat_scene_${scene.id}_1`,
				title: sceneTitle,
				goal: sceneTitle,
				exitCondition: "",
				maxTurns: 2,
			},
		];
	}
	const parts = rawText
		.split(/\r?\n|[；;→]+/)
		.map((line) => line.replace(/^\s*(?:\d+[.、)）]|[-*•])\s*/, "").trim())
		.filter(Boolean);
	const lines = parts.length > 0 ? parts : [rawText];
	return lines.map((line, idx) => ({
		id: `beat_scene_${scene.id}_${idx + 1}`,
		title: lines.length === 1 ? sceneTitle : `${sceneTitle} · 节拍 ${idx + 1}`,
		goal: line,
		exitCondition: "",
		maxTurns: 2,
	}));
}

function normalizeBeatItem(beat, idx) {
	if (!beat || typeof beat !== "object") return null;
	return {
		id: String(beat.id || `beat_${idx + 1}`),
		title: String(beat.title || `节拍 ${idx + 1}`),
		goal: String(beat.goal || beat.description || ""),
		exitCondition: String(beat.exitCondition || beat.exit_condition || ""),
		maxTurns: Math.max(1, Number(beat.maxTurns ?? beat.max_turns ?? 2) || 2),
	};
}

function normalizeRenderRecord(raw) {
	if (!raw || typeof raw !== "object") return null;
	const id = raw.id ?? raw.renderId ?? raw.render_id;
	if (id == null) return null;
	const stylePacksRaw =
		raw.stylePackNames ??
		raw.style_pack_names ??
		raw.resolvedStylePacks ??
		raw.stylePacks ??
		raw.style_packs ??
		safeJsonParse(raw.style_packs_json, []);
	const stylePacks = Array.isArray(stylePacksRaw)
		? stylePacksRaw
				.map((p) => (typeof p === "string" ? p : p?.name || p?.title || p?.id))
				.filter(Boolean)
		: [];
	const sceneMetaRaw = safeJsonParse(
		raw.sceneMetadata ??
			raw.scene_metadata ??
			raw.suggestedSceneMetadata ??
			raw.suggested_scene_metadata ??
			raw.scene_metadata_json,
		{},
	);
	const exportTarget =
		raw.exportTarget && typeof raw.exportTarget === "object"
			? raw.exportTarget
			: safeJsonParse(raw.export_target_json, null);
	const rawProse =
		typeof raw.renderedProse === "string" && raw.renderedProse.length > 0
			? raw.renderedProse
			: (raw.prose ??
				raw.content ??
				raw.rendered_prose ??
				raw.renderedProse ??
				"");
	return {
		id,
		simId: raw.simId ?? raw.sim_id,
		povCharacterId: raw.povCharacterId ?? raw.pov_character_id ?? null,
		storylineId: raw.storylineId ?? raw.storyline_id ?? null,
		turnStart: Number(raw.turnStart ?? raw.turn_start ?? 1) || 1,
		turnEnd: Number(raw.turnEnd ?? raw.turn_end ?? 1) || 1,
		prose: String(rawProse),
		stylePacks,
		sceneMetadata:
			sceneMetaRaw && typeof sceneMetaRaw === "object" ? sceneMetaRaw : {},
		model: raw.model || raw.modelName || raw.model_name || "",
		createdAt: raw.createdAt || raw.created_at || "",
		exportedChapterId:
			exportTarget?.chapterId ??
			exportTarget?.chapter_id ??
			raw.exportedChapterId ??
			raw.exported_chapter_id ??
			null,
		exportedSceneId:
			exportTarget?.sceneId ??
			exportTarget?.scene_id ??
			raw.exportedSceneId ??
			raw.exported_scene_id ??
			null,
	};
}

function normalizeProseText(text) {
	return String(text || "")
		.replace(/\r\n/g, "\n")
		.trim();
}

function isSha256Hex(value) {
	return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value.trim());
}

async function computeSha256Hex(text) {
	try {
		const subtle = globalThis.crypto?.subtle;
		if (!subtle || typeof subtle.digest !== "function") return null;
		const encoded = new TextEncoder().encode(normalizeProseText(text));
		const buf = await subtle.digest("SHA-256", encoded);
		return Array.from(new Uint8Array(buf))
			.map((b) => b.toString(16).padStart(2, "0"))
			.join("");
	} catch {
		return null;
	}
}

function extractErrorCode(err) {
	return (
		err?.code || err?.data?.code || err?.body?.code || err?.error?.code || ""
	);
}

function formatExportError(err) {
	const code = extractErrorCode(err);
	const rawMsg = err?.message || "";
	if (
		code === "VERIFICATION_REQUIRED" ||
		rawMsg.includes("VERIFICATION_REQUIRED")
	) {
		return {
			code: "VERIFICATION_REQUIRED",
			message:
				"导出被拒绝（409 VERIFICATION_REQUIRED）：导出前必须先点击「核对事实 / Verify Facts」完成双向事实校验。",
			isConsistencyViolation: false,
		};
	}
	if (code === "VERIFICATION_STALE" || rawMsg.includes("VERIFICATION_STALE")) {
		return {
			code: "VERIFICATION_STALE",
			message:
				"导出被拒绝（409 VERIFICATION_STALE）：正文已修改，请点击「重新核对 / Re-Verify」后再导出。",
			isConsistencyViolation: false,
		};
	}
	if (
		code === "UNCONFIRMED_DISPUTES" ||
		rawMsg.includes("UNCONFIRMED_DISPUTES")
	) {
		return {
			code: "UNCONFIRMED_DISPUTES",
			message:
				"导出被拒绝（409 UNCONFIRMED_DISPUTES）：存在未确认的阻断性事实争议，请逐项勾选确认或修改正文重新核对后再试。",
			isConsistencyViolation: false,
		};
	}
	if (code === "CHAPTER_LOCKED" || rawMsg.includes("CHAPTER_LOCKED")) {
		return {
			code: "CHAPTER_LOCKED",
			message:
				"导出被拒绝（409 CHAPTER_LOCKED）：目标章节已锁定，禁止写入或覆盖。请切换至未锁定草稿章节或选择新建章节。",
			isConsistencyViolation: false,
		};
	}
	if (code === "CHAPTER_CONFLICT" || rawMsg.includes("CHAPTER_CONFLICT")) {
		return {
			code: "CHAPTER_CONFLICT",
			message:
				"导出被拒绝（409 CHAPTER_CONFLICT）：目标章节版本（Revision）已发生变更，请刷新章节列表确认最新内容后再试。",
			isConsistencyViolation: false,
		};
	}
	if (
		code === "CONSISTENCY_VIOLATION" ||
		rawMsg.includes("CONSISTENCY_VIOLATION")
	) {
		return {
			code: "CONSISTENCY_VIOLATION",
			message: `导出被拒绝（409 CONSISTENCY_VIOLATION）：正文触发一致性硬校验冲突${rawMsg ? `（${rawMsg}）` : ""}。请修改散文内容，或显式勾选「允许追溯修订（allowRetcon）」并填写原因后重试。`,
			isConsistencyViolation: true,
		};
	}
	return {
		code: code || "EXPORT_FAILED",
		message: rawMsg || "导出散文失败，请稍后重试。",
		isConsistencyViolation: false,
	};
}

export default function DirectorSimulationPanel({
	bookId,
	characters: injectedCharacters,
	store: injectedStore,
}) {
	const storeRef = useRef(injectedStore || null);
	if (!storeRef.current) {
		storeRef.current =
			injectedStore || getDefaultStreamStore() || createStreamStore();
	}
	const store = storeRef.current;

	const [characters, setCharacters] = useState(() =>
		Array.isArray(injectedCharacters) ? injectedCharacters : [],
	);
	const [selectedCharIds, setSelectedCharIds] = useState(() =>
		Array.isArray(injectedCharacters)
			? injectedCharacters.slice(0, 3).map((c) => c.id)
			: [],
	);
	const [branches, setBranches] = useState([]);
	const [branchId, setBranchId] = useState("");
	const [scenes, setScenes] = useState([]);
	const [selectedSceneId, setSelectedSceneId] = useState("");
	const [beatSheet, setBeatSheet] = useState([]);
	const [beatProgress, setBeatProgress] = useState([]);
	const [chapters, setChapters] = useState([]);

	const [premise, setPremise] = useState(
		"雨夜渡口对峙：各方隐瞒真实目的，在巡防到来前试探彼此底牌。",
	);
	const [turns, setTurns] = useState(3);
	const [includeCritic, setIncludeCritic] = useState(false);
	const [proactiveMode, setProactiveMode] = useState(false);
	const [maxBlockedRetries, setMaxBlockedRetries] = useState(2);
	const [storyTimeOrder, setStoryTimeOrder] = useState("");

	// Pre-flight setup validation (#67 AC2)
	const [preflight, setPreflight] = useState({
		loading: false,
		checked: false,
		valid: true,
		errors: [],
		warnings: [],
	});

	const [simulations, setSimulations] = useState([]);
	const [activeSim, setActiveSim] = useState(null);
	const [status, setStatus] = useState("idle");
	const [error, setError] = useState(null);
	const [notice, setNotice] = useState(null);
	const [liveEvents, setLiveEvents] = useState([]);
	const [disclosureGates, setDisclosureGates] = useState([]);
	const [criticVerdicts, setCriticVerdicts] = useState([]);
	const [interventions, setInterventions] = useState([]);
	const [interventionNote, setInterventionNote] = useState("");
	const [resumeAdditionalTurns, setResumeAdditionalTurns] = useState(0);

	// Workflow 1: BDI states & collapsible inner monologue
	const [bdiStatesByChar, setBdiStatesByChar] = useState({});
	const [expandedMonologues, setExpandedMonologues] = useState({});
	const [bdiDrawerCharId, setBdiDrawerCharId] = useState(null);
	const [bdiDrawerTurn, setBdiDrawerTurn] = useState(null);
	const [bdiDrawerLoading, setBdiDrawerLoading] = useState(false);

	// Workflow 4: Prose Renderer modal & explicit export
	const [proseModalOpen, setProseModalOpen] = useState(false);
	const [proseRenders, setProseRenders] = useState([]);
	const [selectedRenderId, setSelectedRenderId] = useState("");
	const [prosePovCharId, setProsePovCharId] = useState("");
	const [proseTurnStart, setProseTurnStart] = useState(1);
	const [proseTurnEnd, setProseTurnEnd] = useState(1);
	const [proseStyleEnabled, setProseStyleEnabled] = useState(true);
	const [proseDraftContent, setProseDraftContent] = useState("");
	const [proseSceneMeta, setProseSceneMeta] = useState({
		title: "",
		abstract_act: "",
		location_label: "",
		story_time_label: "",
	});
	const [proseBusy, setProseBusy] = useState(false);
	const [proseError, setProseError] = useState(null);
	const [proseNotice, setProseNotice] = useState(null);
	const [exportMode, setExportMode] = useState("new_chapter");
	const [exportTitle, setExportTitle] = useState("");
	const [exportChapterId, setExportChapterId] = useState("");
	const [exportCreateScene, setExportCreateScene] = useState(true);
	const [exportAllowRetcon, setExportAllowRetcon] = useState(false);
	const [exportRetconReason, setExportRetconReason] = useState("");
	const [exportNeedsRetconOption, setExportNeedsRetconOption] = useState(false);

	// Storyline Planner (#75)
	const [storylines, setStorylines] = useState([]);
	const [activeStorylineId, setActiveStorylineId] = useState("");
	const [useStorylineForRender, setUseStorylineForRender] = useState(false);
	const [storylineBusy, setStorylineBusy] = useState(false);
	const [storylineError, setStorylineError] = useState(null);

	// Pre-Export Bidirectional Fact Verification (#76)
	const [latestVerification, setLatestVerification] = useState(null);
	const [verifiedProseText, setVerifiedProseText] = useState(null);
	const [verificationLoading, setVerificationLoading] = useState(false);
	const [verifyingProse, setVerifyingProse] = useState(false);
	const [confirmedDisputeIds, setConfirmedDisputeIds] = useState([]);
	const verificationReqIdRef = useRef(0);

	const [laneTick, setLaneTick] = useState(0);
	const [busyAction, setBusyAction] = useState(false);
	const [gateDecisionNote, setGateDecisionNote] = useState("");
	const [selectedProposalIds, setSelectedProposalIds] = useState([]);

	// World Clock & Read-Only Time-Skip Preview (#69)
	const [worldClock, setWorldClock] = useState(null);
	const [clockBusy, setClockBusy] = useState(false);
	const [clockSkipDays, setClockSkipDays] = useState("1");
	const [clockPreview, setClockPreview] = useState(null);

	// Long-Run Horizon, LLM Budgets, Replay Mode & Offscreen Toggle (#78 / #71)
	const [horizonDays, setHorizonDays] = useState("");
	const [maxLlmCalls, setMaxLlmCalls] = useState("");
	const [maxTokens, setMaxTokens] = useState("");
	const [maxCostUsd, setMaxCostUsd] = useState("");
	const [replayMode, setReplayMode] = useState("live");
	const [offscreenEnabled, setOffscreenEnabled] = useState(false);

	const streamHandleRef = useRef(null);
	const mountedRef = useRef(true);
	const seqByActorRef = useRef(new Map());
	const lastSeqRef = useRef(0);

	const runId = activeSim?.id || `sim-${bookId || "local"}-idle`;

	function nextActorSeq(actorId) {
		const next = (seqByActorRef.current.get(actorId) || 0) + 1;
		seqByActorRef.current.set(actorId, next);
		return next;
	}

	function stopStreamOnly() {
		if (streamHandleRef.current) {
			streamHandleRef.current.abort("cleanup");
			streamHandleRef.current = null;
		}
	}

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (streamHandleRef.current) {
				streamHandleRef.current.abort("cleanup");
				streamHandleRef.current = null;
			}
		};
	}, []);

	useEffect(() => {
		if (!bookId) return;
		let alive = true;
		const app = getApp();

		const charPromise = Array.isArray(injectedCharacters)
			? Promise.resolve({ characters: injectedCharacters })
			: app
					.api(
						"GET",
						`/api/books/${encodeURIComponent(bookId)}/characters?limit=50`,
					)
					.catch(() => ({ characters: [] }));

		Promise.all([
			charPromise,
			listBranches(bookId).catch(() => ({ items: [] })),
			listSimulations(bookId).catch(() => ({ simulations: [] })),
			listScenes(bookId).catch(() => ({ scenes: [], items: [] })),
			app
				.api("GET", `/api/books/${encodeURIComponent(bookId)}/chapters`)
				.catch(() => ({ chapters: [] })),
		]).then(([charRes, branchRes, simRes, sceneRes, chapterRes]) => {
			if (!alive) return;
			const charList = charRes?.characters || charRes?.items || [];
			setCharacters(charList);
			setSelectedCharIds((prev) =>
				prev.length > 0 ? prev : charList.slice(0, 3).map((c) => c.id),
			);
			setBranches(branchRes?.items || []);
			setSimulations(simRes?.simulations || []);
			setScenes(sceneRes?.scenes || sceneRes?.items || []);
			setChapters(chapterRes?.chapters || chapterRes?.items || []);
		});

		return () => {
			alive = false;
		};
	}, [bookId, injectedCharacters]);

	const runPreflightValidation = useCallback(
		async (overrideCharIds) => {
			const ids = overrideCharIds ?? selectedCharIds;
			if (!bookId || !Array.isArray(ids) || ids.length === 0) {
				const emptyState = {
					loading: false,
					checked: false,
					valid: true,
					errors: [],
					warnings: [],
				};
				if (mountedRef.current) setPreflight(emptyState);
				return emptyState;
			}
			if (mountedRef.current) {
				setPreflight((prev) => ({ ...prev, loading: true }));
			}
			try {
				const payload = {
					participantIds: ids,
					branchId: branchId || undefined,
					storyTimeOrder:
						storyTimeOrder !== "" && Number.isFinite(Number(storyTimeOrder))
							? Number(storyTimeOrder)
							: undefined,
				};
				const res = await validateSimulationSetup(bookId, payload);
				const errors = Array.isArray(res?.errors) ? res.errors : [];
				const warnings = Array.isArray(res?.warnings) ? res.warnings : [];
				// Backward compatibility: if response is `{}` (unmocked legacy test), treat as valid
				const valid = res?.valid === false ? false : errors.length === 0;
				const next = {
					loading: false,
					checked: true,
					valid,
					errors,
					warnings,
				};
				if (mountedRef.current) setPreflight(next);
				return next;
			} catch (_err) {
				const fallback = {
					loading: false,
					checked: false,
					valid: true,
					errors: [],
					warnings: [],
				};
				if (mountedRef.current) setPreflight(fallback);
				return fallback;
			}
		},
		[bookId, selectedCharIds, branchId, storyTimeOrder],
	);

	useEffect(() => {
		if (!bookId || selectedCharIds.length === 0) {
			setPreflight({
				loading: false,
				checked: false,
				valid: true,
				errors: [],
				warnings: [],
			});
			return;
		}
		runPreflightValidation(selectedCharIds);
	}, [bookId, selectedCharIds, runPreflightValidation]);

	useEffect(() => {
		if (!bookId) return;
		let alive = true;
		getWorldClock(bookId, branchId ? { branch_id: branchId } : undefined)
			.then((res) => {
				if (!alive) return;
				if (res?.clock) {
					setWorldClock(res.clock);
				} else {
					setWorldClock({
						current_story_time: 0,
						story_time_label: "第0日",
						status: "running",
						calendar_unit: "day",
						branch_id: branchId ? Number(branchId) : null,
						persisted: false,
					});
				}
			})
			.catch(() => {
				if (!alive) return;
				setWorldClock((prev) => prev || null);
			});
		return () => {
			alive = false;
		};
	}, [bookId, branchId]);

	useEffect(() => {
		const unsub = store.subscribe({ runId }, () => {
			if (mountedRef.current) setLaneTick((n) => n + 1);
		});
		return () => {
			unsub();
		};
	}, [store, runId]);

	function syncBeatProgressFromSim(sim) {
		const rawSheet = sim?.beatSheet ?? sim?.beat_sheet;
		const rawState = sim?.beatState ?? sim?.beat_state;
		if (!Array.isArray(rawSheet) || rawSheet.length === 0) return;
		const normalized = rawSheet.map(normalizeBeatItem).filter(Boolean);
		const statuses =
			rawState?.beats || rawState?.statuses || rawState?.items || [];
		const currentIdx = Number(
			rawState?.currentBeatIndex ?? rawState?.current_beat_index ?? -1,
		);
		setBeatProgress((prev) =>
			normalized.map((beat, idx) => {
				const stEntry = Array.isArray(statuses)
					? statuses.find((s) => s?.id === beat.id) || statuses[idx]
					: statuses?.[beat.id];
				const prevItem = prev.find((p) => p.id === beat.id);
				let beatStatus =
					(typeof stEntry === "string" ? stEntry : stEntry?.status) ||
					prevItem?.status ||
					"pending";
				if (beatStatus === "pending" && idx === currentIdx) {
					beatStatus = "active";
				}
				return {
					...beat,
					status: beatStatus,
					reason:
						(typeof stEntry === "object" ? stEntry?.reason : "") ||
						prevItem?.reason ||
						"",
				};
			}),
		);
	}

	function ingestSimEvent(simId, evt) {
		if (!evt || typeof evt !== "object") return;
		const payload = evt.payload || {};
		if (evt.seq != null && Number(evt.seq) > lastSeqRef.current) {
			lastSeqRef.current = Number(evt.seq);
		}
		setLiveEvents((prev) => {
			if (prev.some((e) => e.seq === evt.seq && evt.seq != null)) return prev;
			return [...prev, evt];
		});

		if (evt.type === "simulation_started") {
			setStatus("running");
			const chars = Array.isArray(payload.characters) ? payload.characters : [];
			for (const c of chars) {
				const aid = actorKey(c.id);
				store.ingest({
					runId: simId,
					actorId: aid,
					seq: nextActorSeq(aid),
					type: "pov",
					payload: { pov: c.role ? `${c.role}视角` : "角色视角" },
				});
				store.ingest({
					runId: simId,
					actorId: aid,
					seq: nextActorSeq(aid),
					type: "status",
					payload: { status: "streaming" },
				});
			}
			if (Array.isArray(payload.beatSheet) && payload.beatSheet.length > 0) {
				setBeatProgress(
					payload.beatSheet
						.map(normalizeBeatItem)
						.filter(Boolean)
						.map((b) => ({ ...b, status: "pending", reason: "" })),
				);
			}
			return;
		}

		if (evt.type === "character_action") {
			const aid = actorKey(payload.characterId ?? payload.character_id);
			const prefix = payload.turn ? `[第 ${payload.turn} 回合] ` : "";
			const suffix = payload.redacted ? "\n（已由视角保密门禁拦截脱敏）" : "";
			const publicText =
				payload.publicAction ?? payload.public_action ?? payload.action ?? "";
			store.ingest({
				runId: simId,
				actorId: aid,
				seq: nextActorSeq(aid),
				type: "content",
				payload: {
					text: `${prefix}${publicText}${suffix}\n`,
				},
			});
			const innerText =
				payload.innerMonologue ??
				payload.inner_monologue ??
				payload.privateThought ??
				payload.private_thought ??
				"";
			const discMeta =
				payload.disclosureMeta ?? payload.disclosure_meta ?? null;
			const actionType = payload.actionType ?? payload.action_type ?? "";
			const provenance = payload.provenance ?? null;
			const planState = payload.planState ?? payload.plan_state ?? null;
			if (innerText || discMeta || actionType || provenance || planState) {
				setBdiStatesByChar((prev) =>
					mergeBdiStateMap(prev, [
						{
							characterId: payload.characterId ?? payload.character_id,
							characterName: payload.characterName ?? payload.character_name,
							turn: payload.turn ?? 1,
							innerMonologue: innerText,
							publicAction: publicText,
							actionType,
							provenance,
							planState,
							blocked: payload.blocked,
							blockedReason: payload.blockedReason ?? payload.blocked_reason,
							disclosureMeta: discMeta,
						},
					]),
				);
			}
			return;
		}

		if (evt.type === "character_bdi_updated") {
			setBdiStatesByChar((prev) => mergeBdiStateMap(prev, [payload]));
			return;
		}

		if (evt.type === "beat_started") {
			const beatId = payload.beatId ?? payload.beat_id ?? payload.beat?.id;
			const beatIndex = Number(
				payload.beatIndex ?? payload.beat_index ?? payload.index ?? -1,
			);
			const beatTitle = payload.title ?? payload.beat?.title ?? "";
			const beatGoal = payload.goal ?? payload.beat?.goal ?? "";
			setBeatProgress((prev) => {
				if (prev.length === 0) {
					return [
						{
							id: String(
								beatId || `beat_${beatIndex >= 0 ? beatIndex + 1 : 1}`,
							),
							title: beatTitle || `节拍 ${beatIndex >= 0 ? beatIndex + 1 : 1}`,
							goal: beatGoal,
							exitCondition:
								payload.exitCondition ?? payload.beat?.exitCondition ?? "",
							maxTurns: Number(payload.maxTurns ?? payload.beat?.maxTurns ?? 2),
							status: "active",
							reason: "",
						},
					];
				}
				return prev.map((b, idx) => {
					const matched =
						(beatId != null && String(b.id) === String(beatId)) ||
						(beatId == null && idx === beatIndex);
					if (matched) {
						return {
							...b,
							title: beatTitle || b.title,
							goal: beatGoal || b.goal,
							status: "active",
						};
					}
					return b;
				});
			});
			return;
		}

		if (evt.type === "beat_advanced") {
			const fromId =
				payload.fromBeatId ??
				payload.from_beat_id ??
				payload.beatId ??
				payload.beat_id;
			const toId = payload.toBeatId ?? payload.to_beat_id ?? payload.nextBeatId;
			const fromIndex = Number(
				payload.fromBeatIndex ??
					payload.from_beat_index ??
					payload.beatIndex ??
					payload.index ??
					-1,
			);
			const nextIndex = Number(
				payload.nextBeatIndex ??
					payload.next_beat_index ??
					payload.currentBeatIndex ??
					-1,
			);
			const reason = String(payload.reason || "");
			const completedStatus =
				payload.status === "skipped" ? "skipped" : "completed";
			setBeatProgress((prev) =>
				prev.map((b, idx) => {
					const isFrom =
						(fromId != null && String(b.id) === String(fromId)) ||
						(fromId == null && idx === fromIndex);
					if (isFrom) {
						return {
							...b,
							status: completedStatus,
							reason: reason || b.reason,
						};
					}
					const isNext =
						(toId != null && String(b.id) === String(toId)) ||
						(toId == null && nextIndex >= 0 && idx === nextIndex);
					if (isNext && b.status === "pending") {
						return { ...b, status: "active" };
					}
					return b;
				}),
			);
			return;
		}

		if (evt.type === "critic_verdict") {
			const v =
				payload.verdict && typeof payload.verdict === "object"
					? { ...payload, ...payload.verdict }
					: payload;
			setCriticVerdicts((prev) => {
				if (evt.seq != null && prev.some((item) => item.seq === evt.seq)) {
					return prev;
				}
				return [
					...prev,
					{
						seq: evt.seq,
						turn: v.turn,
						action: v.action || "approve",
						reason: v.reason || v.summary || "",
						directive: v.directive || v.cue || "",
						retryCount: v.retryCount ?? v.retry_count ?? 0,
					},
				];
			});
			return;
		}

		if (evt.type === "director_intervention") {
			const text = String(
				payload.note ?? payload.directorNote ?? payload.text ?? "",
			).trim();
			setInterventions((prev) => {
				if (evt.seq != null && prev.some((item) => item.seq === evt.seq)) {
					return prev;
				}
				return [
					...prev,
					{
						seq: evt.seq,
						turn: payload.turn,
						note: text,
					},
				];
			});
			return;
		}

		if (evt.type === "disclosure_gate") {
			setDisclosureGates((prev) => [
				...prev,
				{
					seq: evt.seq,
					turn: payload.turn,
					characterId: payload.characterId,
					characterName: payload.characterName,
					attempt: payload.attempt,
					blocked: Boolean(payload.blocked),
					outcome: payload.outcome || (payload.blocked ? "retry" : "passed"),
					stage: payload.stage || "rule",
					leakedFactIds: Array.isArray(payload.leakedFactIds)
						? payload.leakedFactIds
						: [],
					violations: Array.isArray(payload.violations)
						? payload.violations
						: [],
					resolved: false,
				},
			]);
			if (payload.characterId != null) {
				const aid = actorKey(payload.characterId);
				store.ingest({
					runId: simId,
					actorId: aid,
					seq: nextActorSeq(aid),
					type: "director_cue",
					payload: {
						cue: payload.blocked
							? `保密门禁(${payload.outcome || "blocked"})：${(payload.leakedFactIds || []).join(", ") || "未知事实"}`
							: "保密门禁重试通过",
					},
				});
			}
			return;
		}

		if (evt.type === "simulation_paused") {
			setStatus("paused");
			setNotice(
				`推演已在第 ${payload.turn || "?"} 回合暂停（原因：${payload.reason || "checkpoint"}）。你可以输入导演介入指令并原地继续推演。`,
			);
			return;
		}

		if (evt.type === "simulation_finished") {
			setStatus("finished");
			return;
		}

		if (evt.type === "simulation_cancelled") {
			setStatus("cancelled");
			return;
		}

		if (evt.type === "simulation_error") {
			setStatus("failed");
			setError(payload.message || payload.code || "推演运行出错");
		}
	}

	async function refreshSimulationSnapshot(simId) {
		if (!bookId || !simId) return;
		try {
			const res = await getSimulation(bookId, simId);
			if (!mountedRef.current) return;
			if (res?.simulation) {
				setActiveSim(res.simulation);
				setStatus(res.simulation.status || "finished");
				setSimulations((prev) => {
					const others = prev.filter((s) => s.id !== res.simulation.id);
					return [res.simulation, ...others];
				});
				const states = extractSimCharacterStates(res.simulation);
				if (states.length > 0) {
					setBdiStatesByChar((prev) => mergeBdiStateMap(prev, states));
				}
				syncBeatProgressFromSim(res.simulation);
			}
		} catch (_err) {
			// 忽略快照补拉失败，保留流中状态
		}
	}

	function attachStream(simId, afterSeq = 0) {
		stopStreamOnly();
		const handle = streamSimulation(bookId, simId, {
			afterSeq,
			onEvent: (evt) => {
				if (!mountedRef.current) return;
				ingestSimEvent(simId, evt);
				if (TERMINAL_SSE_TYPES.has(evt.type)) {
					refreshSimulationSnapshot(simId);
				}
			},
			onError: (err) => {
				if (!mountedRef.current) return;
				setError(err?.message || "推演 SSE 流连接失败");
				setStatus((prev) => (prev === "running" ? "failed" : prev));
			},
			onClose: ({ aborted }) => {
				if (!mountedRef.current) return;
				if (streamHandleRef.current === handle) {
					streamHandleRef.current = null;
				}
				if (!aborted) {
					refreshSimulationSnapshot(simId);
				}
			},
		});
		streamHandleRef.current = handle;
	}

	async function handleStartSimulation(overridePremise) {
		const finalPremise = String(
			overridePremise !== undefined ? overridePremise : premise,
		).trim();
		if (!proactiveMode && !finalPremise) {
			setError("请填写推演场景前提（premise）");
			return;
		}
		if (!selectedCharIds.length) {
			setError("请至少选择一位参与推演的角色");
			return;
		}
		// Pre-flight validation gate (#67 AC2)
		const preflightResult = await runPreflightValidation(selectedCharIds);
		if (!mountedRef.current) return;
		if (!preflightResult.valid && preflightResult.errors.length > 0) {
			setError("推演启动前预检未通过，请先修复下方阻断错误。");
			return;
		}
		stopStreamOnly();
		setError(null);
		setNotice(null);
		setBusyAction(true);
		setStatus("starting");
		setLiveEvents([]);
		setDisclosureGates([]);
		setCriticVerdicts([]);
		setInterventions([]);
		setBdiStatesByChar({});
		setExpandedMonologues({});
		setBdiDrawerCharId(null);
		seqByActorRef.current = new Map();
		lastSeqRef.current = 0;

		const cleanedBeats = beatSheet
			.map((b, idx) => ({
				id: b.id || `beat_${idx + 1}`,
				title: String(b.title || "").trim() || `节拍 ${idx + 1}`,
				goal: String(b.goal || "").trim(),
				exitCondition: String(b.exitCondition || "").trim() || undefined,
				maxTurns: Math.max(1, Number(b.maxTurns) || 2),
			}))
			.filter((b) => b.goal || b.title);

		const startPayload = {
			premise: finalPremise,
			characterIds: selectedCharIds,
			turns: Math.max(1, Number(turns) || 3),
			branchId: branchId || undefined,
			includeCritic,
			proactiveMode,
			maxBlockedRetries: Math.max(
				0,
				Math.min(10, Number(maxBlockedRetries) || 0),
			),
		};
		if (
			horizonDays !== "" &&
			Number.isFinite(Number(horizonDays)) &&
			Number(horizonDays) > 0
		) {
			startPayload.horizonDays = Number(horizonDays);
		}
		const parsedMaxCalls =
			maxLlmCalls !== "" &&
			Number.isFinite(Number(maxLlmCalls)) &&
			Number(maxLlmCalls) > 0
				? Number(maxLlmCalls)
				: undefined;
		const parsedMaxTokens =
			maxTokens !== "" &&
			Number.isFinite(Number(maxTokens)) &&
			Number(maxTokens) > 0
				? Number(maxTokens)
				: undefined;
		const parsedMaxCost =
			maxCostUsd !== "" &&
			Number.isFinite(Number(maxCostUsd)) &&
			Number(maxCostUsd) > 0
				? Number(maxCostUsd)
				: undefined;
		if (parsedMaxCalls !== undefined) {
			startPayload.maxLlmCalls = parsedMaxCalls;
		}
		if (parsedMaxTokens !== undefined) {
			startPayload.maxTokens = parsedMaxTokens;
		}
		if (parsedMaxCost !== undefined) {
			startPayload.maxCostUsd = parsedMaxCost;
		}
		if (
			parsedMaxCalls !== undefined ||
			parsedMaxTokens !== undefined ||
			parsedMaxCost !== undefined
		) {
			startPayload.budgets = {
				...(parsedMaxCalls !== undefined
					? { maxLlmCalls: parsedMaxCalls }
					: {}),
				...(parsedMaxTokens !== undefined
					? { maxTokens: parsedMaxTokens }
					: {}),
				...(parsedMaxCost !== undefined ? { maxCostUsd: parsedMaxCost } : {}),
			};
		}
		if (replayMode && replayMode !== "live") {
			startPayload.replayMode = replayMode;
		}
		startPayload.offscreenEnabled = Boolean(offscreenEnabled);
		if (storyTimeOrder !== "" && Number.isFinite(Number(storyTimeOrder))) {
			startPayload.storyTimeOrder = Number(storyTimeOrder);
		}
		if (cleanedBeats.length > 0) {
			startPayload.beatSheet = cleanedBeats;
		}
		if (selectedSceneId) {
			const parsedSceneId = Number(selectedSceneId);
			startPayload.sceneId = Number.isFinite(parsedSceneId)
				? parsedSceneId
				: selectedSceneId;
		}

		try {
			const res = await startSimulation(bookId, startPayload);
			if (!mountedRef.current) return;
			const sim = res?.simulation;
			if (!sim?.id) {
				throw new Error("服务端未返回推演会话 ID");
			}
			store.clearRun(sim.id);
			setActiveSim(sim);
			setStatus(sim.status || "running");
			setSimulations((prev) => [sim, ...prev.filter((s) => s.id !== sim.id)]);
			if (cleanedBeats.length > 0) {
				setBeatProgress(
					cleanedBeats.map((b) => ({ ...b, status: "pending", reason: "" })),
				);
			} else {
				setBeatProgress([]);
			}
			syncBeatProgressFromSim(sim);
			const states = extractSimCharacterStates(sim);
			if (states.length > 0) {
				setBdiStatesByChar((prev) => mergeBdiStateMap(prev, states));
			}
			attachStream(sim.id, 0);
		} catch (err) {
			if (!mountedRef.current) return;
			setStatus("failed");
			setError(err?.message || "启动推演失败");
		} finally {
			if (mountedRef.current) setBusyAction(false);
		}
	}

	async function handleCancel() {
		if (!activeSim?.id) return;
		setBusyAction(true);
		setError(null);
		try {
			const res = await cancelSimulation(bookId, activeSim.id);
			stopStreamOnly();
			if (!mountedRef.current) return;
			const sim = res?.simulation || { ...activeSim, status: "cancelled" };
			setActiveSim(sim);
			setStatus(sim.status || "cancelled");
			setNotice("已向后端发送取消请求，推演已中止。");
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "取消推演失败");
		} finally {
			if (mountedRef.current) setBusyAction(false);
		}
	}

	async function handlePauseSimulation() {
		if (!activeSim?.id) return;
		setBusyAction(true);
		setError(null);
		try {
			const res = await pauseSimulation(bookId, activeSim.id, {});
			stopStreamOnly();
			if (!mountedRef.current) return;
			const sim = res?.simulation || { ...activeSim, status: "paused" };
			setActiveSim(sim);
			setStatus(sim.status || "paused");
			setSimulations((prev) => [sim, ...prev.filter((s) => s.id !== sim.id)]);
			setNotice("已发送暂停请求，推演将在安全检查点暂停，随时可点击继续推演。");
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "暂停推演失败");
		} finally {
			if (mountedRef.current) setBusyAction(false);
		}
	}

	async function handleToggleWorldClock() {
		if (!bookId) return;
		setClockBusy(true);
		setError(null);
		try {
			const payload = branchId ? { branch_id: Number(branchId) } : {};
			const isPaused = worldClock?.status === "paused";
			const res = isPaused
				? await resumeWorldClock(bookId, payload)
				: await pauseWorldClock(bookId, payload);
			if (!mountedRef.current) return;
			if (res?.clock) setWorldClock(res.clock);
			setNotice(isPaused ? "世界时钟已恢复运行。" : "世界时钟已暂停。");
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "切换世界时钟状态失败");
		} finally {
			if (mountedRef.current) setClockBusy(false);
		}
	}

	async function handleAdvanceWorldClock() {
		if (!bookId) return;
		const delta = Number(clockSkipDays);
		if (!Number.isFinite(delta) || delta <= 0) {
			setError("跳时步长必须为正数");
			return;
		}
		setClockBusy(true);
		setError(null);
		try {
			const payload = {
				days: delta,
				...(branchId ? { branch_id: Number(branchId) } : {}),
			};
			const res = await advanceWorldClock(bookId, payload);
			if (!mountedRef.current) return;
			if (res?.clock) setWorldClock(res.clock);
			setClockPreview(null);
			const trigCount = Array.isArray(res?.triggered)
				? res.triggered.length
				: 0;
			setNotice(
				`世界时钟已推进 ${delta} 单位（触发 ${trigCount} 条定时事件）。`,
			);
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "世界时钟推进失败");
		} finally {
			if (mountedRef.current) setClockBusy(false);
		}
	}

	async function handlePreviewWorldClockSkip() {
		if (!bookId) return;
		const delta = Number(clockSkipDays);
		if (!Number.isFinite(delta) || delta < 0) {
			setError("预览跳时步长必须为非负数");
			return;
		}
		setClockBusy(true);
		setError(null);
		try {
			const res = branchId
				? await previewBranchTimeSkip(bookId, branchId, { days: delta })
				: await previewWorldClockSkip(bookId, { days: delta });
			if (!mountedRef.current) return;
			setClockPreview(res || null);
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "只读跳时预览失败");
		} finally {
			if (mountedRef.current) setClockBusy(false);
		}
	}

	async function handleIntervene(e) {
		if (e && typeof e.preventDefault === "function") e.preventDefault();
		const note = interventionNote.trim();
		if (!activeSim?.id || !note) return;
		setBusyAction(true);
		setError(null);
		try {
			await interveneSimulation(bookId, activeSim.id, {
				note,
				directorNote: note,
			});
			if (!mountedRef.current) return;
			setInterventionNote("");
			setNotice(`已注入导演指令：「${note}」，将在下一回合生效。`);
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "发送导演介入指令失败");
		} finally {
			if (mountedRef.current) setBusyAction(false);
		}
	}

	async function handleResumeContinuation() {
		if (!activeSim?.id) return;
		const note = (interventionNote.trim() || gateDecisionNote.trim()).trim();
		const extra = Math.max(0, Number(resumeAdditionalTurns) || 0);
		const payload = {};
		if (note) {
			payload.note = note;
			payload.directorNote = note;
		}
		if (extra > 0) {
			payload.additionalTurns = extra;
		}
		setBusyAction(true);
		setError(null);
		setNotice(null);
		try {
			const res = await resumeSimulation(bookId, activeSim.id, payload);
			if (!mountedRef.current) return;
			const sim = res?.simulation || { ...activeSim, status: "running" };
			setActiveSim(sim);
			setStatus(sim.status || "running");
			setSimulations((prev) => [sim, ...prev.filter((s) => s.id !== sim.id)]);
			setInterventionNote("");
			setGateDecisionNote("");
			setNotice(
				`已原地继续推演会话 ${sim.id}${extra > 0 ? `（追加 ${extra} 回合）` : ""}。`,
			);
			attachStream(sim.id, lastSeqRef.current);
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "继续推演失败");
		} finally {
			if (mountedRef.current) setBusyAction(false);
		}
	}

	async function handlePromoteProposals() {
		if (!activeSim?.id) return;
		const idProposals = (activeSim?.scratchpad?.proposals || []).filter(
			(p) => p?.id != null,
		);
		const payload =
			idProposals.length > 0 && selectedProposalIds.length > 0
				? { proposalIds: selectedProposalIds }
				: {};
		setBusyAction(true);
		setError(null);
		try {
			const res = await promoteSimulationProposals(
				bookId,
				activeSim.id,
				payload,
			);
			if (!mountedRef.current) return;
			const promotedCount = Array.isArray(res?.promoted)
				? res.promoted.length
				: 0;
			const skippedCount = Array.isArray(res?.skipped) ? res.skipped.length : 0;
			setNotice(
				`已采纳 ${promotedCount} 条沙盒提案至「待审提案」（跳过 ${skippedCount} 条）。`,
			);
			await refreshSimulationSnapshot(activeSim.id);
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "采纳提案失败");
		} finally {
			if (mountedRef.current) setBusyAction(false);
		}
	}

	function handleDiscardSimulation() {
		stopStreamOnly();
		setActiveSim(null);
		setLiveEvents([]);
		setDisclosureGates([]);
		setCriticVerdicts([]);
		setInterventions([]);
		setBdiStatesByChar({});
		setExpandedMonologues({});
		setBdiDrawerCharId(null);
		setBeatProgress([]);
		setProseModalOpen(false);
		lastSeqRef.current = 0;
		setStatus("idle");
		setError(null);
		setNotice("已放弃当前沙盒视图（未向正典写入任何提案）。");
	}

	async function handleSelectHistorySim(simId) {
		if (!simId) return;
		stopStreamOnly();
		setError(null);
		setNotice(null);
		try {
			const res = await getSimulation(bookId, simId);
			if (!mountedRef.current) return;
			const sim = res?.simulation;
			if (!sim) return;
			store.clearRun(sim.id);
			seqByActorRef.current = new Map();
			lastSeqRef.current = 0;
			setActiveSim(sim);
			setStatus(sim.status || "finished");
			setLiveEvents([]);
			setDisclosureGates([]);
			setCriticVerdicts([]);
			setInterventions([]);
			setBdiStatesByChar({});
			setExpandedMonologues({});
			setBdiDrawerCharId(null);
			setBeatProgress([]);
			syncBeatProgressFromSim(sim);
			const states = extractSimCharacterStates(sim);
			if (states.length > 0) {
				setBdiStatesByChar((prev) => mergeBdiStateMap(prev, states));
			}
			for (const evt of res?.events || []) {
				ingestSimEvent(sim.id, evt);
			}
			if (sim.status === "running") {
				attachStream(sim.id, lastSeqRef.current);
			}
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "加载推演会话失败");
		}
	}

	async function handleGateDecision(gate, decision) {
		if (!gate) return;
		setBusyAction(true);
		setError(null);
		try {
			const factKey = gate.leakedFactIds?.[0] || `sim_fact_${gate.seq || 1}`;
			if (decision === "reveal") {
				const res = await revealFact(bookId, {
					character_id: gate.characterId,
					fact_key: factKey,
					belief_claim:
						gateDecisionNote.trim() || `导演在推演中向该角色揭示 ${factKey}`,
					note: "来自导演推演保密门禁裁定",
					mode: "proposal",
				});
				const pid = res?.proposal?.id;
				setNotice(
					`已暂存向「${gate.characterName}」揭示事实 ${factKey} 的待审提案${pid ? `（#${pid}）` : ""}，请前往「待审提案」审核后生效（正典尚未修改）。`,
				);
			} else if (decision === "false_belief") {
				const res = await upsertBelief(bookId, {
					character_id: gate.characterId,
					fact_key: factKey,
					status: "false_belief",
					belief_claim: gateDecisionNote.trim() || `对 ${factKey} 持有误判认知`,
					note: "来自导演推演保密门禁裁定",
					mode: "proposal",
				});
				const pid = res?.proposal?.id;
				setNotice(
					`已暂存为「${gate.characterName}」写入误信状态（${factKey}）的待审提案${pid ? `（#${pid}）` : ""}，请前往「待审提案」审核后生效（正典尚未修改）。`,
				);
			} else {
				setNotice(`已保留保密隔离并跳过该门禁告警（${factKey}）。`);
			}
			setDisclosureGates((prev) =>
				prev.map((g) =>
					g.seq === gate.seq ? { ...g, resolved: true, decision } : g,
				),
			);
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "执行门禁决策失败");
		} finally {
			if (mountedRef.current) setBusyAction(false);
		}
	}

	// ---- Workflow 1: BDI Drawer & Monologue toggle ----

	function toggleMonologue(charId, turn) {
		const key = `${charId}:${turn}`;
		setExpandedMonologues((prev) => ({ ...prev, [key]: !prev[key] }));
	}

	async function handleOpenBdiDrawer(characterId) {
		setBdiDrawerCharId(characterId);
		const existing = bdiStatesByChar[String(characterId)] || [];
		setBdiDrawerTurn(
			existing.length > 0 ? existing[existing.length - 1].turn : 0,
		);
		if (!activeSim?.id || !bookId) return;
		setBdiDrawerLoading(true);
		try {
			const res = await getSimulationCharacterStates(
				bookId,
				activeSim.id,
				characterId,
			);
			if (!mountedRef.current) return;
			const list = Array.isArray(res) ? res : res?.states || res?.items || [];
			if (list.length > 0) {
				setBdiStatesByChar((prev) => {
					const updated = mergeBdiStateMap(prev, list);
					const charStates = updated[String(characterId)] || [];
					if (charStates.length > 0) {
						setBdiDrawerTurn(charStates[charStates.length - 1].turn);
					}
					return updated;
				});
			}
		} catch (_err) {
			// 保留已通过 SSE 或快照水合的本地 BDI 状态
		} finally {
			if (mountedRef.current) setBdiDrawerLoading(false);
		}
	}

	// ---- Workflow 2: Beat Sheet Authoring & Scene Import ----

	function handleImportSceneToBeats() {
		if (!selectedSceneId) return;
		const scene = scenes.find((s) => String(s.id) === String(selectedSceneId));
		if (!scene) return;
		const imported = parseAbstractActToBeats(scene);
		setBeatSheet(imported);
		setNotice(
			`已从场景「${scene.title || `#${scene.id}`}」只读导入 ${imported.length} 个节拍（未修改正典场景）。`,
		);
	}

	function handleAddBeat() {
		setBeatSheet((prev) => [
			...prev,
			{
				id: `beat_${Date.now()}_${prev.length + 1}`,
				title: `节拍 ${prev.length + 1}`,
				goal: "",
				exitCondition: "",
				maxTurns: 2,
			},
		]);
	}

	function handleUpdateBeat(idx, patch) {
		setBeatSheet((prev) =>
			prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)),
		);
	}

	function handleMoveBeat(idx, delta) {
		setBeatSheet((prev) => {
			const target = idx + delta;
			if (target < 0 || target >= prev.length) return prev;
			const copy = [...prev];
			const [moved] = copy.splice(idx, 1);
			copy.splice(target, 0, moved);
			return copy;
		});
	}

	function handleRemoveBeat(idx) {
		setBeatSheet((prev) => prev.filter((_, i) => i !== idx));
	}

	// ---- Workflow 4: Prose Renderer Modal, Storyline Planner (#75) & Fact Verification (#76) ----

	async function loadRenderVerification(simId, renderObj) {
		const reqId = ++verificationReqIdRef.current;
		setLatestVerification(null);
		setVerifiedProseText(null);
		setConfirmedDisputeIds([]);
		if (!bookId || !simId || !renderObj?.id) {
			setVerificationLoading(false);
			return;
		}
		setVerificationLoading(true);
		try {
			const res = await listRenderVerifications(bookId, simId, renderObj.id);
			if (!mountedRef.current || verificationReqIdRef.current !== reqId) return;
			const list = Array.isArray(res)
				? res
				: res?.verifications || res?.items || [];
			const latest = list.length > 0 ? list[0] : null;
			setLatestVerification(latest);
			if (latest) {
				const initialText = normalizeProseText(renderObj.prose || "");
				if (isSha256Hex(latest.contentHash)) {
					const computed = await computeSha256Hex(initialText);
					if (!mountedRef.current || verificationReqIdRef.current !== reqId) {
						return;
					}
					setVerifiedProseText(
						!computed || computed === latest.contentHash.toLowerCase()
							? initialText
							: null,
					);
				} else {
					setVerifiedProseText(initialText);
				}
			}
		} catch {
			if (!mountedRef.current || verificationReqIdRef.current !== reqId) return;
			setLatestVerification(null);
			setVerifiedProseText(null);
		} finally {
			if (mountedRef.current && verificationReqIdRef.current === reqId) {
				setVerificationLoading(false);
			}
		}
	}

	function applySelectedRender(renderObj, simIdOverride) {
		if (!renderObj) {
			verificationReqIdRef.current += 1;
			setSelectedRenderId("");
			setProseDraftContent("");
			setLatestVerification(null);
			setVerifiedProseText(null);
			setConfirmedDisputeIds([]);
			setVerificationLoading(false);
			setProseSceneMeta({
				title: "",
				abstract_act: "",
				location_label: "",
				story_time_label: "",
			});
			return;
		}
		setSelectedRenderId(String(renderObj.id));
		setProseDraftContent(renderObj.prose || "");
		const meta = renderObj.sceneMetadata || {};
		setProseSceneMeta({
			title: String(meta.title || ""),
			abstract_act: String(meta.abstract_act || meta.abstractAct || ""),
			location_label: String(meta.location_label || meta.locationLabel || ""),
			story_time_label: String(
				meta.story_time_label || meta.storyTimeLabel || "",
			),
		});
		if (meta.title && !exportTitle) {
			setExportTitle(String(meta.title));
		}
		const targetSimId = simIdOverride || activeSim?.id;
		if (targetSimId) {
			void loadRenderVerification(targetSimId, renderObj);
		}
	}

	async function refreshBookChapters() {
		if (!bookId) return [];
		try {
			const res = await getApp().api(
				"GET",
				`/api/books/${encodeURIComponent(bookId)}/chapters`,
			);
			const list = res?.chapters || res?.items || [];
			if (mountedRef.current) setChapters(list);
			return list;
		} catch {
			return chapters;
		}
	}

	async function handleOpenProseModal() {
		if (!activeSim?.id) return;
		const simId = activeSim.id;
		const maxTurn = Math.max(
			1,
			Number(
				activeSim.currentTurn ||
					activeSim.transcript?.length ||
					activeSim.turns ||
					1,
			),
		);
		setProseTurnStart(1);
		setProseTurnEnd(maxTurn);
		setProseError(null);
		setProseNotice(null);
		setStorylineError(null);
		setExportNeedsRetconOption(false);
		setExportAllowRetcon(false);
		setExportRetconReason("");
		setExportTitle(activeSim.premise?.slice(0, 36) || "推演草稿章节");
		setProseModalOpen(true);

		setProseBusy(true);
		try {
			const [rendersRes, storylinesRes, chapterList] = await Promise.all([
				listSimulationRenders(bookId, simId).catch(() => ({
					renders: [],
				})),
				listSimulationStorylines(bookId, simId).catch(() => ({
					storylines: [],
				})),
				refreshBookChapters(),
			]);
			if (!mountedRef.current) return;
			const rawList = Array.isArray(rendersRes)
				? rendersRes
				: rendersRes?.renders || rendersRes?.items || [];
			const normalized = rawList.map(normalizeRenderRecord).filter(Boolean);
			setProseRenders(normalized);
			if (normalized.length > 0) {
				applySelectedRender(normalized[0], simId);
			} else {
				applySelectedRender(null, simId);
			}

			const rawStorylines = Array.isArray(storylinesRes)
				? storylinesRes
				: storylinesRes?.storylines || storylinesRes?.items || [];
			setStorylines(rawStorylines);
			if (rawStorylines.length > 0) {
				setActiveStorylineId(String(rawStorylines[0].id));
			} else {
				setActiveStorylineId("");
				setUseStorylineForRender(false);
			}

			const firstUnlocked = chapterList.find((ch) => !ch.locked);
			if (firstUnlocked) {
				setExportChapterId(String(firstUnlocked.id));
			}
		} finally {
			if (mountedRef.current) setProseBusy(false);
		}
	}

	async function handleGenerateStoryline() {
		if (!activeSim?.id) return;
		setStorylineBusy(true);
		setStorylineError(null);
		setProseNotice(null);
		try {
			const start = Math.max(1, Number(proseTurnStart) || 1);
			const end = Math.max(start, Number(proseTurnEnd) || start);
			const res = await planSimulationStoryline(bookId, activeSim.id, {
				turnStart: start,
				turnEnd: end,
			});
			if (!mountedRef.current) return;
			const created = res?.storyline || res;
			if (created?.id) {
				setStorylines((prev) => [
					created,
					...prev.filter((s) => String(s.id) !== String(created.id)),
				]);
				setActiveStorylineId(String(created.id));
				setUseStorylineForRender(true);
				setProseNotice(
					`已生成候选故事线规划（共 ${created.candidates?.length || 0} 个候选弧线），可切换弧线或重排叙事节拍后再渲染正文。`,
				);
			}
		} catch (err) {
			if (!mountedRef.current) return;
			setStorylineError(err?.message || "生成候选故事线失败");
		} finally {
			if (mountedRef.current) setStorylineBusy(false);
		}
	}

	async function handleSelectStorylineCandidate(candidateId) {
		if (!activeSim?.id || !activeStoryline?.id || !candidateId) return;
		setStorylineBusy(true);
		setStorylineError(null);
		try {
			const res = await updateSimulationStoryline(
				bookId,
				activeSim.id,
				activeStoryline.id,
				{ selectedCandidateId: candidateId },
			);
			if (!mountedRef.current) return;
			const updated = res?.storyline || res;
			if (updated?.id) {
				setStorylines((prev) =>
					prev.map((s) => (String(s.id) === String(updated.id) ? updated : s)),
				);
			}
		} catch (err) {
			if (!mountedRef.current) return;
			setStorylineError(err?.message || "切换候选故事线失败");
		} finally {
			if (mountedRef.current) setStorylineBusy(false);
		}
	}

	async function handleMoveStorylineBeat(beatId, delta) {
		if (!activeSim?.id || !activeStoryline?.id || !beatId) return;
		const ordered = [...(activeStoryline.beats || [])].sort(
			(a, b) =>
				Number(a.narrativeOrder || 0) - Number(b.narrativeOrder || 0) ||
				Number(a.chronologicalOrder || 0) - Number(b.chronologicalOrder || 0),
		);
		const idx = ordered.findIndex((b) => String(b.beatId) === String(beatId));
		const target = idx + delta;
		if (idx < 0 || target < 0 || target >= ordered.length) return;
		const reordered = [...ordered];
		const [moved] = reordered.splice(idx, 1);
		reordered.splice(target, 0, moved);
		const beatOrder = reordered.map((b) => b.beatId);

		setStorylineBusy(true);
		setStorylineError(null);
		try {
			const res = await updateSimulationStoryline(
				bookId,
				activeSim.id,
				activeStoryline.id,
				{ beatOrder },
			);
			if (!mountedRef.current) return;
			const updated = res?.storyline || res;
			if (updated?.id) {
				setStorylines((prev) =>
					prev.map((s) => (String(s.id) === String(updated.id) ? updated : s)),
				);
			}
		} catch (err) {
			if (!mountedRef.current) return;
			setStorylineError(err?.message || "调整节拍叙事顺序失败");
		} finally {
			if (mountedRef.current) setStorylineBusy(false);
		}
	}

	async function handleGenerateProse() {
		if (!activeSim?.id) return;
		setProseBusy(true);
		setProseError(null);
		setProseNotice(null);
		try {
			const payload = {
				povCharacterId: prosePovCharId ? Number(prosePovCharId) : undefined,
				turnStart: Math.max(1, Number(proseTurnStart) || 1),
				turnEnd: Math.max(
					Number(proseTurnStart) || 1,
					Number(proseTurnEnd) || 1,
				),
				styleEnabled: proseStyleEnabled,
				...(useStorylineForRender && activeStoryline?.id
					? { storylineId: activeStoryline.id }
					: {}),
			};
			const res = await renderSimulationProse(bookId, activeSim.id, payload);
			if (!mountedRef.current) return;
			const created = normalizeRenderRecord(res?.render || res);
			if (created) {
				setProseRenders((prev) => [
					created,
					...prev.filter((r) => String(r.id) !== String(created.id)),
				]);
				applySelectedRender(created, activeSim.id);
				if (created.sceneMetadata?.title) {
					setExportTitle(String(created.sceneMetadata.title));
				}
				setProseNotice(
					"已生成散文预览（仅保存于推演渲染记录，尚未写入正典章节或场景）。",
				);
			}
		} catch (err) {
			if (!mountedRef.current) return;
			setProseError(err?.message || "生成散文预览失败");
		} finally {
			if (mountedRef.current) setProseBusy(false);
		}
	}

	async function handleVerifyProse() {
		if (!activeSim?.id || !selectedRenderId || !proseDraftContent.trim())
			return;
		const reqId = ++verificationReqIdRef.current;
		const submittedContent = proseDraftContent;
		setVerifyingProse(true);
		setProseError(null);
		setProseNotice(null);
		try {
			const res = await verifySimulationRender(
				bookId,
				activeSim.id,
				selectedRenderId,
				{ content: submittedContent },
			);
			if (!mountedRef.current || verificationReqIdRef.current !== reqId) return;
			const verification = res?.verification || res;
			const updatedRender = res?.render
				? normalizeRenderRecord(res.render)
				: null;
			setLatestVerification(verification || null);
			setVerifiedProseText(normalizeProseText(submittedContent));
			setConfirmedDisputeIds([]);
			setProseRenders((prev) =>
				prev.map((r) =>
					String(r.id) === String(selectedRenderId)
						? updatedRender
							? { ...r, ...updatedRender }
							: { ...r, prose: submittedContent }
						: r,
				),
			);
			const blockingCount = (
				Array.isArray(verification?.disputes) ? verification.disputes : []
			).filter(isBlockingDispute).length;
			setProseNotice(
				blockingCount > 0
					? `已完成事实核对，发现 ${blockingCount} 项阻断性争议，请逐项确认或修改正文后重新核对。`
					: "已完成双向事实核对，未发现阻断性争议，可以执行导出。",
			);
		} catch (err) {
			if (!mountedRef.current || verificationReqIdRef.current !== reqId) return;
			setProseError(err?.message || "正文事实核对失败");
		} finally {
			if (mountedRef.current && verificationReqIdRef.current === reqId) {
				setVerifyingProse(false);
			}
		}
	}

	function handleToggleConfirmDispute(disputeId) {
		const id = String(disputeId || "");
		if (!id) return;
		setConfirmedDisputeIds((prev) =>
			prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
		);
	}

	async function handleConfirmExport() {
		if (!activeSim?.id || !selectedRenderId) return;
		setProseError(null);
		setProseNotice(null);

		const selectedChapter = chapters.find(
			(ch) => String(ch.id) === String(exportChapterId),
		);
		if (exportMode === "append_chapter") {
			if (!selectedChapter) {
				setProseError("请先选择要追加的目标草稿章节。");
				return;
			}
			if (selectedChapter.locked === 1 || selectedChapter.locked === true) {
				setProseError(
					"目标章节已锁定（CHAPTER_LOCKED），禁止追加写入。请选择未锁定草稿章节或新建章节。",
				);
				return;
			}
		}

		const payload = {
			mode: exportMode,
			content: proseDraftContent,
			createScene: exportMode === "scene_only" ? true : exportCreateScene,
			confirmedDisputes: confirmedDisputeIds.map((id) => ({
				id,
				confirmed: true,
			})),
			sceneMetadata: {
				title: proseSceneMeta.title || exportTitle || undefined,
				abstract_act: proseSceneMeta.abstract_act || undefined,
				location_label: proseSceneMeta.location_label || undefined,
				story_time_label: proseSceneMeta.story_time_label || undefined,
			},
		};
		if (exportMode === "new_chapter") {
			payload.title = exportTitle.trim() || proseSceneMeta.title || "推演草稿";
		} else if (exportMode === "append_chapter") {
			payload.chapterId = Number(selectedChapter.id);
			payload.expectedRevision = Number(selectedChapter.revision ?? 1);
		}
		if (exportAllowRetcon) {
			payload.allowRetcon = true;
			payload.retconReason =
				exportRetconReason.trim() || "导演在散文导出中确认追溯修订";
		}

		setProseBusy(true);
		try {
			const res = await exportSimulationRender(
				bookId,
				activeSim.id,
				selectedRenderId,
				payload,
			);
			if (!mountedRef.current) return;
			const updatedRender = res?.render
				? normalizeRenderRecord(res.render)
				: null;
			const chapterIdOut =
				res?.chapter?.id ??
				res?.chapterId ??
				updatedRender?.exportedChapterId ??
				null;
			const sceneIdOut =
				res?.scene?.id ??
				res?.sceneId ??
				updatedRender?.exportedSceneId ??
				null;
			setProseRenders((prev) =>
				prev.map((r) =>
					String(r.id) === String(selectedRenderId)
						? {
								...r,
								...(updatedRender || {}),
								prose: updatedRender?.prose ?? proseDraftContent,
								exportedChapterId:
									updatedRender?.exportedChapterId ??
									chapterIdOut ??
									r.exportedChapterId,
								exportedSceneId:
									updatedRender?.exportedSceneId ??
									sceneIdOut ??
									r.exportedSceneId,
							}
						: r,
				),
			);
			const parts = [];
			if (chapterIdOut != null) parts.push(`章节 #${chapterIdOut}`);
			if (sceneIdOut != null) parts.push(`场景 #${sceneIdOut}`);
			setProseNotice(
				`导出成功${parts.length > 0 ? `：已写入 ${parts.join("、")}` : ""}。`,
			);
			setExportNeedsRetconOption(false);
			setExportAllowRetcon(false);
			setExportRetconReason("");
			await refreshBookChapters();
		} catch (err) {
			if (!mountedRef.current) return;
			const formatted = formatExportError(err);
			setProseError(formatted.message);
			if (formatted.code === "VERIFICATION_STALE") {
				setVerifiedProseText(null);
			}
			if (formatted.isConsistencyViolation) {
				setExportNeedsRetconOption(true);
			}
		} finally {
			if (mountedRef.current) setProseBusy(false);
		}
	}

	function toggleCharacter(charId) {
		setSelectedCharIds((prev) =>
			prev.includes(charId)
				? prev.filter((id) => id !== charId)
				: [...prev, charId],
		);
	}

	const participatingActors = useMemo(() => {
		if (activeSim?.characters?.length) {
			return activeSim.characters.map((c) => ({
				id: actorKey(c.id),
				characterId: c.id,
				name: c.name,
				role: c.role || "角色",
			}));
		}
		return characters
			.filter((c) => selectedCharIds.includes(c.id))
			.map((c) => ({
				id: actorKey(c.id),
				characterId: c.id,
				name: c.name,
				role: c.role || "角色",
			}));
	}, [activeSim, characters, selectedCharIds]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: laneTick 驱动从多流存储读取最新通道快照
	const actorLanes = useMemo(
		() =>
			participatingActors.map((actor) => ({
				actor,
				lane: store.getStream(runId, actor.id),
			})),
		[participatingActors, store, runId, laneTick],
	);

	const proposals = useMemo(
		() => activeSim?.scratchpad?.proposals || [],
		[activeSim],
	);
	useEffect(() => {
		const ids = proposals.filter((p) => p?.id != null).map((p) => p.id);
		setSelectedProposalIds(ids);
	}, [proposals]);

	const proposalReviewHref = bookId
		? `#/book/${encodeURIComponent(bookId)}/workbench/proposals?source_type=simulation`
		: "#/workbench/proposals";

	const gmEvents = liveEvents.filter(
		(e) =>
			e.type === "gm_observation" ||
			e.type === "gm_resolution" ||
			e.type === "critic_review" ||
			e.type === "turn_started",
	);

	const canOpenProseRenderer = Boolean(
		activeSim?.id &&
			(status === "finished" ||
				status === "paused" ||
				(activeSim.transcript?.length || 0) >= 1 ||
				(activeSim.currentTurn || 0) >= 1),
	);

	const selectedRender = useMemo(
		() => proseRenders.find((r) => String(r.id) === String(selectedRenderId)),
		[proseRenders, selectedRenderId],
	);

	const activeStoryline = useMemo(
		() =>
			storylines.find((s) => String(s.id) === String(activeStorylineId)) ||
			null,
		[storylines, activeStorylineId],
	);

	const isVerificationStale = Boolean(
		latestVerification &&
			(verifiedProseText === null ||
				normalizeProseText(proseDraftContent) !== verifiedProseText),
	);

	const unconfirmedBlockingDisputes = useMemo(() => {
		if (!latestVerification || !Array.isArray(latestVerification.disputes)) {
			return [];
		}
		const confirmedSet = new Set(confirmedDisputeIds);
		return latestVerification.disputes.filter(
			(d) => isBlockingDispute(d) && !confirmedSet.has(String(d.id || "")),
		);
	}, [latestVerification, confirmedDisputeIds]);

	const exportGateBlocked = Boolean(
		!latestVerification ||
			isVerificationStale ||
			unconfirmedBlockingDisputes.length > 0,
	);

	const bdiDrawerActor = useMemo(
		() =>
			participatingActors.find(
				(a) => String(a.characterId) === String(bdiDrawerCharId),
			) ||
			characters.find((c) => String(c.id) === String(bdiDrawerCharId)) ||
			null,
		[participatingActors, characters, bdiDrawerCharId],
	);

	const bdiDrawerStates = useMemo(
		() =>
			bdiDrawerCharId != null
				? bdiStatesByChar[String(bdiDrawerCharId)] || []
				: [],
		[bdiStatesByChar, bdiDrawerCharId],
	);

	const activeBdiSnapshot = useMemo(() => {
		if (!bdiDrawerStates.length) return null;
		const matched = bdiDrawerStates.find((s) => s.turn === bdiDrawerTurn);
		return matched || bdiDrawerStates[bdiDrawerStates.length - 1];
	}, [bdiDrawerStates, bdiDrawerTurn]);

	const selectedAppendChapter = useMemo(
		() => chapters.find((ch) => String(ch.id) === String(exportChapterId)),
		[chapters, exportChapterId],
	);

	const hasBlockingPreflightErrors =
		!preflight.valid && preflight.errors.length > 0;

	return (
		<section className="director-sandbox" aria-label="导演模拟沙盘">
			<div className="director-sandbox-head">
				<div>
					<span className="workbench-kicker">DIRECTOR SIMULATION SANDBOX</span>
					<h2>多角色导演推演沙盘</h2>
				</div>
				<div className="director-tick-controls">
					<span
						className={`director-status-pill is-${status}`}
						data-sim-status={status}
					>
						{STATUS_LABELS[status] || status}
					</span>
					<button
						type="button"
						className="btn btn-outline btn-small"
						data-sim-validate="1"
						disabled={preflight.loading || !selectedCharIds.length}
						onClick={() => runPreflightValidation(selectedCharIds)}
					>
						{preflight.loading ? "预检中…" : "预检校验"}
					</button>
					<button
						type="button"
						className="btn btn-primary btn-small"
						data-sim-start="1"
						disabled={
							busyAction ||
							status === "running" ||
							!selectedCharIds.length ||
							hasBlockingPreflightErrors
						}
						onClick={() => handleStartSimulation()}
					>
						开始真实推演
					</button>
					{status === "running" ? (
						<>
							<button
								type="button"
								className="btn btn-outline btn-small"
								data-sim-pause="1"
								disabled={busyAction}
								onClick={handlePauseSimulation}
							>
								暂停推演
							</button>
							<button
								type="button"
								className="btn btn-outline btn-small"
								data-sim-cancel="1"
								disabled={busyAction}
								onClick={handleCancel}
							>
								取消推演
							</button>
						</>
					) : null}
					{status === "paused" ? (
						<button
							type="button"
							className="btn btn-primary btn-small"
							data-sim-resume="1"
							disabled={busyAction}
							onClick={handleResumeContinuation}
						>
							继续推演
						</button>
					) : null}
					{canOpenProseRenderer ? (
						<button
							type="button"
							className="btn btn-outline btn-small"
							data-open-prose-modal="1"
							disabled={busyAction}
							onClick={handleOpenProseModal}
						>
							散文渲染（Prose Renderer）
						</button>
					) : null}
					{activeSim && status !== "running" ? (
						<button
							type="button"
							className="btn btn-ghost btn-small"
							data-sim-discard="1"
							disabled={busyAction}
							onClick={handleDiscardSimulation}
						>
							清空视图
						</button>
					) : null}
				</div>
			</div>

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

			{worldClock ? (
				<section
					className="director-clock-bar"
					data-director-clock-bar="1"
					aria-label="世界时钟与跳时控制"
				>
					<div className="director-clock-readout">
						<span className="workbench-kicker">WORLD CLOCK</span>
						<strong data-clock-time="1">
							T={worldClock.current_story_time ?? 0}
							{worldClock.story_time_label
								? ` · ${worldClock.story_time_label}`
								: ""}
						</strong>
						<span
							className={`studio-badge is-clock-${worldClock.status || "running"}`}
							data-clock-status={worldClock.status || "running"}
						>
							{CLOCK_STATUS_LABELS[worldClock.status] ||
								worldClock.status ||
								"running"}
						</span>
						{branchId ? (
							<span className="studio-badge">分支 #{branchId}</span>
						) : (
							<span className="studio-badge">正典主线</span>
						)}
					</div>
					<div className="director-clock-actions">
						{worldClock.status === "paused" ? (
							<button
								type="button"
								className="btn btn-outline btn-small"
								data-clock-resume="1"
								disabled={clockBusy}
								onClick={handleToggleWorldClock}
							>
								恢复时钟
							</button>
						) : (
							<button
								type="button"
								className="btn btn-outline btn-small"
								data-clock-pause="1"
								disabled={clockBusy}
								onClick={handleToggleWorldClock}
							>
								暂停时钟
							</button>
						)}
						<input
							type="number"
							min="0"
							step="1"
							className="director-clock-input"
							aria-label="跳时步长"
							data-clock-advance-input="1"
							value={clockSkipDays}
							onChange={(e) => setClockSkipDays(e.target.value)}
						/>
						<button
							type="button"
							className="btn btn-primary btn-small"
							data-clock-advance="1"
							disabled={clockBusy || worldClock.status === "paused"}
							onClick={handleAdvanceWorldClock}
						>
							跳时推进
						</button>
						<button
							type="button"
							className="btn btn-outline btn-small"
							data-clock-preview-skip="1"
							disabled={clockBusy}
							onClick={handlePreviewWorldClockSkip}
						>
							只读跳时预览
						</button>
					</div>
					{clockPreview ? (
						<div
							className="clock-preview-summary"
							data-clock-preview-result="1"
						>
							<div className="studio-detail-head">
								<strong>
									只读跳时预览（T={clockPreview.from_story_time} → T=
									{clockPreview.target_story_time}，零数据库写入）
								</strong>
								<button
									type="button"
									className="btn btn-ghost btn-small"
									onClick={() => setClockPreview(null)}
								>
									收起预览
								</button>
							</div>
							<div className="clock-preview-grid">
								<div>
									<h5>已触发（{(clockPreview.triggered || []).length}）</h5>
									<ul>
										{(clockPreview.triggered || []).map((it, idx) => (
											<li key={it.scheduled_event_id ?? idx}>
												{it.title}（T={it.due_story_time}）
											</li>
										))}
									</ul>
								</div>
								<div>
									<h5>已延期（{(clockPreview.rescheduled || []).length}）</h5>
									<ul>
										{(clockPreview.rescheduled || []).map((it, idx) => (
											<li key={it.scheduled_event_id ?? idx}>
												{it.title} → T={it.rescheduled_to_time}
												{it.reason ? `（${it.reason}）` : ""}
											</li>
										))}
									</ul>
								</div>
								<div>
									<h5>前置失效（{(clockPreview.invalidated || []).length}）</h5>
									<ul>
										{(clockPreview.invalidated || []).map((it, idx) => (
											<li key={it.scheduled_event_id ?? idx}>
												{it.title}
												{it.reason ? `：${it.reason}` : ""}
											</li>
										))}
									</ul>
								</div>
								<div>
									<h5>未执行（{(clockPreview.unexecuted || []).length}）</h5>
									<ul>
										{(clockPreview.unexecuted || []).map((it, idx) => (
											<li key={it.scheduled_event_id ?? idx}>
												{it.title}（T={it.due_story_time}）
											</li>
										))}
									</ul>
								</div>
							</div>
						</div>
					) : null}
				</section>
			) : null}

			{hasBlockingPreflightErrors ? (
				<section
					className="director-preflight-banner is-error"
					data-sim-preflight-banner="1"
					role="alert"
					aria-label="推演预检阻断诊断"
				>
					<div className="director-preflight-head">
						<strong>
							启动前预检发现 {preflight.errors.length} 项阻断错误（已禁止启动）
						</strong>
						<button
							type="button"
							className="btn btn-ghost btn-small"
							onClick={() => runPreflightValidation(selectedCharIds)}
						>
							重新校验
						</button>
					</div>
					<ul className="director-preflight-list">
						{preflight.errors.map((errItem) => (
							<li
								key={`${errItem.code || "err"}-${errItem.entity_type || ""}-${errItem.entity_id ?? ""}-${errItem.field || ""}-${errItem.message || ""}`}
								data-preflight-error={errItem.code || "err"}
							>
								<span className="director-preflight-loc">
									[{errItem.entity_type || "entity"}#{errItem.entity_id ?? "?"}{" "}
									· {errItem.field || "field"}]
								</span>{" "}
								<span className="director-preflight-msg">
									{errItem.message || errItem.code}
								</span>
							</li>
						))}
					</ul>
				</section>
			) : null}

			{preflight.warnings.length > 0 ? (
				<section
					className="director-preflight-banner is-warning"
					data-sim-preflight-warnings="1"
					role="status"
				>
					<strong>预检提示（{preflight.warnings.length} 项非阻断警告）</strong>
					<ul className="director-preflight-list">
						{preflight.warnings.map((w) => (
							<li
								key={`${w.code || "warn"}-${w.entity_type || ""}-${w.entity_id ?? ""}-${w.field || ""}-${w.message || ""}`}
							>
								<span className="director-preflight-loc">
									[{w.entity_type || "entity"}#{w.entity_id ?? "?"} ·{" "}
									{w.field || "field"}]
								</span>{" "}
								<span>{w.message || w.code}</span>
							</li>
						))}
					</ul>
				</section>
			) : null}

			<div className="director-config-grid">
				<label className="director-field">
					<span>
						场景前提（Premise{proactiveMode ? "，主动模式下可选" : ""}）
					</span>
					<input
						type="text"
						data-sim-premise="1"
						value={premise}
						onChange={(e) => setPremise(e.target.value)}
						placeholder={
							proactiveMode
								? "主动议程模式已开启：可留空，由角色依据自身目标自主发起行动…"
								: "描述本场推演的冲突起点与场景环境…"
						}
					/>
				</label>
				<div className="director-inline-fields">
					<label className="director-field">
						<span>推演回合数</span>
						<input
							type="number"
							min={1}
							data-sim-turns="1"
							value={turns}
							onChange={(e) =>
								setTurns(Math.max(1, Number(e.target.value) || 1))
							}
						/>
					</label>
					<label className="director-field">
						<span>故事日跨度（天，可选）</span>
						<input
							type="number"
							min={1}
							data-sim-horizon-days="1"
							placeholder="例如：30"
							value={horizonDays}
							onChange={(e) => setHorizonDays(e.target.value)}
						/>
					</label>
					<label className="director-field">
						<span>目标分支（可选）</span>
						<select
							aria-label="推演目标分支"
							value={branchId}
							onChange={(e) => setBranchId(e.target.value)}
						>
							<option value="">正典主线（沙盒隔离）</option>
							{branches.map((b) => (
								<option key={b.id} value={String(b.id)}>
									{b.name}
								</option>
							))}
						</select>
					</label>
					<label className="director-field">
						<span>受阻重规划上限</span>
						<input
							type="number"
							min={0}
							max={10}
							data-sim-max-blocked-retries="1"
							value={maxBlockedRetries}
							onChange={(e) =>
								setMaxBlockedRetries(
									Math.max(0, Math.min(10, Number(e.target.value) || 0)),
								)
							}
						/>
					</label>
					<label className="director-field">
						<span>故事时间序号（可选）</span>
						<input
							type="number"
							data-sim-story-time-order="1"
							value={storyTimeOrder}
							onChange={(e) => setStoryTimeOrder(e.target.value)}
							placeholder="留空=最新"
						/>
					</label>
					<label className="director-checkbox">
						<input
							type="checkbox"
							data-sim-proactive-mode="1"
							checked={proactiveMode}
							onChange={(e) => setProactiveMode(e.target.checked)}
						/>
						<span>主动议程模式（无前提自主行动）</span>
					</label>
					<label className="director-checkbox">
						<input
							type="checkbox"
							data-sim-include-critic="1"
							checked={includeCritic}
							onChange={(e) => setIncludeCritic(e.target.checked)}
						/>
						<span>启用剧情评论员</span>
					</label>
					<label className="director-checkbox">
						<input
							type="checkbox"
							data-sim-offscreen-enabled="1"
							checked={offscreenEnabled}
							onChange={(e) => setOffscreenEnabled(e.target.checked)}
						/>
						<span>启用离场后台演化</span>
					</label>
				</div>
				<div className="director-inline-fields" data-sim-budget-inputs="1">
					<label className="director-field">
						<span>最大 LLM 调用次数（可选）</span>
						<input
							type="number"
							min={1}
							data-sim-max-llm-calls="1"
							placeholder="不限"
							value={maxLlmCalls}
							onChange={(e) => setMaxLlmCalls(e.target.value)}
						/>
					</label>
					<label className="director-field">
						<span>最大 Token 预算（可选）</span>
						<input
							type="number"
							min={1}
							data-sim-max-tokens="1"
							placeholder="不限"
							value={maxTokens}
							onChange={(e) => setMaxTokens(e.target.value)}
						/>
					</label>
					<label className="director-field">
						<span>最大费用预算 USD（可选）</span>
						<input
							type="number"
							min={0}
							step="0.01"
							data-sim-max-cost-usd="1"
							placeholder="例如：0.50"
							value={maxCostUsd}
							onChange={(e) => setMaxCostUsd(e.target.value)}
						/>
					</label>
					<label className="director-field">
						<span>回放模式（Cassette）</span>
						<select
							aria-label="推演回放模式"
							data-sim-replay-mode="1"
							value={replayMode}
							onChange={(e) => setReplayMode(e.target.value)}
						>
							<option value="live">实时运行（live）</option>
							<option value="record">录制 Cassette（record）</option>
							<option value="replay">确定性回放（replay）</option>
						</select>
					</label>
				</div>
			</div>

			{/* Workflow 2: Beat Sheet Authoring & Scene Import */}
			<section
				className="director-beat-editor"
				data-beat-editor="1"
				aria-label="节拍表编排"
			>
				<div className="director-beat-editor-head">
					<h3>节拍表编排（Beat Sheet，可选）</h3>
					<div className="director-beat-import-bar">
						<select
							aria-label="选择场景导入节拍"
							data-beat-scene-select="1"
							value={selectedSceneId}
							onChange={(e) => setSelectedSceneId(e.target.value)}
						>
							<option value="">从已有场景只读导入…</option>
							{scenes.map((sc) => (
								<option key={sc.id} value={String(sc.id)}>
									{sc.title ||
										sc.abstract_act?.slice(0, 28) ||
										`场景 #${sc.id}`}
								</option>
							))}
						</select>
						<button
							type="button"
							className="btn btn-outline btn-small"
							data-beat-import-scene="1"
							disabled={!selectedSceneId}
							onClick={handleImportSceneToBeats}
						>
							导入场景节拍
						</button>
						<button
							type="button"
							className="btn btn-outline btn-small"
							data-beat-add="1"
							onClick={handleAddBeat}
						>
							+ 添加节拍
						</button>
					</div>
				</div>
				{beatSheet.length > 0 ? (
					<ol className="director-beat-list">
						{beatSheet.map((beat, idx) => (
							<li
								key={beat.id}
								className="director-beat-row"
								data-beat-row={idx}
							>
								<span className="director-beat-index">#{idx + 1}</span>
								<input
									type="text"
									aria-label={`节拍 ${idx + 1} 标题`}
									data-beat-title={idx}
									value={beat.title}
									onChange={(e) =>
										handleUpdateBeat(idx, { title: e.target.value })
									}
									placeholder="节拍标题"
								/>
								<input
									type="text"
									aria-label={`节拍 ${idx + 1} 目标`}
									data-beat-goal={idx}
									value={beat.goal}
									onChange={(e) =>
										handleUpdateBeat(idx, { goal: e.target.value })
									}
									placeholder="节拍目标（Goal）"
								/>
								<input
									type="text"
									aria-label={`节拍 ${idx + 1} 推进条件`}
									data-beat-exit={idx}
									value={beat.exitCondition}
									onChange={(e) =>
										handleUpdateBeat(idx, { exitCondition: e.target.value })
									}
									placeholder="退出/推进条件（可选）"
								/>
								<input
									type="number"
									min={1}
									max={10}
									aria-label={`节拍 ${idx + 1} 最大回合数`}
									data-beat-max-turns={idx}
									value={beat.maxTurns}
									onChange={(e) =>
										handleUpdateBeat(idx, {
											maxTurns: Math.max(1, Number(e.target.value) || 1),
										})
									}
									title="最大回合数"
								/>
								<div className="director-beat-row-actions">
									<button
										type="button"
										className="btn btn-ghost btn-small"
										data-beat-up={idx}
										disabled={idx === 0}
										onClick={() => handleMoveBeat(idx, -1)}
									>
										↑
									</button>
									<button
										type="button"
										className="btn btn-ghost btn-small"
										data-beat-down={idx}
										disabled={idx === beatSheet.length - 1}
										onClick={() => handleMoveBeat(idx, 1)}
									>
										↓
									</button>
									<button
										type="button"
										className="btn btn-ghost btn-small"
										data-beat-remove={idx}
										onClick={() => handleRemoveBeat(idx)}
									>
										删除
									</button>
								</div>
							</li>
						))}
					</ol>
				) : (
					<p className="field-hint">
						未配置节拍表时将按默认前提自由推演；可从书籍场景导入 abstract_act
						或手工添加多段节拍。
					</p>
				)}
			</section>

			<fieldset className="director-char-picker" aria-label="参与角色选择">
				<span className="director-picker-label">参与角色：</span>
				{characters.length === 0 ? (
					<span className="field-hint">
						当前书籍暂无角色，请先在「人物」工作台创建角色。
					</span>
				) : (
					characters.map((c) => {
						const checked = selectedCharIds.includes(c.id);
						return (
							<label
								key={c.id}
								className={`director-char-chip${checked ? " is-selected" : ""}`}
							>
								<input
									type="checkbox"
									data-sim-char={c.id}
									checked={checked}
									onChange={() => toggleCharacter(c.id)}
								/>
								<span>{c.name}</span>
							</label>
						);
					})
				)}
			</fieldset>

			<SimulationPreviewDiffPanel
				bookId={bookId}
				selectedCharIds={selectedCharIds}
				characters={characters}
				premise={premise}
				branchId={branchId}
				storyTimeOrder={storyTimeOrder}
				proactiveMode={proactiveMode}
				activeSimId={activeSim?.id || ""}
				onDecisionInputsLoaded={(items) => {
					const mapped = (items || []).map((item) => ({
						characterId: item.characterId,
						turn: item.turn ?? 1,
						planState: item.planState,
						provenance: item.provenance,
						actionType:
							item.planState?.actionType ?? item.planState?.action_type,
						blocked: item.planState?.blocked,
						blockedReason: item.planState?.blockedReason,
					}));
					if (mapped.length > 0) {
						setBdiStatesByChar((prev) => mergeBdiStateMap(prev, mapped));
					}
				}}
			/>

			<SimulationControlPanel
				bookId={bookId}
				activeSim={activeSim}
				onBranchCreated={(newBranch) => {
					if (newBranch?.id) {
						setBranches((prev) => [
							newBranch,
							...prev.filter((b) => String(b.id) !== String(newBranch.id)),
						]);
					}
				}}
			/>

			<OffscreenEvolutionPanel
				bookId={bookId}
				characters={characters}
				branchId={branchId}
			/>

			{/* Workflow 2: Live Beat Sheet Progress Stepper */}
			{beatProgress.length > 0 ? (
				<section
					className="director-beat-progress"
					data-beat-progress="1"
					aria-label="节拍实时进度"
				>
					<h3>节拍推进进度（Live Beat Stepper）</h3>
					<ol className="director-beat-stepper">
						{beatProgress.map((beat, idx) => (
							<li
								key={beat.id}
								data-beat-step={beat.id}
								data-beat-status={beat.status}
								className={`director-beat-step is-${beat.status}`}
							>
								<div className="director-beat-step-head">
									<strong>
										{idx + 1}. {beat.title}
									</strong>
									<span className={`studio-badge is-${beat.status}`}>
										{BEAT_STATUS_LABELS[beat.status] || beat.status}
									</span>
									{beat.reason ? (
										<span
											className="director-beat-reason"
											data-beat-reason={beat.reason}
										>
											{BEAT_REASON_LABELS[beat.reason] || beat.reason}
										</span>
									) : null}
								</div>
								{beat.goal ? (
									<p className="director-beat-goal">{beat.goal}</p>
								) : null}
							</li>
						))}
					</ol>
				</section>
			) : null}

			{/* Workflow 3: Live Director Intervention & In-Place Resume Bar */}
			{activeSim?.id && (status === "running" || status === "paused") ? (
				<form
					className="director-intervene-bar"
					data-director-intervene-bar="1"
					onSubmit={handleIntervene}
				>
					<label className="director-field director-intervene-field">
						<span>导演介入指令（实时注入下一回合 / 续演附言）</span>
						<input
							type="text"
							data-director-intervene-input="1"
							value={interventionNote}
							onChange={(e) => setInterventionNote(e.target.value)}
							placeholder="例如：巡防队长突然鸣锣逼近，迫使两人立即摊牌…"
						/>
					</label>
					{status === "paused" ? (
						<label className="director-field director-intervene-turns">
							<span>追加回合</span>
							<input
								type="number"
								min={0}
								max={10}
								data-resume-additional-turns="1"
								value={resumeAdditionalTurns}
								onChange={(e) =>
									setResumeAdditionalTurns(
										Math.max(0, Number(e.target.value) || 0),
									)
								}
							/>
						</label>
					) : null}
					<div className="director-intervene-actions">
						<button
							type="submit"
							className="btn btn-outline btn-small"
							data-director-intervene-submit="1"
							disabled={busyAction || !interventionNote.trim()}
						>
							发送导演介入
						</button>
						{status === "paused" ? (
							<button
								type="button"
								className="btn btn-primary btn-small"
								data-sim-resume-inline="1"
								disabled={busyAction}
								onClick={handleResumeContinuation}
							>
								原地继续推演
							</button>
						) : null}
					</div>
				</form>
			) : null}

			{disclosureGates.length > 0 ? (
				<section
					className="director-disclosure-panel"
					aria-label="视角保密门禁检查点"
				>
					<h3>视角保密门禁（Disclosure Gate）</h3>
					<label className="director-field">
						<span>导演裁定备注 / 揭示说明（可选）</span>
						<input
							type="text"
							data-gate-note="1"
							value={gateDecisionNote}
							onChange={(e) => setGateDecisionNote(e.target.value)}
							placeholder="填写揭示上下文或调整后续推演指令…"
						/>
					</label>
					<ul className="director-gate-list">
						{disclosureGates.map((gate, idx) => (
							<li
								key={`${gate.seq ?? idx}-${gate.characterId}`}
								data-disclosure-gate={gate.seq ?? idx}
								className={`director-gate-item${gate.blocked ? " is-blocked" : " is-passed"}`}
							>
								<div>
									<strong>
										第 {gate.turn || "?"} 回合 ·{" "}
										{gate.characterName || `角色#${gate.characterId}`}
									</strong>
									<span className="studio-badge">{gate.outcome}</span>
									{gate.leakedFactIds.length > 0 ? (
										<p>泄露事实：{gate.leakedFactIds.join("、")}</p>
									) : null}
								</div>
								{gate.blocked && !gate.resolved ? (
									<div className="director-gate-actions">
										<button
											type="button"
											className="btn btn-primary btn-small"
											data-gate-reveal={gate.seq ?? idx}
											disabled={busyAction}
											onClick={() => handleGateDecision(gate, "reveal")}
										>
											向该角色揭示
										</button>
										<button
											type="button"
											className="btn btn-outline btn-small"
											data-gate-false-belief={gate.seq ?? idx}
											disabled={busyAction}
											onClick={() => handleGateDecision(gate, "false_belief")}
										>
											设为误信
										</button>
										<button
											type="button"
											className="btn btn-ghost btn-small"
											data-gate-skip={gate.seq ?? idx}
											disabled={busyAction}
											onClick={() => handleGateDecision(gate, "skip")}
										>
											保持隔离
										</button>
									</div>
								) : gate.resolved ? (
									<span className="field-hint">已裁定（{gate.decision}）</span>
								) : null}
							</li>
						))}
					</ul>
				</section>
			) : null}

			<div className="director-lanes-grid">
				{actorLanes.map(({ actor, lane }) => {
					const t = lane?.transcript;
					const cues = t?.cues || [];
					const charBdiStates =
						bdiStatesByChar[String(actor.characterId)] || [];
					const latestBdi =
						charBdiStates.length > 0
							? charBdiStates[charBdiStates.length - 1]
							: null;
					const monologueTurns = charBdiStates.filter(
						(s) =>
							s.innerMonologue || hasMonologueSecretWarning(s.disclosureMeta),
					);
					return (
						<article
							key={actor.id}
							data-actor-lane={actor.id}
							className="director-actor-lane"
						>
							<header className="director-lane-head">
								<div>
									<strong>{actor.name}</strong>
									<span className="director-actor-role">{actor.role}</span>
									{latestBdi?.emotionalState ? (
										<span
											className="director-emotion-chip"
											data-actor-emotion={actor.characterId}
										>
											{latestBdi.emotionalState}
										</span>
									) : null}
									{latestBdi?.actionType ? (
										<span
											className={`director-action-badge is-${latestBdi.actionType}`}
											data-actor-action-type={latestBdi.actionType}
										>
											{ACTION_TYPE_LABELS[latestBdi.actionType] ||
												latestBdi.actionType}
										</span>
									) : null}
									{latestBdi?.blocked ? (
										<span
											className="director-blocked-badge"
											data-actor-blocked={actor.characterId}
										>
											受阻
											{latestBdi.blockedReason
												? `：${latestBdi.blockedReason}`
												: ""}
										</span>
									) : null}
								</div>
								<div className="director-lane-head-actions">
									<span className="director-lane-status">
										{t?.status || status}
									</span>
									<button
										type="button"
										className="btn btn-ghost btn-small"
										data-open-bdi-drawer={actor.characterId}
										onClick={() => handleOpenBdiDrawer(actor.characterId)}
									>
										BDI 状态
									</button>
								</div>
							</header>
							{cues.length > 0 ? (
								<div className="director-lane-cues">
									{cues.map((c, idx) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: 门禁提示按序追加
										<span key={idx} className="director-cue-chip">
											{c}
										</span>
									))}
								</div>
							) : null}
							<div className="director-lane-output">
								{t?.content ||
									"点击「开始真实推演」后，此处将实时接收该角色的行动与台词流…"}
							</div>
							{monologueTurns.length > 0 ? (
								<div
									className="director-monologue-list"
									data-actor-monologues={actor.characterId}
								>
									{monologueTurns.map((entry) => {
										const toggleKey = `${actor.characterId}:${entry.turn}`;
										const isOpen = Boolean(expandedMonologues[toggleKey]);
										const hasWarning = hasMonologueSecretWarning(
											entry.disclosureMeta,
										);
										const warningFacts = getDisclosureWarningFacts(
											entry.disclosureMeta,
										);
										return (
											<div
												key={toggleKey}
												className={`director-monologue-item${hasWarning ? " has-warning" : ""}`}
											>
												<button
													type="button"
													className="director-monologue-toggle"
													aria-expanded={isOpen}
													data-bdi-monologue-toggle={`${actor.characterId}-${entry.turn}`}
													onClick={() =>
														toggleMonologue(actor.characterId, entry.turn)
													}
												>
													<span>
														{isOpen ? "▾" : "▸"} 第 {entry.turn} 回合 · 内心独白
														/ 私有思考
													</span>
													{hasWarning ? (
														<span
															className="director-monologue-warning-badge"
															data-monologue-warning="1"
														>
															私密泄密警告
															{warningFacts.length > 0
																? `（${warningFacts.join("、")}）`
																: ""}
														</span>
													) : null}
												</button>
												{isOpen ? (
													<div
														className="director-monologue-body"
														data-bdi-monologue-body={`${actor.characterId}-${entry.turn}`}
													>
														{entry.innerMonologue || "（无私密独白文本）"}
													</div>
												) : null}
											</div>
										);
									})}
								</div>
							) : null}
						</article>
					);
				})}
			</div>

			{/* Workflow 1: BDI State Inspector Drawer */}
			{bdiDrawerCharId != null ? (
				<aside
					className="director-bdi-drawer"
					data-bdi-drawer="1"
					aria-label="角色 BDI 心智状态检查器"
				>
					<div className="director-bdi-drawer-head">
						<div>
							<span className="workbench-kicker">BDI INSPECTOR</span>
							<h3>
								{bdiDrawerActor?.name || `角色 #${bdiDrawerCharId}`} · BDI
								状态抽屉
							</h3>
						</div>
						<div className="director-bdi-drawer-controls">
							{bdiDrawerStates.length > 0 ? (
								<label className="director-bdi-turn-picker">
									<span>回合历史：</span>
									<select
										aria-label="选择 BDI 回合快照"
										data-bdi-turn-select="1"
										value={activeBdiSnapshot?.turn ?? 0}
										onChange={(e) => setBdiDrawerTurn(Number(e.target.value))}
									>
										{bdiDrawerStates.map((st) => (
											<option key={st.turn} value={st.turn}>
												{st.turn === 0
													? "第 0 回合（初始种子）"
													: `第 ${st.turn} 回合`}
											</option>
										))}
									</select>
								</label>
							) : null}
							<button
								type="button"
								className="btn btn-ghost btn-small"
								data-close-bdi-drawer="1"
								onClick={() => setBdiDrawerCharId(null)}
							>
								关闭
							</button>
						</div>
					</div>
					{bdiDrawerLoading ? (
						<p className="field-hint">正在加载该角色的逐回合 BDI 快照…</p>
					) : !activeBdiSnapshot ? (
						<p className="field-hint">
							暂无该角色的 BDI
							心智快照。运行推演后将自动记录每回合的信念、欲望与意图变化。
						</p>
					) : (
						<div
							className="director-bdi-grid"
							data-bdi-turn={activeBdiSnapshot.turn}
						>
							<div className="director-bdi-card">
								<h4>情绪状态（Emotional State）</h4>
								<p data-bdi-emotion="1">
									{activeBdiSnapshot.emotionalState || "平稳 / 未记录"}
								</p>
							</div>
							<div className="director-bdi-card">
								<h4>信念（Beliefs · {activeBdiSnapshot.beliefs.length}）</h4>
								{activeBdiSnapshot.beliefs.length > 0 ? (
									<ul data-bdi-beliefs="1">
										{activeBdiSnapshot.beliefs.map((item, i) => (
											// biome-ignore lint/suspicious/noArrayIndexKey: 信念快照按序展示
											<li key={i}>{formatBdiItem(item)}</li>
										))}
									</ul>
								) : (
									<p className="field-hint">无记录</p>
								)}
							</div>
							<div className="director-bdi-card">
								<h4>
									欲望 / 目标（Desires · {activeBdiSnapshot.desires.length}）
								</h4>
								{activeBdiSnapshot.desires.length > 0 ? (
									<ul data-bdi-desires="1">
										{activeBdiSnapshot.desires.map((item, i) => (
											// biome-ignore lint/suspicious/noArrayIndexKey: 欲望快照按序展示
											<li key={i}>{formatBdiItem(item)}</li>
										))}
									</ul>
								) : (
									<p className="field-hint">无记录</p>
								)}
							</div>
							<div className="director-bdi-card">
								<h4>
									意图 / 计划（Intentions ·{" "}
									{activeBdiSnapshot.intentions.length}）
								</h4>
								{activeBdiSnapshot.intentions.length > 0 ? (
									<ul data-bdi-intentions="1">
										{activeBdiSnapshot.intentions.map((item, i) => (
											// biome-ignore lint/suspicious/noArrayIndexKey: 意图快照按序展示
											<li key={i}>{formatBdiItem(item)}</li>
										))}
									</ul>
								) : (
									<p className="field-hint">无记录</p>
								)}
							</div>
							{activeBdiSnapshot.actionType ||
							activeBdiSnapshot.provenance ||
							activeBdiSnapshot.blocked ? (
								<div className="director-bdi-card" data-bdi-provenance="1">
									<h4>主动决策与溯源（Provenance & Plan State）</h4>
									{activeBdiSnapshot.actionType ? (
										<p>
											动作类型：
											<span
												className={`director-action-badge is-${activeBdiSnapshot.actionType}`}
											>
												{ACTION_TYPE_LABELS[activeBdiSnapshot.actionType] ||
													activeBdiSnapshot.actionType}
											</span>
										</p>
									) : null}
									{activeBdiSnapshot.blocked ? (
										<p className="director-blocked-text">
											受阻状态：
											{activeBdiSnapshot.blockedReason || "动作受阻待重规划"}
											{activeBdiSnapshot.planState?.blockedRetries != null
												? `（已重试 ${activeBdiSnapshot.planState.blockedRetries} 次）`
												: ""}
										</p>
									) : null}
									{activeBdiSnapshot.provenance ? (
										<ul className="wb-compact-list">
											{activeBdiSnapshot.provenance.goalRef ||
											activeBdiSnapshot.provenance.goal_ref ? (
												<li>
													触发目标：
													{activeBdiSnapshot.provenance.goalRef ||
														activeBdiSnapshot.provenance.goal_ref}
												</li>
											) : null}
											{Array.isArray(
												activeBdiSnapshot.provenance.evidenceRefs ||
													activeBdiSnapshot.provenance.evidence_refs,
											) ? (
												<li>
													证据引用：
													{(
														activeBdiSnapshot.provenance.evidenceRefs ||
														activeBdiSnapshot.provenance.evidence_refs
													).join("、")}
												</li>
											) : null}
											{activeBdiSnapshot.provenance.rationale ? (
												<li>理由：{activeBdiSnapshot.provenance.rationale}</li>
											) : null}
										</ul>
									) : null}
								</div>
							) : null}
							{activeBdiSnapshot.innerMonologue ? (
								<div className="director-bdi-card director-bdi-monologue-card">
									<h4>
										本回合内心独白
										{hasMonologueSecretWarning(
											activeBdiSnapshot.disclosureMeta,
										) ? (
											<span className="director-monologue-warning-badge">
												私密泄密警告
											</span>
										) : null}
									</h4>
									<p>{activeBdiSnapshot.innerMonologue}</p>
								</div>
							) : null}
						</div>
					)}
				</aside>
			) : null}

			{/* Workflow 3: Structured Critic Verdict & Director Intervention Feed */}
			{criticVerdicts.length > 0 || interventions.length > 0 ? (
				<section
					className="director-critic-feed"
					data-critic-feed="1"
					aria-label="剧情评论员裁决与导演介入记录"
				>
					<h3>每回合 Critic 裁决与导演介入流</h3>
					<ul className="director-critic-list">
						{criticVerdicts.map((v, idx) => (
							<li
								key={`critic-${v.seq ?? idx}`}
								data-critic-verdict={v.action}
								className={`director-critic-item is-${v.action}`}
							>
								<div className="director-critic-head">
									<strong>第 {v.turn || "?"} 回合</strong>
									<span className={`studio-badge is-${v.action}`}>
										{CRITIC_ACTION_LABELS[v.action] || v.action}
									</span>
								</div>
								{v.reason ? (
									<p className="director-critic-reason">{v.reason}</p>
								) : null}
								{v.directive ? (
									<p className="director-critic-directive">
										指令：{v.directive}
									</p>
								) : null}
							</li>
						))}
						{interventions.map((iv, idx) => (
							<li
								key={`intervene-${iv.seq ?? idx}`}
								data-director-intervention-item="1"
								className="director-critic-item is-intervention"
							>
								<div className="director-critic-head">
									<strong>导演实时介入</strong>
									{iv.turn ? (
										<span className="studio-badge">第 {iv.turn} 回合</span>
									) : null}
								</div>
								<p>{iv.note}</p>
							</li>
						))}
					</ul>
				</section>
			) : null}

			{Array.isArray(activeSim?.transcript) &&
			activeSim.transcript.length > 0 ? (
				<section
					className="director-turn-history"
					data-sim-turn-history="1"
					aria-label="回合历史与结构化裁决"
				>
					<h3>回合历史与结构化裁决（{activeSim.transcript.length} 回合）</h3>
					<ol className="director-turn-list">
						{activeSim.transcript.map((turnItem, idx) => {
							const turnNo = turnItem?.turn ?? idx + 1;
							const intents = Array.isArray(
								turnItem?.action_intents ?? turnItem?.actionIntents,
							)
								? (turnItem.action_intents ?? turnItem.actionIntents)
								: [];
							const verdicts = Array.isArray(
								turnItem?.adjudication_verdicts ??
									turnItem?.adjudicationVerdicts,
							)
								? (turnItem.adjudication_verdicts ??
									turnItem.adjudicationVerdicts)
								: [];
							const deltas = Array.isArray(
								turnItem?.state_deltas ?? turnItem?.stateDeltas,
							)
								? (turnItem.state_deltas ?? turnItem.stateDeltas)
								: [];
							const perCharObs = normalizeTurnObservations(
								turnItem?.observations,
							);
							const legacyActions = Array.isArray(turnItem?.actions)
								? turnItem.actions
								: [];
							return (
								<li
									key={`turn-${turnNo}`}
									className="director-turn-card"
									data-sim-turn-card={turnNo}
								>
									<div className="director-turn-head">
										<strong>第 {turnNo} 回合</strong>
										{turnItem?.story_time_order != null ||
										turnItem?.story_time_label ? (
											<span className="studio-badge">
												{turnItem.story_time_order != null
													? `T=${turnItem.story_time_order}`
													: ""}
												{turnItem.story_time_label
													? ` ${turnItem.story_time_label}`
													: ""}
											</span>
										) : null}
									</div>

									{turnItem?.observation ? (
										<p className="director-turn-obs">
											<strong>场景观察：</strong>
											{turnItem.observation}
										</p>
									) : null}

									{perCharObs.length > 0 ? (
										<div
											className="director-turn-section"
											data-turn-observations={turnNo}
										>
											<h4>
												角色视角观察（Observations · {perCharObs.length}）
											</h4>
											<ul className="wb-compact-list">
												{perCharObs.map((obs) => {
													const matchedChar =
														obs.characterId != null
															? characters.find(
																	(c) =>
																		String(c.id) === String(obs.characterId),
																)
															: null;
													return (
														<li key={obs.key}>
															<strong>
																{matchedChar?.name || obs.label}：
															</strong>
															<span>{obs.text}</span>
														</li>
													);
												})}
											</ul>
										</div>
									) : null}

									{intents.length > 0 ? (
										<div
											className="director-turn-section"
											data-turn-action-intents={turnNo}
										>
											<h4>动作意图（Action Intents · {intents.length}）</h4>
											<ul className="wb-compact-list">
												{intents.map((intent, iIdx) => {
													const cid =
														intent.character_id ??
														intent.characterId ??
														intent.actor_character_id;
													const cName =
														intent.character_name ||
														intent.characterName ||
														characters.find((c) => String(c.id) === String(cid))
															?.name ||
														(cid != null ? `角色 #${cid}` : "角色");
													return (
														<li key={intent.action_id ?? intent.id ?? iIdx}>
															<strong>{cName}</strong>
															{intent.action_id ? (
																<span className="studio-badge">
																	{intent.action_id}
																</span>
															) : null}{" "}
															<span>
																{intent.title ||
																	intent.summary ||
																	intent.action ||
																	fmtStructuredValue(intent)}
															</span>
														</li>
													);
												})}
											</ul>
										</div>
									) : null}

									{verdicts.length > 0 ? (
										<div
											className="director-turn-section"
											data-turn-verdicts={turnNo}
										>
											<h4>
												裁决结果（Adjudication Verdicts · {verdicts.length}）
											</h4>
											<ul className="director-verdict-list">
												{verdicts.map((v, vIdx) => {
													const rawStatus = String(
														v.status ??
															v.verdict ??
															(v.approved === true
																? "approved"
																: v.approved === false
																	? "rejected"
																	: "approved"),
													).toLowerCase();
													const isRejected =
														rawStatus === "rejected" ||
														rawStatus === "denied" ||
														rawStatus === "blocked" ||
														v.approved === false;
													const badgeStatus = isRejected
														? "rejected"
														: "approved";
													const reasonCode =
														v.reason_code || v.reasonCode || v.code || "";
													const ruleKey = v.rule_key || v.ruleKey || "";
													return (
														<li
															key={v.action_id ?? v.id ?? vIdx}
															className={`director-verdict-item is-${badgeStatus}`}
															data-verdict-status={badgeStatus}
														>
															<span
																className={`studio-badge is-verdict-${badgeStatus}`}
															>
																{isRejected
																	? "拒绝（Rejected）"
																	: "批准（Approved）"}
															</span>
															{v.action_id ? (
																<strong>{v.action_id}</strong>
															) : null}
															{reasonCode ? (
																<code className="director-reason-code">
																	{reasonCode}
																</code>
															) : null}
															{ruleKey ? (
																<span className="studio-badge">
																	规则：{ruleKey}
																</span>
															) : null}
															{v.message || v.reason ? (
																<span>{v.message || v.reason}</span>
															) : null}
														</li>
													);
												})}
											</ul>
										</div>
									) : null}

									{deltas.length > 0 ? (
										<div
											className="director-turn-section"
											data-turn-state-deltas={turnNo}
										>
											<h4>状态变更（State Deltas · {deltas.length}）</h4>
											<ul className="wb-compact-list">
												{deltas.map((d, dIdx) => (
													<li
														// biome-ignore lint/suspicious/noArrayIndexKey: 状态增量按序展示
														key={`${d.subject_ref ?? d.subject ?? dIdx}-${d.field_key ?? dIdx}-${dIdx}`}
													>
														<strong>
															{d.subject_name ||
																d.subject_ref ||
																d.subject ||
																"对象"}
														</strong>{" "}
														· {d.field_key || d.field || "state"}：
														<s>{fmtStructuredValue(d.old_value ?? d.before)}</s>{" "}
														→{" "}
														<span>
															{fmtStructuredValue(d.new_value ?? d.after)}
														</span>
													</li>
												))}
											</ul>
										</div>
									) : null}

									{intents.length === 0 && legacyActions.length > 0 ? (
										<div className="director-turn-section">
											<h4>角色行动（{legacyActions.length}）</h4>
											<ul className="wb-compact-list">
												{legacyActions.map((act, aIdx) => (
													<li key={act.action_id ?? act.characterId ?? aIdx}>
														<strong>
															{act.characterName ||
																act.character_name ||
																`角色 #${act.characterId ?? act.character_id ?? aIdx + 1}`}
															：
														</strong>
														<span>{act.action || act.publicAction || ""}</span>
													</li>
												))}
											</ul>
										</div>
									) : null}

									{turnItem?.resolution ? (
										<p className="director-turn-resolution">
											<strong>回合结算：</strong>
											{turnItem.resolution}
										</p>
									) : null}
								</li>
							);
						})}
					</ol>
				</section>
			) : null}

			{gmEvents.length > 0 ? (
				<section className="director-gm-feed" aria-label="主持人裁决时间线">
					<h3>主持人观察与回合裁决</h3>
					<ol className="director-gm-list">
						{gmEvents.map((ev, idx) => (
							<li key={ev.seq ?? idx} data-gm-event={ev.type}>
								<span className="studio-badge">{ev.type}</span>
								{ev.payload?.turn ? (
									<strong>第 {ev.payload.turn} 回合：</strong>
								) : null}
								<span>{ev.payload?.text || ""}</span>
							</li>
						))}
					</ol>
				</section>
			) : null}

			{proposals.length > 0 ? (
				<section className="director-proposals-box" aria-label="沙盒暂存提案">
					<div className="director-proposals-head">
						<h3>沙盒暂存提案（{proposals.length} 项）</h3>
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
								className="btn btn-primary btn-small"
								data-sim-promote="1"
								disabled={
									busyAction ||
									(proposals.some((p) => p?.id != null) &&
										selectedProposalIds.length === 0)
								}
								onClick={handlePromoteProposals}
							>
								采纳至待审提案
								{selectedProposalIds.length > 0
									? `（${selectedProposalIds.length}）`
									: ""}
							</button>
						</div>
					</div>
					<ul>
						{proposals.map((p, idx) => {
							const hasId = p?.id != null;
							const checked = hasId && selectedProposalIds.includes(p.id);
							return (
								<li key={p.id || idx}>
									{hasId ? (
										<label className="director-proposal-item">
											<input
												type="checkbox"
												data-sim-proposal-select={p.id}
												checked={checked}
												onChange={() =>
													setSelectedProposalIds((prev) =>
														prev.includes(p.id)
															? prev.filter((id) => id !== p.id)
															: [...prev, p.id],
													)
												}
											/>
											<span>
												<strong>
													{p.title || p.summary || `提案 #${idx + 1}`}
												</strong>
												{p.summary && p.title ? (
													<span> — {p.summary}</span>
												) : null}
											</span>
										</label>
									) : (
										<>
											<strong>
												{p.title || p.summary || `提案 #${idx + 1}`}
											</strong>
											{p.summary && p.title ? (
												<span> — {p.summary}</span>
											) : null}
										</>
									)}
								</li>
							);
						})}
					</ul>
				</section>
			) : null}

			{simulations.length > 0 ? (
				<section className="director-history" aria-label="历史推演会话">
					<h3>推演会话记录</h3>
					<div className="director-history-list">
						{simulations.slice(0, 8).map((sim) => (
							<button
								key={sim.id}
								type="button"
								data-sim-history={sim.id}
								className={`director-history-item${activeSim?.id === sim.id ? " active" : ""}`}
								onClick={() => handleSelectHistorySim(sim.id)}
							>
								<strong>{sim.premise?.slice(0, 36) || sim.id}</strong>
								<span>
									{STATUS_LABELS[sim.status] || sim.status} ·{" "}
									{sim.currentTurn || 0}/{sim.turns || 0} 回合
								</span>
							</button>
						))}
					</div>
				</section>
			) : null}

			{/* Workflow 4: Style-Grounded Prose Renderer Modal & Explicit Export */}
			{proseModalOpen ? (
				<div
					className="director-prose-modal-backdrop"
					data-prose-modal="1"
					role="dialog"
					aria-modal="true"
					aria-label="散文渲染预览与显式导出"
				>
					<div className="director-prose-modal">
						<header className="director-prose-modal-head">
							<div>
								<span className="workbench-kicker">
									STYLE-GROUNDED PROSE RENDERER
								</span>
								<h3>散文渲染预览与显式导出（Zero-Auto-Canon）</h3>
							</div>
							<button
								type="button"
								className="btn btn-ghost btn-small"
								data-close-prose-modal="1"
								onClick={() => setProseModalOpen(false)}
							>
								关闭
							</button>
						</header>

						{proseError ? (
							<div
								className="workbench-error"
								role="alert"
								data-prose-error="1"
							>
								{proseError}
							</div>
						) : null}
						{proseNotice ? (
							<div
								className="studio-notice"
								role="status"
								data-prose-notice="1"
							>
								{proseNotice}
							</div>
						) : null}

						<div className="director-prose-controls">
							<label className="director-field">
								<span>POV 叙述视角</span>
								<select
									aria-label="POV 叙述视角"
									data-prose-pov="1"
									value={prosePovCharId}
									onChange={(e) => setProsePovCharId(e.target.value)}
								>
									<option value="">全知视角（Omniscient）</option>
									{(participatingActors.length > 0
										? participatingActors.map((a) => ({
												id: a.characterId,
												name: a.name,
											}))
										: characters
									).map((c) => (
										<option key={c.id} value={String(c.id)}>
											{c.name}（限知 POV）
										</option>
									))}
								</select>
							</label>
							<label className="director-field">
								<span>起始回合</span>
								<input
									type="number"
									min={1}
									max={20}
									data-prose-turn-start="1"
									value={proseTurnStart}
									onChange={(e) =>
										setProseTurnStart(Math.max(1, Number(e.target.value) || 1))
									}
								/>
							</label>
							<label className="director-field">
								<span>结束回合</span>
								<input
									type="number"
									min={1}
									max={20}
									data-prose-turn-end="1"
									value={proseTurnEnd}
									onChange={(e) =>
										setProseTurnEnd(Math.max(1, Number(e.target.value) || 1))
									}
								/>
							</label>
							<label className="director-checkbox">
								<input
									type="checkbox"
									data-prose-style-enabled="1"
									checked={proseStyleEnabled}
									onChange={(e) => setProseStyleEnabled(e.target.checked)}
								/>
								<span>注入书籍文风包</span>
							</label>
							<button
								type="button"
								className="btn btn-primary btn-small"
								data-prose-generate="1"
								disabled={proseBusy}
								onClick={handleGenerateProse}
							>
								{proseBusy ? "渲染中…" : "生成散文预览"}
							</button>
						</div>

						<StorylinePlannerSection
							storylines={storylines}
							activeStoryline={activeStoryline}
							useStorylineForRender={useStorylineForRender}
							onToggleUseStoryline={setUseStorylineForRender}
							onSelectStoryline={setActiveStorylineId}
							onGenerateStoryline={handleGenerateStoryline}
							onSelectCandidate={handleSelectStorylineCandidate}
							onMoveBeat={handleMoveStorylineBeat}
							characters={
								participatingActors.length > 0
									? participatingActors.map((a) => ({
											id: a.characterId,
											name: a.name,
										}))
									: characters
							}
							turnStart={proseTurnStart}
							turnEnd={proseTurnEnd}
							busy={storylineBusy || proseBusy}
							error={storylineError}
						/>

						{proseRenders.length > 0 ? (
							<div className="director-prose-history">
								<label className="director-field">
									<span>
										已保存渲染历史（共 {proseRenders.length} 份，可对比不同
										POV）
									</span>
									<select
										aria-label="选择已保存的散文渲染版本"
										data-prose-history-select="1"
										value={selectedRenderId}
										onChange={(e) => {
											const found = proseRenders.find(
												(r) => String(r.id) === e.target.value,
											);
											if (found) applySelectedRender(found);
										}}
									>
										{proseRenders.map((r) => {
											const povName = r.povCharacterId
												? characters.find(
														(c) => String(c.id) === String(r.povCharacterId),
													)?.name || `角色#${r.povCharacterId}`
												: "全知视角";
											return (
												<option key={r.id} value={String(r.id)}>
													#{r.id} · {povName} · 第 {r.turnStart}-{r.turnEnd}{" "}
													回合
													{r.model ? ` · ${r.model}` : ""}
												</option>
											);
										})}
									</select>
								</label>
							</div>
						) : null}

						{selectedRender ? (
							<>
								{selectedRender.stylePacks.length > 0 ? (
									<div
										className="director-prose-style-packs"
										data-prose-style-packs="1"
									>
										<span>已应用文风包：</span>
										{selectedRender.stylePacks.map((pack) => (
											<span key={pack} className="studio-badge">
												{pack}
											</span>
										))}
									</div>
								) : null}

								<label className="director-field">
									<span>散文草稿预览（可直接在导出前微调）</span>
									<textarea
										rows={8}
										data-prose-content="1"
										value={proseDraftContent}
										onChange={(e) => setProseDraftContent(e.target.value)}
									/>
								</label>

								<ProseFactVerificationSection
									verification={latestVerification}
									isStale={isVerificationStale}
									loading={verificationLoading}
									verifying={verifyingProse}
									confirmedDisputeIds={confirmedDisputeIds}
									onVerify={handleVerifyProse}
									onToggleConfirmDispute={handleToggleConfirmDispute}
									disabled={proseBusy || !proseDraftContent.trim()}
								/>

								<div
									className="director-prose-scene-meta"
									data-prose-scene-meta="1"
								>
									<h4>建议场景元数据（Suggested Scene Metadata）</h4>
									<div className="director-prose-meta-grid">
										<label className="director-field">
											<span>场景标题（title）</span>
											<input
												type="text"
												data-prose-meta-title="1"
												value={proseSceneMeta.title}
												onChange={(e) =>
													setProseSceneMeta((prev) => ({
														...prev,
														title: e.target.value,
													}))
												}
											/>
										</label>
										<label className="director-field">
											<span>地点（location_label）</span>
											<input
												type="text"
												data-prose-meta-location="1"
												value={proseSceneMeta.location_label}
												onChange={(e) =>
													setProseSceneMeta((prev) => ({
														...prev,
														location_label: e.target.value,
													}))
												}
											/>
										</label>
										<label className="director-field">
											<span>故事时间（story_time_label）</span>
											<input
												type="text"
												data-prose-meta-time="1"
												value={proseSceneMeta.story_time_label}
												onChange={(e) =>
													setProseSceneMeta((prev) => ({
														...prev,
														story_time_label: e.target.value,
													}))
												}
											/>
										</label>
										<label className="director-field">
											<span>场景纲要（abstract_act）</span>
											<input
												type="text"
												data-prose-meta-abstract="1"
												value={proseSceneMeta.abstract_act}
												onChange={(e) =>
													setProseSceneMeta((prev) => ({
														...prev,
														abstract_act: e.target.value,
													}))
												}
											/>
										</label>
									</div>
								</div>

								<section
									className="director-prose-export"
									data-prose-export-section="1"
									aria-label="显式导出确认"
								>
									<h4>显式导出至正典草稿 / 场景（需手动确认）</h4>
									<div className="director-prose-export-grid">
										<label className="director-field">
											<span>导出方式</span>
											<select
												aria-label="散文导出方式"
												data-prose-export-mode="1"
												value={exportMode}
												onChange={(e) => setExportMode(e.target.value)}
											>
												<option value="new_chapter">创建新草稿章节</option>
												<option value="append_chapter">
													追加至已有未锁定草稿章节
												</option>
												<option value="scene_only">仅创建场景记录</option>
											</select>
										</label>

										{exportMode === "new_chapter" ? (
											<label className="director-field">
												<span>新章节标题</span>
												<input
													type="text"
													data-prose-export-title="1"
													value={exportTitle}
													onChange={(e) => setExportTitle(e.target.value)}
													placeholder="输入新草稿章节标题…"
												/>
											</label>
										) : null}

										{exportMode === "append_chapter" ? (
											<label className="director-field">
												<span>目标草稿章节（仅允许未锁定章节）</span>
												<select
													aria-label="选择目标草稿章节"
													data-prose-export-chapter="1"
													value={exportChapterId}
													onChange={(e) => setExportChapterId(e.target.value)}
												>
													<option value="">请选择草稿章节…</option>
													{chapters.map((ch) => {
														const isLocked =
															ch.locked === 1 || ch.locked === true;
														return (
															<option
																key={ch.id}
																value={String(ch.id)}
																disabled={isLocked}
															>
																{ch.title || `第 ${ch.id} 章`}
																{isLocked
																	? "（已锁定，不可写入）"
																	: `（rev ${ch.revision ?? 1}）`}
															</option>
														);
													})}
												</select>
												{selectedAppendChapter &&
												(selectedAppendChapter.locked === 1 ||
													selectedAppendChapter.locked === true) ? (
													<span className="field-hint">
														该章节已锁定，无法追加写入。
													</span>
												) : null}
											</label>
										) : null}

										{exportMode !== "scene_only" ? (
											<label className="director-checkbox">
												<input
													type="checkbox"
													data-prose-create-scene="1"
													checked={exportCreateScene}
													onChange={(e) =>
														setExportCreateScene(e.target.checked)
													}
												/>
												<span>同时创建场景记录</span>
											</label>
										) : null}
									</div>

									{exportNeedsRetconOption ? (
										<div className="director-prose-retcon-box">
											<label className="director-checkbox">
												<input
													type="checkbox"
													data-prose-allow-retcon="1"
													checked={exportAllowRetcon}
													onChange={(e) =>
														setExportAllowRetcon(e.target.checked)
													}
												/>
												<span>允许追溯修订（allowRetcon）</span>
											</label>
											{exportAllowRetcon ? (
												<input
													type="text"
													data-prose-retcon-reason="1"
													value={exportRetconReason}
													onChange={(e) =>
														setExportRetconReason(e.target.value)
													}
													placeholder="填写允许追溯修订的原因…"
												/>
											) : null}
										</div>
									) : null}

									<div className="director-prose-export-actions">
										{exportGateBlocked ? (
											<span
												className="field-hint director-prose-export-gate-hint"
												data-prose-export-gate-hint="1"
											>
												{!latestVerification
													? "需先完成双向事实核对后方可导出"
													: isVerificationStale
														? "正文已修改，请重新核对后再导出"
														: `尚有 ${unconfirmedBlockingDisputes.length} 项阻断性争议未确认`}
											</span>
										) : null}
										<button
											type="button"
											className="btn btn-primary btn-small"
											data-prose-export-submit="1"
											disabled={
												proseBusy ||
												verifyingProse ||
												verificationLoading ||
												exportGateBlocked ||
												!proseDraftContent.trim() ||
												(exportMode === "append_chapter" && !exportChapterId)
											}
											onClick={handleConfirmExport}
										>
											确认导出
										</button>
									</div>
								</section>
							</>
						) : (
							<p className="field-hint">
								尚未生成散文预览。选择视角与回合范围后点击「生成散文预览」。
							</p>
						)}
					</div>
				</div>
			) : null}
		</section>
	);
}
