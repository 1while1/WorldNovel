// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppForTests } from "../lib/app-runtime.js";
import ScenesBranchesPanel from "./ScenesBranchesPanel.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let apiCalls;

function setInputValue(el, value) {
	Object.getOwnPropertyDescriptor(
		window.HTMLInputElement.prototype,
		"value",
	).set.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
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
});

describe("ScenesBranchesPanel（场景、时间线分支与双时态台账）", () => {
	it("加载场景/分支并支持新建分支、切换活跃分支与查询 /ledger/as-of 快照", async () => {
		const branches = [
			{
				id: 5,
				name: "雨夜突围分支",
				status: "active",
				description: "假设主角强行突围",
				delta_event_count: 2,
				tombstone_count: 0,
			},
		];

		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.endsWith("/chapters")) {
					return { chapters: [{ id: 1, title: "第一章 渡口" }] };
				}
				if (method === "GET" && path.includes("/characters")) {
					return { characters: [{ id: 1, name: "沈砚" }] };
				}
				if (method === "GET" && path.includes("/scenes")) {
					return {
						items: [
							{
								id: 21,
								chapter_id: 1,
								chapter_title: "第一章 渡口",
								title: "雨夜对峙",
								pov_character_name: "沈砚",
								story_time_order: 10,
								story_time_label: "第一夜",
							},
						],
					};
				}
				if (method === "GET" && path === "/api/books/7/branches") {
					return { items: [...branches] };
				}
				if (method === "POST" && path === "/api/books/7/branches") {
					const created = {
						id: 6,
						name: body.name,
						description: body.description,
						status: "active",
						delta_event_count: 0,
						tombstone_count: 0,
					};
					branches.push(created);
					return { branch: created };
				}
				if (method === "GET" && path.startsWith("/api/books/7/ledger/as-of")) {
					return {
						state: {
							book_id: 7,
							mode: path.includes("branch_id=5")
								? "branch_narrative"
								: "narrative",
							cutoff: { branch_id: path.includes("branch_id=5") ? 5 : null },
							event_count: 4,
							characters: [
								{
									id: 1,
									name: "沈砚",
									states: { 位置: { value: "北城渡口" } },
								},
							],
							relations: [],
							world_entities: [],
						},
					};
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(<ScenesBranchesPanel bookId="7" />);
		});
		await flush();

		expect(host.textContent).toContain("雨夜对峙");
		expect(host.textContent).toContain("雨夜突围分支");
		expect(host.textContent).toContain("北城渡口");

		// 切换活跃分支触发 /ledger/as-of?branch_id=5
		await act(async () => {
			host.querySelector('[data-branch-select="5"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "GET" &&
					c.path.includes("/api/books/7/ledger/as-of") &&
					c.path.includes("branch_id=5"),
			),
		).toBe(true);

		// 创建新分支
		await act(async () => {
			setInputValue(
				host.querySelector("[data-branch-name-input]"),
				"隐匿潜入分支",
			);
		});
		await act(async () => {
			host.querySelector("[data-branch-create]").click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/branches" &&
					c.body?.name === "隐匿潜入分支",
			),
		).toBe(true);
		const reviewLink = host.querySelector('[data-open-proposal-review="1"]');
		expect(reviewLink).not.toBeNull();
		expect(reviewLink.getAttribute("href")).toBe(
			"#/book/7/workbench/proposals?source_type=branch_promotion",
		);
	});

	it("支持分支作用域世界时钟、定时事件队列增删改期与分支跳时只读预览", async () => {
		const scheduled = [
			{
				id: 301,
				branch_id: 5,
				title: "商队抵达北城",
				due_story_time: 8,
				priority: 100,
				status: "pending",
				invalidation_reason: "",
			},
		];
		let clock = {
			current_story_time: 3,
			story_time_label: "第3日",
			status: "running",
			branch_id: 5,
		};

		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.endsWith("/chapters")) {
					return { chapters: [{ id: 1, title: "第一章" }] };
				}
				if (method === "GET" && path.includes("/characters")) {
					return { characters: [] };
				}
				if (method === "GET" && path.includes("/scenes")) {
					return { items: [] };
				}
				if (method === "GET" && path === "/api/books/7/branches") {
					return {
						items: [{ id: 5, name: "断桥分支", status: "active" }],
					};
				}
				if (method === "GET" && path.startsWith("/api/books/7/ledger/as-of")) {
					return { state: { mode: "narrative", event_count: 0 } };
				}
				if (method === "GET" && path.startsWith("/api/books/7/clock")) {
					return { clock };
				}
				if (
					method === "GET" &&
					path.startsWith("/api/books/7/scheduled-events")
				) {
					return { items: [...scheduled] };
				}
				if (method === "POST" && path === "/api/books/7/scheduled-events") {
					const created = {
						id: 302,
						branch_id: body.branch_id ?? null,
						title: body.title,
						due_story_time: body.due_story_time,
						priority: body.priority ?? 100,
						status: "pending",
					};
					scheduled.push(created);
					return { scheduled_event: created };
				}
				if (
					method === "POST" &&
					path === "/api/books/7/scheduled-events/301/reschedule"
				) {
					scheduled[0] = {
						...scheduled[0],
						due_story_time: body.due_story_time,
						status: "rescheduled",
					};
					return { scheduled_event: scheduled[0] };
				}
				if (
					method === "POST" &&
					path === "/api/books/7/scheduled-events/301/cancel"
				) {
					scheduled[0] = { ...scheduled[0], status: "cancelled" };
					return { scheduled_event: scheduled[0] };
				}
				if (
					method === "POST" &&
					path === "/api/books/7/branches/5/preview-skip"
				) {
					return {
						dry_run: true,
						branch_id: 5,
						from_story_time: 3,
						target_story_time: 13,
						triggered: [
							{ scheduled_event_id: 300, title: "商队出发", due_story_time: 3 },
						],
						rescheduled: [
							{
								scheduled_event_id: 303,
								title: "粮草补给",
								from_story_time: 7,
								rescheduled_to_time: 12,
								reason: "雨季延期",
							},
						],
						invalidated: [
							{
								scheduled_event_id: 301,
								title: "商队抵达北城",
								reason: "第6日道路封锁",
							},
						],
						unexecuted: [
							{
								scheduled_event_id: 304,
								title: "秋祭大典",
								due_story_time: 20,
							},
						],
					};
				}
				if (method === "POST" && path === "/api/books/7/clock/pause") {
					clock = { ...clock, status: "paused" };
					return { clock };
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(<ScenesBranchesPanel bookId="7" />);
		});
		await flush();

		// 切换到分支 #5
		await act(async () => {
			host.querySelector('[data-branch-select="5"]').click();
		});
		await flush();

		expect(
			host.querySelector('[data-branch-clock-readout="1"]')?.textContent,
		).toContain("T=3");
		expect(
			host.querySelector('[data-sched-event-item="301"]')?.textContent,
		).toContain("商队抵达北城");

		// 新增分支定时事件
		await act(async () => {
			setInputValue(
				host.querySelector('[data-sched-title-input="1"]'),
				"北桥封锁",
			);
			setInputValue(host.querySelector('[data-sched-due-input="1"]'), "6");
		});
		await act(async () => {
			host.querySelector('[data-sched-create="1"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/scheduled-events" &&
					c.body?.branch_id === 5 &&
					c.body?.title === "北桥封锁",
			),
		).toBe(true);

		// 改期定时事件 #301
		await act(async () => {
			setInputValue(
				host.querySelector('[data-sched-reschedule-input="301"]'),
				"11",
			);
		});
		await act(async () => {
			host.querySelector('[data-sched-reschedule="301"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/scheduled-events/301/reschedule" &&
					c.body?.branch_id === 5 &&
					c.body?.due_story_time === 11,
			),
		).toBe(true);

		// 取消定时事件 #301
		await act(async () => {
			host.querySelector('[data-sched-cancel="301"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/scheduled-events/301/cancel" &&
					c.body?.branch_id === 5,
			),
		).toBe(true);

		// 运行分支只读跳时预览，验证 4 类分类结果
		await act(async () => {
			host.querySelector('[data-preview-skip-run="1"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/branches/5/preview-skip",
			),
		).toBe(true);
		expect(
			host.querySelector('[data-preview-category="triggered"]')?.textContent,
		).toContain("商队出发");
		expect(
			host.querySelector('[data-preview-category="rescheduled"]')?.textContent,
		).toContain("粮草补给");
		expect(
			host.querySelector('[data-preview-category="invalidated"]')?.textContent,
		).toContain("第6日道路封锁");
		expect(
			host.querySelector('[data-preview-category="unexecuted"]')?.textContent,
		).toContain("秋祭大典");
	});
});
