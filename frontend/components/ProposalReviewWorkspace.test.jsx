// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppForTests } from "../lib/app-runtime.js";
import ProposalReviewWorkspace from "./ProposalReviewWorkspace.jsx";

describe("ProposalReviewWorkspace", () => {
	let host;
	let root;
	let apiCalls;
	let toasts;
	let proposalsFixture;
	let staleFixture;
	let chaptersFixture;
	let nextAcceptError;
	let nextBatchResult;

	beforeEach(() => {
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
		apiCalls = [];
		toasts = [];
		nextAcceptError = null;
		nextBatchResult = null;
		window.location.hash = "#/book/7/workbench/proposals";

		chaptersFixture = {
			12: {
				id: 12,
				title: "第十二章·渡口",
				content: "雨夜渡口，林晚握紧了那把青铜古钥，北城失踪案骤然明朗。",
			},
		};

		proposalsFixture = [
			{
				id: 101,
				book_id: 7,
				chapter_id: 12,
				chapter_title: "第十二章·渡口",
				title: "青铜古钥易主与伏笔推进",
				summary: "林晚接过古钥并触发北城线索",
				source_type: "chapter_extract",
				source_quote: "林晚握紧了那把青铜古钥",
				status: "pending",
				revision: 2,
				confidence: 0.92,
				impact: "high",
				scene_id: 3,
				story_time_order: 10,
				story_time_label: "第三夜",
				witnesses: [{ character_id: 2, role: "direct" }],
				belief_changes: [
					{ character_id: 2, fact_key: "key_holder", status: "known" },
				],
				causal_edges: [],
				changes: [
					{
						change_kind: "world_entity_state",
						subject_ref: 9,
						field_key: "holder",
						old_value: "无人",
						new_value: "林晚",
					},
					{
						change_kind: "thread_transition",
						subject_ref: 15,
						field_key: "status",
						old_value: "open",
						new_value: "advanced",
					},
					{
						change_kind: "plot_event",
						subject_ref: 0,
						field_key: "milestone",
						old_value: "",
						new_value: "渡口接钥",
					},
				],
			},
			{
				id: 102,
				book_id: 7,
				chapter_id: 12,
				chapter_title: "第十二章·渡口",
				title: "沈砚得知古钥下落",
				summary: "承接渡口接钥事件",
				source_type: "simulation",
				status: "pending",
				revision: 1,
				story_time_order: 20,
				causal_edges: [{ from_ref: "proposal:101", relation: "causes" }],
				changes: [
					{
						change_kind: "character_state",
						subject_ref: 2,
						field_key: "alert",
						old_value: "低",
						new_value: "高",
					},
				],
			},
		];

		staleFixture = [
			{
				id: 201,
				book_id: 7,
				chapter_id: 12,
				chapter_title: "第十二章·渡口",
				title: "旧版正文提案",
				summary: "章节已重写导致失效",
				source_type: "backfill",
				source_job_id: "job-stale-1",
				status: "stale",
				stale_reason: "正文已被重新编辑",
				revision: 1,
				changes: [],
			},
		];

		setAppForTests({
			toast: (msg) => toasts.push(String(msg)),
			api: vi.fn(async (method, path, body) => {
				apiCalls.push({ method, path, body });
				if (method === "GET" && path.includes("/characters?limit=200")) {
					return {
						characters: [
							{ id: 1, name: "林晚" },
							{ id: 2, name: "沈砚" },
						],
					};
				}
				if (method === "GET" && path.includes("/world/entities")) {
					return { items: [{ id: 9, name: "青铜古钥" }] };
				}
				if (method === "GET" && path.includes("/ledger/threads")) {
					return { items: [{ id: 15, title: "北城失踪案" }] };
				}
				if (method === "GET" && path.includes("/chapters/12")) {
					return { chapter: chaptersFixture[12] };
				}
				if (method === "GET" && path.includes("/chapters")) {
					return { chapters: [chaptersFixture[12]] };
				}
				if (method === "GET" && path.includes("/ledger/proposals?")) {
					const isStale = path.includes("status=stale");
					const list = isStale ? staleFixture : proposalsFixture;
					return { items: list, total: list.length };
				}
				if (method === "POST" && path.endsWith("/verify")) {
					return {
						valid: false,
						violations: [
							{ rule_key: "unique_item_owner", message: "唯一道具冲突" },
						],
					};
				}
				if (method === "POST" && path.endsWith("/accept")) {
					if (nextAcceptError) {
						const err = nextAcceptError;
						nextAcceptError = null;
						throw err;
					}
					return { ok: true };
				}
				if (method === "PATCH" && /\/ledger\/proposals\/\d+$/.test(path)) {
					return { ok: true, proposal: { ...proposalsFixture[0], ...body } };
				}
				if (method === "POST" && path.endsWith("/merge")) {
					return { ok: true };
				}
				if (method === "POST" && path.endsWith("/batch-review")) {
					if (nextBatchResult) return nextBatchResult;
					return {
						results: (body?.ids || []).map((id) => ({ id, ok: true })),
					};
				}
				if (method === "POST" && path.endsWith("/extract-proposals")) {
					return { ok: true, created_count: 1 };
				}
				if (method === "POST" && path.endsWith("/reject-by-job")) {
					return { ok: true, rejected: 1 };
				}
				return { ok: true };
			}),
		});
	});

	afterEach(async () => {
		await act(async () => {
			root.unmount();
		});
		host.remove();
		setAppForTests(null);
	});

	async function mountWorkspace(props = {}) {
		await act(async () => {
			root.render(<ProposalReviewWorkspace bookId={7} {...props} />);
		});
	}

	it("renders full-ontology cards with single 4-column diff table and zero ul.proposal-changes", async () => {
		await mountWorkspace();

		const card = host.querySelector('[data-proposal-id="101"]');
		expect(card).not.toBeNull();
		// No legacy duplicate ul.proposal-changes
		expect(card.querySelector("ul.proposal-changes")).toBeNull();
		// Single 4-column diff table
		const rows = card.querySelectorAll(".proposal-diff-table tbody tr");
		expect(rows.length).toBe(3);
		// Domain-safe subject names (no 人物#9 / 人物#15)
		expect(rows[0].textContent).toContain("青铜古钥");
		expect(rows[0].textContent).not.toContain("人物#9");
		expect(rows[1].textContent).toContain("北城失踪案");
		expect(rows[1].textContent).not.toContain("人物#15");
		// Witnesses, belief changes, confidence, bi-temporal metadata
		expect(card.querySelector('[data-witnesses="1"]').textContent).toContain(
			"沈砚",
		);
		expect(
			card.querySelector('[data-belief-changes="1"]').textContent,
		).toContain("key_holder");
		expect(card.querySelector('[data-confidence="1"]').textContent).toBe(
			"置信度 92%",
		);
		expect(
			card.querySelector('[data-bitemporal-meta="1"]').textContent,
		).toContain("第三夜");
	});

	it("supports inline edit drawer (PATCH) and merge drawer (POST /merge)", async () => {
		await mountWorkspace();

		await act(async () => {
			host.querySelector('[data-edit="101"]').click();
		});
		const titleInput = host.querySelector('[data-edit-title="1"]');
		expect(titleInput).not.toBeNull();
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			).set;
			setter.call(titleInput, "更新后的古钥易主标题");
			titleInput.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			host
				.querySelector('[data-edit-form="1"]')
				.dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				);
		});

		const patchCall = apiCalls.find((c) => c.method === "PATCH");
		expect(patchCall).toBeTruthy();
		expect(patchCall.path).toBe("/api/books/7/ledger/proposals/101");
		expect(patchCall.body.expected_revision).toBe(2);

		// Open merge drawer
		await act(async () => {
			host.querySelector('[data-merge="101"]').click();
		});
		await act(async () => {
			host
				.querySelector('[data-merge-form="1"]')
				.dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				);
		});
		const mergeCall = apiCalls.find((c) => c.path.endsWith("/merge"));
		expect(mergeCall).toBeTruthy();
		expect(mergeCall.body.target_proposal_id).toBe(102);
	});

	it("verifies clickable evidence anchor and handles 409 CONSISTENCY_VIOLATION retcon + 409 SOURCE_CHANGED recovery", async () => {
		await mountWorkspace();

		// Evidence anchor click verifies against chapter content
		await act(async () => {
			host.querySelector("[data-evidence-anchor]").click();
		});
		expect(
			host.querySelector('[data-resolved-anchor="101"]').textContent,
		).toContain("原文有效");

		// 409 CONSISTENCY_VIOLATION -> opens retcon drawer -> confirms with allow_retcon
		const consErr = new Error("一致性冲突");
		consErr.status = 409;
		consErr.code = "CONSISTENCY_VIOLATION";
		consErr.violations = [
			{ rule_key: "unique_item_owner", message: "古钥已被他人持有" },
		];
		nextAcceptError = consErr;

		await act(async () => {
			host.querySelector('[data-accept="101"]').click();
		});
		expect(host.querySelector('[data-retcon-dialog="1"]')).not.toBeNull();
		const reasonInput = host.querySelector('[data-retcon-reason="1"]');
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			).set;
			setter.call(reasonInput, "作者确认设定覆写");
			reasonInput.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			host.querySelector('[data-retcon-confirm="1"]').click();
		});
		const retconCall = apiCalls
			.filter((c) => c.path.endsWith("/101/accept"))
			.at(-1);
		expect(retconCall.body.allow_retcon).toBe(true);
		expect(retconCall.body.retcon_reason).toBe("作者确认设定覆写");

		// 409 SOURCE_CHANGED -> opens source changed recovery banner
		const srcErr = new Error("章节正文已改动");
		srcErr.status = 409;
		srcErr.code = "SOURCE_CHANGED";
		nextAcceptError = srcErr;
		await act(async () => {
			host.querySelector('[data-accept="101"]').click();
		});
		expect(
			host.querySelector('[data-source-changed-dialog="1"]'),
		).not.toBeNull();
		await act(async () => {
			host.querySelector('[data-source-reextract="1"]').click();
		});
		expect(
			apiCalls.some((c) => c.path.endsWith("/chapters/12/extract-proposals")),
		).toBe(true);
	});

	it("sorts batch accept topologically, persists per-item batch error panel, and supports Stale Review tab", async () => {
		nextBatchResult = {
			results: [
				{ id: 101, ok: true },
				{ id: 102, ok: false, error: "版本号过期", code: "CONFLICT" },
			],
		};
		await mountWorkspace();

		// Select in reverse order (102 then 101)
		await act(async () => {
			host.querySelector('[data-select-proposal="102"]').click();
			host.querySelector('[data-select-proposal="101"]').click();
		});
		await act(async () => {
			host.querySelector('[data-batch-accept="1"]').click();
		});

		const batchCall = apiCalls.find((c) => c.path.endsWith("/batch-review"));
		expect(batchCall).toBeTruthy();
		// Proposal 102 depends on proposal:101, so topological order must be [101, 102]
		expect(batchCall.body.proposal_ids).toEqual([101, 102]);

		// Persistent per-item batch error panel remains visible
		const errPanel = host.querySelector('[data-batch-errors="1"]');
		expect(errPanel).not.toBeNull();
		expect(errPanel.textContent).toContain("#102");
		expect(errPanel.textContent).toContain("版本号过期");

		// Switch to Stale Review tab
		await act(async () => {
			host.querySelector('[data-review-tab="stale"]').click();
		});
		expect(host.querySelector('[data-proposal-id="201"]')).not.toBeNull();
		expect(host.textContent).toContain("章节已重写导致失效");
		await act(async () => {
			host.querySelector('[data-reextract="201"]').click();
		});
		expect(
			apiCalls.some((c) => c.path.endsWith("/chapters/12/extract-proposals")),
		).toBe(true);
	});
});
