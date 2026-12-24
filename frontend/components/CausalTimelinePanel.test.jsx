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
});
