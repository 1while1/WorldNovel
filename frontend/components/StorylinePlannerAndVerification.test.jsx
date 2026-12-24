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

beforeEach(() => {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	store = createStreamStore();
	apiCalls = [];
});

afterEach(() => {
	act(() => {
		root.unmount();
	});
	host.remove();
	vi.restoreAllMocks();
});

async function flush(n = 8) {
	for (let i = 0; i < n; i++) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

function setTextareaValue(textarea, value) {
	const setter = Object.getOwnPropertyDescriptor(
		window.HTMLTextAreaElement.prototype,
		"value",
	).set;
	setter.call(textarea, value);
	textarea.dispatchEvent(new Event("input", { bubbles: true }));
	textarea.dispatchEvent(new Event("change", { bubbles: true }));
}

function makeBaseSim() {
	return {
		id: "sim_arc_1",
		bookId: 7,
		premise: "断桥救援与误会",
		status: "finished",
		currentTurn: 5,
		turns: 5,
		characters: [
			{ id: 1, name: "沈砚", role: "主角" },
			{ id: 2, name: "林岚", role: "搭档" },
		],
		transcript: [
			{ turn: 1, resolution: "集市日常交易" },
			{ turn: 2, resolution: "木桥桥桩松动" },
			{ turn: 3, resolution: "暴雨冲毁木桥" },
			{ turn: 4, resolution: "沈砚延误救援，手臂擦伤" },
			{ turn: 5, resolution: "林岚误会沈砚失约，双方对峙" },
		],
		scratchpad: { proposals: [] },
	};
}

function makeCandidateStoryline() {
	const cand1Beats = [
		{
			beatId: "beat_bridge",
			title: "木桥坍塌阻断前路",
			summary: "暴雨冲毁松动木桥",
			sourceTurnIds: [2, 3],
			characterIds: [1],
			characterGoals: [{ characterId: 1, goal: "赶在入夜前送药过桥" }],
			consequences: ["救援路线被迫中断"],
			unresolvedConflicts: ["木桥失修原因不明"],
			foreshadowing: ["桥桩早有裂痕"],
			chronologicalOrder: 1,
			narrativeOrder: 1,
			evidenceGaps: [],
		},
		{
			beatId: "beat_misunderstand",
			title: "延误救援引发误会",
			summary: "林岚质问沈砚为何失约",
			sourceTurnIds: [4, 5],
			characterIds: [1, 2],
			characterGoals: [{ characterId: 2, goal: "查明沈砚迟到真相" }],
			consequences: ["两人信任出现裂痕"],
			unresolvedConflicts: ["林岚尚不知断桥真相"],
			foreshadowing: ["袖中未送出的密信"],
			chronologicalOrder: 2,
			narrativeOrder: 2,
			evidenceGaps: [
				{
					id: "gap_motive_1",
					type: "unsupported_motive",
					severity: "warning",
					beatId: "beat_misunderstand",
					message: "节拍中部分怀疑动机在 BDI 记录中缺乏依据",
				},
			],
		},
	];
	const cand2Beats = [
		{
			beatId: "beat_confront_open",
			title: "对峙开场（倒叙）",
			summary: "直接从误会冲突切入",
			sourceTurnIds: [5],
			characterIds: [1, 2],
			characterGoals: [{ characterId: 2, goal: "当面质问" }],
			consequences: ["冲突瞬间升级"],
			unresolvedConflicts: ["真相待回溯"],
			foreshadowing: ["泥泞靴印"],
			chronologicalOrder: 2,
			narrativeOrder: 1,
			evidenceGaps: [],
		},
	];
	return {
		id: "stl_1",
		simId: "sim_arc_1",
		bookId: 7,
		turnStart: 1,
		turnEnd: 5,
		selectedCandidateId: "cand_main",
		candidates: [
			{
				candidateId: "cand_main",
				title: "因果推进线（断桥→误会）",
				angle: "causal_chain",
				summary: "按因果顺序展现断桥与延误救援",
				beats: cand1Beats,
				compressedTurns: [
					{ turnIds: [1], summary: "第 1 回合日常集市交易已压缩为一笔带过" },
				],
				evidenceGaps: cand1Beats[1].evidenceGaps,
			},
			{
				candidateId: "cand_flashback",
				title: "冲突前置倒叙线",
				angle: "in_medias_res",
				summary: "先写误会对峙再回溯断桥",
				beats: cand2Beats,
				compressedTurns: [],
				evidenceGaps: [],
			},
		],
		beats: cand1Beats,
		compressedTurns: [
			{ turnIds: [1], summary: "第 1 回合日常集市交易已压缩为一笔带过" },
		],
		evidenceGaps: cand1Beats[1].evidenceGaps,
	};
}

describe("Loop 5 Wave 2A：Storyline Planner (#75) 与 Pre-Export Fact Verification (#76)", () => {
	it("支持故事线生成、候选弧线切换、节拍重排（保持客观时间序不变）、证据缺口/压缩日常展示及按故事线或原始回合渲染", async () => {
		const sim = makeBaseSim();
		let currentStoryline = makeCandidateStoryline();

		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.includes("/characters")) {
					return { characters: sim.characters };
				}
				if (method === "GET" && path.endsWith("/branches")) {
					return { items: [] };
				}
				if (method === "GET" && path.endsWith("/chapters")) {
					return { chapters: [{ id: 102, title: "草稿章", revision: 1 }] };
				}
				if (method === "GET" && path.endsWith("/simulations")) {
					return { simulations: [sim] };
				}
				if (method === "GET" && path === "/api/books/7/simulations/sim_arc_1") {
					return { simulation: sim, events: [] };
				}
				if (
					method === "GET" &&
					path === "/api/books/7/simulations/sim_arc_1/renders"
				) {
					return { renders: [] };
				}
				if (
					method === "GET" &&
					path === "/api/books/7/simulations/sim_arc_1/storylines"
				) {
					return { storylines: [] };
				}
				if (
					method === "POST" &&
					path === "/api/books/7/simulations/sim_arc_1/storylines"
				) {
					return { storyline: currentStoryline };
				}
				if (
					method === "PATCH" &&
					path === "/api/books/7/simulations/sim_arc_1/storylines/stl_1"
				) {
					if (body.selectedCandidateId) {
						const target = currentStoryline.candidates.find(
							(c) => c.candidateId === body.selectedCandidateId,
						);
						currentStoryline = {
							...currentStoryline,
							selectedCandidateId: target.candidateId,
							beats: target.beats,
							compressedTurns: target.compressedTurns,
							evidenceGaps: target.evidenceGaps,
						};
					} else if (Array.isArray(body.beatOrder)) {
						const map = new Map(
							currentStoryline.beats.map((b) => [b.beatId, b]),
						);
						const reordered = body.beatOrder.map((id, idx) => ({
							...map.get(id),
							narrativeOrder: idx + 1,
							// chronologicalOrder remains immutable
						}));
						currentStoryline = { ...currentStoryline, beats: reordered };
					}
					return { storyline: currentStoryline };
				}
				if (
					method === "POST" &&
					path === "/api/books/7/simulations/sim_arc_1/render"
				) {
					return {
						render: {
							id: body.storylineId ? "rnd_stl" : "rnd_raw",
							storylineId: body.storylineId || null,
							turnStart: body.turnStart,
							turnEnd: body.turnEnd,
							prose: body.storylineId
								? "按故事线叙事序渲染的正文。"
								: "按原始回合顺序渲染的正文。",
						},
					};
				}
				if (method === "GET" && path.includes("/verifications")) {
					return { verifications: [] };
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(<DirectorSimulationPanel bookId="7" store={store} />);
		});
		await flush(6);

		await act(async () => {
			host.querySelector('[data-sim-history="sim_arc_1"]').click();
		});
		await flush(6);

		await act(async () => {
			host.querySelector('[data-open-prose-modal="1"]').click();
		});
		await flush(8);

		const modal = host.querySelector('[data-prose-modal="1"]');
		expect(modal).not.toBeNull();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "GET" &&
					c.path === "/api/books/7/simulations/sim_arc_1/storylines",
			),
		).toBe(true);

		// 1. 生成候选故事线
		await act(async () => {
			modal.querySelector('[data-storyline-generate="1"]').click();
		});
		await flush(8);

		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/simulations/sim_arc_1/storylines" &&
					c.body?.turnStart === 1 &&
					c.body?.turnEnd === 5,
			),
		).toBe(true);

		// 验证候选弧线、压缩日常摘要、全局与节拍证据缺口展示
		expect(modal.querySelectorAll("[data-storyline-candidate]").length).toBe(2);
		expect(
			modal.querySelector('[data-storyline-compressed="1"]')?.textContent,
		).toContain("日常集市交易");
		expect(
			modal.querySelector('[data-storyline-global-gaps="1"]')?.textContent,
		).toContain("动机缺少依据");
		expect(
			modal.querySelector('[data-beat-evidence-gaps="beat_misunderstand"]')
				?.textContent,
		).toContain("BDI 记录中缺乏依据");

		// 2. 上移第二个节拍，验证 PATCH beatOrder 更新 narrativeOrder 且保持 chronologicalOrder 不变
		await act(async () => {
			modal
				.querySelector('[data-storyline-beat-up="beat_misunderstand"]')
				.click();
		});
		await flush(8);

		const patchOrderCall = apiCalls.find(
			(c) =>
				c.method === "PATCH" &&
				c.path === "/api/books/7/simulations/sim_arc_1/storylines/stl_1" &&
				Array.isArray(c.body?.beatOrder),
		);
		expect(patchOrderCall?.body?.beatOrder).toEqual([
			"beat_misunderstand",
			"beat_bridge",
		]);

		const beatCards = Array.from(
			modal.querySelectorAll("[data-storyline-beat]"),
		);
		expect(beatCards[0].dataset.storylineBeat).toBe("beat_misunderstand");
		expect(
			beatCards[0].querySelector("[data-beat-narrative-order]").dataset
				.beatNarrativeOrder,
		).toBe("1");
		expect(
			beatCards[0].querySelector("[data-beat-chrono-order]").dataset
				.beatChronoOrder,
		).toBe("2");
		expect(beatCards[1].dataset.storylineBeat).toBe("beat_bridge");
		expect(
			beatCards[1].querySelector("[data-beat-narrative-order]").dataset
				.beatNarrativeOrder,
		).toBe("2");
		expect(
			beatCards[1].querySelector("[data-beat-chrono-order]").dataset
				.beatChronoOrder,
		).toBe("1");

		// 3. 切换候选故事线，验证 PATCH selectedCandidateId
		await act(async () => {
			modal
				.querySelector('[data-storyline-candidate="cand_flashback"]')
				.click();
		});
		await flush(8);

		expect(
			apiCalls.some(
				(c) =>
					c.method === "PATCH" &&
					c.path === "/api/books/7/simulations/sim_arc_1/storylines/stl_1" &&
					c.body?.selectedCandidateId === "cand_flashback",
			),
		).toBe(true);
		expect(
			modal.querySelector('[data-storyline-beat="beat_confront_open"]'),
		).not.toBeNull();

		// 4. 勾选故事线渲染 -> POST /render 携带 storylineId
		await act(async () => {
			modal.querySelector('[data-prose-generate="1"]').click();
		});
		await flush(8);

		const stlRenderCall = apiCalls.find(
			(c) =>
				c.method === "POST" &&
				c.path === "/api/books/7/simulations/sim_arc_1/render" &&
				c.body?.storylineId === "stl_1",
		);
		expect(stlRenderCall).toBeTruthy();

		// 5. 取消勾选故事线渲染 -> POST /render 不携带 storylineId（向后兼容原始回合渲染）
		await act(async () => {
			modal.querySelector('[data-storyline-use-for-render="1"]').click();
		});
		await act(async () => {
			modal.querySelector('[data-prose-generate="1"]').click();
		});
		await flush(8);

		const rawRenderCall = apiCalls.find(
			(c) =>
				c.method === "POST" &&
				c.path === "/api/books/7/simulations/sim_arc_1/render" &&
				!c.body?.storylineId,
		);
		expect(rawRenderCall).toBeTruthy();
	});

	it("支持双向事实核对加载、指标分离展示、争议/豁免展示、正文编辑触发过期、重核对、阻断争议逐条确认及 409 门禁处理", async () => {
		const sim = makeBaseSim();
		const initialVerification = {
			id: "ver_persisted_1",
			renderId: "rnd_v1",
			contentHash: "mock_hash_v1",
			claimSupportRate: 0.75,
			keyEventCoverageRate: 0.5,
			disputes: [
				{
					id: "dsp_injury",
					type: "state_conflict",
					severity: "blocking",
					reason: "将手臂轻伤夸大为永久残疾，与推演状态冲突",
					claimText: "沈砚手臂永久残疾。",
					span: {
						paragraphIndex: 0,
						startOffset: 0,
						endOffset: 9,
						quote: "沈砚手臂永久残疾。",
						matched: true,
					},
					sourceTurnLink: {
						simId: "sim_arc_1",
						turn: 4,
						actor: "沈砚",
						eventRef: "turn:4#action:0",
					},
				},
				{
					id: "dsp_oms_letter",
					type: "omission",
					severity: "blocking",
					reason: "遗漏关键推演事件：密信送达",
					summary: "沈砚交付密信",
					span: null,
					sourceTurnLink: {
						simId: "sim_arc_1",
						turn: 5,
						actor: "沈砚",
						eventRef: "turn:5#resolution",
					},
				},
			],
			exemptions: [
				{
					id: "ex_metaphor_1",
					modality: "metaphor",
					claimText: "林岚只觉心如刀割。",
					reason: "文学修辞/比喻表达，豁免客观事实冲突判定",
					span: {
						paragraphIndex: 1,
						quote: "林岚只觉心如刀割。",
					},
				},
			],
		};

		const reVerifiedRecord = {
			id: "ver_re_2",
			renderId: "rnd_v1",
			contentHash: "mock_hash_v2",
			claimSupportRate: 1.0,
			keyEventCoverageRate: 0.5,
			disputes: [initialVerification.disputes[1]],
			exemptions: initialVerification.exemptions,
		};

		let exportAttempt = 0;

		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.includes("/characters")) {
					return { characters: sim.characters };
				}
				if (method === "GET" && path.endsWith("/branches")) {
					return { items: [] };
				}
				if (method === "GET" && path.endsWith("/chapters")) {
					return { chapters: [{ id: 102, title: "草稿章", revision: 1 }] };
				}
				if (method === "GET" && path.endsWith("/simulations")) {
					return { simulations: [sim] };
				}
				if (method === "GET" && path === "/api/books/7/simulations/sim_arc_1") {
					return { simulation: sim, events: [] };
				}
				if (
					method === "GET" &&
					path === "/api/books/7/simulations/sim_arc_1/storylines"
				) {
					return { storylines: [] };
				}
				if (
					method === "GET" &&
					path === "/api/books/7/simulations/sim_arc_1/renders"
				) {
					return {
						renders: [
							{
								id: "rnd_v1",
								turnStart: 1,
								turnEnd: 5,
								prose: "沈砚手臂永久残疾。\n\n林岚只觉心如刀割。",
							},
						],
					};
				}
				if (
					method === "GET" &&
					path ===
						"/api/books/7/simulations/sim_arc_1/renders/rnd_v1/verifications"
				) {
					return { verifications: [initialVerification] };
				}
				if (
					method === "POST" &&
					path === "/api/books/7/simulations/sim_arc_1/renders/rnd_v1/verify"
				) {
					return { verification: reVerifiedRecord };
				}
				if (
					method === "POST" &&
					path === "/api/books/7/simulations/sim_arc_1/renders/rnd_v1/export"
				) {
					exportAttempt += 1;
					if (exportAttempt === 1) {
						const err = new Error("Verification stale on server");
						err.code = "VERIFICATION_STALE";
						throw err;
					}
					return { chapter: { id: 201 }, scene: { id: 301 } };
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(<DirectorSimulationPanel bookId="7" store={store} />);
		});
		await flush(6);

		await act(async () => {
			host.querySelector('[data-sim-history="sim_arc_1"]').click();
		});
		await flush(6);

		await act(async () => {
			host.querySelector('[data-open-prose-modal="1"]').click();
		});
		await flush(10);

		const modal = host.querySelector('[data-prose-modal="1"]');
		expect(modal).not.toBeNull();

		// 1. 打开弹窗自动加载持久化核对记录，不重复调用 POST /verify
		expect(
			apiCalls.some(
				(c) =>
					c.method === "GET" &&
					c.path ===
						"/api/books/7/simulations/sim_arc_1/renders/rnd_v1/verifications",
			),
		).toBe(true);
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/simulations/sim_arc_1/renders/rnd_v1/verify",
			),
		).toBe(false);

		// 2. 验证分离展示 claimSupportRate 与 keyEventCoverageRate
		expect(
			modal.querySelector('[data-metric-claim-support="1"]')?.textContent,
		).toContain("75.0%");
		expect(
			modal.querySelector('[data-metric-event-coverage="1"]')?.textContent,
		).toContain("50.0%");

		// 3. 验证争议详情（原文引用、段落号、来源回合链接）与豁免项（比喻模态徽章）
		const injuryDispute = modal.querySelector(
			'[data-dispute-item="dsp_injury"]',
		);
		expect(injuryDispute?.textContent).toContain("沈砚手臂永久残疾。");
		expect(injuryDispute?.textContent).toContain("第 1 段");
		expect(injuryDispute?.textContent).toContain("第 4 回合");
		expect(injuryDispute?.textContent).toContain("沈砚");

		const exemptionItem = modal.querySelector(
			'[data-exemption-item="ex_metaphor_1"]',
		);
		expect(exemptionItem?.textContent).toContain("比喻/修辞");
		expect(exemptionItem?.textContent).toContain("心如刀割");

		// 4. 存在未确认阻断争议时，导出按钮禁用
		const exportBtn = modal.querySelector('[data-prose-export-submit="1"]');
		expect(exportBtn.disabled).toBe(true);

		// 5. 编辑正文立即触发过期状态（stale），展示告警且禁用导出
		const textarea = modal.querySelector('[data-prose-content="1"]');
		await act(async () => {
			setTextareaValue(
				textarea,
				"沈砚手臂仅受皮外擦伤。\n\n林岚只觉心如刀割。",
			);
		});
		await flush(4);

		expect(
			modal.querySelector('[data-verification-stale="1"]')?.textContent,
		).toContain("正文已修改，请重新核对后再导出");
		expect(exportBtn.disabled).toBe(true);

		// 6. 点击重新核对（Re-Verify）
		await act(async () => {
			modal.querySelector('[data-prose-verify-btn="1"]').click();
		});
		await flush(8);

		const verifyCall = apiCalls.find(
			(c) =>
				c.method === "POST" &&
				c.path === "/api/books/7/simulations/sim_arc_1/renders/rnd_v1/verify",
		);
		expect(verifyCall?.body?.content).toContain("沈砚手臂仅受皮外擦伤。");
		expect(modal.querySelector('[data-verification-stale="1"]')).toBeNull();
		expect(
			modal.querySelector('[data-metric-claim-support="1"]')?.textContent,
		).toContain("100.0%");

		// 仍剩 1 项阻断性遗漏争议未勾选，导出按钮保持禁用
		expect(exportBtn.disabled).toBe(true);

		// 勾选确认阻断性遗漏争议 -> 解锁导出按钮
		await act(async () => {
			modal.querySelector('[data-dispute-confirm="dsp_oms_letter"]').click();
		});
		await flush(4);
		expect(exportBtn.disabled).toBe(false);

		// 7. 第一次导出模拟后端返回 409 VERIFICATION_STALE，验证清晰提示并重新标记为过期
		await act(async () => {
			exportBtn.click();
		});
		await flush(8);

		expect(
			modal.querySelector('[data-prose-error="1"]')?.textContent,
		).toContain("VERIFICATION_STALE");
		expect(modal.querySelector('[data-verification-stale="1"]')).not.toBeNull();
		expect(exportBtn.disabled).toBe(true);

		// 8. 重新核对 + 再次勾选阻断争议 + 导出成功，校验携带 confirmedDisputes
		await act(async () => {
			modal.querySelector('[data-prose-verify-btn="1"]').click();
		});
		await flush(8);
		await act(async () => {
			modal.querySelector('[data-dispute-confirm="dsp_oms_letter"]').click();
		});
		await flush(4);
		await act(async () => {
			exportBtn.click();
		});
		await flush(8);

		const exportCalls = apiCalls.filter(
			(c) =>
				c.method === "POST" &&
				c.path === "/api/books/7/simulations/sim_arc_1/renders/rnd_v1/export",
		);
		expect(exportCalls.length).toBe(2);
		expect(exportCalls[1].body.confirmedDisputes).toEqual([
			{ id: "dsp_oms_letter", confirmed: true },
		]);
		expect(
			modal.querySelector('[data-prose-notice="1"]')?.textContent,
		).toContain("导出成功");
	});
});
