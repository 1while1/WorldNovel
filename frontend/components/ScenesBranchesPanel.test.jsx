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
});
