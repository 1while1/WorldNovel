// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppForTests } from "./app-runtime.js";
import {
	acceptProposal,
	advanceWorldClock,
	batchReviewProposals,
	branchSimulationFromCheckpoint,
	cancelBackfill,
	cancelCausalPropagationRun,
	cancelScheduledEvent,
	checkDisclosure,
	compareOffscreenEvolution,
	compareTransmissionAblation,
	correctBelief,
	createScheduledEvent,
	createWorldEntityLink,
	decayBeliefSalience,
	deleteBelief,
	deleteWitness,
	deleteWorldEntityLink,
	diffSimulationInputs,
	discoverOffscreenClues,
	exportSimulationRender,
	extractChapterProposals,
	getBackfillStatus,
	getBeliefSalience,
	getCausalPropagationRun,
	getCharacterMentalState,
	getCharacterWorldbuildingSetup,
	getDirectionalTrust,
	getDramaticIrony,
	getEpistemicGaps,
	getEpistemicMatrix,
	getProposal,
	getSimulationCharacterStates,
	getSimulationDecisionInputs,
	getSimulationDiff,
	getTransmissionChain,
	getWorldClock,
	interveneSimulation,
	listBeliefHistory,
	listBeliefs,
	listBranchCausalInvalidations,
	listCausalPropagationRuns,
	listExtractionRuns,
	listOffscreenClues,
	listOffscreenEvents,
	listOffscreenProfiles,
	listOffscreenWatermarks,
	listProposalDiscards,
	listProposalRevisions,
	listProposals,
	listScheduledEvents,
	listSecondOrderBeliefs,
	listSimulationCheckpoints,
	listSimulationRenders,
	listTransmissions,
	listWitnesses,
	listWorldEntityLinks,
	mergeProposal,
	pauseCausalPropagationRun,
	pauseSimulation,
	pauseWorldClock,
	previewBranchTimeSkip,
	previewSimulationInput,
	previewWorldClockSkip,
	recordTransmission,
	recordWitness,
	rejectProposal,
	rejectProposalsByJob,
	rejectSimulationDelta,
	renderSimulationProse,
	replaySimulation,
	rescheduleScheduledEvent,
	resolveBranchCausalInvalidation,
	resumeCausalPropagationRun,
	resumeSimulation,
	resumeWorldClock,
	revealFact,
	runCounterfactualDiff,
	runOffscreenEvolution,
	saveCharacterWorldbuildingSetup,
	setDirectionalTrust,
	setWorldClock,
	startBackfill,
	testWorldRule,
	updateProposal,
	updateWorldEntityLink,
	upsertBelief,
	upsertOffscreenProfile,
	upsertSecondOrderBelief,
	validateSimulationSetup,
	verifyProposal,
} from "./world-model-api.js";

describe("world-model-api proposal & backfill wrappers", () => {
	let apiMock;

	beforeEach(() => {
		apiMock = vi.fn().mockResolvedValue({ ok: true });
		setAppForTests({ api: apiMock });
	});

	afterEach(() => {
		setAppForTests(null);
	});

	it("encodes bookId and builds clean query strings for all proposal wrappers", async () => {
		const bid = "book/42#alpha";
		const enc = encodeURIComponent(bid);

		await listProposals(bid, {
			status: "pending",
			limit: 20,
			offset: 0,
			source_type: "simulation",
			chapter_id: "",
			change_kind: null,
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/ledger/proposals?status=pending&limit=20&offset=0&source_type=simulation`,
			undefined,
		);

		await getProposal(bid, 7);
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/ledger/proposals/7`,
			undefined,
		);

		await updateProposal(bid, 7, { title: "修订", expected_revision: 2 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"PATCH",
			`/api/books/${enc}/ledger/proposals/7`,
			{ title: "修订", expected_revision: 2 },
		);

		await verifyProposal(bid, 7);
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/ledger/proposals/7/verify`,
			{},
		);

		await acceptProposal(bid, 7, { expected_revision: 2, allow_retcon: true });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/ledger/proposals/7/accept`,
			{ expected_revision: 2, allow_retcon: true },
		);

		await rejectProposal(bid, 7, { expected_revision: 2, reason: "重复" });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/ledger/proposals/7/reject`,
			{ expected_revision: 2, reason: "重复" },
		);

		await mergeProposal(bid, 7, { target_proposal_id: 8 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/ledger/proposals/7/merge`,
			{ target_proposal_id: 8 },
		);

		await batchReviewProposals(bid, { action: "accept", ids: [1, 2] });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/ledger/proposals/batch-review`,
			{ action: "accept", ids: [1, 2] },
		);

		await listProposalRevisions(bid, 7);
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/ledger/proposals/7/revisions`,
			undefined,
		);

		await rejectProposalsByJob(bid, "job-99", { reason: "章节重写" });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/ledger/proposals/jobs/job-99/reject`,
			{ reason: "章节重写" },
		);
	});

	it("wires chapter extraction, backfill controls, discards, and extraction runs", async () => {
		const bid = "b 1";
		const enc = encodeURIComponent(bid);

		await extractChapterProposals(bid, 12, { force: true });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/chapters/12/extract-proposals`,
			{ force: true },
		);

		await startBackfill(bid, { chapterIds: [1, 2], force: true, limit: 10 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/ledger/backfill`,
			{ chapterIds: [1, 2], force: true, limit: 10 },
		);

		await getBackfillStatus(bid);
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/ledger/backfill`,
			undefined,
		);

		await cancelBackfill(bid, "job-7");
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/ledger/backfill/job-7/cancel`,
			{},
		);

		await listProposalDiscards(bid, { limit: 10, offset: 5 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/ledger/proposal-discards?limit=10&offset=5`,
			undefined,
		);

		await listExtractionRuns(bid, { limit: 5 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/ledger/extraction-runs?limit=5`,
			undefined,
		);
	});

	it("wires world entity links CRUD and custom_guard dry-run testWorldRule", async () => {
		const bid = "book/7";
		const enc = encodeURIComponent(bid);

		await listWorldEntityLinks(bid, {
			entity_id: 3,
			link_type: "allied_with",
			branch_id: "",
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/world/entity-links?entity_id=3&link_type=allied_with`,
			undefined,
		);

		await createWorldEntityLink(bid, {
			source_entity_id: 3,
			target_entity_id: 4,
			link_type: "allied_with",
			symmetric: true,
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/world/entity-links`,
			{
				source_entity_id: 3,
				target_entity_id: 4,
				link_type: "allied_with",
				symmetric: true,
			},
		);

		await updateWorldEntityLink(bid, 9, { label: "盟约", note: "更新" });
		expect(apiMock).toHaveBeenLastCalledWith(
			"PATCH",
			`/api/books/${enc}/world/entity-links/9`,
			{ label: "盟约", note: "更新" },
		);

		await deleteWorldEntityLink(bid, 9);
		expect(apiMock).toHaveBeenLastCalledWith(
			"DELETE",
			`/api/books/${enc}/world/entity-links/9`,
			undefined,
		);

		await testWorldRule(bid, {
			rule_type: "custom_guard",
			config: { version: 1, scope: "event" },
			mode: "event",
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/world/rules/test`,
			{
				rule_type: "custom_guard",
				config: { version: 1, scope: "event" },
				mode: "event",
			},
		);
	});

	it("wires all epistemic wrappers with temporal, 2nd-order, witness, disclosure, and proposal-mode parameters", async () => {
		const bid = "book/7";
		const enc = encodeURIComponent(bid);

		await getEpistemicMatrix(bid, {
			chapter_id: 5,
			story_time_order: 20,
			branch_id: 2,
			include_second_order: true,
			include_gaps: true,
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/epistemic/matrix?chapter_id=5&story_time_order=20&branch_id=2&include_second_order=true&include_gaps=true`,
			undefined,
		);

		await listWitnesses(bid, { event_id: 21, visibility: "covert" });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/epistemic/witnesses?event_id=21&visibility=covert`,
			undefined,
		);

		await recordWitness(
			bid,
			{
				event_id: 21,
				character_id: 2,
				witness_role: "overheard",
				visibility: "covert",
			},
			{ mode: "proposal" },
		);
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/epistemic/witnesses`,
			{
				event_id: 21,
				character_id: 2,
				witness_role: "overheard",
				visibility: "covert",
				mode: "proposal",
			},
		);

		await deleteWitness(bid, 41);
		expect(apiMock).toHaveBeenLastCalledWith(
			"DELETE",
			`/api/books/${enc}/epistemic/witnesses/41`,
			undefined,
		);

		await listBeliefs(bid, { character_id: 1, fact_key: "secret_1" });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/epistemic/beliefs?character_id=1&fact_key=secret_1`,
			undefined,
		);

		await listBeliefHistory(bid, { character_id: 1, fact_key: "secret_1" });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/epistemic/beliefs/history?character_id=1&fact_key=secret_1`,
			undefined,
		);

		await upsertBelief(
			bid,
			{ character_id: 1, fact_key: "secret_1", status: "false_belief" },
			{ mode: "proposal" },
		);
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/epistemic/beliefs`,
			{
				character_id: 1,
				fact_key: "secret_1",
				status: "false_belief",
				mode: "proposal",
			},
		);

		await deleteBelief(bid, 10, { mode: "proposal" });
		expect(apiMock).toHaveBeenLastCalledWith(
			"DELETE",
			`/api/books/${enc}/epistemic/beliefs/10?mode=proposal`,
			{ mode: "proposal" },
		);

		await listSecondOrderBeliefs(bid, { character_id: 1, chapter_id: 5 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/epistemic/second-order?character_id=1&chapter_id=5`,
			undefined,
		);

		await upsertSecondOrderBelief(
			bid,
			{
				character_id: 1,
				about_character_id: 2,
				attributed_status: "unknown",
				fact_key: "secret_1",
			},
			{ stage_proposal: true },
		);
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/epistemic/second-order`,
			{
				character_id: 1,
				about_character_id: 2,
				attributed_status: "unknown",
				fact_key: "secret_1",
				stage_proposal: true,
			},
		);

		await getEpistemicGaps(bid, { chapter_id: 5, branch_id: 2 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/epistemic/gaps?chapter_id=5&branch_id=2`,
			undefined,
		);

		await getDramaticIrony(bid, { story_time_order: 20 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/epistemic/dramatic-irony?story_time_order=20`,
			undefined,
		);

		await revealFact(
			bid,
			{
				character_id: 2,
				fact_key: "secret_1",
				revealer_character_id: 1,
				mutual_knowledge: true,
			},
			{ mode: "proposal" },
		);
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/epistemic/reveal`,
			{
				character_id: 2,
				fact_key: "secret_1",
				revealer_character_id: 1,
				mutual_knowledge: true,
				mode: "proposal",
			},
		);

		await checkDisclosure(bid, {
			viewer_character_id: 1,
			text: "台词",
			chapter_id: 5,
			story_time_order: 20,
			branch_id: 2,
			listener_character_ids: [2, 3],
			enable_llm_check: true,
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/epistemic/disclosure-check`,
			{
				viewer_character_id: 1,
				text: "台词",
				chapter_id: 5,
				story_time_order: 20,
				branch_id: 2,
				listener_character_ids: [2, 3],
				enable_llm_check: true,
			},
		);
	});

	it("wires Loop 5 simulation BDI, intervention, resume, and prose renderer/export wrappers", async () => {
		const bid = "book/9";
		const enc = encodeURIComponent(bid);
		const simId = "sim/42#a";
		const encSim = encodeURIComponent(simId);

		await getSimulationCharacterStates(bid, simId, 17);
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/simulations/${encSim}/characters/17/states`,
			undefined,
		);

		await interveneSimulation(bid, simId, {
			note: "巡防逼近",
			directorNote: "巡防逼近",
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/simulations/${encSim}/intervene`,
			{ note: "巡防逼近", directorNote: "巡防逼近" },
		);

		await resumeSimulation(bid, simId, {
			note: "继续推进",
			additionalTurns: 2,
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/simulations/${encSim}/resume`,
			{ note: "继续推进", additionalTurns: 2 },
		);

		await resumeSimulation(bid, simId);
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/simulations/${encSim}/resume`,
			{},
		);

		await renderSimulationProse(bid, simId, {
			povCharacterId: 17,
			turnStart: 1,
			turnEnd: 3,
			styleEnabled: true,
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/simulations/${encSim}/render`,
			{
				povCharacterId: 17,
				turnStart: 1,
				turnEnd: 3,
				styleEnabled: true,
			},
		);

		await listSimulationRenders(bid, simId);
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/simulations/${encSim}/renders`,
			undefined,
		);

		await exportSimulationRender(bid, simId, "rnd/7", {
			mode: "append_chapter",
			chapterId: 12,
			expectedRevision: 4,
			content: "散文草稿正文",
			createScene: true,
			sceneMetadata: { title: "渡口夜雨" },
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/simulations/${encSim}/renders/${encodeURIComponent("rnd/7")}/export`,
			{
				mode: "append_chapter",
				chapterId: 12,
				expectedRevision: 4,
				content: "散文草稿正文",
				createScene: true,
				sceneMetadata: { title: "渡口夜雨" },
			},
		);
	});

	it("wires Wave 1 character worldbuilding-setup/mental-state and Wave 2A simulation preflight/preview/diff/counterfactual wrappers", async () => {
		const bid = "book/9";
		const enc = encodeURIComponent(bid);

		await getCharacterWorldbuildingSetup(bid, 5);
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/characters/5/worldbuilding-setup`,
			undefined,
		);

		await saveCharacterWorldbuildingSetup(bid, 5, {
			personality: "忠义谨慎",
			traits: ["守信"],
			loyalty_target_id: 6,
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"PUT",
			`/api/books/${enc}/characters/5/worldbuilding-setup`,
			{
				personality: "忠义谨慎",
				traits: ["守信"],
				loyalty_target_id: 6,
			},
		);

		await getCharacterMentalState(bid, 5, {
			branchId: 2,
			asOfChapter: 10,
			storyTimeOrder: 4,
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/characters/5/mental-state?branchId=2&asOfChapter=10&storyTimeOrder=4`,
			undefined,
		);

		await validateSimulationSetup(bid, { participantIds: [5, 6], branchId: 2 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/simulations/validate-setup`,
			{ participantIds: [5, 6], branchId: 2 },
		);

		await previewSimulationInput(bid, {
			participantIds: [5, 6],
			proactiveMode: true,
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/simulations/preview-input`,
			{ participantIds: [5, 6], proactiveMode: true },
		);

		await getSimulationDecisionInputs(bid, "sim/3", {
			characterId: 5,
			turn: 2,
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/simulations/${encodeURIComponent("sim/3")}/decision-inputs?characterId=5&turn=2`,
			undefined,
		);

		await diffSimulationInputs(bid, {
			snapshotA: { characterId: 5 },
			snapshotB: { characterId: 5, loyalty_target_id: 7 },
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/simulations/diff-inputs`,
			{
				snapshotA: { characterId: 5 },
				snapshotB: { characterId: 5, loyalty_target_id: 7 },
			},
		);

		await runCounterfactualDiff(bid, {
			participantIds: [5, 6],
			targetCharacterId: 5,
			perturbation: { field: "loyalty_target_id", value: "6" },
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/simulations/counterfactual-diff`,
			{
				participantIds: [5, 6],
				targetCharacterId: 5,
				perturbation: { field: "loyalty_target_id", value: "6" },
			},
		);

		apiMock.mockRejectedValueOnce(new Error("后端校验错误"));
		await expect(validateSimulationSetup(bid, {})).rejects.toThrow(
			"后端校验错误",
		);
	});

	it("wires world clock, scheduled events, causal propagation, branch invalidation, preview-skip, and pauseSimulation", async () => {
		const bid = "book/9";
		const enc = encodeURIComponent(bid);

		await getWorldClock(bid, { branch_id: 5 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/clock?branch_id=5`,
			undefined,
		);

		await setWorldClock(bid, { current_story_time: 10, branch_id: 5 });
		expect(apiMock).toHaveBeenLastCalledWith("PUT", `/api/books/${enc}/clock`, {
			current_story_time: 10,
			branch_id: 5,
		});

		await pauseWorldClock(bid, { branch_id: 5 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/clock/pause`,
			{ branch_id: 5 },
		);

		await resumeWorldClock(bid, { branch_id: 5 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/clock/resume`,
			{ branch_id: 5 },
		);

		await advanceWorldClock(bid, { days: 3, branch_id: 5 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/clock/advance`,
			{ days: 3, branch_id: 5 },
		);

		await previewWorldClockSkip(bid, { days: 10 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/clock/preview-skip`,
			{ days: 10 },
		);

		await listScheduledEvents(bid, { branch_id: 5 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/scheduled-events?branch_id=5`,
			undefined,
		);

		await createScheduledEvent(bid, { title: "商队出发", due_story_time: 3 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/scheduled-events`,
			{ title: "商队出发", due_story_time: 3 },
		);

		await cancelScheduledEvent(bid, 12, { branch_id: 5, reason: "改道" });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/scheduled-events/12/cancel`,
			{ branch_id: 5, reason: "改道" },
		);

		await rescheduleScheduledEvent(bid, 12, {
			due_story_time: 9,
			branch_id: 5,
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/scheduled-events/12/reschedule`,
			{ due_story_time: 9, branch_id: 5 },
		);

		await listCausalPropagationRuns(bid, { status: "paused_budget" });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/causal-propagation/runs?status=paused_budget`,
			undefined,
		);

		await getCausalPropagationRun(bid, "run-7");
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/causal-propagation/runs/run-7`,
			undefined,
		);

		await pauseCausalPropagationRun(bid, "run-7");
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/causal-propagation/runs/run-7/pause`,
			{},
		);

		await resumeCausalPropagationRun(bid, "run-7", { extra_budget: 10 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/causal-propagation/runs/run-7/resume`,
			{ extra_budget: 10 },
		);

		await cancelCausalPropagationRun(bid, "run-7");
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/causal-propagation/runs/run-7/cancel`,
			{},
		);

		await listBranchCausalInvalidations(bid, 5);
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/branches/5/causal-invalidations`,
			undefined,
		);

		await resolveBranchCausalInvalidation(bid, 5, 88, { reason: "已替代" });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/branches/5/causal-invalidations/88/resolve`,
			{ reason: "已替代" },
		);

		await previewBranchTimeSkip(bid, 5, { target_story_time: 13 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/branches/5/preview-skip`,
			{ target_story_time: 13 },
		);

		await pauseSimulation(bid, "sim-42");
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/simulations/sim-42/pause`,
			{},
		);
	});

	it("wires #74 directional trust, transmissions, belief correction, and memory salience wrappers", async () => {
		const bid = "book 74";
		const enc = encodeURIComponent(bid);

		await getDirectionalTrust(bid, {
			from_character_id: 2,
			to_character_id: 1,
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/relations/trust?from_character_id=2&to_character_id=1`,
			undefined,
		);

		await setDirectionalTrust(bid, {
			from_character_id: 2,
			to_character_id: 1,
			trust_score: 0.85,
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"PUT",
			`/api/books/${enc}/relations/trust`,
			{ from_character_id: 2, to_character_id: 1, trust_score: 0.85 },
		);

		await recordTransmission(bid, {
			speaker_id: 1,
			listener_id: 2,
			fact_key: "fact:fire",
			distortion_type: "lie",
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/epistemic/transmissions`,
			{
				speaker_id: 1,
				listener_id: 2,
				fact_key: "fact:fire",
				distortion_type: "lie",
			},
		);

		await listTransmissions(bid, { fact_key: "fact:fire" });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/epistemic/transmissions?fact_key=fact%3Afire`,
			undefined,
		);

		await getTransmissionChain(bid, 9);
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/epistemic/transmissions/9/chain`,
			undefined,
		);

		await compareTransmissionAblation(bid, { remove_transmission_ids: [9] });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/epistemic/transmissions/ablation`,
			{ remove_transmission_ids: [9] },
		);

		await correctBelief(bid, {
			character_id: 2,
			fact_key: "fact:fire",
			new_status: "known",
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/epistemic/beliefs/correct`,
			{ character_id: 2, fact_key: "fact:fire", new_status: "known" },
		);

		await getBeliefSalience(bid, { elapsed_days: 15, min_salience: 0.25 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/epistemic/beliefs/salience?elapsed_days=15&min_salience=0.25`,
			undefined,
		);

		await decayBeliefSalience(bid, { elapsed_days: 15, persist: true });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/epistemic/beliefs/decay`,
			{ elapsed_days: 15, persist: true },
		);
	});

	it("wires #71 offscreen evolution and #78 simulation control wrappers", async () => {
		const bid = "book 71";
		const enc = encodeURIComponent(bid);

		await listOffscreenProfiles(bid, { branch_id: 3 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/offscreen/profiles?branch_id=3`,
			undefined,
		);

		await upsertOffscreenProfile(bid, {
			actor_type: "faction",
			actor_id: 10,
			importance_tier: "primary",
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"PUT",
			`/api/books/${enc}/offscreen/profiles`,
			{ actor_type: "faction", actor_id: 10, importance_tier: "primary" },
		);

		await runOffscreenEvolution(bid, { fromDay: 1, toDay: 30 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/offscreen/run`,
			{ fromDay: 1, toDay: 30 },
		);

		await discoverOffscreenClues(bid, { characterId: 1, locationId: 5 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/offscreen/discover`,
			{ characterId: 1, locationId: 5 },
		);

		await listOffscreenWatermarks(bid);
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/offscreen/watermarks`,
			undefined,
		);

		await listOffscreenEvents(bid);
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/offscreen/events`,
			undefined,
		);

		await listOffscreenClues(bid);
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/offscreen/clues`,
			undefined,
		);

		await compareOffscreenEvolution(bid, { fromDay: 1, toDay: 30 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/offscreen/compare`,
			{ fromDay: 1, toDay: 30 },
		);

		await listSimulationCheckpoints(bid, "sim-78");
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/simulations/sim-78/checkpoints`,
			undefined,
		);

		await getSimulationDiff(bid, "sim-78", { checkpoint_id: 4 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"GET",
			`/api/books/${enc}/simulations/sim-78/diff?checkpoint_id=4`,
			undefined,
		);

		await rejectSimulationDelta(bid, "sim-78", { delta_id: "d1" });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/simulations/sim-78/reject`,
			{ delta_id: "d1" },
		);

		await branchSimulationFromCheckpoint(bid, "sim-78", {
			checkpoint_id: 4,
			name: "分支A",
		});
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/simulations/sim-78/branch`,
			{ checkpoint_id: 4, name: "分支A" },
		);

		await replaySimulation(bid, "sim-78", { checkpoint_id: 4 });
		expect(apiMock).toHaveBeenLastCalledWith(
			"POST",
			`/api/books/${enc}/simulations/sim-78/replay`,
			{ checkpoint_id: 4 },
		);
	});
});
