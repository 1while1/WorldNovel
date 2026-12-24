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

	it("Workflow 1：展示折叠内心独白与泄密警告，并支持打开 BDI 状态抽屉切换回合历史", async () => {
		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.includes("/characters?limit=50")) {
					return {
						characters: [
							{ id: 1, name: "沈砚", role: "主角" },
							{ id: 2, name: "林岚", role: "搭档" },
						],
					};
				}
				if (method === "GET" && path.endsWith("/branches"))
					return { items: [] };
				if (method === "GET" && path.endsWith("/simulations")) {
					return { simulations: [] };
				}
				if (method === "GET" && path.endsWith("/scenes")) return { scenes: [] };
				if (method === "GET" && path.endsWith("/chapters")) {
					return { chapters: [] };
				}
				if (method === "POST" && path.endsWith("/simulations")) {
					return {
						simulation: {
							id: "sim_bdi_1",
							bookId: 7,
							status: "running",
							characters: [
								{ id: 1, name: "沈砚", role: "主角" },
								{ id: 2, name: "林岚", role: "搭档" },
							],
							transcript: [],
							scratchpad: { proposals: [] },
						},
					};
				}
				if (
					method === "GET" &&
					path === "/api/books/7/simulations/sim_bdi_1/characters/1/states"
				) {
					return {
						states: [
							{
								characterId: 1,
								turn: 0,
								beliefs: [{ factKey: "harbor_ambush", status: "suspected" }],
								desires: ["保全密信"],
								intentions: ["试探林岚口风"],
								emotionalState: "警惕",
								innerMonologue: "",
							},
							{
								characterId: 1,
								turn: 1,
								beliefs: [
									{
										factKey: "harbor_ambush",
										status: "known",
										claim: "码头有暗哨",
									},
								],
								desires: ["安全撤离渡口"],
								intentions: ["假意交出空白信封"],
								emotionalState: "冷静紧绷",
								innerMonologue: "不能让她察觉密信还在袖中。",
								disclosureMeta: {
									monologueBlocked: true,
									leakedFactIds: ["secret:cipher_key"],
								},
							},
						],
					};
				}
				if (method === "GET" && path === "/api/books/7/simulations/sim_bdi_1") {
					return {
						simulation: {
							id: "sim_bdi_1",
							bookId: 7,
							status: "finished",
							currentTurn: 1,
							turns: 1,
							characters: [
								{ id: 1, name: "沈砚", role: "主角" },
								{ id: 2, name: "林岚", role: "搭档" },
							],
							transcript: [{ turn: 1, resolution: "双方僵持" }],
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
					simId: "sim_bdi_1",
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
					simId: "sim_bdi_1",
					type: "character_action",
					payload: {
						turn: 1,
						characterId: 1,
						characterName: "沈砚",
						publicAction: "轻轻叩了叩茶盏，语气平和。",
						innerMonologue: "不能让她察觉密信还在袖中。",
						disclosureMeta: {
							monologueBlocked: true,
							leakedFactIds: ["secret:cipher_key"],
						},
					},
				},
				{
					seq: 3,
					simId: "sim_bdi_1",
					type: "character_bdi_updated",
					payload: {
						turn: 1,
						characterId: 1,
						beliefs: [{ factKey: "harbor_ambush", status: "known" }],
						desires: ["安全撤离渡口"],
						intentions: ["假意交出空白信封"],
						emotionalState: "冷静紧绷",
					},
				},
				{
					seq: 4,
					simId: "sim_bdi_1",
					type: "simulation_finished",
					payload: { turns: 1 },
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

		// 公开行动可见，内心独白默认折叠且带有私密泄密警告徽章
		expect(host.textContent).toContain("轻轻叩了叩茶盏，语气平和。");
		expect(host.querySelector('[data-monologue-warning="1"]')).not.toBeNull();
		expect(host.querySelector('[data-bdi-monologue-body="1-1"]')).toBeNull();

		// 点击展开内心独白
		await act(async () => {
			host.querySelector('[data-bdi-monologue-toggle="1-1"]').click();
		});
		expect(
			host.querySelector('[data-bdi-monologue-body="1-1"]')?.textContent,
		).toContain("不能让她察觉密信还在袖中。");

		// 打开 BDI 状态抽屉，调用 GET .../characters/1/states 并切换回合历史
		await act(async () => {
			host.querySelector('[data-open-bdi-drawer="1"]').click();
		});
		await flush(8);

		expect(
			apiCalls.some(
				(c) =>
					c.method === "GET" &&
					c.path === "/api/books/7/simulations/sim_bdi_1/characters/1/states",
			),
		).toBe(true);
		const drawer = host.querySelector('[data-bdi-drawer="1"]');
		expect(drawer).not.toBeNull();
		expect(drawer.textContent).toContain("安全撤离渡口");
		expect(drawer.textContent).toContain("假意交出空白信封");
		expect(drawer.textContent).toContain("冷静紧绷");

		// 切换到第 0 回合（初始种子）
		const turnSelect = drawer.querySelector('[data-bdi-turn-select="1"]');
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				window.HTMLSelectElement.prototype,
				"value",
			).set;
			setter.call(turnSelect, "0");
			turnSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(drawer.textContent).toContain("保全密信");
		expect(drawer.textContent).toContain("试探林岚口风");
	});

	it("Workflow 2：支持从场景只读导入节拍、编辑排序并在启动推演后实时更新节拍进度", async () => {
		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.includes("/characters?limit=50")) {
					return { characters: [{ id: 1, name: "沈砚", role: "主角" }] };
				}
				if (method === "GET" && path.endsWith("/branches"))
					return { items: [] };
				if (method === "GET" && path.endsWith("/simulations")) {
					return { simulations: [] };
				}
				if (method === "GET" && path.endsWith("/scenes")) {
					return {
						scenes: [
							{
								id: 31,
								title: "雨夜渡口",
								abstract_act: "试探来人身份；交换密信暗号",
							},
						],
					};
				}
				if (method === "GET" && path.endsWith("/chapters")) {
					return { chapters: [] };
				}
				if (method === "POST" && path.endsWith("/simulations")) {
					return {
						simulation: {
							id: "sim_beat_1",
							bookId: 7,
							status: "running",
							characters: [{ id: 1, name: "沈砚", role: "主角" }],
							beatSheet: body.beatSheet,
							sceneId: body.sceneId,
							transcript: [],
							scratchpad: { proposals: [] },
						},
					};
				}
				if (
					method === "GET" &&
					path === "/api/books/7/simulations/sim_beat_1"
				) {
					return {
						simulation: {
							id: "sim_beat_1",
							bookId: 7,
							status: "finished",
							currentTurn: 2,
							turns: 2,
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
					simId: "sim_beat_1",
					type: "beat_started",
					payload: { beatIndex: 0, title: "雨夜渡口 · 节拍 2" },
				},
				{
					seq: 2,
					simId: "sim_beat_1",
					type: "beat_advanced",
					payload: {
						fromBeatIndex: 0,
						nextBeatIndex: 1,
						reason: "condition_met",
					},
				},
				{
					seq: 3,
					simId: "sim_beat_1",
					type: "beat_advanced",
					payload: {
						fromBeatIndex: 1,
						reason: "max_turns_reached",
					},
				},
				{
					seq: 4,
					simId: "sim_beat_1",
					type: "simulation_finished",
					payload: { turns: 2 },
				},
			]),
		);

		await act(async () => {
			root.render(<DirectorSimulationPanel bookId="7" store={store} />);
		});
		await flush();

		// 选择场景并导入节拍（仅调用 GET /scenes，不修改 scenes）
		const sceneSelect = host.querySelector('[data-beat-scene-select="1"]');
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				window.HTMLSelectElement.prototype,
				"value",
			).set;
			setter.call(sceneSelect, "31");
			sceneSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => {
			host.querySelector('[data-beat-import-scene="1"]').click();
		});
		expect(host.querySelectorAll("[data-beat-row]").length).toBe(2);

		// 将第 2 个节拍上移，再添加一个新节拍然后删除
		await act(async () => {
			host.querySelector('[data-beat-up="1"]').click();
		});
		await act(async () => {
			host.querySelector('[data-beat-add="1"]').click();
		});
		expect(host.querySelectorAll("[data-beat-row]").length).toBe(3);
		await act(async () => {
			host.querySelector('[data-beat-remove="2"]').click();
		});
		expect(host.querySelectorAll("[data-beat-row]").length).toBe(2);

		// 启动推演，校验 payload 包含 beatSheet 和 sceneId
		await act(async () => {
			host.querySelector("[data-sim-start]").click();
		});
		await flush(12);

		const startCall = apiCalls.find(
			(c) => c.method === "POST" && c.path === "/api/books/7/simulations",
		);
		expect(startCall).toBeDefined();
		expect(startCall.body.sceneId).toBe(31);
		expect(startCall.body.beatSheet).toHaveLength(2);
		expect(startCall.body.beatSheet[0].goal).toBe("交换密信暗号");

		// 验证实时节拍进度条展示 condition_met 与 max_turns_reached
		const progress = host.querySelector('[data-beat-progress="1"]');
		expect(progress).not.toBeNull();
		expect(progress.textContent).toContain("条件达成");
		expect(progress.textContent).toContain("达到回合上限");
	});

	it("Workflow 3：渲染 Critic 裁决流、支持实时导演介入并原地恢复已暂停会话", async () => {
		let streamCount = 0;
		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.includes("/characters?limit=50")) {
					return { characters: [{ id: 1, name: "沈砚", role: "主角" }] };
				}
				if (method === "GET" && path.endsWith("/branches"))
					return { items: [] };
				if (method === "GET" && path.endsWith("/simulations")) {
					return { simulations: [] };
				}
				if (method === "GET" && path.endsWith("/scenes")) return { scenes: [] };
				if (method === "GET" && path.endsWith("/chapters")) {
					return { chapters: [] };
				}
				if (method === "POST" && path.endsWith("/simulations")) {
					return {
						simulation: {
							id: "sim_critic_1",
							bookId: 7,
							status: "running",
							currentTurn: 1,
							turns: 3,
							characters: [{ id: 1, name: "沈砚", role: "主角" }],
							transcript: [],
							scratchpad: { proposals: [] },
						},
					};
				}
				if (
					method === "POST" &&
					path === "/api/books/7/simulations/sim_critic_1/intervene"
				) {
					return { ok: true };
				}
				if (
					method === "POST" &&
					path === "/api/books/7/simulations/sim_critic_1/resume"
				) {
					return {
						simulation: {
							id: "sim_critic_1",
							bookId: 7,
							status: "running",
							currentTurn: 1,
							turns: 4,
							characters: [{ id: 1, name: "沈砚", role: "主角" }],
							transcript: [],
							scratchpad: { proposals: [] },
						},
					};
				}
				if (
					method === "GET" &&
					path === "/api/books/7/simulations/sim_critic_1"
				) {
					return {
						simulation: {
							id: "sim_critic_1",
							bookId: 7,
							status: streamCount >= 2 ? "finished" : "paused",
							currentTurn: streamCount >= 2 ? 2 : 1,
							turns: 4,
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

		const fetchMock = vi.fn(async () => {
			streamCount += 1;
			if (streamCount === 1) {
				return makeSSEResponse([
					{
						seq: 1,
						simId: "sim_critic_1",
						type: "critic_verdict",
						payload: {
							turn: 1,
							action: "pause_for_author",
							reason: "人物冲突停滞，建议导演介入",
							directive: "引入巡防队长打破僵局",
						},
					},
					{
						seq: 2,
						simId: "sim_critic_1",
						type: "director_intervention",
						payload: { turn: 1, note: "巡防鸣锣逼近" },
					},
					{
						seq: 3,
						simId: "sim_critic_1",
						type: "simulation_paused",
						payload: { turn: 1, reason: "critic_pause" },
					},
				]);
			}
			return makeSSEResponse([
				{
					seq: 4,
					simId: "sim_critic_1",
					type: "simulation_finished",
					payload: { turns: 2 },
				},
			]);
		});
		globalThis.fetch = fetchMock;

		await act(async () => {
			root.render(<DirectorSimulationPanel bookId="7" store={store} />);
		});
		await flush();

		await act(async () => {
			host.querySelector("[data-sim-start]").click();
		});
		await flush(12);

		// 验证 Critic 裁决流与导演介入记录
		const criticFeed = host.querySelector('[data-critic-feed="1"]');
		expect(criticFeed).not.toBeNull();
		expect(criticFeed.textContent).toContain("人物冲突停滞，建议导演介入");
		expect(criticFeed.textContent).toContain("引入巡防队长打破僵局");
		expect(criticFeed.textContent).toContain("巡防鸣锣逼近");

		// 发送实时导演介入
		const interveneInput = host.querySelector(
			'[data-director-intervene-input="1"]',
		);
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				window.HTMLInputElement.prototype,
				"value",
			).set;
			setter.call(interveneInput, "让渡船突然离岸");
			interveneInput.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			host.querySelector('[data-director-intervene-submit="1"]').click();
		});
		await flush();

		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/simulations/sim_critic_1/intervene" &&
					c.body?.note === "让渡船突然离岸",
			),
		).toBe(true);

		// 原地继续推演（应调用 POST .../resume 而非 POST /simulations，且以 afterSeq=3 重连 SSE）
		const startCountBefore = apiCalls.filter(
			(c) => c.method === "POST" && c.path === "/api/books/7/simulations",
		).length;

		await act(async () => {
			host.querySelector("[data-sim-resume]").click();
		});
		await flush(12);

		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/simulations/sim_critic_1/resume",
			),
		).toBe(true);
		const startCountAfter = apiCalls.filter(
			(c) => c.method === "POST" && c.path === "/api/books/7/simulations",
		).length;
		expect(startCountAfter).toBe(startCountBefore);
		expect(fetchMock).toHaveBeenLastCalledWith(
			"/api/books/7/simulations/sim_critic_1/stream?afterSeq=3",
			expect.objectContaining({ method: "GET" }),
		);
		expect(host.querySelector("[data-sim-status]").dataset.simStatus).toBe(
			"finished",
		);
	});

	it("Workflow 4：散文渲染弹窗支持 POV 预览生成、历史对比、显式导出与 409 冲突错误展示", async () => {
		let exportCallIndex = 0;
		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.includes("/characters?limit=50")) {
					return {
						characters: [
							{ id: 1, name: "沈砚", role: "主角" },
							{ id: 2, name: "林岚", role: "搭档" },
						],
					};
				}
				if (method === "GET" && path.endsWith("/branches"))
					return { items: [] };
				if (method === "GET" && path.endsWith("/scenes")) return { scenes: [] };
				if (method === "GET" && path.endsWith("/chapters")) {
					return {
						chapters: [
							{ id: 101, title: "第一章（已锁定）", locked: 1, revision: 5 },
							{ id: 102, title: "第二章（草稿）", locked: 0, revision: 3 },
						],
					};
				}
				if (method === "GET" && path.endsWith("/simulations")) {
					return {
						simulations: [
							{
								id: "sim_done_1",
								bookId: 7,
								premise: "雨夜渡口对峙",
								status: "finished",
								currentTurn: 2,
								turns: 2,
							},
						],
					};
				}
				if (
					method === "GET" &&
					path === "/api/books/7/simulations/sim_done_1"
				) {
					return {
						simulation: {
							id: "sim_done_1",
							bookId: 7,
							premise: "雨夜渡口对峙",
							status: "finished",
							currentTurn: 2,
							turns: 2,
							characters: [
								{ id: 1, name: "沈砚", role: "主角" },
								{ id: 2, name: "林岚", role: "搭档" },
							],
							transcript: [{ turn: 1, resolution: "渡口僵持" }],
							scratchpad: { proposals: [] },
						},
						events: [],
					};
				}
				if (
					method === "GET" &&
					path === "/api/books/7/simulations/sim_done_1/renders"
				) {
					return {
						renders: [
							{
								id: "rnd_1",
								simId: "sim_done_1",
								bookId: 7,
								povCharacterId: null,
								turnStart: 1,
								turnEnd: 2,
								renderedProse: "全知视角初始散文草稿。\n第二行夜雨连绵。",
								stylePacks: [{ id: "sp_1", name: "冷峻武侠风" }],
								modelName: "mock-prose-v1",
								exportTarget: null,
								sceneMetadata: {
									title: "渡口夜雨",
									abstract_act: "双方试探底牌",
									location_label: "城南渡口",
									story_time_label: "亥时三刻",
								},
							},
						],
					};
				}
				if (
					method === "POST" &&
					path === "/api/books/7/simulations/sim_done_1/render"
				) {
					return {
						render: {
							id: "rnd_2",
							simId: "sim_done_1",
							bookId: 7,
							povCharacterId: 1,
							turnStart: 1,
							turnEnd: 2,
							renderedProse:
								"沈砚按住袖中密信，听着雨声逼近。\n灯火在江面摇晃。",
							stylePacks: [
								{ id: "sp_1", name: "冷峻武侠风" },
								{ id: "sp_2", name: "悬疑潜行" },
							],
							modelName: "mock-prose-v1",
							exportTarget: null,
							sceneMetadata: {
								title: "袖中密信",
								abstract_act: "沈砚暗藏密信与林岚周旋",
								location_label: "城南渡口",
								story_time_label: "亥时三刻",
							},
						},
					};
				}
				if (
					method === "POST" &&
					path === "/api/books/7/simulations/sim_done_1/renders/rnd_2/verify"
				) {
					return {
						verification: {
							id: "ver_rnd_2_1",
							renderId: "rnd_2",
							contentHash: "mock_hash_rnd_2",
							claimSupportRate: 1,
							keyEventCoverageRate: 1,
							claims: [],
							omissions: [],
							disputes: [],
							exemptions: [],
						},
						render: {
							id: "rnd_2",
							simId: "sim_done_1",
							bookId: 7,
							povCharacterId: 1,
							turnStart: 1,
							turnEnd: 2,
							renderedProse:
								body?.content ??
								"沈砚按住袖中密信，听着雨声逼近。\n灯火在江面摇晃。",
							stylePacks: [
								{ id: "sp_1", name: "冷峻武侠风" },
								{ id: "sp_2", name: "悬疑潜行" },
							],
							modelName: "mock-prose-v1",
							exportTarget: null,
						},
					};
				}
				if (
					method === "POST" &&
					path === "/api/books/7/simulations/sim_done_1/renders/rnd_2/export"
				) {
					exportCallIndex += 1;
					if (exportCallIndex === 1) {
						const conflictErr = new Error("Revision mismatch");
						conflictErr.code = "CHAPTER_CONFLICT";
						throw conflictErr;
					}
					return {
						render: {
							id: "rnd_2",
							simId: "sim_done_1",
							bookId: 7,
							povCharacterId: 1,
							turnStart: 1,
							turnEnd: 2,
							renderedProse:
								body?.content ??
								"沈砚按住袖中密信，听着雨声逼近。\n灯火在江面摇晃。",
							stylePacks: [
								{ id: "sp_1", name: "冷峻武侠风" },
								{ id: "sp_2", name: "悬疑潜行" },
							],
							modelName: "mock-prose-v1",
							exportTarget: {
								mode: "append_chapter",
								chapterId: 102,
								sceneId: 88,
							},
						},
						chapter: { id: 102 },
						scene: { id: 88 },
					};
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(<DirectorSimulationPanel bookId="7" store={store} />);
		});
		await flush();

		// 加载历史已完成会话
		await act(async () => {
			host.querySelector('[data-sim-history="sim_done_1"]').click();
		});
		await flush(8);

		// 点击散文渲染按钮打开弹窗
		const openBtn = host.querySelector('[data-open-prose-modal="1"]');
		expect(openBtn).not.toBeNull();
		await act(async () => {
			openBtn.click();
		});
		await flush(8);

		const modal = host.querySelector('[data-prose-modal="1"]');
		expect(modal).not.toBeNull();
		expect(modal.querySelector('[data-prose-content="1"]').value).toBe(
			"全知视角初始散文草稿。\n第二行夜雨连绵。",
		);
		expect(modal.textContent).toContain("冷峻武侠风");

		// 切换 POV 为沈砚并生成新预览
		const povSelect = modal.querySelector('[data-prose-pov="1"]');
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				window.HTMLSelectElement.prototype,
				"value",
			).set;
			setter.call(povSelect, "1");
			povSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => {
			modal.querySelector('[data-prose-generate="1"]').click();
		});
		await flush(8);

		expect(modal.querySelector('[data-prose-content="1"]').value).toBe(
			"沈砚按住袖中密信，听着雨声逼近。\n灯火在江面摇晃。",
		);
		expect(modal.textContent).toContain("悬疑潜行");

		// 导出前须先完成双向事实核对（#76 门禁）
		expect(modal.querySelector('[data-prose-export-submit="1"]').disabled).toBe(
			true,
		);
		await act(async () => {
			modal.querySelector('[data-prose-verify-btn="1"]').click();
		});
		await flush(8);
		expect(modal.querySelector('[data-prose-export-submit="1"]').disabled).toBe(
			false,
		);

		// 切换导出模式为 append_chapter，验证锁定章节被禁用且传入 expectedRevision
		const modeSelect = modal.querySelector('[data-prose-export-mode="1"]');
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				window.HTMLSelectElement.prototype,
				"value",
			).set;
			setter.call(modeSelect, "append_chapter");
			modeSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const chapterSelect = modal.querySelector(
			'[data-prose-export-chapter="1"]',
		);
		const lockedOpt = Array.from(chapterSelect.options).find(
			(o) => o.value === "101",
		);
		expect(lockedOpt.disabled).toBe(true);

		// 第一次导出返回 409 CHAPTER_CONFLICT，校验错误提示展示且草稿内容保留
		await act(async () => {
			modal.querySelector('[data-prose-export-submit="1"]').click();
		});
		await flush(8);

		expect(
			modal.querySelector('[data-prose-error="1"]')?.textContent,
		).toContain("CHAPTER_CONFLICT");
		expect(modal.querySelector('[data-prose-content="1"]').value).toBe(
			"沈砚按住袖中密信，听着雨声逼近。\n灯火在江面摇晃。",
		);

		// 第二次导出成功，校验携带 expectedRevision: 3 与 createScene: true
		await act(async () => {
			modal.querySelector('[data-prose-export-submit="1"]').click();
		});
		await flush(8);

		const exportCall = apiCalls.find(
			(c) =>
				c.method === "POST" &&
				c.path === "/api/books/7/simulations/sim_done_1/renders/rnd_2/export",
		);
		expect(exportCall.body.mode).toBe("append_chapter");
		expect(exportCall.body.chapterId).toBe(102);
		expect(exportCall.body.expectedRevision).toBe(3);
		expect(exportCall.body.createScene).toBe(true);
		expect(
			modal.querySelector('[data-prose-notice="1"]')?.textContent,
		).toContain("导出成功");
	});

	it("Wave 2B：预检诊断横幅阻断启动、决策输入预览秘密徽章、双快照 Diff 高亮与反事实对照", async () => {
		let shouldFailPreflight = true;

		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.includes("/characters")) {
					return {
						characters: [
							{ id: 1, name: "沈守卫", role: "守卫" },
							{ id: 2, name: "阿青", role: "友人" },
						],
					};
				}
				if (method === "GET" && path.endsWith("/branches")) {
					return { items: [] };
				}
				if (method === "GET" && path.endsWith("/simulations")) {
					return { simulations: [] };
				}
				if (method === "POST" && path.endsWith("/simulations/validate-setup")) {
					if (shouldFailPreflight) {
						return {
							valid: false,
							errors: [
								{
									code: "DEAD_PARTICIPANT",
									severity: "error",
									entity_type: "character",
									entity_id: 1,
									field: "life_status",
									message: "参与角色沈守卫处于死亡状态，无法进入推演",
								},
							],
							warnings: [],
						};
					}
					return { valid: true, errors: [], warnings: [] };
				}
				if (method === "POST" && path.endsWith("/simulations/preview-input")) {
					return {
						generatedAt: "2026-12-24T10:00:00Z",
						characters: [
							{
								characterId: 1,
								characterName: "沈守卫",
								compiledInput: {
									personality: "忠于商会",
									loyalty_target_id: 9,
								},
								systemPrompt: "你是沈守卫",
								secretLeakCheck: { passed: true, violations: [] },
								visibleInfo: ["渡口宵禁"],
								secretBoundaries: ["友人藏匿密信（不可见）"],
								motivations: ["效忠商会", "守住账册"],
							},
							{
								characterId: 2,
								characterName: "阿青",
								compiledInput: { personality: "机警" },
								secretLeakCheck: {
									passed: false,
									violations: [
										{ factKey: "secret_ledger", message: "包含未揭示秘密" },
									],
								},
								visibleInfo: ["密信在手"],
								secretBoundaries: ["商会暗桩名单"],
								motivations: ["保全性命"],
							},
						],
					};
				}
				if (method === "POST" && path.endsWith("/simulations/diff-inputs")) {
					return {
						characterId: 1,
						changedFields: ["personality", "loyalty_target_id"],
						diffs: [
							{
								field: "personality",
								before: "忠于商会",
								after: "倒向友人",
							},
							{
								field: "loyalty_target_id",
								before: 9,
								after: 2,
							},
						],
						summary: "检测到 2 项核心设定变更",
						secretLeakCheck: { passed: true, violations: [] },
					};
				}
				if (
					method === "POST" &&
					path.endsWith("/simulations/counterfactual-diff")
				) {
					return {
						diffId: "cf_1",
						targetCharacterId: 1,
						baseline: "按商会规矩拦截阿青",
						variant: "放行阿青并隐瞒行踪",
						inputDiff: { changedFields: ["loyalty_target_id"] },
						decisionDiff: { actionChanged: true },
						explanation: "忠诚对象从商会改为阿青后，守卫优先保护友人。",
						secretLeakCheck: { passed: true, violations: [] },
					};
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(<DirectorSimulationPanel bookId={7} store={store} />);
		});
		await flush(10);

		// 1. 预检阻断横幅展示定位信息且禁用启动按钮
		const banner = host.querySelector('[data-sim-preflight-banner="1"]');
		expect(banner).toBeTruthy();
		expect(banner.textContent).toContain("character#1");
		expect(banner.textContent).toContain("life_status");
		expect(banner.textContent).toContain("参与角色沈守卫处于死亡状态");
		expect(host.querySelector('[data-sim-start="1"]').disabled).toBe(true);

		// 修复后重新校验通过，启动按钮解除禁用
		shouldFailPreflight = false;
		await act(async () => {
			host.querySelector('[data-sim-validate="1"]').click();
		});
		await flush(8);
		expect(host.querySelector('[data-sim-preflight-banner="1"]')).toBeNull();
		expect(host.querySelector('[data-sim-start="1"]').disabled).toBe(false);

		// 2. 决策输入预览与秘密边界徽章
		await act(async () => {
			host.querySelector('[data-sim-preview-btn="1"]').click();
		});
		await flush(8);
		const badge1 = host.querySelector('[data-secret-leak-badge="1"]');
		const badge2 = host.querySelector('[data-secret-leak-badge="2"]');
		expect(badge1.getAttribute("data-secret-passed")).toBe("1");
		expect(badge1.textContent).toContain("秘密隔离通过");
		expect(badge2.getAttribute("data-secret-passed")).toBe("0");
		expect(badge2.textContent).toContain("泄密风险");
		expect(
			host.querySelector('[data-preview-visible="1"]').textContent,
		).toContain("渡口宵禁");

		// 3. 双快照 Diff 对照与高亮字段
		await act(async () => {
			host.querySelector('[data-pin-snapshot-a="1"]').click();
			host.querySelector('[data-pin-snapshot-b="2"]').click();
		});
		await flush(4);
		await act(async () => {
			host.querySelector('[data-diff-run-btn="1"]').click();
		});
		await flush(8);

		expect(
			host.querySelector('[data-diff-field-chip="loyalty_target_id"]'),
		).toBeTruthy();
		expect(
			host.querySelector('[data-diff-field-row="personality"]').textContent,
		).toContain("忠于商会");
		expect(
			host.querySelector('[data-diff-field-row="personality"]').textContent,
		).toContain("倒向友人");
		expect(
			host.querySelector('[data-diff-secret-check="1"]').textContent,
		).toContain("秘密隔离校验通过");

		// 4. 反事实对照面板
		await act(async () => {
			host.querySelector('[data-counterfactual-toggle="1"]').click();
		});
		await flush(4);
		await act(async () => {
			const valInput = host.querySelector('[data-counterfactual-value="1"]');
			const setter = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			).set;
			setter.call(valInput, "2");
			valInput.dispatchEvent(new Event("input", { bubbles: true }));
			valInput.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => {
			host.querySelector('[data-counterfactual-run="1"]').click();
		});
		await flush(8);
		expect(
			host.querySelector('[data-counterfactual-result="1"]').textContent,
		).toContain("忠诚对象从商会改为阿青后");
	});

	it("Wave 2B (#70)：主动模式允许空 premise 启动、传递 maxBlockedRetries 并渲染 action_type 与决策溯源", async () => {
		const proactiveSim = {
			id: "sim_proactive_1",
			bookId: 7,
			premise: "",
			status: "running",
			turns: 2,
			currentTurn: 1,
			characters: [{ id: 1, name: "沈商人", role: "商人" }],
		};

		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.includes("/characters")) {
					return { characters: [{ id: 1, name: "沈商人", role: "商人" }] };
				}
				if (method === "GET" && path.endsWith("/branches")) {
					return { items: [] };
				}
				if (method === "GET" && path.endsWith("/simulations")) {
					return { simulations: [] };
				}
				if (method === "POST" && path.endsWith("/simulations/validate-setup")) {
					return { valid: true, errors: [], warnings: [] };
				}
				if (method === "POST" && path.endsWith("/simulations")) {
					return { simulation: proactiveSim };
				}
				if (method === "GET" && path.includes("/simulations/sim_proactive_1")) {
					return {
						simulation: { ...proactiveSim, status: "finished" },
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
					simId: "sim_proactive_1",
					type: "simulation_started",
					payload: { characters: [{ id: 1, name: "沈商人", role: "商人" }] },
				},
				{
					seq: 2,
					simId: "sim_proactive_1",
					type: "character_action",
					payload: {
						turn: 1,
						characterId: 1,
						characterName: "沈商人",
						action: "得知渡口封闭后改道陆路筹款。",
						action_type: "replan",
						blocked: true,
						blockedReason: "渡口封闭",
						provenance: {
							goal_ref: "goal:repay_debt",
							evidence_refs: ["ev:ferry_closed"],
							rationale: "原定渡口路线受阻，需改道以如期偿债",
						},
						planState: { blocked: true, blockedRetries: 1 },
					},
				},
				{
					seq: 3,
					simId: "sim_proactive_1",
					type: "simulation_finished",
					payload: { turns: 1 },
				},
			]),
		);

		await act(async () => {
			root.render(<DirectorSimulationPanel bookId={7} store={store} />);
		});
		await flush(8);

		// 开启主动模式、清空 premise、设置 maxBlockedRetries = 4
		await act(async () => {
			host.querySelector('[data-sim-proactive-mode="1"]').click();
		});
		await act(async () => {
			const premiseInput = host.querySelector('[data-sim-premise="1"]');
			const retryInput = host.querySelector(
				'[data-sim-max-blocked-retries="1"]',
			);
			const setter = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			).set;
			setter.call(premiseInput, "");
			premiseInput.dispatchEvent(new Event("input", { bubbles: true }));
			premiseInput.dispatchEvent(new Event("change", { bubbles: true }));
			setter.call(retryInput, "4");
			retryInput.dispatchEvent(new Event("input", { bubbles: true }));
			retryInput.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await flush(4);

		await act(async () => {
			host.querySelector('[data-sim-start="1"]').click();
		});
		await flush(12);

		const startCall = apiCalls.find(
			(c) => c.method === "POST" && c.path === "/api/books/7/simulations",
		);
		expect(startCall).toBeTruthy();
		expect(startCall.body.proactiveMode).toBe(true);
		expect(startCall.body.maxBlockedRetries).toBe(4);
		expect(startCall.body.premise).toBe("");

		// 渲染 action_type 与受阻状态徽章
		expect(
			host.querySelector('[data-actor-action-type="replan"]')?.textContent,
		).toContain("重规划");
		expect(
			host.querySelector('[data-actor-blocked="1"]')?.textContent,
		).toContain("渡口封闭");

		// 打开 BDI 抽屉验证决策溯源（goal_ref + evidence_refs + rationale）
		await act(async () => {
			host.querySelector('[data-open-bdi-drawer="1"]').click();
		});
		await flush(6);
		const provBox = host.querySelector('[data-bdi-provenance="1"]');
		expect(provBox).toBeTruthy();
		expect(provBox.textContent).toContain("goal:repay_debt");
		expect(provBox.textContent).toContain("ev:ferry_closed");
		expect(provBox.textContent).toContain("已重试 1 次");
	});

	it("支持运行中显式暂停/恢复、世界时钟控制与跳时只读预览，以及结构化裁决回合渲染（兼容旧回合）", async () => {
		let clockState = {
			current_story_time: 3,
			story_time_label: "第3日",
			status: "running",
			calendar_unit: "day",
			branch_id: null,
		};

		const runningSim = {
			id: "sim_pause_1",
			bookId: 7,
			premise: "商队护送与路障裁决",
			status: "running",
			turns: 3,
			currentTurn: 1,
			characters: [
				{ id: 1, name: "沈砚", role: "主角" },
				{ id: 2, name: "林岚", role: "搭档" },
			],
			transcript: [
				{
					turn: 1,
					story_time_order: 3,
					story_time_label: "第3日",
					observations: {
						1: "沈砚看到北门商队已集结",
						2: "林岚注意到暗哨正在移动",
					},
					action_intents: [
						{
							action_id: "act_1",
							character_id: 1,
							title: "领取通行令牌",
						},
						{
							action_id: "act_2",
							character_id: 2,
							title: "强行翻越封锁桥",
						},
					],
					adjudication_verdicts: [
						{
							action_id: "act_1",
							status: "approved",
							reason_code: "OK",
							message: "符合仓库库存规则",
						},
						{
							action_id: "act_2",
							status: "rejected",
							reason_code: "ROUTE_BLOCKED",
							rule_key: "travel_passable",
							message: "桥梁已坍塌无法通行",
						},
					],
					state_deltas: [
						{
							subject_name: "沈砚",
							field_key: "token_count",
							old_value: 0,
							new_value: 1,
						},
					],
				},
				{
					turn: 2,
					observation: "旧格式回合：夜雨渐大",
					actions: [
						{ characterId: 1, characterName: "沈砚", action: "暂避屋檐" },
					],
					resolution: "众人原地待命",
				},
			],
			scratchpad: { proposals: [] },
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
					return { items: [] };
				}
				if (method === "GET" && path.endsWith("/simulations")) {
					return { simulations: [runningSim] };
				}
				if (method === "GET" && path.includes("/simulations/sim_pause_1")) {
					return { simulation: runningSim, events: [] };
				}
				if (
					method === "POST" &&
					path.endsWith("/simulations/sim_pause_1/pause")
				) {
					return { simulation: { ...runningSim, status: "paused" } };
				}
				if (
					method === "POST" &&
					path.endsWith("/simulations/sim_pause_1/resume")
				) {
					return { simulation: { ...runningSim, status: "running" } };
				}
				if (method === "GET" && path.includes("/clock")) {
					return { clock: clockState };
				}
				if (method === "POST" && path.endsWith("/clock/pause")) {
					clockState = { ...clockState, status: "paused" };
					return { clock: clockState };
				}
				if (method === "POST" && path.endsWith("/clock/resume")) {
					clockState = { ...clockState, status: "running" };
					return { clock: clockState };
				}
				if (method === "POST" && path.endsWith("/clock/advance")) {
					clockState = {
						...clockState,
						current_story_time:
							clockState.current_story_time + (body.days || 1),
						story_time_label: `第${clockState.current_story_time + (body.days || 1)}日`,
					};
					return { clock: clockState, triggered: [{ scheduled_event_id: 1 }] };
				}
				if (method === "POST" && path.endsWith("/clock/preview-skip")) {
					return {
						dry_run: true,
						from_story_time: clockState.current_story_time,
						target_story_time: clockState.current_story_time + (body.days || 1),
						triggered: [
							{ scheduled_event_id: 1, title: "商队出发", due_story_time: 3 },
						],
						rescheduled: [],
						invalidated: [
							{
								scheduled_event_id: 2,
								title: "商队抵达",
								reason: "道路中断",
							},
						],
						unexecuted: [],
					};
				}
				return {};
			}),
		});

		globalThis.fetch = vi.fn(async () => makeSSEResponse([]));

		await act(async () => {
			root.render(<DirectorSimulationPanel bookId="7" streamStore={store} />);
		});
		await flush(10);

		// 1. 世界时钟读数与暂停/恢复/只读跳时预览/推进
		expect(host.querySelector('[data-clock-time="1"]')?.textContent).toContain(
			"T=3",
		);
		expect(host.querySelector('[data-clock-time="1"]')?.textContent).toContain(
			"第3日",
		);
		await act(async () => {
			host.querySelector('[data-clock-pause="1"]').click();
		});
		await flush(6);
		expect(
			host.querySelector('[data-clock-status="paused"]')?.textContent,
		).toContain("已暂停");
		await act(async () => {
			host.querySelector('[data-clock-resume="1"]').click();
		});
		await flush(6);
		expect(
			host.querySelector('[data-clock-status="running"]')?.textContent,
		).toContain("运行中");

		await act(async () => {
			host.querySelector('[data-clock-preview-skip="1"]').click();
		});
		await flush(6);
		const previewBox = host.querySelector('[data-clock-preview-result="1"]');
		expect(previewBox).toBeTruthy();
		expect(previewBox.textContent).toContain("商队出发");
		expect(previewBox.textContent).toContain("道路中断");

		await act(async () => {
			host.querySelector('[data-clock-advance="1"]').click();
		});
		await flush(6);
		expect(host.querySelector('[data-clock-time="1"]')?.textContent).toContain(
			"T=4",
		);

		// 2. 选择运行中的推演会话，验证 Pause 按钮与 Resume 恢复
		await act(async () => {
			host.querySelector('[data-sim-history="sim_pause_1"]').click();
		});
		await flush(8);
		const pauseBtn = host.querySelector(
			'.director-tick-controls [data-sim-pause="1"]',
		);
		expect(pauseBtn).toBeTruthy();

		await act(async () => {
			pauseBtn.click();
		});
		await flush(8);
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/simulations/sim_pause_1/pause",
			),
		).toBe(true);
		expect(
			host.querySelector('.director-tick-controls [data-sim-resume="1"]'),
		).toBeTruthy();

		// 3. 结构化裁决回合 + 兼容旧回合渲染
		const turnHistory = host.querySelector('[data-sim-turn-history="1"]');
		expect(turnHistory).toBeTruthy();
		expect(
			host.querySelector('[data-turn-observations="1"]')?.textContent,
		).toContain("沈砚看到北门商队已集结");
		expect(
			host.querySelector('[data-turn-action-intents="1"]')?.textContent,
		).toContain("领取通行令牌");
		expect(
			host.querySelector('[data-verdict-status="approved"]')?.textContent,
		).toContain("批准");
		expect(
			host.querySelector('[data-verdict-status="rejected"]')?.textContent,
		).toContain("ROUTE_BLOCKED");
		expect(
			host.querySelector('[data-turn-state-deltas="1"]')?.textContent,
		).toContain("token_count");
		expect(
			host.querySelector('[data-sim-turn-card="2"]')?.textContent,
		).toContain("旧格式回合：夜雨渐大");
	});

	it("支持 #78 解除 20 轮上限、30 天长程/预算/回放配置及检查点 Diff/Reject/Branch/Replay 审查", async () => {
		const pausedSim = {
			id: "sim_long_78",
			bookId: 7,
			premise: "三十日漕运商战",
			status: "paused",
			turns: 35,
			currentTurn: 12,
			world_clock_day: 15,
			horizon_days: 30,
			max_llm_calls: 50,
			used_llm_calls: 50,
			max_tokens: 20000,
			used_tokens: 14500,
			max_cost_usd: 0.5,
			used_cost_usd: 0.24,
			pause_reason: "llm_call_budget",
			characters: [
				{ id: 1, name: "沈砚", role: "主角" },
				{ id: 2, name: "林岚", role: "搭档" },
			],
			transcript: [],
			scratchpad: { proposals: [] },
		};
		const checkpoints = [
			{
				id: 901,
				seq: 1,
				turn_index: 12,
				phase: "turn_committed",
				world_day: 15,
				world_minute: 720,
			},
		];
		let diffDeltas = [
			{
				id: "delta_grain_1",
				kind: "state_change",
				target: "盐帮",
				field: "grain",
				before: 100,
				after: 60,
				status: "pending",
			},
		];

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
					return { items: [] };
				}
				if (method === "GET" && path.endsWith("/simulations")) {
					return { simulations: [] };
				}
				if (method === "POST" && path.includes("/validate-setup")) {
					return { valid: true, errors: [], warnings: [] };
				}
				if (method === "POST" && path.endsWith("/simulations")) {
					return { simulation: pausedSim };
				}
				if (
					method === "GET" &&
					path.endsWith("/simulations/sim_long_78/checkpoints")
				) {
					return { items: checkpoints };
				}
				if (
					method === "GET" &&
					path.includes("/simulations/sim_long_78/diff")
				) {
					return {
						total_deltas: diffDeltas.length,
						pending_deltas: diffDeltas.filter((d) => d.status === "pending"),
						rejected_deltas: diffDeltas.filter((d) => d.status === "rejected"),
						deltas: diffDeltas,
					};
				}
				if (
					method === "POST" &&
					path.endsWith("/simulations/sim_long_78/reject")
				) {
					diffDeltas = diffDeltas.map((d) =>
						d.id === body.delta_id ? { ...d, status: "rejected" } : d,
					);
					return {
						rejected_delta_id: body.delta_id,
						diff: {
							total_deltas: diffDeltas.length,
							pending_deltas: [],
							rejected_deltas: diffDeltas,
							deltas: diffDeltas,
						},
					};
				}
				if (
					method === "POST" &&
					path.endsWith("/simulations/sim_long_78/branch")
				) {
					return {
						branch: { id: 77, name: body.name || "第 15 天分歧线" },
						simulation: { id: "sim_branch_77" },
					};
				}
				if (
					method === "POST" &&
					path.endsWith("/simulations/sim_long_78/replay")
				) {
					return { equivalent: true, diff_count: 0, diffs: [] };
				}
				if (method === "GET" && path.includes("/simulations/sim_long_78")) {
					return { simulation: pausedSim, events: [] };
				}
				return {};
			}),
		});

		globalThis.fetch = vi.fn(async () => makeSSEResponse([]));

		await act(async () => {
			root.render(<DirectorSimulationPanel bookId={7} streamStore={store} />);
		});
		await flush(8);

		const setVal = (sel, val) => {
			const el = host.querySelector(sel);
			const proto =
				el.tagName === "SELECT"
					? window.HTMLSelectElement.prototype
					: window.HTMLInputElement.prototype;
			Object.getOwnPropertyDescriptor(proto, "value").set.call(el, val);
			el.dispatchEvent(new Event("input", { bubbles: true }));
			el.dispatchEvent(new Event("change", { bubbles: true }));
		};

		// 1. 解除 20 轮硬限制，配置 35 轮 / 30 天 / 预算 / 回放 / 离场开关
		await act(async () => {
			setVal('[data-sim-premise="1"]', "三十日漕运商战");
			setVal('[data-sim-turns="1"]', "35");
			setVal('[data-sim-horizon-days="1"]', "30");
			setVal('[data-sim-max-llm-calls="1"]', "50");
			setVal('[data-sim-max-tokens="1"]', "20000");
			setVal('[data-sim-max-cost-usd="1"]', "0.5");
			setVal('[data-sim-replay-mode="1"]', "record");
			host.querySelector('[data-sim-offscreen-enabled="1"]').click();
		});

		await act(async () => {
			host.querySelector('[data-sim-start="1"]').click();
		});
		await flush(10);

		const startCall = apiCalls.find(
			(c) => c.method === "POST" && c.path === "/api/books/7/simulations",
		);
		expect(startCall?.body?.turns).toBe(35);
		expect(startCall?.body?.horizonDays).toBe(30);
		expect(startCall?.body?.maxLlmCalls).toBe(50);
		expect(startCall?.body?.maxTokens).toBe(20000);
		expect(startCall?.body?.maxCostUsd).toBe(0.5);
		expect(startCall?.body?.replayMode).toBe("record");
		expect(startCall?.body?.offscreenEnabled).toBe(true);

		// 2. 实时预算与暂停原因展示
		const budgetBar = host.querySelector('[data-sim-budget-bar="1"]');
		expect(budgetBar?.textContent).toContain("LLM 调用：50 / 50");
		expect(budgetBar?.textContent).toContain("LLM 调用次数预算耗尽");

		// 3. 检查差异 & 逐条拒绝
		await act(async () => {
			host.querySelector('[data-sim-diff-btn="1"]').click();
		});
		await flush(6);
		expect(
			host.querySelector('[data-sim-diff-result="1"]')?.textContent,
		).toContain("grain");

		await act(async () => {
			host.querySelector('[data-sim-reject-delta="delta_grain_1"]').click();
		});
		await flush(6);
		expect(
			host.querySelector('[data-delta-rejected="delta_grain_1"]'),
		).toBeTruthy();

		// 4. 从检查点建立分支 & Cassette 确定性回放
		await act(async () => {
			host.querySelector('[data-sim-branch-btn="1"]').click();
		});
		await flush(6);
		expect(
			host.querySelector('[data-sim-branch-result="1"]')?.textContent,
		).toContain("sim_branch_77");

		await act(async () => {
			host.querySelector('[data-sim-replay-btn="1"]').click();
		});
		await flush(6);
		expect(
			host.querySelector('[data-sim-replay-result="1"]')?.textContent,
		).toContain("轨迹完全等价（0 差异）");
	});

	it("Issue #104: 支持 renderedProse/exportTarget 契约、旧字段兜底，并在校验/导出后同步 proseRenders 状态", async () => {
		const localCalls = [];

		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				localCalls.push({ method, path, body });
				if (method === "GET" && path === "/api/books/7/characters") {
					return { characters: [{ id: 1, name: "沈砚", role: "主角" }] };
				}
				if (method === "GET" && path === "/api/books/7/branches") {
					return { branches: [] };
				}
				if (method === "GET" && path === "/api/books/7/scenes") {
					return { scenes: [] };
				}
				if (method === "GET" && path === "/api/books/7/chapters") {
					return {
						chapters: [
							{ id: 201, title: "第二章 草稿", locked: 0, revision: 1 },
						],
					};
				}
				if (method === "GET" && path === "/api/books/7/simulations") {
					return {
						simulations: [
							{
								id: "sim_c104",
								status: "finished",
								premise: "渡口密会",
								turns: 2,
								currentTurn: 2,
								characters: [{ id: 1, name: "沈砚", role: "主角" }],
							},
						],
					};
				}
				if (method === "GET" && path === "/api/books/7/simulations/sim_c104") {
					return {
						simulation: {
							id: "sim_c104",
							status: "finished",
							premise: "渡口密会",
							turns: 2,
							currentTurn: 2,
							characters: [{ id: 1, name: "沈砚", role: "主角" }],
							transcript: [{ turn: 1, resolution: "渡口密会" }],
							scratchpad: { proposals: [] },
						},
						events: [],
					};
				}
				if (
					method === "GET" &&
					path === "/api/books/7/simulations/sim_c104/renders"
				) {
					return {
						renders: [
							{
								id: "rnd_real",
								simId: "sim_c104",
								povCharacterId: 1,
								turnStart: 1,
								turnEnd: 2,
								renderedProse: "第一段真实正文。\n第二段保留换行。",
								stylePacks: [{ name: "古风悬疑" }],
								modelName: "real-model-v1",
								exportTarget: { chapterId: 201, sceneId: 301 },
							},
							{
								id: "rnd_legacy",
								simId: "sim_c104",
								povCharacterId: null,
								turnStart: 1,
								turnEnd: 2,
								renderedProse: "",
								prose: "旧格式兜底正文。\n第二行。",
								exportedChapterId: 202,
								exportedSceneId: 302,
							},
						],
					};
				}
				if (method === "GET" && path.includes("/verifications")) {
					return { verifications: [] };
				}
				if (
					method === "POST" &&
					path === "/api/books/7/simulations/sim_c104/renders/rnd_real/verify"
				) {
					return {
						verification: {
							id: "ver_c104_1",
							renderId: "rnd_real",
							contentHash: "hash_c104_1",
							claimSupportRate: 1,
							keyEventCoverageRate: 1,
							claims: [],
							omissions: [],
							disputes: [],
							exemptions: [],
						},
						render: {
							id: "rnd_real",
							simId: "sim_c104",
							povCharacterId: 1,
							turnStart: 1,
							turnEnd: 2,
							renderedProse: body.content,
							exportTarget: { chapterId: 201, sceneId: 301 },
						},
					};
				}
				if (
					method === "POST" &&
					path === "/api/books/7/simulations/sim_c104/renders/rnd_real/export"
				) {
					return {
						render: {
							id: "rnd_real",
							simId: "sim_c104",
							povCharacterId: 1,
							turnStart: 1,
							turnEnd: 2,
							renderedProse: body.content,
							exportTarget: {
								mode: "new_chapter",
								chapterId: 209,
								sceneId: 309,
							},
						},
						chapter: { id: 209 },
						scene: { id: 309 },
					};
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(<DirectorSimulationPanel bookId="7" store={store} />);
		});
		await flush();

		await act(async () => {
			host.querySelector('[data-sim-history="sim_c104"]').click();
		});
		await flush(6);

		await act(async () => {
			host.querySelector('[data-open-prose-modal="1"]').click();
		});
		await flush(6);

		const modal = host.querySelector('[data-prose-modal="1"]');
		const textarea = modal.querySelector('[data-prose-content="1"]');
		expect(textarea.value).toBe("第一段真实正文。\n第二段保留换行。");
		// Verify button is enabled because renderedProse is non-empty
		expect(modal.querySelector('[data-prose-verify-btn="1"]').disabled).toBe(
			false,
		);

		// Edit prose, verify, and export
		const editedText = "作者修订后的第一段。\n作者修订后的第二段。";
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				window.HTMLTextAreaElement.prototype,
				"value",
			).set;
			setter.call(textarea, editedText);
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
			textarea.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => {
			modal.querySelector('[data-prose-verify-btn="1"]').click();
		});
		await flush(6);
		await act(async () => {
			modal.querySelector('[data-prose-export-submit="1"]').click();
		});
		await flush(6);

		// Switch to legacy render (empty renderedProse must not mask non-empty legacy prose)
		const renderBtns = modal.querySelectorAll("[data-prose-render-item]");
		if (renderBtns.length >= 2) {
			await act(async () => {
				renderBtns[1].click();
			});
			await flush(4);
			expect(modal.querySelector('[data-prose-content="1"]').value).toBe(
				"旧格式兜底正文。\n第二行。",
			);
			// Switch back to rnd_real -> synced proseRenders state preserves edited text
			await act(async () => {
				renderBtns[0].click();
			});
			await flush(4);
			expect(modal.querySelector('[data-prose-content="1"]').value).toBe(
				editedText,
			);
		}
	});

	it("Issue #106: 离场演化复选框未勾选时显式发送 offscreenEnabled: false", async () => {
		const localCalls = [];

		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				localCalls.push({ method, path, body });
				if (method === "GET" && path.includes("/characters")) {
					return {
						characters: [
							{ id: 1, name: "沈砚", role: "主角" },
							{ id: 2, name: "林岚", role: "搭档" },
						],
					};
				}
				if (method === "GET" && path === "/api/books/7/branches") {
					return { branches: [] };
				}
				if (method === "GET" && path === "/api/books/7/scenes") {
					return { scenes: [] };
				}
				if (method === "GET" && path === "/api/books/7/simulations") {
					return { simulations: [] };
				}
				if (method === "POST" && path.includes("/validate-setup")) {
					return { valid: true, errors: [], warnings: [] };
				}
				if (method === "POST" && path === "/api/books/7/simulations") {
					return {
						simulation: {
							id: "sim_offscreen_false",
							status: "running",
							premise: body.premise,
							turns: body.turns,
							offscreenEnabled: body.offscreenEnabled,
							characters: [{ id: 1, name: "沈砚", role: "主角" }],
						},
					};
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(<DirectorSimulationPanel bookId="7" store={store} />);
		});
		await flush(6);

		// Do NOT click data-sim-offscreen-enabled (defaults to unchecked / false)
		const checkbox = host.querySelector('[data-sim-offscreen-enabled="1"]');
		expect(checkbox?.checked).toBe(false);

		await act(async () => {
			const premiseEl = host.querySelector('[data-sim-premise="1"]');
			Object.getOwnPropertyDescriptor(
				window.HTMLInputElement.prototype,
				"value",
			).set.call(premiseEl, "关闭离场演化的多日推演");
			premiseEl.dispatchEvent(new Event("input", { bubbles: true }));
			premiseEl.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => {
			host.querySelector('[data-sim-start="1"]').click();
		});
		await flush(8);

		const startCall = localCalls.find(
			(c) => c.method === "POST" && c.path === "/api/books/7/simulations",
		);
		expect(startCall).toBeTruthy();
		expect(startCall.body.offscreenEnabled).toBe(false);
	});
});
