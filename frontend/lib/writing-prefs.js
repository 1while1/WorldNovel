// 写作页本机偏好：每章字数目标（按书）与 AI 续写呈现方式。和外观偏好一样只存 localStorage，不进服务端。

export const WRITING_PREFS_KEY = "mozhen.writing-prefs.v1";

export const DEFAULT_CHAPTER_TARGET = 3000;
export const CHAPTER_TARGET_PRESETS = [2000, 3000, 4000, 5000, 6000, 8000];

// card＝对话卡片＋「插入正文」；inline＝在正文末尾出预览块，确认后才写入
export const CONTINUE_STYLES = [
	{ id: "card", label: "对话卡片" },
	{ id: "inline", label: "正文内预览" },
];

const MAX_TARGET = 100000;

export const EPISTEMIC_MODES = ["omniscient", "pov"];

export const DEFAULT_NARRATIVE_SCOPE = Object.freeze({
	branchId: null,
	sceneId: null,
	viewerCharacterId: null,
	povCharacterId: null,
	epistemicMode: "omniscient",
});

function normalizePositiveId(value) {
	if (value === null || value === undefined || value === "") return null;
	const n = Number(value);
	return Number.isInteger(n) && n > 0 ? n : null;
}

export function normalizeNarrativeScope(raw) {
	const src = raw && typeof raw === "object" ? raw : {};
	const branchId = normalizePositiveId(src.branchId);
	const sceneId = normalizePositiveId(src.sceneId);
	const rawViewer = normalizePositiveId(
		src.viewerCharacterId !== undefined
			? src.viewerCharacterId
			: src.povCharacterId,
	);
	let epistemicMode = "omniscient";
	let viewerCharacterId = null;
	if (src.epistemicMode === "omniscient") {
		epistemicMode = "omniscient";
		viewerCharacterId = null;
	} else if (src.epistemicMode === "pov") {
		if (rawViewer != null) {
			epistemicMode = "pov";
			viewerCharacterId = rawViewer;
		}
	} else if (rawViewer != null) {
		epistemicMode = "pov";
		viewerCharacterId = rawViewer;
	}
	return {
		branchId,
		sceneId,
		viewerCharacterId,
		povCharacterId: viewerCharacterId,
		epistemicMode,
	};
}

function isDefaultNarrativeScope(scope) {
	return (
		scope.branchId == null &&
		scope.sceneId == null &&
		scope.viewerCharacterId == null &&
		scope.epistemicMode === "omniscient"
	);
}

function normalizeTarget(value) {
	const n = Math.round(Number(value));
	return Number.isFinite(n) && n > 0 && n <= MAX_TARGET ? n : null;
}

export function normalizeWritingPrefs(raw) {
	const src = raw && typeof raw === "object" ? raw : {};
	const targets = {};
	if (src.targets && typeof src.targets === "object") {
		for (const [bookId, value] of Object.entries(src.targets)) {
			const n = normalizeTarget(value);
			if (n) targets[bookId] = n;
		}
	}
	const narrativeScopes = {};
	if (src.narrativeScopes && typeof src.narrativeScopes === "object") {
		for (const [bookId, value] of Object.entries(src.narrativeScopes)) {
			const norm = normalizeNarrativeScope(value);
			if (!isDefaultNarrativeScope(norm)) {
				narrativeScopes[bookId] = norm;
			}
		}
	}
	const continueStyle = CONTINUE_STYLES.some((o) => o.id === src.continueStyle)
		? src.continueStyle
		: "card";
	return { targets, continueStyle, narrativeScopes };
}

function storage() {
	try {
		return globalThis.localStorage || null;
	} catch {
		return null;
	}
}

let current = null;
const listeners = new Set();

export function getWritingPrefs() {
	if (current) return current;
	let parsed = null;
	try {
		const text = storage()?.getItem(WRITING_PREFS_KEY);
		parsed = text ? JSON.parse(text) : null;
	} catch {
		parsed = null;
	}
	current = normalizeWritingPrefs(parsed);
	return current;
}

function commit(next) {
	current = normalizeWritingPrefs(next);
	try {
		storage()?.setItem(WRITING_PREFS_KEY, JSON.stringify(current));
	} catch {
		// 隐私模式或配额满：本次会话照常生效
	}
	for (const fn of Array.from(listeners)) fn(current);
	return current;
}

export function subscribeWritingPrefs(fn) {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

export function getChapterTarget(bookId, prefs = getWritingPrefs()) {
	return (
		(bookId != null && prefs.targets[String(bookId)]) || DEFAULT_CHAPTER_TARGET
	);
}

export function setChapterTarget(bookId, value) {
	const n = normalizeTarget(value);
	if (bookId == null || !n) return getWritingPrefs();
	const prefs = getWritingPrefs();
	return commit({
		...prefs,
		targets: { ...prefs.targets, [String(bookId)]: n },
	});
}

export function setContinueStyle(style) {
	return commit({ ...getWritingPrefs(), continueStyle: style });
}

export function getNarrativeScope(bookId, prefs = getWritingPrefs()) {
	if (bookId == null || bookId === "") return { ...DEFAULT_NARRATIVE_SCOPE };
	const saved = prefs?.narrativeScopes?.[String(bookId)];
	return saved
		? normalizeNarrativeScope(saved)
		: { ...DEFAULT_NARRATIVE_SCOPE };
}

export function setNarrativeScope(bookId, patch) {
	if (bookId == null || bookId === "") return { ...DEFAULT_NARRATIVE_SCOPE };
	const prefs = getWritingPrefs();
	const prev = getNarrativeScope(bookId, prefs);
	const p = patch && typeof patch === "object" ? patch : {};
	const merged = { ...prev, ...p };
	// Keep povCharacterId and viewerCharacterId cleanly aliased when only one is provided
	if ("viewerCharacterId" in p && !("povCharacterId" in p)) {
		merged.povCharacterId = p.viewerCharacterId;
	} else if ("povCharacterId" in p && !("viewerCharacterId" in p)) {
		merged.viewerCharacterId = p.povCharacterId;
	}
	// If switching viewer to a valid character without explicitly forcing omniscient, activate pov mode
	if (
		!("epistemicMode" in p) &&
		("viewerCharacterId" in p || "povCharacterId" in p)
	) {
		const vid = normalizePositiveId(
			merged.viewerCharacterId ?? merged.povCharacterId,
		);
		merged.epistemicMode = vid != null ? "pov" : "omniscient";
	}
	const next = normalizeNarrativeScope(merged);
	const nextScopes = { ...(prefs.narrativeScopes || {}) };
	if (isDefaultNarrativeScope(next)) {
		delete nextScopes[String(bookId)];
	} else {
		nextScopes[String(bookId)] = next;
	}
	commit({ ...prefs, narrativeScopes: nextScopes });
	return next;
}

export function resetNarrativeScope(bookId) {
	if (bookId == null || bookId === "") return { ...DEFAULT_NARRATIVE_SCOPE };
	const prefs = getWritingPrefs();
	const nextScopes = { ...(prefs.narrativeScopes || {}) };
	delete nextScopes[String(bookId)];
	commit({ ...prefs, narrativeScopes: nextScopes });
	return { ...DEFAULT_NARRATIVE_SCOPE };
}

export function validateSceneForChapter(bookId, chapterId, scenes) {
	const currentScope = getNarrativeScope(bookId);
	if (currentScope.sceneId == null) return currentScope;
	if (chapterId == null || chapterId === "") {
		return setNarrativeScope(bookId, { sceneId: null });
	}
	if (Array.isArray(scenes)) {
		const match = scenes.find(
			(s) => s && Number(s.id) === Number(currentScope.sceneId),
		);
		if (
			!match ||
			(match.chapter_id != null &&
				Number(match.chapter_id) !== Number(chapterId))
		) {
			return setNarrativeScope(bookId, { sceneId: null });
		}
	}
	return currentScope;
}

export function buildNarrativeScopePayload(scope) {
	const norm = normalizeNarrativeScope(scope);
	const out = {};
	if (norm.branchId != null) out.branchId = norm.branchId;
	if (norm.sceneId != null) out.sceneId = norm.sceneId;
	if (norm.epistemicMode === "pov" && norm.viewerCharacterId != null) {
		out.viewerCharacterId = norm.viewerCharacterId;
		out.povCharacterId = norm.viewerCharacterId;
		out.epistemicMode = "pov";
	}
	return out;
}

export function buildNarrativeScopeQuery(scope) {
	const payload = buildNarrativeScopePayload(scope);
	const params = new URLSearchParams();
	for (const [k, v] of Object.entries(payload)) {
		if (v != null && v !== "") params.set(k, String(v));
	}
	return params.toString();
}

export function subscribeNarrativeScope(fn) {
	return subscribeWritingPrefs(fn);
}

export function resetWritingPrefsForTest() {
	current = null;
	listeners.clear();
}
