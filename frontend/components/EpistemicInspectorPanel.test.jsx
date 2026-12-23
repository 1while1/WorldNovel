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
			: window.HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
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

describe("EpistemicInspectorPanel（视角认知与保密边界）", () => {
	it("展示知识矩阵、支持揭示秘密事实与视角泄密检查", async () => {
		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (
					method === "GET" &&
					path.startsWith("/api/books/7/epistemic/matrix")
				) {
					return {
						book_id: 7,
						characters: [
							{ id: 1, name: "沈砚" },
							{ id: 2, name: "林岚" },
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
									1: { character_id: 1, status: "known", belief_id: 10 },
									2: { character_id: 2, status: "unknown", belief_id: null },
								},
							},
						],
					};
				}
				if (method === "POST" && path === "/api/books/7/epistemic/reveal") {
					return { witness: null, belief: { id: 11, status: "known" } };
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
							{ factId: "relation:rel_secret_1", reason: "提及暗中盟约" },
						],
					};
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(<EpistemicInspectorPanel bookId="7" />);
		});
		await flush();

		expect(host.textContent).toContain("沈砚 ↔ 巡防统领（暗中盟约）");
		expect(
			host.querySelector('[data-matrix-cell="relation:rel_secret_1:2"]')
				.textContent,
		).toContain("未知");

		// 向林岚揭示该秘密
		await act(async () => {
			host
				.querySelector('[data-reveal-cell="relation:rel_secret_1:2"]')
				.click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/epistemic/reveal" &&
					c.body?.character_id === 2,
			),
		).toBe(true);

		// 执行视角泄密检查
		await act(async () => {
			setInputValue(
				host.querySelector("[data-disclosure-text]"),
				"林岚低声说道：我知道你和巡防统领有暗中盟约。",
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
					c.path === "/api/books/7/epistemic/disclosure-check",
			),
		).toBe(true);
		expect(
			host.querySelector("[data-disclosure-result]").textContent,
		).toContain("触发视角保密门禁");
		expect(
			host.querySelector("[data-disclosure-result]").textContent,
		).toContain("relation:rel_secret_1");
	});
});
