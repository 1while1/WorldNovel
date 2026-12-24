// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppForTests } from "../lib/app-runtime.js";
import EpistemicInspectorPanel from "./EpistemicInspectorPanel.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let apiCalls;

function setInputValue(el, value) {
	const proto =
		el.tagName === "TEXTAREA"
			? window.HTMLTextAreaElement.prototype
			: el.tagName === "SELECT"
				? window.HTMLSelectElement.prototype
				: window.HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

function activateTab(tabEl) {
	tabEl.dispatchEvent(
		new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }),
	);
	tabEl.click();
}

async function flush(n = 8) {
	for (let i = 0; i < n; i++) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

function createBaseMockHandler(overrides = {}) {
	return vi.fn(async (method, path, body) => {
		apiCalls.push({ method, path, body });
		if (overrides.onCall) {
			const custom = await overrides.onCall(method, path, body);
			if (custom !== undefined) return custom;
		}
		if (method === "GET" && path === "/api/books/7/chapters") {
			return {
				chapters: [
					{ id: 1, title: "第一章：雨夜渡口" },
					{ id: 5, title: "第五章：密室对峙" },
				],
			};
		}
		if (method === "GET" && path.startsWith("/api/books/7/characters")) {
			return {
				characters: [
					{ id: 1, name: "沈砚" },
					{ id: 2, name: "林岚" },
					{ id: 3, name: "顾衡" },
				],
			};
		}
		if (method === "GET" && path.startsWith("/api/books/7/branches")) {
			return { items: [{ id: 9, name: "潜伏支线" }] };
		}
		if (method === "GET" && path.startsWith("/api/books/7/epistemic/matrix")) {
			const isCh1 = path.includes("chapter_id=1");
			return {
				book_id: 7,
				characters: [
					{ id: 1, name: "沈砚" },
					{ id: 2, name: "林岚" },
					{ id: 3, name: "顾衡" },
				],
				facts: [
					{
						fact_key: "relation:rel_secret_1",
						subject_kind: "relation",
						subject_ref: "rel_secret_1",
						title: "沈砚 ↔ 巡防统领（暗中盟约）",
						summary: "保密关系",
						secrecy: "secret",
						states: {
							1: {
								character_id: 1,
								status: "known",
								belief_id: 10,
								version: isCh1 ? 1 : 2,
								confidence: 1,
							},
							2: {
								character_id: 2,
								status: isCh1 ? "unknown" : "known",
								belief_id: isCh1 ? null : 12,
								version: isCh1 ? 0 : 1,
								confidence: 0.9,
							},
							3: {
								character_id: 3,
								status: "false_belief",
								belief_id: 13,
								version: 1,
								belief_claim: "以为沈砚与巡防统领势同水火",
							},
						},
					},
					{
						fact_key: "event:21",
						subject_kind: "event",
						subject_ref: "21",
						title: "密室密谈",
						summary: "沈砚与统领签署密约",
						states: {
							1: { character_id: 1, status: "known", version: 1 },
							2: { character_id: 2, status: "unknown", version: 0 },
							3: { character_id: 3, status: "unknown", version: 0 },
						},
					},
				],
				second_order_beliefs: [
					{
						id: 30,
						character_id: 1,
						about_character_id: 2,
						belief_order: 2,
						fact_key: "relation:rel_secret_1",
						status: "known",
						attributed_status: "unknown",
						belief_claim: "沈砚以为林岚还不知道暗中盟约",
						version: 1,
					},
				],
				epistemic_gaps: {
					gaps: [
						{
							gap_type: "asymmetric_secret",
							fact_key: "relation:rel_secret_1",
						},
					],
					summary: { total: 1 },
				},
				dramatic_irony: {
					items: [
						{
							irony_type: "false_second_order_attribution",
							fact_key: "relation:rel_secret_1",
							holder_character_id: 1,
							about_character_id: 2,
							attributed_status: "unknown",
							actual_status: isCh1 ? "unknown" : "known",
						},
					],
					summary: { total: 1 },
				},
			};
		}
		if (
			method === "GET" &&
			path.startsWith("/api/books/7/epistemic/second-order")
		) {
			return {
				items: [
					{
						id: 30,
						character_id: 1,
						about_character_id: 2,
						belief_order: 2,
						fact_key: "relation:rel_secret_1",
						status: "known",
						attributed_status: "unknown",
						belief_claim: "沈砚以为林岚还不知道暗中盟约",
						version: 1,
					},
				],
			};
		}
		if (method === "GET" && path.startsWith("/api/books/7/epistemic/gaps")) {
			return { gaps: [], summary: { total: 2 } };
		}
		if (
			method === "GET" &&
			path.startsWith("/api/books/7/epistemic/dramatic-irony")
		) {
			return { items: [], summary: { total: 3 } };
		}
		if (
			method === "GET" &&
			path.startsWith("/api/books/7/epistemic/beliefs/history")
		) {
			return {
				items: [
					{
						id: 10,
						character_id: 1,
						fact_key: "relation:rel_secret_1",
						status: "suspected",
						belief_order: 1,
						version: 1,
						confidence: 0.6,
						effective_chapter_id: 1,
						story_time_order: 10,
						revision_reason: "initial_rumor",
						source_character_id: 3,
						source_event_id: 18,
						supersedes_belief_id: null,
						belief_claim: "听闻统领有意暗中议和",
					},
					{
						id: 14,
						character_id: 1,
						fact_key: "relation:rel_secret_1",
						status: "known",
						belief_order: 1,
						version: 2,
						confidence: 1.0,
						effective_chapter_id: 5,
						story_time_order: 25,
						revision_reason: "revealed",
						source_character_id: 2,
						source_event_id: 21,
						supersedes_belief_id: 10,
						belief_claim: "当面签署暗中盟约",
					},
				],
			};
		}
		if (method === "GET" && path.startsWith("/api/books/7/epistemic/beliefs")) {
			return { items: [] };
		}
		if (method === "POST" && path === "/api/books/7/epistemic/reveal") {
			return {
				staged: true,
				proposal: { id: 88, title: "揭示事实：relation:rel_secret_1" },
			};
		}
		if (method === "POST" && path === "/api/books/7/epistemic/beliefs") {
			return {
				staged: true,
				proposal: { id: 89, title: "角色认知更新" },
			};
		}
		if (method === "POST" && path === "/api/books/7/epistemic/second-order") {
			return {
				staged: true,
				proposal: { id: 90, title: "二阶认知更新" },
			};
		}
		if (
			method === "DELETE" &&
			path.startsWith("/api/books/7/epistemic/beliefs/")
		) {
			return {
				staged: true,
				proposal: { id: 91, title: "删除角色认知" },
			};
		}
		if (
			method === "GET" &&
			path.startsWith("/api/books/7/epistemic/witnesses")
		) {
			return {
				items: [
					{
						id: 41,
						event_id: 21,
						event_title: "密室密谈",
						character_id: 2,
						character_name: "林岚",
						witness_role: "overheard",
						visibility: "covert",
						note: "门外偷听",
					},
				],
			};
		}
		if (method === "POST" && path === "/api/books/7/epistemic/witnesses") {
			return {
				witness: {
					id: 42,
					event_id: 21,
					character_id: 3,
					witness_role: "overheard",
					visibility: "covert",
				},
			};
		}
		if (
			method === "DELETE" &&
			path.startsWith("/api/books/7/epistemic/witnesses/")
		) {
			return { deleted: true, id: 41 };
		}
		if (
			method === "POST" &&
			path === "/api/books/7/epistemic/disclosure-check"
		) {
			return {
				passed: false,
				blocked: true,
				leakedFactIds: ["relation:rel_secret_1"],
				violations: [
					{
						factId: "relation:rel_secret_1",
						violationType: "interlocutor_concealment",
						targetCharacterId: 2,
						reason: "不应对在场听众林岚提及暗中盟约",
					},
				],
			};
		}
		return {};
	});
}

beforeEach(() => {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	apiCalls = [];
});

afterEach(() => {
	act(() => {
		root.unmount();
	});
	host.remove();
});

describe("EpistemicInspectorPanel（认知矩阵工作台与提案治理）", () => {
	it("展示 1 阶矩阵、戏剧反差徽章、提案化揭示/清除，以及点击单元格打开溯源抽屉", async () => {
		setAppForTests({ api: createBaseMockHandler() });

		await act(async () => {
			root.render(<EpistemicInspectorPanel bookId="7" />);
		});
		await flush();

		expect(host.textContent).toContain("沈砚 ↔ 巡防统领（暗中盟约）");
		expect(
			host.querySelector('[data-row-irony-badge="relation:rel_secret_1"]'),
		).not.toBeNull();
		expect(
			host.querySelector('[data-cell-version="relation:rel_secret_1:1"]')
				.textContent,
		).toContain("v2");

		// 点击单元格打开溯源抽屉
		await act(async () => {
			host
				.querySelector('[data-cell-provenance="relation:rel_secret_1:1"]')
				.click();
		});
		await flush();

		const drawer = document.querySelector('[data-provenance-drawer="1"]');
		expect(drawer).not.toBeNull();
		expect(drawer.textContent).toContain("v1");
		expect(drawer.textContent).toContain("v2");
		expect(drawer.textContent).toContain("60%");
		expect(drawer.textContent).toContain("initial_rumor");
		expect(drawer.textContent).toContain("#21");
		expect(drawer.textContent).toContain("#10");
		expect(
			apiCalls.some(
				(c) =>
					c.method === "GET" &&
					c.path.startsWith("/api/books/7/epistemic/beliefs/history"),
			),
		).toBe(true);
		expect(
			apiCalls.some(
				(c) =>
					c.method === "GET" &&
					c.path.startsWith("/api/books/7/epistemic/beliefs?"),
			),
		).toBe(true);

		// 提案化揭示（mode: 'proposal'）并展示待审提案横幅
		await act(async () => {
			host.querySelector('[data-reveal-cell="event:21:2"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/epistemic/reveal" &&
					c.body?.character_id === 2 &&
					c.body?.mode === "proposal",
			),
		).toBe(true);
		const proposalLink = host.querySelector('[data-open-proposals-tab="1"]');
		expect(proposalLink).not.toBeNull();
		expect(proposalLink.getAttribute("href")).toBe(
			"#/book/7/workbench/proposals",
		);

		// 提案化删除信念（mode=proposal）
		await act(async () => {
			host.querySelector('[data-delete-belief="10"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "DELETE" &&
					c.path === "/api/books/7/epistemic/beliefs/10?mode=proposal",
			),
		).toBe(true);

		// 刷新反差分析调用 getEpistemicGaps 与 getDramaticIrony
		await act(async () => {
			host.querySelector('[data-refresh-irony="1"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "GET" &&
					c.path.startsWith("/api/books/7/epistemic/gaps"),
			),
		).toBe(true);
		expect(
			apiCalls.some(
				(c) =>
					c.method === "GET" &&
					c.path.startsWith("/api/books/7/epistemic/dramatic-irony"),
			),
		).toBe(true);
	});

	it("支持 2 阶心智矩阵切换、戏剧反差发散徽章提示、时间滑块回放与扩展信念提案表单", async () => {
		setAppForTests({ api: createBaseMockHandler() });

		await act(async () => {
			root.render(<EpistemicInspectorPanel bookId="7" />);
		});
		await flush();

		// 切换到 2nd-Order 视图：沈砚以为林岚未知，但林岚实际已知 -> 触发戏剧反差徽章
		await act(async () => {
			host.querySelector('[data-matrix-order="2"]').click();
		});
		await flush();

		const divergenceBadge = host.querySelector(
			'[data-irony-divergence="relation:rel_secret_1:1:2"]',
		);
		expect(divergenceBadge).not.toBeNull();
		expect(divergenceBadge.getAttribute("title")).toContain("沈砚认为林岚");
		expect(divergenceBadge.getAttribute("title")).toContain("实际为「已知」");

		// 切回 1st-Order 并操作章节与 story_time_order 时间滑块
		await act(async () => {
			host.querySelector('[data-matrix-order="1"]').click();
		});
		await flush();

		await act(async () => {
			setInputValue(
				host.querySelector('[data-epistemic-chapter-scrubber="1"]'),
				"1",
			);
			setInputValue(
				host.querySelector('[data-epistemic-story-time="1"]'),
				"12",
			);
		});
		await flush();

		expect(
			apiCalls.some(
				(c) =>
					c.method === "GET" &&
					c.path.includes("/epistemic/matrix") &&
					c.path.includes("chapter_id=1") &&
					c.path.includes("story_time_order=12"),
			),
		).toBe(true);
		expect(
			host.querySelector('[data-cell-version="relation:rel_secret_1:1"]')
				.textContent,
		).toContain("v1");

		// 提交二阶心智提案（mode: 'proposal'）
		await act(async () => {
			setInputValue(
				host.querySelector('[data-epistemic-belief-order="1"]'),
				"2",
			);
		});
		await flush();
		await act(async () => {
			setInputValue(host.querySelector('[data-epistemic-about-char="1"]'), "3");
			setInputValue(
				host.querySelector('[data-epistemic-attributed-status="1"]'),
				"suspected",
			);
			setInputValue(
				host.querySelector('[data-epistemic-fact-key="1"]'),
				"secret_seal",
			);
			setInputValue(
				host.querySelector('[data-epistemic-claim="1"]'),
				"沈砚认为顾衡怀疑封印已松动",
			);
			setInputValue(
				host.querySelector('[data-epistemic-effective-chapter="1"]'),
				"5",
			);
			setInputValue(
				host.querySelector('[data-epistemic-form-story-time="1"]'),
				"30",
			);
			setInputValue(
				host.querySelector('[data-epistemic-confidence="1"]'),
				"0.8",
			);
			setInputValue(
				host.querySelector('[data-epistemic-source-event="1"]'),
				"21",
			);
		});
		await act(async () => {
			host.querySelector('[data-epistemic-belief-submit="1"]').click();
		});
		await flush();

		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/epistemic/second-order" &&
					c.body?.about_character_id === 3 &&
					c.body?.attributed_status === "suspected" &&
					c.body?.effective_chapter_id === 5 &&
					c.body?.story_time_order === 30 &&
					c.body?.confidence === 0.8 &&
					c.body?.source_event_id === 21 &&
					c.body?.mode === "proposal",
			),
		).toBe(true);
	});

	it("支持见证管理 CRUD 与听众感知保密门禁检测（listener_character_ids / chapter_id / enable_llm_check）", async () => {
		setAppForTests({ api: createBaseMockHandler() });

		await act(async () => {
			root.render(<EpistemicInspectorPanel bookId="7" />);
		});
		await flush();

		// 切换到见证管理标签
		await act(async () => {
			activateTab(host.querySelector('[data-epistemic-tab="witnesses"]'));
		});
		await flush();

		expect(host.textContent).toContain("密室密谈");
		expect(host.textContent).toContain("overheard");
		expect(host.textContent).toContain("covert");

		// 登记新见证人
		await act(async () => {
			setInputValue(host.querySelector('[data-witness-event="1"]'), "21");
			setInputValue(host.querySelector('[data-witness-char="1"]'), "3");
			setInputValue(host.querySelector('[data-witness-role="1"]'), "overheard");
			setInputValue(
				host.querySelector('[data-witness-visibility="1"]'),
				"covert",
			);
			setInputValue(host.querySelector('[data-witness-note="1"]'), "隔墙偷听");
		});
		await act(async () => {
			host.querySelector('[data-witness-submit="1"]').click();
		});
		await flush();

		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/epistemic/witnesses" &&
					c.body?.event_id === 21 &&
					c.body?.character_id === 3 &&
					c.body?.witness_role === "overheard" &&
					c.body?.visibility === "covert",
			),
		).toBe(true);

		// 删除见证人
		await act(async () => {
			host.querySelector('[data-delete-witness="41"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "DELETE" &&
					c.path === "/api/books/7/epistemic/witnesses/41",
			),
		).toBe(true);

		// 切换到保密门禁标签
		await act(async () => {
			activateTab(host.querySelector('[data-epistemic-tab="disclosure"]'));
		});
		await flush();

		await act(async () => {
			host.querySelector('[data-disclosure-listener="2"]').click();
			setInputValue(host.querySelector('[data-disclosure-chapter="1"]'), "5");
			host.querySelector('[data-disclosure-llm-check="1"]').click();
			setInputValue(
				host.querySelector("[data-disclosure-text]"),
				"沈砚脱口而出：我和巡防统领签了暗中盟约。",
			);
		});
		await act(async () => {
			host.querySelector("[data-disclosure-submit]").click();
		});
		await flush();

		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/epistemic/disclosure-check" &&
					Array.isArray(c.body?.listener_character_ids) &&
					c.body.listener_character_ids.includes(2) &&
					c.body?.chapter_id === 5 &&
					c.body?.enable_llm_check === true,
			),
		).toBe(true);

		const resultBox = host.querySelector("[data-disclosure-result]");
		expect(resultBox.textContent).toContain("触发视角保密门禁");
		expect(resultBox.textContent).toContain("对听众隐瞒违规");
		expect(resultBox.textContent).toContain("interlocutor_concealment");
		expect(resultBox.textContent).toContain("听众：林岚");
	});
});
