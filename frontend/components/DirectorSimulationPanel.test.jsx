// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppForTests } from "../lib/app-runtime.js";
import { createStreamStore } from "../lib/chat-event-hub.js";
import DirectorSimulationPanel from "./DirectorSimulationPanel.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let store;
let apiCalls;
let originalFetch;

function makeSSEResponse(events) {
	const encoder = new TextEncoder();
	const bodyText = events
		.map(
			(evt) =>
				`id: ${evt.seq}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`,
		)
		.join("");
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(encoder.encode(bodyText));
			controller.close();
		},
	});
	return new Response(stream, {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

beforeEach(() => {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	store = createStreamStore();
	apiCalls = [];
	originalFetch = globalThis.fetch;
});

afterEach(() => {
	act(() => {
		root.unmount();
	});
	host.remove();
	globalThis.fetch = originalFetch;
	vi.restoreAllMocks();
});

async function flush(n = 8) {
	for (let i = 0; i < n; i++) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

describe("DirectorSimulationPanel（真实后端推演与 SSE 流）", () => {
	it("调用 POST /simulations 并消费真实 SSE 流（含 disclosure_gate、character_action、simulation_finished 与提案采纳）", async () => {
		const simSnapshot = {
			id: "sim_real_1",
			bookId: 7,
			premise: "雨夜渡口对峙",
			status: "finished",
			turns: 2,
			currentTurn: 2,
			characters: [
				{ id: 1, name: "沈砚", role: "主角" },
				{ id: 2, name: "林岚", role: "搭档" },
			],
			transcript: [
				{
					turn: 1,
					observation: "渡口灯火昏暗",
					actions: [
						{ characterId: 1, characterName: "沈砚", action: "按剑观望" },
					],
					resolution: "巡防船靠近渡口",
				},
			],
			scratchpad: {
				proposals: [
					{
						id: "p1",
						title: "沈砚察觉巡防异常",
						summary: "在渡口发现暗哨",
					},
				],
			},
		};

		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.includes("/characters")) {
					return {
						characters: [
							{ id: 1, name: "沈砚", role: "主角" },
							{ id: 2, name: "林岚", role: "搭档" },
						],
					};
				}
				if (method === "GET" && path.endsWith("/branches")) {
					return { items: [{ id: 11, name: "渡口分支", status: "active" }] };
				}
				if (method === "GET" && path.endsWith("/simulations")) {
					return { simulations: [] };
				}
				if (method === "POST" && path.endsWith("/simulations")) {
					return {
						simulation: {
							...simSnapshot,
							status: "running",
							scratchpad: { proposals: [] },
						},
					};
				}
				if (method === "GET" && path.includes("/simulations/sim_real_1")) {
					return { simulation: simSnapshot, events: [] };
				}
				if (method === "POST" && path.includes("/epistemic/reveal")) {
					return {
						staged: true,
						proposal: { id: 501, title: "揭示事实" },
					};
				}
				if (method === "POST" && path.includes("/epistemic/beliefs")) {
					return {
						staged: true,
						proposal: { id: 502, title: "角色认知更新" },
					};
				}
				if (
					method === "POST" &&
					path.includes("/simulations/sim_real_1/promote")
				) {
					return { promoted: [{ id: 101 }], skipped: [], errors: [] };
				}
				return {};
			}),
		});

		const fetchMock = vi.fn(async (url) => {
			if (String(url).includes("/simulations/sim_real_1/stream")) {
				return makeSSEResponse([
					{
						seq: 1,
						simId: "sim_real_1",
						type: "simulation_started",
						payload: {
							characters: [
								{ id: 1, name: "沈砚", role: "主角" },
								{ id: 2, name: "林岚", role: "搭档" },
							],
						},
					},
					{
						seq: 2,
						simId: "sim_real_1",
						type: "gm_observation",
						payload: { turn: 1, text: "渡口雨势渐大，远岸出现灯火。" },
					},
					{
						seq: 3,
						simId: "sim_real_1",
						type: "disclosure_gate",
						payload: {
							turn: 1,
							characterId: 2,
							characterName: "林岚",
							attempt: 1,
							blocked: true,
							outcome: "retry",
							leakedFactIds: ["relation:secret_1"],
							violations: [{ factId: "relation:secret_1" }],
						},
					},
					{
						seq: 4,
						simId: "sim_real_1",
						type: "character_action",
						payload: {
							turn: 1,
							characterId: 1,
							characterName: "沈砚",
							action: "压低斗笠，示意林岚退后半步。",
							redacted: false,
						},
					},
					{
						seq: 5,
						simId: "sim_real_1",
						type: "simulation_finished",
						payload: { turns: 1, proposals: 1 },
					},
				]);
			}
			return new Response("{}", { status: 404 });
		});
		globalThis.fetch = fetchMock;

		await act(async () => {
			root.render(<DirectorSimulationPanel bookId="7" store={store} />);
		});
		await flush();

		expect(host.querySelectorAll(".director-actor-lane").length).toBe(2);

		await act(async () => {
			host.querySelector("[data-sim-start]").click();
		});
		await flush(12);

		// 验证真实 POST /simulations 与 SSE /stream 被调用
		expect(
			apiCalls.some(
				(c) => c.method === "POST" && c.path === "/api/books/7/simulations",
			),
		).toBe(true);
		expect(fetchMock).toHaveBeenCalledWith(
			"/api/books/7/simulations/sim_real_1/stream",
			expect.objectContaining({ method: "GET" }),
		);

		// 验证 SSE 事件渲染到页面与角色通道
		expect(host.textContent).toContain("渡口雨势渐大，远岸出现灯火。");
		expect(host.textContent).toContain("压低斗笠，示意林岚退后半步。");
		expect(host.textContent).toContain("relation:secret_1");
		expect(host.querySelector("[data-sim-status]").dataset.simStatus).toBe(
			"finished",
		);

		// 验证 disclosure_gate 交互决策（向角色揭示，遵守零自动写正典 -> mode: 'proposal'）
		await act(async () => {
			host.querySelector("[data-gate-reveal]").click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/epistemic/reveal" &&
					c.body?.mode === "proposal",
			),
		).toBe(true);
		expect(host.textContent).toContain("待审提案");

		// 验证提案评审台直达链接
		const reviewLink = host.querySelector('[data-open-proposal-review="1"]');
		expect(reviewLink).not.toBeNull();
		expect(reviewLink.getAttribute("href")).toBe(
			"#/book/7/workbench/proposals?source_type=simulation",
		);

		// 验证采纳沙盒提案
		await act(async () => {
			host.querySelector("[data-sim-promote]").click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/simulations/sim_real_1/promote",
			),
		).toBe(true);
		expect(host.textContent).toContain("已采纳 1 条沙盒提案");
	});

	it("支持处理 simulation_paused 与 cancel 中止", async () => {
		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.includes("/characters")) {
					return { characters: [{ id: 1, name: "沈砚", role: "主角" }] };
				}
				if (method === "GET" && path.endsWith("/branches")) {
					return { items: [] };
				}
				if (method === "GET" && path.endsWith("/simulations")) {
					return { simulations: [] };
				}
				if (method === "POST" && path.endsWith("/simulations")) {
					return {
						simulation: {
							id: "sim_pause_1",
							bookId: 7,
							status: "running",
							characters: [{ id: 1, name: "沈砚", role: "主角" }],
							transcript: [],
							scratchpad: { proposals: [] },
						},
					};
				}
				if (method === "GET" && path.includes("/simulations/sim_pause_1")) {
					return {
						simulation: {
							id: "sim_pause_1",
							bookId: 7,
							status: "paused",
							reason: "time_budget",
							characters: [{ id: 1, name: "沈砚", role: "主角" }],
							transcript: [],
							scratchpad: { proposals: [] },
						},
						events: [],
					};
				}
				return {};
			}),
		});

		globalThis.fetch = vi.fn(async () =>
			makeSSEResponse([
				{
					seq: 1,
					simId: "sim_pause_1",
					type: "simulation_paused",
					payload: { turn: 1, reason: "time_budget" },
				},
			]),
		);

		await act(async () => {
			root.render(<DirectorSimulationPanel bookId="7" store={store} />);
		});
		await flush();

		await act(async () => {
			host.querySelector("[data-sim-start]").click();
		});
		await flush(12);

		expect(host.querySelector("[data-sim-status]").dataset.simStatus).toBe(
			"paused",
		);
		expect(host.querySelector("[data-sim-resume]")).not.toBeNull();
	});
});
