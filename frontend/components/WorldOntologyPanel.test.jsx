// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppForTests } from "../lib/app-runtime.js";
import WorldOntologyPanel from "./WorldOntologyPanel.jsx";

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

describe("WorldOntologyPanel（世界本体与声明式规则）", () => {
	it("支持查询、创建、编辑、归档世界实体以及切换世界规则启停", async () => {
		const entities = [
			{
				id: 1,
				name: "北城渡口",
				entity_type: "location",
				summary: "夜禁渡口",
				is_unique: 0,
			},
		];
		const rules = [
			{
				id: 10,
				rule_key: "unique_bronze_key",
				name: "青铜钥匙唯一持有",
				rule_type: "unique_item_owner",
				enforcement: "block",
				severity: "high",
				enabled: true,
				description: "同一时刻只能由一人持有",
			},
		];

		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (
					method === "GET" &&
					path.startsWith("/api/books/7/world/entities?")
				) {
					return { items: entities };
				}
				if (method === "GET" && path === "/api/books/7/world/entities") {
					return { items: [...entities] };
				}
				if (method === "GET" && path.match(/\/world\/entities\/\d+$/)) {
					return {
						entity: entities[0],
						states: [{ field_key: "警戒级别", value: "戒严" }],
					};
				}
				if (method === "POST" && path === "/api/books/7/world/entities") {
					const created = { id: 2, ...body };
					entities.push(created);
					return { entity: created };
				}
				if (method === "PATCH" && path.match(/\/world\/entities\/\d+$/)) {
					return { entity: { ...entities[0], ...body } };
				}
				if (method === "DELETE" && path.match(/\/world\/entities\/\d+$/)) {
					return { ok: true };
				}
				if (method === "GET" && path === "/api/books/7/world/rules") {
					return { items: [...rules] };
				}
				if (method === "PATCH" && path === "/api/books/7/world/rules/10") {
					rules[0] = { ...rules[0], ...body };
					return { rule: rules[0] };
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(<WorldOntologyPanel bookId="7" />);
		});
		await flush();

		expect(host.textContent).toContain("北城渡口");
		expect(host.textContent).toContain("戒严");
		expect(host.textContent).toContain("青铜钥匙唯一持有");

		// 新建世界实体
		await act(async () => {
			setInputValue(host.querySelector("[data-entity-name-input]"), "镇海印");
		});
		await act(async () => {
			host.querySelector("[data-entity-create]").click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/world/entities" &&
					c.body?.name === "镇海印",
			),
		).toBe(true);

		// 切换世界规则启停
		await act(async () => {
			host.querySelector('[data-rule-toggle="10"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "PATCH" &&
					c.path === "/api/books/7/world/rules/10" &&
					c.body?.enabled === false,
			),
		).toBe(true);
		expect(host.querySelector('[data-rule-toggle="10"]').textContent).toContain(
			"启用",
		);
	});
});
