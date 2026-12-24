// World-Model Studio 统一后端 API 客户端（覆盖 5 组世界模型接口）：
// 1) 多角色导演推演（/simulations + SSE stream）
// 2) 世界本体与规则（/world/entities, /world/rules）
// 3) 场景、时间线分支与双时态台账（/scenes, /branches, /ledger/as-of）
// 4) 视角认知隔离（/epistemic/*）
// 5) 双层一致性核验与规范证据锚点（/verify-consistency, /evidence/anchors/:anchor）
import { getApp } from "./app-runtime.js";
import {
	createAbort,
	isAbortError,
	parseResponseError,
	readSSE,
} from "./chat-event-hub.js";

function encodeBook(bookId) {
	return encodeURIComponent(String(bookId));
}

function buildQuery(params) {
	if (!params || typeof params !== "object") return "";
	const qs = new URLSearchParams();
	for (const [k, v] of Object.entries(params)) {
		if (v === undefined || v === null || v === "") continue;
		qs.set(k, String(v));
	}
	const str = qs.toString();
	return str ? `?${str}` : "";
}

function api(method, path, body) {
	return getApp().api(method, path, body);
}

// ---- 1. Director Simulations ----

export function listSimulations(bookId) {
	return api("GET", `/api/books/${encodeBook(bookId)}/simulations`);
}

export function startSimulation(bookId, payload) {
	return api("POST", `/api/books/${encodeBook(bookId)}/simulations`, payload);
}

export function getSimulation(bookId, simId, afterSeq = 0) {
	const qs = buildQuery(afterSeq ? { afterSeq } : undefined);
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}${qs}`,
	);
}

export function cancelSimulation(bookId, simId) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/cancel`,
		{},
	);
}

export function pauseSimulation(bookId, simId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/pause`,
		payload,
	);
}

export function promoteSimulationProposals(bookId, simId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/promote`,
		payload,
	);
}

export function getSimulationCharacterStates(bookId, simId, characterId) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/characters/${encodeURIComponent(characterId)}/states`,
	);
}

export function interveneSimulation(bookId, simId, payload) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/intervene`,
		payload,
	);
}

export function resumeSimulation(bookId, simId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/resume`,
		payload,
	);
}

export function planSimulationStoryline(bookId, simId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/storylines`,
		payload,
	);
}

export function listSimulationStorylines(bookId, simId) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/storylines`,
	);
}

export function updateSimulationStoryline(
	bookId,
	simId,
	storylineId,
	payload = {},
) {
	return api(
		"PATCH",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/storylines/${encodeURIComponent(storylineId)}`,
		payload,
	);
}

export function renderSimulationProse(bookId, simId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/render`,
		payload,
	);
}

export function listSimulationRenders(bookId, simId) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/renders`,
	);
}

export function verifySimulationRender(bookId, simId, renderId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/renders/${encodeURIComponent(renderId)}/verify`,
		payload,
	);
}

export function listRenderVerifications(bookId, simId, renderId) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/renders/${encodeURIComponent(renderId)}/verifications`,
	);
}

export function exportSimulationRender(bookId, simId, renderId, payload) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/renders/${encodeURIComponent(renderId)}/export`,
		payload,
	);
}

/**
 * 订阅推演 SSE 流（复用 chat-event-hub 的 readSSE 与 createAbort）。
 * 返回 { abort(), done }；调用 abort() 仅断开前端监听，不会中止后端无头推演。
 */
export function streamSimulation(
	bookId,
	simId,
	{ afterSeq = 0, onEvent, onError, onClose } = {},
) {
	const abortHandle = createAbort();
	const qs = buildQuery(afterSeq ? { afterSeq } : undefined);
	const url = `/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/stream${qs}`;

	const done = (async () => {
		try {
			const res = await fetch(url, {
				method: "GET",
				headers: { Accept: "text/event-stream" },
				signal: abortHandle.signal,
			});
			if (!res.ok) {
				throw await parseResponseError(res, "推演事件流连接失败");
			}
			if (res.body && typeof res.body.getReader === "function") {
				await readSSE(res, (evt) => {
					if (!abortHandle.stopped()) {
						onEvent?.(evt);
					}
				});
			}
		} catch (err) {
			if (!abortHandle.stopped() && !isAbortError(err)) {
				onError?.(err);
			}
		} finally {
			onClose?.({ aborted: abortHandle.stopped() });
		}
	})();

	return {
		abort: (reason = "unmount") => abortHandle.stop(reason),
		stopped: () => abortHandle.stopped(),
		done,
	};
}

// ---- 2. World Ontology & Rules ----

export function listWorldEntities(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/world/entities${buildQuery(params)}`,
	);
}

export function createWorldEntity(bookId, payload) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/world/entities`,
		payload,
	);
}

export function getWorldEntity(bookId, entityId) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/world/entities/${encodeURIComponent(entityId)}`,
	);
}

export function updateWorldEntity(bookId, entityId, payload) {
	return api(
		"PATCH",
		`/api/books/${encodeBook(bookId)}/world/entities/${encodeURIComponent(entityId)}`,
		payload,
	);
}

export function archiveWorldEntity(bookId, entityId) {
	return api(
		"DELETE",
		`/api/books/${encodeBook(bookId)}/world/entities/${encodeURIComponent(entityId)}`,
	);
}

export function listWorldRules(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/world/rules${buildQuery(params)}`,
	);
}

export function createWorldRule(bookId, payload) {
	return api("POST", `/api/books/${encodeBook(bookId)}/world/rules`, payload);
}

export function updateWorldRule(bookId, ruleId, payload) {
	return api(
		"PATCH",
		`/api/books/${encodeBook(bookId)}/world/rules/${encodeURIComponent(ruleId)}`,
		payload,
	);
}

export function deleteWorldRule(bookId, ruleId) {
	return api(
		"DELETE",
		`/api/books/${encodeBook(bookId)}/world/rules/${encodeURIComponent(ruleId)}`,
	);
}

export function testWorldRule(bookId, payload) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/world/rules/test`,
		payload,
	);
}

export function listWorldEntityLinks(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/world/entity-links${buildQuery(params)}`,
	);
}

export function createWorldEntityLink(bookId, payload) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/world/entity-links`,
		payload,
	);
}

export function updateWorldEntityLink(bookId, linkId, payload) {
	return api(
		"PATCH",
		`/api/books/${encodeBook(bookId)}/world/entity-links/${encodeURIComponent(linkId)}`,
		payload,
	);
}

export function deleteWorldEntityLink(bookId, linkId) {
	return api(
		"DELETE",
		`/api/books/${encodeBook(bookId)}/world/entity-links/${encodeURIComponent(linkId)}`,
	);
}

// ---- 3. Scenes, Branches & Bi-Temporal Ledger ----

export function listScenes(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/scenes${buildQuery(params)}`,
	);
}

export function createScene(bookId, payload) {
	return api("POST", `/api/books/${encodeBook(bookId)}/scenes`, payload);
}

export function updateScene(bookId, sceneId, payload) {
	return api(
		"PATCH",
		`/api/books/${encodeBook(bookId)}/scenes/${encodeURIComponent(sceneId)}`,
		payload,
	);
}

export function deleteScene(bookId, sceneId) {
	return api(
		"DELETE",
		`/api/books/${encodeBook(bookId)}/scenes/${encodeURIComponent(sceneId)}`,
	);
}

export function listBranches(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/branches${buildQuery(params)}`,
	);
}

export function createBranch(bookId, payload) {
	return api("POST", `/api/books/${encodeBook(bookId)}/branches`, payload);
}

export function archiveBranch(bookId, branchId) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/branches/${encodeURIComponent(branchId)}/archive`,
		{},
	);
}

export function getBranchDiff(bookId, branchId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/branches/${encodeURIComponent(branchId)}/diff${buildQuery(params)}`,
	);
}

export function promoteBranchEvents(bookId, branchId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/branches/${encodeURIComponent(branchId)}/promote`,
		payload,
	);
}

export function getAsOfState(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/ledger/as-of${buildQuery(params)}`,
	);
}

// ---- 4. Epistemic Partitioning ----

function mergeProposalPayload(payload, options) {
	if (!options || typeof options !== "object") return payload;
	return { ...(payload || {}), ...options };
}

export function getEpistemicMatrix(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/epistemic/matrix${buildQuery(params)}`,
	);
}

export function listWitnesses(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/epistemic/witnesses${buildQuery(params)}`,
	);
}

export function recordWitness(bookId, payload, options) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/epistemic/witnesses`,
		mergeProposalPayload(payload, options),
	);
}

export function deleteWitness(bookId, witnessId, options) {
	const qs = buildQuery(options);
	const path = `/api/books/${encodeBook(bookId)}/epistemic/witnesses/${encodeURIComponent(witnessId)}${qs}`;
	return options ? api("DELETE", path, options) : api("DELETE", path);
}

export function listBeliefs(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/epistemic/beliefs${buildQuery(params)}`,
	);
}

export function listBeliefHistory(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/epistemic/beliefs/history${buildQuery(params)}`,
	);
}

export function upsertBelief(bookId, payload, options) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/epistemic/beliefs`,
		mergeProposalPayload(payload, options),
	);
}

export function deleteBelief(bookId, beliefId, options) {
	const qs = buildQuery(options);
	const path = `/api/books/${encodeBook(bookId)}/epistemic/beliefs/${encodeURIComponent(beliefId)}${qs}`;
	return options ? api("DELETE", path, options) : api("DELETE", path);
}

export function listSecondOrderBeliefs(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/epistemic/second-order${buildQuery(params)}`,
	);
}

export function upsertSecondOrderBelief(bookId, payload, options) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/epistemic/second-order`,
		mergeProposalPayload(payload, options),
	);
}

export function getEpistemicGaps(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/epistemic/gaps${buildQuery(params)}`,
	);
}

export function getDramaticIrony(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/epistemic/dramatic-irony${buildQuery(params)}`,
	);
}

export function revealFact(bookId, payload, options) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/epistemic/reveal`,
		mergeProposalPayload(payload, options),
	);
}

export function checkDisclosure(bookId, payload) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/epistemic/disclosure-check`,
		payload,
	);
}

// ---- 5. Consistency Verification & Canonical Evidence Anchors ----

export function verifyConsistency(bookId, payload) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/verify-consistency`,
		payload,
	);
}

export function verifyChapterConsistency(bookId, chapterId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/chapters/${encodeURIComponent(chapterId)}/verify-consistency`,
		payload,
	);
}

export function resolveEvidenceAnchor(bookId, anchor) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/evidence/anchors/${encodeURIComponent(String(anchor))}`,
	);
}

// ---- 6. Ledger Proposals, Chapter Extraction & Backfill ----

export function listProposals(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/ledger/proposals${buildQuery(params)}`,
	);
}

export function getProposal(bookId, proposalId) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/ledger/proposals/${encodeURIComponent(proposalId)}`,
	);
}

export function updateProposal(bookId, proposalId, payload) {
	return api(
		"PATCH",
		`/api/books/${encodeBook(bookId)}/ledger/proposals/${encodeURIComponent(proposalId)}`,
		payload,
	);
}

export function verifyProposal(bookId, proposalId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/ledger/proposals/${encodeURIComponent(proposalId)}/verify`,
		payload,
	);
}

export function acceptProposal(bookId, proposalId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/ledger/proposals/${encodeURIComponent(proposalId)}/accept`,
		payload,
	);
}

export function rejectProposal(bookId, proposalId, payload) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/ledger/proposals/${encodeURIComponent(proposalId)}/reject`,
		payload,
	);
}

export function mergeProposal(bookId, proposalId, payload) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/ledger/proposals/${encodeURIComponent(proposalId)}/merge`,
		payload,
	);
}

export function batchReviewProposals(bookId, payload) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/ledger/proposals/batch-review`,
		payload,
	);
}

export function listProposalRevisions(bookId, proposalId) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/ledger/proposals/${encodeURIComponent(proposalId)}/revisions`,
	);
}

export function rejectProposalsByJob(bookId, jobId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/ledger/proposals/jobs/${encodeURIComponent(jobId)}/reject`,
		payload,
	);
}

export function extractChapterProposals(bookId, chapterId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/chapters/${encodeURIComponent(chapterId)}/extract-proposals`,
		payload,
	);
}

export function startBackfill(bookId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/ledger/backfill`,
		payload,
	);
}

export function getBackfillStatus(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/ledger/backfill${buildQuery(params)}`,
	);
}

export function cancelBackfill(bookId, jobId) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/ledger/backfill/${encodeURIComponent(jobId)}/cancel`,
		{},
	);
}

export function listProposalDiscards(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/ledger/proposal-discards${buildQuery(params)}`,
	);
}

export function listExtractionRuns(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/ledger/extraction-runs${buildQuery(params)}`,
	);
}

// ---- 7. Character Worldbuilding Setup & Cross-Session Mental State ----

export function getCharacterWorldbuildingSetup(bookId, characterId) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/characters/${encodeURIComponent(characterId)}/worldbuilding-setup`,
	);
}

export function saveCharacterWorldbuildingSetup(bookId, characterId, payload) {
	return api(
		"PUT",
		`/api/books/${encodeBook(bookId)}/characters/${encodeURIComponent(characterId)}/worldbuilding-setup`,
		payload || {},
	);
}

export function getCharacterMentalState(bookId, characterId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/characters/${encodeURIComponent(characterId)}/mental-state${buildQuery(params)}`,
	);
}

// ---- 8. Simulation Pre-flight Validation, Preview, Decision Inputs & Diff ----

export function validateSimulationSetup(bookId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/validate-setup`,
		payload,
	);
}

export function previewSimulationInput(bookId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/preview-input`,
		payload,
	);
}

export function getSimulationDecisionInputs(bookId, simId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/decision-inputs${buildQuery(params)}`,
	);
}

export function diffSimulationInputs(bookId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/diff-inputs`,
		payload,
	);
}

export function runCounterfactualDiff(bookId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/counterfactual-diff`,
		payload,
	);
}

// ---- 9. World Clock & Scheduled Event Queue (#69) ----

export function getWorldClock(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/clock${buildQuery(params)}`,
	);
}

export function setWorldClock(bookId, payload = {}) {
	return api("PUT", `/api/books/${encodeBook(bookId)}/clock`, payload);
}

export function pauseWorldClock(bookId, payload = {}) {
	return api("POST", `/api/books/${encodeBook(bookId)}/clock/pause`, payload);
}

export function resumeWorldClock(bookId, payload = {}) {
	return api("POST", `/api/books/${encodeBook(bookId)}/clock/resume`, payload);
}

export function advanceWorldClock(bookId, payload = {}) {
	return api("POST", `/api/books/${encodeBook(bookId)}/clock/advance`, payload);
}

export function previewWorldClockSkip(bookId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/clock/preview-skip`,
		payload,
	);
}

export function listScheduledEvents(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/scheduled-events${buildQuery(params)}`,
	);
}

export function createScheduledEvent(bookId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/scheduled-events`,
		payload,
	);
}

export function cancelScheduledEvent(bookId, eventId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/scheduled-events/${encodeURIComponent(eventId)}/cancel`,
		payload,
	);
}

export function rescheduleScheduledEvent(bookId, eventId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/scheduled-events/${encodeURIComponent(eventId)}/reschedule`,
		payload,
	);
}

// ---- 10. Cascading Causality Propagation & Branch Causal Invalidations (#73) ----

export function listCausalPropagationRuns(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/causal-propagation/runs${buildQuery(params)}`,
	);
}

export function getCausalPropagationRun(bookId, runId) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/causal-propagation/runs/${encodeURIComponent(runId)}`,
	);
}

export function pauseCausalPropagationRun(bookId, runId) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/causal-propagation/runs/${encodeURIComponent(runId)}/pause`,
		{},
	);
}

export function resumeCausalPropagationRun(bookId, runId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/causal-propagation/runs/${encodeURIComponent(runId)}/resume`,
		payload,
	);
}

export function cancelCausalPropagationRun(bookId, runId) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/causal-propagation/runs/${encodeURIComponent(runId)}/cancel`,
		{},
	);
}

export function listBranchCausalInvalidations(bookId, branchId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/branches/${encodeURIComponent(branchId)}/causal-invalidations${buildQuery(params)}`,
	);
}

export function resolveBranchCausalInvalidation(
	bookId,
	branchId,
	eventId,
	payload = {},
) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/branches/${encodeURIComponent(branchId)}/causal-invalidations/${encodeURIComponent(eventId)}/resolve`,
		payload,
	);
}

export function previewBranchTimeSkip(bookId, branchId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/branches/${encodeURIComponent(branchId)}/preview-skip`,
		payload,
	);
}

// ---- 11. Directional Trust, Information Propagation, Belief Correction & Salience Decay (#74) ----

export function getDirectionalTrust(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/relations/trust${buildQuery(params)}`,
	);
}

export function setDirectionalTrust(bookId, payload = {}) {
	return api(
		"PUT",
		`/api/books/${encodeBook(bookId)}/relations/trust`,
		payload,
	);
}

export function recordTransmission(bookId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/epistemic/transmissions`,
		payload,
	);
}

export function listTransmissions(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/epistemic/transmissions${buildQuery(params)}`,
	);
}

export function getTransmissionChain(bookId, transmissionId) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/epistemic/transmissions/${encodeURIComponent(transmissionId)}/chain`,
	);
}

export function compareTransmissionAblation(bookId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/epistemic/transmissions/ablation`,
		payload,
	);
}

export function correctBelief(bookId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/epistemic/beliefs/correct`,
		payload,
	);
}

export function getBeliefSalience(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/epistemic/beliefs/salience${buildQuery(params)}`,
	);
}

export function decayBeliefSalience(bookId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/epistemic/beliefs/decay`,
		payload,
	);
}

// ---- 12. Offscreen Character & Faction Evolution (#71) ----

export function listOffscreenProfiles(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/offscreen/profiles${buildQuery(params)}`,
	);
}

export function upsertOffscreenProfile(bookId, payload = {}) {
	return api(
		"PUT",
		`/api/books/${encodeBook(bookId)}/offscreen/profiles`,
		payload,
	);
}

export function runOffscreenEvolution(bookId, payload = {}) {
	return api("POST", `/api/books/${encodeBook(bookId)}/offscreen/run`, payload);
}

export function discoverOffscreenClues(bookId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/offscreen/discover`,
		payload,
	);
}

export function listOffscreenWatermarks(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/offscreen/watermarks${buildQuery(params)}`,
	);
}

export function listOffscreenEvents(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/offscreen/events${buildQuery(params)}`,
	);
}

export function listOffscreenClues(bookId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/offscreen/clues${buildQuery(params)}`,
	);
}

export function compareOffscreenEvolution(bookId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/offscreen/compare`,
		payload,
	);
}

// ---- 13. Long-Run Controllable Simulation: Checkpoints, Diff, Reject, Branch & Replay (#78) ----

export function listSimulationCheckpoints(bookId, simId) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/checkpoints`,
	);
}

export function getSimulationDiff(bookId, simId, params) {
	return api(
		"GET",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/diff${buildQuery(params)}`,
	);
}

export function rejectSimulationDelta(bookId, simId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/reject`,
		payload,
	);
}

export function branchSimulationFromCheckpoint(bookId, simId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/branch`,
		payload,
	);
}

export function replaySimulation(bookId, simId, payload = {}) {
	return api(
		"POST",
		`/api/books/${encodeBook(bookId)}/simulations/${encodeURIComponent(simId)}/replay`,
		payload,
	);
}
