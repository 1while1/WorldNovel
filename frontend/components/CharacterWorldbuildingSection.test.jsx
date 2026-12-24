// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppForTests } from "../lib/app-runtime.js";
import CharacterWorldbuildingSection from "./CharacterWorldbuildingSection.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let apiCalls;
let toasts;

function setControlValue(el, value) {
	const proto =
		el.tagName === "TEXTAREA"
			? HTMLTextAreaElement.prototype
			: el.tagName === "SELECT"
				? HTMLSelectElement.prototype
				: HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
	setter.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

async function flush(n = 6) {
	for (let i = 0; i < n; i++) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

beforeEach(() => {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	apiCalls = [];
	toasts = [];
});

afterEach(() => {
	act(() => {
		root.unmount();
	});
	host.remove();
	setAppForTests(null);
	vi.restoreAllMocks();
});

describe("CharacterWorldbuildingSection（建世设定读写与跨会话心智摘要）", () => {
	it("加载建世设定（含秘密关系与初始认知）、保存 PUT 并回读，以及渲染跨会话心智摘要", async () => {
		let setupStore = {
			book_id: 7,
			character_id: 5,
			character_name: "沈守卫",
			personality: "谨守商会规矩，却重情义",
			traits: ["守信", "谨慎"],
			values: ["契约精神"],
			camp: "南岸商会",
			loyalty_target_id: 6,
			goals: [
				{
					item_id: "goal_1",
					title: "守住渡口账册",
					priority: 80,
					target_ref: "thread:2",
					abandon_condition: "商会解散",
					status: "active",
				},
			],
			resources: ["渡口通行令"],
			possession: ["渡口通行令"],
			capabilities: ["夜巡警戒"],
			constraints: ["不得擅离职守"],
			known: [{ id: 1, fact_key: "dock_curfew", belief_claim: "亥时宵禁" }],
			misbeliefs: [
				{ id: 2, fact_key: "friend_debt", belief_claim: "以为友人已还清债款" },
			],
			suspected: [],
			second_order_beliefs: [],
			relations: [
				{
					public_id: "rel-secret-1",
					endpoint_a: { id: 5, name: "沈守卫" },
					endpoint_b: { id: 8, name: "阿青" },
					relation_type: { label_from_focus: "暗中欠情" },
					strength: 5,
					secrecy: "secret",
				},
			],
		};

		const mentalFixture = {
			book_id: 7,
			character_id: 5,
			active_goals: [
				{
					item_id: "g1",
					title: "十日内偿还人情债",
					priority: 90,
					progress: 30,
				},
			],
			commitments: [
				{
					commitment_id: "c1",
					title: "第10日偿债承诺",
					counterparty_id: 8,
					due_condition: "第十日落日前",
					status: "active",
				},
			],
			emotions: [
				{
					item_id: "e1",
					emotional_state: "焦虑戒备",
					description: "担忧渡口封锁",
				},
			],
			inactive_items: [
				{
					entity_type: "goal",
					item_id: "g_old",
					title: "护送旧货船",
					status: "completed",
					auto_transition_reason: "target_thread_resolved",
				},
			],
			recent_revisions: [
				{
					id: 11,
					plan_id: "plan_debt",
					decision: "adjust",
					rationale: "渡口封闭，改走陆路筹款",
					evidence_refs: ["ev:dock_closed"],
				},
			],
		};

		setAppForTests({
			toast: (msg) => toasts.push(msg),
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.endsWith("/worldbuilding-setup")) {
					return setupStore;
				}
				if (method === "PUT" && path.endsWith("/worldbuilding-setup")) {
					setupStore = { ...setupStore, ...body };
					return setupStore;
				}
				if (method === "GET" && path.endsWith("/mental-state")) {
					return mentalFixture;
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(
				<CharacterWorldbuildingSection
					bookId={7}
					characterId={5}
					characters={[
						{ id: 5, name: "沈守卫" },
						{ id: 6, name: "商会会长" },
						{ id: 8, name: "阿青" },
					]}
				/>,
			);
		});
		await flush(8);

		// 1. 回读字段验证
		expect(host.querySelector('[data-wb-personality="1"]').value).toBe(
			"谨守商会规矩，却重情义",
		);
		expect(host.querySelector('[data-wb-camp="1"]').value).toBe("南岸商会");
		expect(host.querySelector('[data-wb-loyalty-target="1"]').value).toBe("6");
		// 作者完整视图展示秘密关系（不隐藏）
		expect(
			host.querySelector('[data-wb-relations-overview="1"]').textContent,
		).toContain("秘密关系");
		expect(
			host.querySelector('[data-wb-relations-overview="1"]').textContent,
		).toContain("阿青");
		// 初始认知与误解概览
		expect(
			host.querySelector('[data-wb-epistemic-overview="1"]').textContent,
		).toContain("以为友人已还清债款");

		// 2. 跨会话心智摘要验证
		const mentalBox = host.querySelector('[data-mental-state-summary="1"]');
		expect(mentalBox.textContent).toContain("十日内偿还人情债");
		expect(mentalBox.textContent).toContain("第10日偿债承诺");
		expect(mentalBox.textContent).toContain("焦虑戒备");
		expect(mentalBox.textContent).toContain("护送旧货船");
		expect(mentalBox.textContent).toContain("渡口封闭，改走陆路筹款");

		// 3. 修改忠诚对象与资源并保存 PUT + 回读
		await act(async () => {
			setControlValue(host.querySelector('[data-wb-loyalty-target="1"]'), "8");
			setControlValue(
				host.querySelector('[data-wb-resources="1"]'),
				"渡口通行令、五十两银票",
			);
		});
		await act(async () => {
			host.querySelector('[data-wb-save="1"]').click();
		});
		await flush(8);

		const putCall = apiCalls.find(
			(c) =>
				c.method === "PUT" &&
				c.path === "/api/books/7/characters/5/worldbuilding-setup",
		);
		expect(putCall).toBeTruthy();
		expect(putCall.body.loyalty_target_id).toBe(8);
		expect(putCall.body.resources).toEqual(["渡口通行令", "五十两银票"]);
		expect(putCall.body.goals).toHaveLength(1);
		expect(host.querySelector('[data-wb-notice="1"]').textContent).toContain(
			"已保存并完成回读",
		);
		// 保存后重新拉取 GET 回读
		const getCalls = apiCalls.filter(
			(c) =>
				c.method === "GET" &&
				c.path === "/api/books/7/characters/5/worldbuilding-setup",
		);
		expect(getCalls.length).toBeGreaterThanOrEqual(2);
	});
});
