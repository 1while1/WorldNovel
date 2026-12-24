// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAgentWorkspace } from "../hooks/use-agent-workspace.js";
import { createChatWorkspaceController } from "../hooks/use-chat-workspace.js";
import { buildResumePayload, buildSendPayload } from "../lib/agent-round.js";
import { setAppForTests } from "../lib/app-runtime.js";
import { createChatTransport } from "../lib/chat-transport.js";
import {
	getNarrativeScope,
	resetWritingPrefsForTest,
	setNarrativeScope,
} from "../lib/writing-prefs.js";
import ReadPage from "../pages/ReadPage.jsx";
import AgentScopeBar from "./AgentScopeBar.jsx";
import { ChatPanel } from "./ChatPanel.jsx";
import EpistemicInspectorPanel from "./EpistemicInspectorPanel.jsx";
import ScenesBranchesPanel from "./ScenesBranchesPanel.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeSSE(chunks) {
	const enc = new TextEncoder();
	return new Response(
		new ReadableStream({
			start(controller) {
				for (const c of chunks) controller.enqueue(enc.encode(c));
				controller.close();
			},
		}),
		{
			status: 200,
			headers: { "Content-Type": "text/event-stream; charset=utf-8" },
		},
	);
}

function flush() {
	return new Promise((resolve) => setTimeout(resolve, 15));
}

describe("Narrative scope UI, transport & World Studio sync", () => {
	let container;
	let root;

	beforeEach(() => {
		localStorage.clear();
		resetWritingPrefsForTest();
		setAppForTests(null);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
	});

	it("ChatPanel renders accessible Branch, Scene, and POV selectors with defaults and fires callbacks", () => {
		const onBranchChange = vi.fn();
		const onSceneChange = vi.fn();
		const onPovChange = vi.fn();
		act(() => {
			root.render(
				createElement(ChatPanel, {
					narrativeScope: {
						branchId: null,
						sceneId: null,
						viewerCharacterId: null,
						epistemicMode: "omniscient",
						branches: [{ id: 2, name: "支线A" }],
						scenes: [{ id: 5, title: "客栈夜谈", pov_character_id: 9 }],
						characters: [{ id: 9, name: "沈砚" }],
						onBranchChange,
						onSceneChange,
						onPovChange,
					},
				}),
			);
		});

		const branchSel = container.querySelector("#writing-branch-select");
		const sceneSel = container.querySelector("#writing-scene-select");
		const povSel = container.querySelector("#writing-pov-select");
		expect(branchSel.getAttribute("aria-label")).toBe("时间线分支");
		expect(sceneSel.getAttribute("aria-label")).toBe("当前场景");
		expect(povSel.getAttribute("aria-label")).toBe("叙事视角");
		expect(branchSel.value).toBe("");
		expect(sceneSel.value).toBe("");
		expect(povSel.value).toBe("");
		expect(branchSel.options[0].textContent).toBe("主干");
		expect(sceneSel.options[0].textContent).toBe("整章");
		expect(povSel.options[0].textContent).toBe("全知视角");

		act(() => {
			branchSel.value = "2";
			branchSel.dispatchEvent(new Event("change", { bubbles: true }));
			sceneSel.value = "5";
			sceneSel.dispatchEvent(new Event("change", { bubbles: true }));
			povSel.value = "9";
			povSel.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(onBranchChange).toHaveBeenCalledWith(2);
		expect(onSceneChange).toHaveBeenCalledWith(5);
		expect(onPovChange).toHaveBeenCalledWith(9);
	});

	it("use-chat-workspace auto-syncs POV on scene select, resets scene on chapter switch, and forwards scope to context-breakdown", async () => {
		const apiCalls = [];
		const mockApi = vi.fn(async (method, url, body) => {
			apiCalls.push({ method, url, body });
			if (url.includes("/branches")) {
				return { items: [{ id: 3, name: "暗线", status: "active" }] };
			}
			if (url.includes("/scenes?chapter_id=10")) {
				return {
					items: [
						{ id: 21, chapter_id: 10, title: "密室", pov_character_id: 8 },
					],
				};
			}
			if (url.includes("/scenes?chapter_id=11")) {
				return { items: [{ id: 22, chapter_id: 11, title: "城门" }] };
			}
			if (url.includes("/characters")) {
				return { characters: [{ id: 8, name: "林舟" }] };
			}
			if (url.includes("/context-breakdown")) {
				return { total: 100, sections: [] };
			}
			return {};
		});
		setAppForTests({
			state: {
				currentBook: { id: 7, title: "测试书" },
				currentChapterId: 10,
				currentVolumeId: null,
			},
			api: mockApi,
			toast: vi.fn(),
			escapeHtml: (s) => String(s || ""),
			openModal: vi.fn(),
			closeModal: vi.fn(),
		});

		const ctrl = createChatWorkspaceController({});
		await ctrl.loadNarrativeScopeOptions();
		await ctrl.loadChapterScenes(10);
		ctrl.updateNarrativeScope({ branchId: 3 });
		ctrl.selectNarrativeScene(21);

		expect(getNarrativeScope(7)).toEqual({
			branchId: 3,
			sceneId: 21,
			viewerCharacterId: 8,
			povCharacterId: 8,
			epistemicMode: "pov",
		});

		await ctrl.loadChapterContext();
		await ctrl.openCtxBreakdown();
		const breakdownUrls = apiCalls
			.filter((c) => c.url.includes("/context-breakdown"))
			.map((c) => c.url);
		expect(breakdownUrls.length).toBe(2);
		for (const u of breakdownUrls) {
			expect(u).toContain("branchId=3");
			expect(u).toContain("sceneId=21");
			expect(u).toContain("viewerCharacterId=8");
			expect(u).toContain("povCharacterId=8");
			expect(u).toContain("epistemicMode=pov");
		}

		// Chapter switch clears sceneId while keeping branchId and POV
		await ctrl.loadChapterScenes(11);
		expect(getNarrativeScope(7)).toEqual({
			branchId: 3,
			sceneId: null,
			viewerCharacterId: 8,
			povCharacterId: 8,
			epistemicMode: "pov",
		});
	});

	it("chat-transport forwards scope to /chat/stream, /consult, and resumeAction, while omitting defaults", async () => {
		const fetchCalls = [];
		const apiCalls = [];
		let activeScope = {
			branchId: null,
			sceneId: null,
			viewerCharacterId: null,
			povCharacterId: null,
			epistemicMode: "omniscient",
		};
		let consult = false;

		const transport = createChatTransport({
			fetchImpl: async (url, init) => {
				fetchCalls.push({ url, body: JSON.parse(init.body) });
				return makeSSE(['data: {"type":"done","content":"ok"}\n\n']);
			},
			api: async (method, path, body) => {
				apiCalls.push({ method, path, body });
				return { reply: "建议" };
			},
			context: {
				getBookId: () => 7,
				getChapterId: () => 10,
				getConversationId: () => "conv-1",
				getConsult: () => consult,
				getNarrativeScope: () => activeScope,
			},
			sink: {
				beginLive: () => ({
					pushDelta() {},
					pushReasoning() {},
					setPhase() {},
					addRetrieval() {},
					addTool() {},
					addAction() {},
					flush() {},
					drop() {},
					getText: () => "",
					getReasoning: () => "",
				}),
				commitMessage() {},
				toast() {},
			},
		});

		// Default scope: backward-compatible (no scope fields attached)
		await transport.sendText("默认续写");
		expect(fetchCalls[0].body.branchId).toBeUndefined();
		expect(fetchCalls[0].body.sceneId).toBeUndefined();
		expect(fetchCalls[0].body.viewerCharacterId).toBeUndefined();
		expect(fetchCalls[0].body.epistemicMode).toBeUndefined();

		// Active POV + branch + scene scope
		activeScope = {
			branchId: 4,
			sceneId: 12,
			viewerCharacterId: 6,
			povCharacterId: 6,
			epistemicMode: "pov",
		};
		await transport.sendText("POV 续写");
		expect(fetchCalls[1].body).toMatchObject({
			branchId: 4,
			sceneId: 12,
			viewerCharacterId: 6,
			povCharacterId: 6,
			epistemicMode: "pov",
		});

		await transport.resumeAction("act-9");
		expect(fetchCalls[2].body).toMatchObject({
			resumeActionId: "act-9",
			branchId: 4,
			sceneId: 12,
			viewerCharacterId: 6,
			povCharacterId: 6,
			epistemicMode: "pov",
		});

		consult = true;
		await transport.sendText("参谋问题");
		expect(apiCalls[0]).toEqual({
			method: "POST",
			path: "/consult",
			body: {
				question: "参谋问题",
				chapterId: 10,
				branchId: 4,
				sceneId: 12,
				viewerCharacterId: 6,
				povCharacterId: 6,
				epistemicMode: "pov",
			},
		});
	});

	it("ReadPage forwards active narrative scope to /api/books/:bookId/chat/stream", async () => {
		setNarrativeScope(7, {
			branchId: 2,
			sceneId: 15,
			viewerCharacterId: 9,
			epistemicMode: "pov",
		});
		const fetchCalls = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url, init) => {
				fetchCalls.push({ url, body: JSON.parse(init.body) });
				return makeSSE(['data: {"type":"done","content":"润色完成"}\n\n']);
			}),
		);
		setAppForTests({
			state: { currentBook: null, currentChapterId: null },
			api: vi.fn(async (_method, url) => {
				if (url === "/api/books/7") return { book: { id: 7, title: "测试" } };
				if (url === "/api/books/7/volumes") return { volumes: [] };
				if (url === "/api/books/7/chapters")
					return { chapters: [{ id: 10, title: "第一章" }] };
				if (url === "/api/books/7/chapters/10")
					return { chapter: { id: 10, title: "第一章", content: "正文" } };
				return {};
			}),
			toast: vi.fn(),
			escapeHtml: (s) => String(s || ""),
			openModal: vi.fn(),
			closeModal: vi.fn(),
		});

		await act(async () => {
			root.render(createElement(ReadPage, { bookId: 7, chapterId: 10 }));
			await flush();
		});

		const ta = container.querySelector("#read-ai-text");
		const sendBtn = container.querySelector("#read-ai-send");
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			).set;
			setter.call(ta, "帮我检查这段节奏");
			ta.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			sendBtn.click();
			await flush();
		});

		expect(fetchCalls.length).toBe(1);
		expect(fetchCalls[0].url).toBe("/api/books/7/chat/stream");
		expect(fetchCalls[0].body).toMatchObject({
			source: "read",
			chapterId: 10,
			branchId: 2,
			sceneId: 15,
			viewerCharacterId: 9,
			povCharacterId: 9,
			epistemicMode: "pov",
		});
	});

	it("AgentScopeBar, agent-round, and useAgentWorkspace expose scope selectors and forward scope in /chat and /resume", async () => {
		// 1. AgentScopeBar hides narrative controls in global scope and shows them in book scope
		act(() => {
			root.render(
				createElement(AgentScopeBar, {
					showNarrativeScope: false,
					scopeOptions: [{ value: "global", label: "全局" }],
					scopeValue: "global",
				}),
			);
		});
		expect(container.querySelector("#agent-branch-select")).toBeNull();

		const onBranchChange = vi.fn();
		const onSceneChange = vi.fn();
		const onPovChange = vi.fn();
		act(() => {
			root.render(
				createElement(AgentScopeBar, {
					showNarrativeScope: true,
					branchOptions: [
						{ value: "", label: "主干" },
						{ value: "2", label: "支线B" },
					],
					branchValue: "2",
					onBranchChange,
					sceneOptions: [
						{ value: "", label: "整章" },
						{ value: "5", label: "暗巷" },
					],
					sceneValue: "5",
					onSceneChange,
					povOptions: [
						{ value: "", label: "全知视角" },
						{ value: "8", label: "POV: 沈砚" },
					],
					povValue: "8",
					onPovChange,
				}),
			);
		});
		expect(
			container
				.querySelector("#agent-branch-select")
				.getAttribute("aria-label"),
		).toBe("时间线分支");
		expect(
			container.querySelector("#agent-scene-select").getAttribute("aria-label"),
		).toBe("当前场景");
		expect(
			container.querySelector("#agent-pov-select").getAttribute("aria-label"),
		).toBe("叙事视角");

		// 2. agent-round payload builders
		expect(
			buildSendPayload({
				scope: { kind: "global", bookId: null },
				conversationId: "c1",
				content: "hi",
				requestId: "r1",
				narrativeScope: {
					branchId: 2,
					sceneId: 5,
					viewerCharacterId: 8,
					epistemicMode: "pov",
				},
			}),
		).toEqual({
			conversation_id: "c1",
			content: "hi",
			request_id: "r1",
		});

		expect(
			buildSendPayload({
				scope: { kind: "book", bookId: 7 },
				conversationId: "c1",
				content: "hi",
				requestId: "r1",
				narrativeScope: {
					branchId: 2,
					sceneId: 5,
					viewerCharacterId: 8,
					epistemicMode: "pov",
				},
			}),
		).toEqual({
			conversation_id: "c1",
			content: "hi",
			request_id: "r1",
			branchId: 2,
			sceneId: 5,
			viewerCharacterId: 8,
			povCharacterId: 8,
			epistemicMode: "pov",
		});

		expect(
			buildResumePayload({
				conversationId: "c1",
				requestId: "r2",
				narrativeScope: {
					branchId: 2,
					sceneId: 5,
					viewerCharacterId: 8,
					epistemicMode: "pov",
				},
			}),
		).toEqual({
			conversation_id: "c1",
			request_id: "r2",
			branchId: 2,
			sceneId: 5,
			viewerCharacterId: 8,
			povCharacterId: 8,
			epistemicMode: "pov",
		});

		// 3. useAgentWorkspace end-to-end wiring
		const fetchCalls = [];
		const mem = new Map([["agent_scope_v1", "book:7"]]);
		const storage = {
			getItem: (k) => (mem.has(k) ? mem.get(k) : null),
			setItem: (k, v) => mem.set(k, String(v)),
			removeItem: (k) => mem.delete(k),
		};
		let latestWs = null;
		function Probe() {
			latestWs = useAgentWorkspace({
				api: async (_method, url) => {
					if (url === "/api/books")
						return { books: [{ id: 7, title: "测试书" }] };
					if (url === "/api/conversations?kind=agent")
						return [
							{
								id: "conv-a1",
								kind: "agent",
								scope: "book",
								book_id: 7,
								title: "讨论",
								status: "active",
							},
						];
					if (url.startsWith("/api/resources?type=chapter"))
						return { items: [{ id: 10, title: "第一章" }] };
					if (url === "/api/books/7/branches")
						return { items: [{ id: 2, name: "支线B", status: "active" }] };
					if (url.startsWith("/api/books/7/scenes"))
						return {
							items: [
								{ id: 5, chapter_id: 10, title: "暗巷", pov_character_id: 8 },
							],
						};
					if (url.startsWith("/api/books/7/characters"))
						return { characters: [{ id: 8, name: "沈砚" }] };
					if (url.includes("/messages")) return { messages: [] };
					if (url === "/api/agent/tools") return { tools: [] };
					return {};
				},
				fetchImpl: async (url, init) => {
					fetchCalls.push({ url, body: JSON.parse(init.body) });
					return makeSSE(['data: {"type":"finish"}\n\n']);
				},
				toast: vi.fn(),
				escapeHtml: (s) => String(s || ""),
				storage,
			});
			return null;
		}

		await act(async () => {
			root.render(createElement(Probe));
			await flush();
		});
		await act(async () => {
			await latestWs.show();
			await flush();
		});

		act(() => {
			latestWs.spaceProps.scopeBar.onBranchChange("2");
			latestWs.spaceProps.scopeBar.onSceneChange("5");
			latestWs.spaceProps.composer.onChange("分析暗巷局势");
		});
		await act(async () => {
			await latestWs.submit();
			await latestWs.resumeAction("conf-1");
		});

		expect(fetchCalls[0].url).toBe("/api/agent/chat");
		expect(fetchCalls[0].body).toMatchObject({
			branchId: 2,
			sceneId: 5,
			viewerCharacterId: 8,
			povCharacterId: 8,
			epistemicMode: "pov",
		});
		expect(fetchCalls[1].url).toBe("/api/agent/actions/conf-1/resume");
		expect(fetchCalls[1].body).toMatchObject({
			branchId: 2,
			sceneId: 5,
			viewerCharacterId: 8,
			povCharacterId: 8,
			epistemicMode: "pov",
		});
	});

	it("World Studio panels (ScenesBranchesPanel & EpistemicInspectorPanel) sync bidirectionally with shared scope", async () => {
		setAppForTests({
			state: { currentBook: { id: 7 } },
			api: vi.fn(async (_method, url) => {
				if (url.includes("/chapters"))
					return { chapters: [{ id: 10, title: "第一章" }] };
				if (url.includes("/characters"))
					return { characters: [{ id: 8, name: "沈砚" }] };
				if (url.includes("/scenes"))
					return {
						items: [
							{
								id: 5,
								chapter_id: 10,
								title: "暗巷",
								pov_character_id: 8,
							},
						],
					};
				if (url.includes("/branches"))
					return { items: [{ id: 2, name: "支线B", status: "active" }] };
				if (url.includes("/ledger/as-of")) return { state: { mode: "canon" } };
				if (url.includes("/epistemic/matrix"))
					return { characters: [{ id: 8, name: "沈砚" }], facts: [] };
				return {};
			}),
			toast: vi.fn(),
			escapeHtml: (s) => String(s || ""),
			openModal: vi.fn(),
			closeModal: vi.fn(),
		});

		await act(async () => {
			root.render(
				createElement(
					"div",
					null,
					createElement(ScenesBranchesPanel, { bookId: 7 }),
					createElement(EpistemicInspectorPanel, { bookId: 7 }),
				),
			);
			await flush();
		});

		// Select branch 2 in ScenesBranchesPanel -> updates shared scope
		const branchBtn = container.querySelector('[data-branch-select="2"]');
		await act(async () => {
			branchBtn.click();
			await flush();
		});
		expect(getNarrativeScope(7).branchId).toBe(2);

		// Select scene 5 ("以此回放") -> updates sceneId and auto-syncs POV character 8 in EpistemicInspectorPanel
		const sceneBtn = container.querySelector('[data-scene-inspect="5"]');
		await act(async () => {
			sceneBtn.click();
			await flush();
		});
		expect(getNarrativeScope(7)).toEqual({
			branchId: 2,
			sceneId: 5,
			viewerCharacterId: 8,
			povCharacterId: 8,
			epistemicMode: "pov",
		});
		const viewerSelect = container.querySelector(
			'[data-epistemic-viewer-filter="1"]',
		);
		expect(viewerSelect.value).toBe("8");

		// Switch EpistemicInspectorPanel back to 全部角色 -> resets epistemicMode to omniscient
		await act(async () => {
			viewerSelect.value = "";
			viewerSelect.dispatchEvent(new Event("change", { bubbles: true }));
			await flush();
		});
		expect(getNarrativeScope(7)).toEqual({
			branchId: 2,
			sceneId: 5,
			viewerCharacterId: null,
			povCharacterId: null,
			epistemicMode: "omniscient",
		});

		// External update via setNarrativeScope reflects back into both World Studio panels
		await act(async () => {
			setNarrativeScope(7, {
				branchId: null,
				sceneId: null,
				viewerCharacterId: 8,
				epistemicMode: "pov",
			});
			await flush();
		});
		expect(
			container
				.querySelector('[data-branch-select="canon"]')
				.classList.contains("active"),
		).toBe(true);
		expect(container.querySelector('[data-asof-scene="1"]').value).toBe("");
		expect(viewerSelect.value).toBe("8");
	});
});
