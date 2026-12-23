// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppForTests } from "../lib/app-runtime.js";
import ConsistencyVerifierPanel from "./ConsistencyVerifierPanel.jsx";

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

describe("ConsistencyVerifierPanel（一致性核验与规范证据锚点）", () => {
	it("触发 /verify-consistency 展示 Tier 1/2 冲突并点击规范锚点解析底层证据", async () => {
		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.endsWith("/chapters")) {
					return { chapters: [{ id: 1, title: "第一章 渡口" }] };
				}
				if (method === "POST" && path === "/api/books/7/verify-consistency") {
					return {
						ok: false,
						blocked: true,
						summary: { total: 2, blocking: 1, high: 1, medium: 1, low: 0 },
						tier1: {
							findings: [
								{
									tier: 1,
									rule: "unique_item_owner",
									severity: "high",
									blocking: true,
									message: "青铜钥匙同时被两名角色持有",
									source_anchor: "world:3",
								},
							],
						},
						tier2: {
							findings: [
								{
									tier: 2,
									rule: "evidence_contradiction",
									severity: "medium",
									blocking: false,
									category: "character_state",
									message: "沈砚前文设定为左臂负伤，此处却双手拉弓",
									conflicting_quote: "沈砚双手拉满铁弓",
									source_anchor: "char:1:role",
									suggestion: "改为单手或交代伤势痊愈",
								},
							],
						},
						findings: [
							{
								tier: 1,
								rule: "unique_item_owner",
								severity: "high",
								blocking: true,
								message: "青铜钥匙同时被两名角色持有",
								source_anchor: "world:3",
							},
							{
								tier: 2,
								rule: "evidence_contradiction",
								severity: "medium",
								blocking: false,
								category: "character_state",
								message: "沈砚前文设定为左臂负伤，此处却双手拉弓",
								conflicting_quote: "沈砚双手拉满铁弓",
								source_anchor: "char:1:role",
								suggestion: "改为单手或交代伤势痊愈",
							},
						],
					};
				}
				if (
					method === "GET" &&
					path === "/api/books/7/evidence/anchors/char%3A1%3Arole"
				) {
					return {
						anchor: "char:1:role",
						type: "character",
						title: "人物 · 沈砚 · role",
						quote: "主角，左臂旧伤未愈",
						metadata: { characterId: 1, field: "role" },
						stale: false,
					};
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(<ConsistencyVerifierPanel bookId="7" />);
		});
		await flush();

		await act(async () => {
			setInputValue(
				host.querySelector("[data-verify-content]"),
				"沈砚双手拉满铁弓，瞄准渡口。",
			);
		});
		await act(async () => {
			host.querySelector("[data-verify-submit]").click();
		});
		await flush();

		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" && c.path === "/api/books/7/verify-consistency",
			),
		).toBe(true);
		expect(host.textContent).toContain("青铜钥匙同时被两名角色持有");
		expect(host.textContent).toContain("沈砚前文设定为左臂负伤");

		// 点击规范证据锚点 char:1:role 解析底层证据
		await act(async () => {
			host.querySelector('[data-evidence-anchor="char:1:role"]').click();
		});
		await flush();

		expect(
			apiCalls.some(
				(c) =>
					c.method === "GET" &&
					c.path === "/api/books/7/evidence/anchors/char%3A1%3Arole",
			),
		).toBe(true);
		expect(
			host.querySelector('[data-resolved-evidence="char:1:role"]').textContent,
		).toContain("主角，左臂旧伤未愈");
	});
});
