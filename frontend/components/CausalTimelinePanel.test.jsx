// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppForTests } from "../lib/app-runtime.js";
import CausalTimelinePanel from "./CausalTimelinePanel.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let apiMock;

beforeEach(() => {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	apiMock = vi.fn(async (method, path) => {
		if (method === "GET" && path.includes("/ledger/events")) {
			return {
				items: [
					{
						id: 101,
						chapter_title: "第3章",
						title: "城门誓约",
						summary: "沈砚与林岚在北门立誓互守。",
						importance: "high",
						changes: [
							{
								change_kind: "state",
								subject_ref: 1,
								field_key: "trust",
								old_value: "低",
								new_value: "高",
							},
							{
								change_kind: "state",
								subject_ref: 2,
								field_key: "location",
								old_value: "内城",
								new_value: "北门",
							},
						],
					},
					{
						id: 102,
						chapter_title: "第8章",
						title: "古塔决裂",
						summary: "周砚之揭露旧案，二人关系破裂。",
						importance: "critical",
						changes: [
							{
								change_kind: "state",
								subject_ref: 3,
								field_key: "stance",
								old_value: "中立",
								new_value: "敌对",
							},
						],
					},
				],
			};
		}
		if (method === "GET" && path.includes("/ledger/causal-edges")) {
			return {
				items: [{ from_event_id: 101, to_event_id: 102, kind: "causes" }],
			};
		}
		return { items: [] };
	});
	setAppForTests({ api: apiMock });
});

afterEach(() => {
	act(() => {
		root.unmount();
	});
	host.remove();
});

async function flush() {
	for (let i = 0; i < 6; i++) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

describe("CausalTimelinePanel（跨角色因果时间线）", () => {
	it("加载事件与角色状态变更并支持与 RelationMap 联动", async () => {
		const onSelectEvent = vi.fn();
		await act(async () => {
			root.render(
				<CausalTimelinePanel
					bookId="42"
					characters={[
						{ id: 1, name: "沈砚" },
						{ id: 2, name: "林岚" },
						{ id: 3, name: "周砚之" },
					]}
					selectedEdge={{
						endpoint_a: { id: 1, name: "沈砚" },
						endpoint_b: { id: 2, name: "林岚" },
						relation_type: { label_from_focus: "挚友" },
					}}
					onSelectEvent={onSelectEvent}
				/>,
			);
		});
		await flush();

		const items = host.querySelectorAll(".causal-event-item");
		expect(items.length).toBe(2);
		expect(items[0].textContent).toContain("城门誓约");
		expect(items[0].textContent).toContain("沈砚");
		expect(items[0].textContent).toContain("trust");
		// 第一条事件涉及沈砚/林岚，与 selectedEdge 同步高亮
		expect(items[0].classList.contains("is-highlighted")).toBe(true);
		expect(items[1].classList.contains("is-highlighted")).toBe(false);

		await act(async () => {
			items[1].querySelector(".causal-event-btn").click();
		});
		expect(onSelectEvent).toHaveBeenCalledTimes(1);
		expect(onSelectEvent.mock.calls[0][0].id).toBe(102);
	});

	it("读取后端 source_event_id / target_event_id 并渲染因果徽章", async () => {
		apiMock.mockImplementation(async (method, path) => {
			if (method === "GET" && path.includes("/ledger/events")) {
				return {
					items: [
						{ id: 201, chapter_title: "第1章", title: "起因事件", changes: [] },
						{ id: 202, chapter_title: "第2章", title: "结果事件", changes: [] },
					],
				};
			}
			if (method === "GET" && path.includes("/ledger/causal-edges")) {
				return {
					items: [
						{
							source_event_id: 201,
							target_event_id: 202,
							relation_type: "causes",
						},
					],
				};
			}
			return { items: [] };
		});

		await act(async () => {
			root.render(<CausalTimelinePanel bookId="42" asOfChapter={10} />);
		});
		await flush();

		expect(
			apiMock.mock.calls.some(
				([m, p]) => m === "GET" && p.includes("as_of_chapter=10"),
			),
		).toBe(true);
		const items = host.querySelectorAll(".causal-event-item");
		expect(items.length).toBe(2);
		expect(items[0].textContent).toContain("果 #202");
		expect(items[1].textContent).toContain("因 #201");
	});

	it("透传 branch_id、展示 edge_type/溯源与 IPOCL 标注（自然事件无动机）、分支因果失效消解及连锁传播控制", async () => {
		apiMock.mockImplementation(async (method, path) => {
			if (method === "GET" && path.includes("/ledger/events")) {
				return {
					items: [
						{
							id: 301,
							chapter_title: "第4章",
							title: "暴雨冲毁石桥",
							summary: "连日暴雨导致北境石桥坍塌。",
							event_agency: "natural_event",
							preconditions: ["连日暴雨", "石桥年久失修"],
							actor_intentions: null,
							changes: [],
						},
						{
							id: 302,
							chapter_title: "第5章",
							title: "商队被迫滞留",
							summary: "石桥中断后商队无法过河。",
							event_agency: "intentional_action",
							preconditions: ["石桥坍塌"],
							actor_intentions: [{ character_id: 1, goal: "保全货物" }],
							changes: [],
						},
						{
							id: 303,
							chapter_title: "第6章",
							title: "北城粮价上涨",
							summary: "多条通道受阻引发涨价。",
							event_agency: "system_consequence",
							preconditions: ["供应短缺"],
							actor_intentions: [],
							changes: [],
						},
					],
				};
			}
			if (method === "GET" && path.includes("/ledger/causal-edges")) {
				return {
					items: [
						{
							id: 11,
							source_event_id: 301,
							target_event_id: 302,
							edge_type: "caused_by",
							trigger_rule_id: 7,
							consequence_kind: "necessary",
							actor_character_id: 1,
							choice_ref: "wait_at_ford",
						},
					],
				};
			}
			if (
				method === "GET" &&
				path.includes("/branches/5/causal-invalidations")
			) {
				return {
					items: [
						{
							id: 1,
							target_event_id: 302,
							status: "invalidated",
							invalidation_status: "invalidated",
							missing_cause_event_ids: [301],
							alternative_cause_event_ids: [],
							reason: "石桥在控制分支保持完好",
						},
						{
							id: 2,
							target_event_id: 303,
							status: "supported_by_alternative_cause",
							invalidation_status: "supported_by_alternative_cause",
							missing_cause_event_ids: [301],
							alternative_cause_event_ids: [299],
							reason: "仍由西路封锁支撑",
						},
					],
				};
			}
			if (
				method === "POST" &&
				path.includes("/branches/5/causal-invalidations/302/resolve")
			) {
				return {
					invalidation: {
						id: 1,
						target_event_id: 302,
						status: "resolved",
						invalidation_status: "resolved",
					},
				};
			}
			if (method === "GET" && path.includes("/causal-propagation/runs")) {
				return {
					items: [
						{
							id: 91,
							status: "paused_budget",
							events_created: 4,
						},
					],
				};
			}
			if (
				method === "POST" &&
				path.includes("/causal-propagation/runs/91/resume")
			) {
				return { run: { id: 91, status: "running", events_created: 5 } };
			}
			if (
				method === "POST" &&
				path.includes("/causal-propagation/runs/91/cancel")
			) {
				return { run: { id: 91, status: "cancelled", events_created: 5 } };
			}
			return { items: [] };
		});

		await act(async () => {
			root.render(
				<CausalTimelinePanel
					bookId="42"
					branchId={5}
					characters={[{ id: 1, name: "沈砚" }]}
				/>,
			);
		});
		await flush();

		// 1. 验证 causal-edges 透传 branch_id=5 且拉取 causal-invalidations 与 propagation runs
		expect(
			apiMock.mock.calls.some(
				([m, p]) =>
					m === "GET" && p.includes("/ledger/causal-edges?branch_id=5"),
			),
		).toBe(true);
		expect(
			apiMock.mock.calls.some(
				([m, p]) =>
					m === "GET" && p.includes("/branches/5/causal-invalidations"),
			),
		).toBe(true);
		expect(
			apiMock.mock.calls.some(
				([m, p]) =>
					m === "GET" && p.includes("/causal-propagation/runs?branch_id=5"),
			),
		).toBe(true);

		// 2. 验证 edge_type + 溯源信息
		const prov302 = host.querySelector('[data-causal-provenance="302"]');
		expect(prov302).toBeTruthy();
		expect(prov302.textContent).toContain("caused_by");
		expect(prov302.textContent).toContain("规则 #7");
		expect(prov302.textContent).toContain("必然后果");
		expect(prov302.textContent).toContain("沈砚");
		expect(prov302.textContent).toContain("wait_at_ford");

		// 3. 验证 IPOCL：自然事件不强制显示 actor_intentions，有意行动显示动机
		expect(
			host.querySelector('[data-event-agency="natural_event"]')?.textContent,
		).toContain("自然事件");
		expect(
			host.querySelector('[data-event-preconditions="301"]')?.textContent,
		).toContain("连日暴雨");
		expect(host.querySelector('[data-event-intentions="301"]')).toBeNull();
		expect(
			host.querySelector('[data-event-intentions="302"]')?.textContent,
		).toContain("保全货物");

		// 4. 验证分支因果失效徽章与 Resolve 消解交互
		const inv302 = host.querySelector('[data-invalidation-card="302"]');
		expect(inv302.getAttribute("data-invalidation-status")).toBe("invalidated");
		expect(inv302.textContent).toContain("缺失起因：#301");
		const inv303 = host.querySelector('[data-invalidation-card="303"]');
		expect(inv303.getAttribute("data-invalidation-status")).toBe(
			"supported_by_alternative_cause",
		);
		expect(inv303.textContent).toContain("存活替代原因：#299");

		await act(async () => {
			host.querySelector('[data-resolve-invalidation="302"]').click();
		});
		await flush();
		expect(
			apiMock.mock.calls.some(
				([m, p]) =>
					m === "POST" &&
					p.includes("/branches/5/causal-invalidations/302/resolve"),
			),
		).toBe(true);
		expect(
			host
				.querySelector('[data-invalidation-card="302"]')
				?.getAttribute("data-invalidation-status"),
		).toBe("resolved");

		// 5. 验证 paused_budget 连锁传播恢复与取消控制
		expect(host.querySelector('[data-prop-run-item="91"]')).toBeTruthy();
		await act(async () => {
			host.querySelector('[data-prop-run-resume="91"]').click();
		});
		await flush();
		expect(
			apiMock.mock.calls.some(
				([m, p]) =>
					m === "POST" && p.includes("/causal-propagation/runs/91/resume"),
			),
		).toBe(true);
		await act(async () => {
			host.querySelector('[data-prop-run-cancel="91"]').click();
		});
		await flush();
		expect(
			apiMock.mock.calls.some(
				([m, p]) =>
					m === "POST" && p.includes("/causal-propagation/runs/91/cancel"),
			),
		).toBe(true);
	});
});
