import { describe, expect, it } from "vitest";
import {
	deriveEvidenceAnchor,
	detectProposalConflicts,
	getProposalDomains,
	groupProposals,
	resolveChangeSubject,
	resolveWitnessList,
	sortProposalsForBatchAccept,
} from "./proposal-review.js";

describe("proposal-review pure helpers", () => {
	const lookups = {
		charNames: { 1: "林晚", 2: "沈砚" },
		entityNames: { 9: "青铜古钥" },
		threadNames: { 15: "北城失踪案" },
	};

	it("resolves subjects strictly by domain without mislabeling non-character entities as 人物#<id>", () => {
		expect(
			resolveChangeSubject(
				{ change_kind: "character_state", subject_ref: 1 },
				lookups,
			),
		).toBe("林晚");
		expect(
			resolveChangeSubject(
				{ change_kind: "character_state", subject_ref: 99 },
				lookups,
			),
		).toBe("人物#99");
		expect(
			resolveChangeSubject(
				{ change_kind: "world_entity_state", subject_ref: 9 },
				lookups,
			),
		).toBe("青铜古钥");
		expect(
			resolveChangeSubject(
				{ change_kind: "world_entity_state", subject_ref: 42 },
				lookups,
			),
		).toBe("实体#42");
		expect(
			resolveChangeSubject(
				{ change_kind: "thread_transition", subject_ref: 15 },
				lookups,
			),
		).toBe("北城失踪案");
		expect(
			resolveChangeSubject(
				{ change_kind: "thread_transition", subject_ref: 77 },
				lookups,
			),
		).toBe("故事线#77");
		expect(
			resolveChangeSubject(
				{ change_kind: "plot_event", subject_ref: 33 },
				lookups,
			),
		).toBe("剧情事件");
		expect(
			resolveChangeSubject(
				{ change_kind: "relation", subject_ref: 0 },
				lookups,
			),
		).toBe("关系");
	});

	it("extracts ontology domains, witnesses, and evidence anchor", () => {
		const proposal = {
			id: 10,
			chapter_id: 5,
			source_quote: "林晚收起青铜古钥，低声道出北城密道。",
			changes: [
				{
					change_kind: "character_state",
					subject_ref: 1,
					field_key: "location",
				},
				{ change_kind: "relation", subject_ref: 0, field_key: "trust" },
				{
					change_kind: "world_entity_state",
					subject_ref: 9,
					field_key: "holder",
				},
				{
					change_kind: "thread_transition",
					subject_ref: 15,
					field_key: "status",
				},
				{ change_kind: "plot_event", subject_ref: 1, field_key: "outcome" },
			],
			witnesses: [{ character_id: 2, witness_role: "direct" }],
			belief_changes: [
				{ character_id: 2, fact_key: "key_owner", status: "known" },
			],
			causal_edges: [{ from_ref: "proposal:9", relation: "causes" }],
		};

		const domains = getProposalDomains(proposal);
		expect(domains).toEqual([
			"character_state",
			"relation",
			"world_entity_state",
			"thread_transition",
			"plot_event",
		]);

		const witnesses = resolveWitnessList(proposal, lookups.charNames);
		expect(witnesses).toEqual([
			{
				character_id: 2,
				name: "沈砚",
				role: "亲历",
				note: "",
			},
		]);

		const anchor = deriveEvidenceAnchor(proposal);
		expect(anchor).toBe("ch:5:p0");
	});

	it("detects field-level conflicts and groups proposals", () => {
		const items = [
			{
				id: 1,
				chapter_id: 3,
				chapter_title: "第三章",
				source_type: "backfill",
				changes: [
					{
						change_kind: "world_entity_state",
						subject_ref: 9,
						field_key: "holder",
						new_value: "林晚",
					},
				],
			},
			{
				id: 2,
				chapter_id: 3,
				chapter_title: "第三章",
				source_type: "simulation",
				changes: [
					{
						change_kind: "world_entity_state",
						subject_ref: 9,
						field_key: "holder",
						new_value: "沈砚",
					},
				],
			},
		];

		const { conflictsByProposal } = detectProposalConflicts(items);
		expect(conflictsByProposal.get(1)).toEqual([
			{ fieldKey: "world_entity_state:9:holder", otherIds: [2] },
		]);
		expect(conflictsByProposal.get(2)).toEqual([
			{ fieldKey: "world_entity_state:9:holder", otherIds: [1] },
		]);

		const grouped = groupProposals(items, "chapter");
		expect(grouped).toHaveLength(1);
		expect(grouped[0].label).toBe("第三章");
		expect(grouped[0].items).toHaveLength(2);
	});

	it("topologically sorts proposals for batch accept with causal edges, sequential field transitions, and cycle safety", () => {
		const p3 = {
			id: 30,
			chapter_id: 2,
			story_time_order: 20,
			causal_edges: [{ from_ref: "proposal:20", relation: "causes" }],
			changes: [
				{
					change_kind: "world_entity_state",
					subject_ref: 9,
					field_key: "holder",
					old_value: "林晚",
					new_value: "沈砚",
				},
			],
		};
		const p2 = {
			id: 20,
			chapter_id: 2,
			story_time_order: 10,
			changes: [
				{
					change_kind: "world_entity_state",
					subject_ref: 9,
					field_key: "holder",
					old_value: "无人",
					new_value: "林晚",
				},
			],
		};
		const p1 = {
			id: 10,
			chapter_id: 1,
			story_time_order: 5,
			suggested_scene: { title: "雨夜渡口" },
			changes: [
				{ change_kind: "plot_event", subject_ref: 0, field_key: "event" },
			],
		};

		const sorted = sortProposalsForBatchAccept([p3, p2, p1]);
		expect(sorted.map((p) => p.id)).toEqual([10, 20, 30]);

		// Cycle safety: mutual causal edges must not drop any proposals
		const cycleA = {
			id: 101,
			chapter_id: 1,
			causal_edges: [{ from_ref: "proposal:102" }],
			changes: [],
		};
		const cycleB = {
			id: 102,
			chapter_id: 2,
			causal_edges: [{ from_ref: "proposal:101" }],
			changes: [],
		};
		const cycleSorted = sortProposalsForBatchAccept([cycleB, cycleA]);
		expect(cycleSorted.map((p) => p.id)).toEqual([101, 102]);
	});
});
