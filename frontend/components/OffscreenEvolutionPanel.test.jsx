// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppForTests } from "../lib/app-runtime.js";
import OffscreenEvolutionPanel from "./OffscreenEvolutionPanel.jsx";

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

async function flush(n = 8) {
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
});

afterEach(() => {
	act(() => {
		root.unmount();
	});
	host.remove();
	setAppForTests(null);
	vi.restoreAllMocks();
});

describe("OffscreenEvolutionPanel（#71 离场势力分级、线索发现与 A/B 对照）", () => {
	it("支持配置势力分级、触发离场推进、主角回场线索发现及 A/B 成本对照", async () => {
		const profiles = [];
		const events = [
			{
				id: 301,
				actor_type: "faction",
				actor_id: 21,
				occurred_day: 12,
				visibility: "clue_only",
				summary: "盐帮在北门低价囤积军粮",
			},
		];
		const clues = [
			{
				id: 401,
				offscreen_event_id: 301,
				clue_text: "北门粮铺空仓且挂出盐帮新旗号",
				discovered_by: [],
			},
		];

		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.includes("/world/entities")) {
					return {
						items: [
							{ id: 21, name: "盐帮", entity_type: "faction" },
							{ id: 31, name: "北门渡口", entity_type: "location" },
						],
					};
				}
				if (method === "GET" && path.includes("/offscreen/profiles")) {
					return { items: profiles };
				}
				if (method === "PUT" && path.includes("/offscreen/profiles")) {
					const created = { id: 501, ...body, last_tick_day: 0 };
					profiles.push(created);
					return { profile: created };
				}
				if (method === "GET" && path.includes("/offscreen/watermarks")) {
					return {
						items: [
							{
								scope_key: "default",
								last_processed_day: 30,
								last_event_id: 301,
							},
						],
					};
				}
				if (method === "GET" && path.includes("/offscreen/events")) {
					return { items: events };
				}
				if (method === "GET" && path.includes("/offscreen/clues")) {
					return { items: clues };
				}
				if (method === "POST" && path.includes("/offscreen/run")) {
					return {
						from_day: body.fromDay,
						to_day: body.toDay,
						events,
						clues,
						llm_calls: 6,
						estimated_cost_usd: 0.012,
						skipped_by_watermark: false,
					};
				}
				if (method === "POST" && path.includes("/offscreen/discover")) {
					clues[0].discovered_by = [body.characterId];
					return {
						character_id: body.characterId,
						discovered_count: 1,
						clues,
					};
				}
				if (method === "POST" && path.includes("/offscreen/compare")) {
					return {
						enabled: {
							event_count: 5,
							clue_count: 3,
							llm_calls: 6,
							estimated_cost_usd: 0.012,
						},
						disabled: {
							event_count: 0,
							clue_count: 0,
							llm_calls: 0,
							estimated_cost_usd: 0,
						},
						delta: {
							event_count_diff: 5,
							clue_count_diff: 3,
							llm_calls_diff: 6,
							estimated_cost_usd_diff: 0.012,
						},
					};
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(
				<OffscreenEvolutionPanel
					bookId={7}
					characters={[{ id: 1, name: "沈砚" }]}
					branchId=""
				/>,
			);
		});
		await flush();

		// 展开工作台
		await act(async () => {
			host.querySelector('[data-offscreen-toggle="1"]').click();
		});
		await flush();

		// 1. 保存势力分级 primary
		await act(async () => {
			setInputValue(host.querySelector('[data-offscreen-tier="1"]'), "primary");
			setInputValue(
				host.querySelector('[data-offscreen-plans="1"]'),
				"囤积军粮\n控制漕运",
			);
		});
		await act(async () => {
			host.querySelector('[data-offscreen-save-profile="1"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "PUT" &&
					c.path === "/api/books/7/offscreen/profiles" &&
					c.body?.importance_tier === "primary" &&
					c.body?.actor_id === 21,
			),
		).toBe(true);

		// 2. 触发离场推进
		await act(async () => {
			host.querySelector('[data-offscreen-run-btn="1"]').click();
		});
		await flush();
		expect(
			host.querySelector('[data-offscreen-run-result="1"]')?.textContent,
		).toContain("LLM 调用：6");

		// 3. 运行 A/B 对照
		await act(async () => {
			host.querySelector('[data-offscreen-compare-btn="1"]').click();
		});
		await flush();
		const abBox = host.querySelector('[data-offscreen-compare-result="1"]');
		expect(abBox?.textContent).toContain("开启后台演化");
		expect(abBox?.textContent).toContain("新增事件：+5");

		// 4. 主角回场发现线索
		await act(async () => {
			host.querySelector('[data-offscreen-discover-btn="1"]').click();
		});
		await flush();
		expect(
			host.querySelector('[data-offscreen-discover-result="1"]')?.textContent,
		).toContain("发现 1 条线索");
	});
});
