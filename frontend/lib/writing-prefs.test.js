// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAppRuntime, setAppForTests } from "./app-runtime.js";
import { createWorkspaceState } from "./workspace-state.js";
import {
	buildNarrativeScopePayload,
	buildNarrativeScopeQuery,
	DEFAULT_NARRATIVE_SCOPE,
	getNarrativeScope,
	normalizeNarrativeScope,
	resetNarrativeScope,
	resetWritingPrefsForTest,
	setNarrativeScope,
	subscribeNarrativeScope,
	validateSceneForChapter,
	WRITING_PREFS_KEY,
} from "./writing-prefs.js";

describe("writing-prefs narrative scope state & persistence", () => {
	beforeEach(() => {
		localStorage.clear();
		resetWritingPrefsForTest();
		setAppForTests(null);
	});

	it("returns default omniscient/mainline/whole-chapter scope when unset", () => {
		expect(getNarrativeScope(1)).toEqual(DEFAULT_NARRATIVE_SCOPE);
		expect(getNarrativeScope(null)).toEqual(DEFAULT_NARRATIVE_SCOPE);
		expect(buildNarrativeScopePayload(DEFAULT_NARRATIVE_SCOPE)).toEqual({});
		expect(buildNarrativeScopeQuery(DEFAULT_NARRATIVE_SCOPE)).toBe("");
	});

	it("persists per-book scope cleanly in localStorage and isolates across books", () => {
		const updated = setNarrativeScope(7, {
			branchId: 3,
			sceneId: 11,
			viewerCharacterId: 21,
			epistemicMode: "pov",
		});
		expect(updated).toEqual({
			branchId: 3,
			sceneId: 11,
			viewerCharacterId: 21,
			povCharacterId: 21,
			epistemicMode: "pov",
		});
		expect(getNarrativeScope(8)).toEqual(DEFAULT_NARRATIVE_SCOPE);

		// Reload from localStorage
		resetWritingPrefsForTest();
		expect(getNarrativeScope(7)).toEqual(updated);
		const stored = JSON.parse(localStorage.getItem(WRITING_PREFS_KEY));
		expect(stored.narrativeScopes["7"]).toEqual(updated);
	});

	it("aliases povCharacterId <-> viewerCharacterId and normalizes epistemicMode", () => {
		expect(normalizeNarrativeScope({ povCharacterId: "9" })).toEqual({
			branchId: null,
			sceneId: null,
			viewerCharacterId: 9,
			povCharacterId: 9,
			epistemicMode: "pov",
		});
		// Setting omniscient clears viewerCharacterId
		setNarrativeScope(5, { viewerCharacterId: 9 });
		expect(getNarrativeScope(5).epistemicMode).toBe("pov");
		const omni = setNarrativeScope(5, { epistemicMode: "omniscient" });
		expect(omni).toEqual(DEFAULT_NARRATIVE_SCOPE);
		// pov without viewer falls back to omniscient
		expect(normalizeNarrativeScope({ epistemicMode: "pov" })).toEqual(
			DEFAULT_NARRATIVE_SCOPE,
		);
	});

	it("validates and resets sceneId on chapter switch while keeping branch and POV", () => {
		setNarrativeScope(7, {
			branchId: 2,
			sceneId: 101,
			viewerCharacterId: 5,
			epistemicMode: "pov",
		});
		// Scene belongs to chapter 10 -> preserved
		const kept = validateSceneForChapter(7, 10, [
			{ id: 101, chapter_id: 10, title: "雨夜" },
		]);
		expect(kept.sceneId).toBe(101);

		// Switch to chapter 11 where scene 101 does not exist -> sceneId reset
		const cleared = validateSceneForChapter(7, 11, [
			{ id: 202, chapter_id: 11, title: "黎明" },
		]);
		expect(cleared).toEqual({
			branchId: 2,
			sceneId: null,
			viewerCharacterId: 5,
			povCharacterId: 5,
			epistemicMode: "pov",
		});
	});

	it("builds backward-compatible payloads and query strings", () => {
		expect(buildNarrativeScopePayload(null)).toEqual({});
		expect(
			buildNarrativeScopePayload({
				branchId: 4,
				sceneId: 9,
				viewerCharacterId: 12,
				epistemicMode: "pov",
			}),
		).toEqual({
			branchId: 4,
			sceneId: 9,
			viewerCharacterId: 12,
			povCharacterId: 12,
			epistemicMode: "pov",
		});
		const qs = buildNarrativeScopeQuery({
			branchId: 4,
			sceneId: 9,
			viewerCharacterId: 12,
			epistemicMode: "pov",
		});
		const params = new URLSearchParams(qs);
		expect(params.get("branchId")).toBe("4");
		expect(params.get("sceneId")).toBe("9");
		expect(params.get("viewerCharacterId")).toBe("12");
		expect(params.get("povCharacterId")).toBe("12");
		expect(params.get("epistemicMode")).toBe("pov");
	});

	it("notifies subscribers and supports resetNarrativeScope", () => {
		const fn = vi.fn();
		const unsub = subscribeNarrativeScope(fn);
		setNarrativeScope(3, { branchId: 2 });
		expect(fn).toHaveBeenCalledTimes(1);
		const afterReset = resetNarrativeScope(3);
		expect(afterReset).toEqual(DEFAULT_NARRATIVE_SCOPE);
		expect(fn).toHaveBeenCalledTimes(2);
		unsub();
	});

	it("mirrors narrativeScope on app-runtime and captures it in workspace-state per book", () => {
		const runtime = createAppRuntime();
		setAppForTests(runtime);
		expect(runtime.state.narrativeScope).toEqual(DEFAULT_NARRATIVE_SCOPE);
		runtime.state.currentBook = { id: 7, title: "测试书" };
		runtime.state.currentChapterId = 12;
		runtime.setNarrativeScope({
			branchId: 3,
			sceneId: 8,
			viewerCharacterId: 4,
			epistemicMode: "pov",
		});

		const ws = createWorkspaceState();
		const writingSnap = ws.capture("#/book/7");
		expect(writingSnap.narrativeScope).toEqual({
			branchId: 3,
			sceneId: 8,
			viewerCharacterId: 4,
			povCharacterId: 4,
			epistemicMode: "pov",
		});
		const sameBookWorkbench = ws.capture("#/book/7/workbench/world");
		expect(sameBookWorkbench.narrativeScope).toEqual(
			writingSnap.narrativeScope,
		);
		const otherBookWorkbench = ws.capture("#/book/99/workbench/world");
		expect(otherBookWorkbench.narrativeScope).toBeUndefined();
	});
});
