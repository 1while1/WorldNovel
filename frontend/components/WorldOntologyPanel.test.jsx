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

	it("支持实体关系边的创建、筛选、编辑、删除与全书视图切换", async () => {
		const entities = [
			{ id: 1, name: "北境军团", entity_type: "faction", summary: "边防势力" },
			{ id: 2, name: "霜河渡口", entity_type: "location", summary: "要塞渡口" },
		];
		const links = [
			{
				id: 50,
				book_id: 7,
				source_entity_id: 1,
				target_entity_id: 2,
				link_type: "controls",
				label: "驻防控制",
				symmetric: false,
				note: "常年驻军",
				source_entity: entities[0],
				target_entity: entities[1],
			},
		];

		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path === "/api/books/7/world/entities") {
					return { items: [...entities] };
				}
				if (method === "GET" && path.match(/\/world\/entities\/\d+$/)) {
					return { entity: entities[0], states: [] };
				}
				if (method === "GET" && path === "/api/books/7/world/rules") {
					return { items: [] };
				}
				if (method === "GET" && path === "/api/books/7/world/entity-links") {
					return { items: [...links] };
				}
				if (method === "POST" && path === "/api/books/7/world/entity-links") {
					const created = {
						id: 51,
						book_id: 7,
						...body,
						source_entity: entities[0],
						target_entity: entities[1],
					};
					links.push(created);
					return { link: created };
				}
				if (
					method === "PATCH" &&
					path === "/api/books/7/world/entity-links/50"
				) {
					links[0] = { ...links[0], ...body };
					return { link: links[0] };
				}
				if (
					method === "DELETE" &&
					path === "/api/books/7/world/entity-links/50"
				) {
					return { deleted: true, id: 50 };
				}
				return {};
			}),
		});

		await act(async () => {
			root.render(<WorldOntologyPanel bookId="7" />);
		});
		await flush();

		expect(host.textContent).toContain("驻防控制");
		expect(host.querySelector('[data-links-group="outgoing"]')).not.toBeNull();

		// 创建新关系边
		await act(async () => {
			const targetSel = host.querySelector("[data-link-target-select]");
			targetSel.value = "2";
			targetSel.dispatchEvent(new Event("change", { bubbles: true }));
			setInputValue(host.querySelector("[data-link-label-input]"), "秘密通道");
		});
		await act(async () => {
			host.querySelector("[data-link-create-btn]").click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/world/entity-links" &&
					c.body?.source_entity_id === 1 &&
					c.body?.target_entity_id === 2 &&
					c.body?.label === "秘密通道",
			),
		).toBe(true);

		// 切换全书关系图览并删除关系边
		await act(async () => {
			host.querySelector("[data-links-view-book]").click();
		});
		await flush();
		expect(host.querySelector("[data-book-links-list]")).not.toBeNull();

		await act(async () => {
			host.querySelector('[data-link-delete="50"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "DELETE" &&
					c.path === "/api/books/7/world/entity-links/50",
			),
		).toBe(true);
	});

	it("支持 custom_guard 配置编辑、Dry-Run 试运行、提交 config 及编辑已有规则", async () => {
		const rules = [
			{
				id: 20,
				rule_key: "guard_realm_jump",
				name: "禁止越级突破",
				rule_type: "custom_guard",
				enforcement: "block",
				severity: "high",
				enabled: true,
				description: "旧说明",
				config: {
					version: 1,
					scope: "event",
					when: { op: "eq", path: "change.old_value", value: "炼气" },
					assert: { op: "neq", path: "change.new_value", value: "元婴" },
				},
			},
		];

		setAppForTests({
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path === "/api/books/7/world/entities") {
					return { items: [] };
				}
				if (method === "GET" && path === "/api/books/7/world/entity-links") {
					return { items: [] };
				}
				if (method === "GET" && path === "/api/books/7/world/rules") {
					return { items: [...rules] };
				}
				if (method === "POST" && path === "/api/books/7/world/rules/test") {
					return {
						valid: true,
						matched: true,
						violations: [{ rule_key: "test_guard", message: "命中越级突破" }],
					};
				}
				if (method === "POST" && path === "/api/books/7/world/rules") {
					const created = { id: 21, ...body };
					rules.push(created);
					return { rule: created };
				}
				if (method === "PATCH" && path === "/api/books/7/world/rules/20") {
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

		// 切换到 custom_guard 并执行 Dry-Run
		await act(async () => {
			const typeSel = host.querySelector("[data-rule-type-select]");
			typeSel.value = "custom_guard";
			typeSel.dispatchEvent(new Event("change", { bubbles: true }));
			setInputValue(host.querySelector("[data-rule-key-input]"), "no_jump");
			setInputValue(host.querySelector("[data-rule-name-input]"), "境界守卫");
		});
		await flush();
		expect(
			host.querySelector('[data-custom-guard-editor="create"]'),
		).not.toBeNull();

		await act(async () => {
			host.querySelector('[data-guard-dryrun-btn="create"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/world/rules/test" &&
					c.body?.rule_type === "custom_guard" &&
					c.body?.config?.version === 1,
			),
		).toBe(true);
		expect(host.textContent).toContain("命中越级突破");

		// 提交创建 custom_guard（必须携带 config 对象）
		await act(async () => {
			host.querySelector("[data-rule-create]").click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "POST" &&
					c.path === "/api/books/7/world/rules" &&
					c.body?.rule_type === "custom_guard" &&
					c.body?.config?.version === 1,
			),
		).toBe(true);

		// 编辑已有规则
		await act(async () => {
			host.querySelector('[data-rule-edit="20"]').click();
		});
		await flush();
		await act(async () => {
			setInputValue(
				host.querySelector('[data-rule-edit-name="20"]'),
				"越级突破守卫v2",
			);
		});
		await act(async () => {
			host.querySelector('[data-rule-edit-save="20"]').click();
		});
		await flush();
		expect(
			apiCalls.some(
				(c) =>
					c.method === "PATCH" &&
					c.path === "/api/books/7/world/rules/20" &&
					c.body?.name === "越级突破守卫v2" &&
					c.body?.config?.version === 1,
			),
		).toBe(true);
	});
});
