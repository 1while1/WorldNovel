// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppForTests } from "./app-runtime.js";
import {
	acceptProposal,
	batchReviewProposals,
	cancelBackfill,
	extractChapterProposals,
	getBackfillStatus,
	getProposal,
	listExtractionRuns,
	listProposalDiscards,
	listProposalRevisions,
	listProposals,
	mergeProposal,
	rejectProposal,
	rejectProposalsByJob,
	startBackfill,
	updateProposal,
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
});
