// 导演模拟沙盘（Director Simulation Sandbox）：
// 对接真实无头多角色推演后端（POST /api/books/:bookId/simulations、
// GET /api/books/:bookId/simulations/:simId/stream SSE、cancel、promote），
// 复用 chat-event-hub 多路复用事件流存储（按 (runId, actorId) 隔离并发角色通道），
// 支持 disclosure_gate 视角保密门禁交互决策、simulation_paused 断点续演及沙盒提案采纳/丢弃。
import { useEffect, useMemo, useRef, useState } from "react";
import { getApp } from "../lib/app-runtime.js";
import {
	createStreamStore,
	getDefaultStreamStore,
} from "../lib/chat-event-hub.js";
import {
	cancelSimulation,
	getSimulation,
	listBranches,
	listSimulations,
	promoteSimulationProposals,
	revealFact,
	startSimulation,
	streamSimulation,
	upsertBelief,
} from "../lib/world-model-api.js";

const STATUS_LABELS = {
	idle: "待命",
	starting: "启动中…",
	running: "推演进行中",
	paused: "已暂停（可介入/续演）",
	finished: "推演完成",
	cancelled: "已取消",
	failed: "推演失败",
};

const TERMINAL_SSE_TYPES = new Set([
	"simulation_finished",
	"simulation_error",
	"simulation_cancelled",
	"simulation_paused",
]);

function actorKey(characterId) {
	return `char-${characterId}`;
}

export default function DirectorSimulationPanel({
	bookId,
	characters: injectedCharacters,
	store: injectedStore,
}) {
	const storeRef = useRef(injectedStore || null);
	if (!storeRef.current) {
		storeRef.current =
			injectedStore || getDefaultStreamStore() || createStreamStore();
	}
	const store = storeRef.current;

	const [characters, setCharacters] = useState(() =>
		Array.isArray(injectedCharacters) ? injectedCharacters : [],
	);
	const [selectedCharIds, setSelectedCharIds] = useState(() =>
		Array.isArray(injectedCharacters)
			? injectedCharacters.slice(0, 3).map((c) => c.id)
			: [],
	);
	const [branches, setBranches] = useState([]);
	const [branchId, setBranchId] = useState("");
	const [premise, setPremise] = useState(
		"雨夜渡口对峙：各方隐瞒真实目的，在巡防到来前试探彼此底牌。",
	);
	const [turns, setTurns] = useState(3);
	const [includeCritic, setIncludeCritic] = useState(false);

	const [simulations, setSimulations] = useState([]);
	const [activeSim, setActiveSim] = useState(null);
	const [status, setStatus] = useState("idle");
	const [error, setError] = useState(null);
	const [notice, setNotice] = useState(null);
	const [liveEvents, setLiveEvents] = useState([]);
	const [disclosureGates, setDisclosureGates] = useState([]);
	const [laneTick, setLaneTick] = useState(0);
	const [busyAction, setBusyAction] = useState(false);
	const [gateDecisionNote, setGateDecisionNote] = useState("");
	const [selectedProposalIds, setSelectedProposalIds] = useState([]);

	const streamHandleRef = useRef(null);
	const mountedRef = useRef(true);
	const seqByActorRef = useRef(new Map());

	const runId = activeSim?.id || `sim-${bookId || "local"}-idle`;

	function nextActorSeq(actorId) {
		const next = (seqByActorRef.current.get(actorId) || 0) + 1;
		seqByActorRef.current.set(actorId, next);
		return next;
	}

	function stopStreamOnly() {
		if (streamHandleRef.current) {
			streamHandleRef.current.abort("cleanup");
			streamHandleRef.current = null;
		}
	}

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (streamHandleRef.current) {
				streamHandleRef.current.abort("cleanup");
				streamHandleRef.current = null;
			}
		};
	}, []);

	useEffect(() => {
		if (!bookId) return;
		let alive = true;
		const app = getApp();

		const charPromise = Array.isArray(injectedCharacters)
			? Promise.resolve({ characters: injectedCharacters })
			: app
					.api(
						"GET",
						`/api/books/${encodeURIComponent(bookId)}/characters?limit=50`,
					)
					.catch(() => ({ characters: [] }));

		Promise.all([
			charPromise,
			listBranches(bookId).catch(() => ({ items: [] })),
			listSimulations(bookId).catch(() => ({ simulations: [] })),
		]).then(([charRes, branchRes, simRes]) => {
			if (!alive) return;
			const charList = charRes?.characters || charRes?.items || [];
			setCharacters(charList);
			setSelectedCharIds((prev) =>
				prev.length > 0 ? prev : charList.slice(0, 3).map((c) => c.id),
			);
			setBranches(branchRes?.items || []);
			setSimulations(simRes?.simulations || []);
		});

		return () => {
			alive = false;
		};
	}, [bookId, injectedCharacters]);

	useEffect(() => {
		const unsub = store.subscribe({ runId }, () => {
			if (mountedRef.current) setLaneTick((n) => n + 1);
		});
		return () => {
			unsub();
		};
	}, [store, runId]);

	function ingestSimEvent(simId, evt) {
		if (!evt || typeof evt !== "object") return;
		const payload = evt.payload || {};
		setLiveEvents((prev) => {
			if (prev.some((e) => e.seq === evt.seq && evt.seq != null)) return prev;
			return [...prev, evt];
		});

		if (evt.type === "simulation_started") {
			setStatus("running");
			const chars = Array.isArray(payload.characters) ? payload.characters : [];
			for (const c of chars) {
				const aid = actorKey(c.id);
				store.ingest({
					runId: simId,
					actorId: aid,
					seq: nextActorSeq(aid),
					type: "pov",
					payload: { pov: c.role ? `${c.role}视角` : "角色视角" },
				});
				store.ingest({
					runId: simId,
					actorId: aid,
					seq: nextActorSeq(aid),
					type: "status",
					payload: { status: "streaming" },
				});
			}
			return;
		}

		if (evt.type === "character_action") {
			const aid = actorKey(payload.characterId);
			const prefix = payload.turn ? `[第 ${payload.turn} 回合] ` : "";
			const suffix = payload.redacted ? "\n（已由视角保密门禁拦截脱敏）" : "";
			store.ingest({
				runId: simId,
				actorId: aid,
				seq: nextActorSeq(aid),
				type: "content",
				payload: {
					text: `${prefix}${payload.action || ""}${suffix}\n`,
				},
			});
			return;
		}

		if (evt.type === "disclosure_gate") {
			setDisclosureGates((prev) => [
				...prev,
				{
					seq: evt.seq,
					turn: payload.turn,
					characterId: payload.characterId,
					characterName: payload.characterName,
					attempt: payload.attempt,
					blocked: Boolean(payload.blocked),
					outcome: payload.outcome || (payload.blocked ? "retry" : "passed"),
					stage: payload.stage || "rule",
					leakedFactIds: Array.isArray(payload.leakedFactIds)
						? payload.leakedFactIds
						: [],
					violations: Array.isArray(payload.violations)
						? payload.violations
						: [],
					resolved: false,
				},
			]);
			if (payload.characterId != null) {
				const aid = actorKey(payload.characterId);
				store.ingest({
					runId: simId,
					actorId: aid,
					seq: nextActorSeq(aid),
					type: "director_cue",
					payload: {
						cue: payload.blocked
							? `保密门禁(${payload.outcome || "blocked"})：${(payload.leakedFactIds || []).join(", ") || "未知事实"}`
							: "保密门禁重试通过",
					},
				});
			}
			return;
		}

		if (evt.type === "simulation_paused") {
			setStatus("paused");
			setNotice(
				`推演已在第 ${payload.turn || "?"} 回合暂停（原因：${payload.reason || "checkpoint"}）。你可以调整设定、揭示信息或发起续演。`,
			);
			return;
		}

		if (evt.type === "simulation_finished") {
			setStatus("finished");
			return;
		}

		if (evt.type === "simulation_cancelled") {
			setStatus("cancelled");
			return;
		}

		if (evt.type === "simulation_error") {
			setStatus("failed");
			setError(payload.message || payload.code || "推演运行出错");
		}
	}

	async function refreshSimulationSnapshot(simId) {
		if (!bookId || !simId) return;
		try {
			const res = await getSimulation(bookId, simId);
			if (!mountedRef.current) return;
			if (res?.simulation) {
				setActiveSim(res.simulation);
				setStatus(res.simulation.status || "finished");
				setSimulations((prev) => {
					const others = prev.filter((s) => s.id !== res.simulation.id);
					return [res.simulation, ...others];
				});
			}
		} catch (_err) {
			// 忽略快照补拉失败，保留流中状态
		}
	}

	function attachStream(simId, afterSeq = 0) {
		stopStreamOnly();
		const handle = streamSimulation(bookId, simId, {
			afterSeq,
			onEvent: (evt) => {
				if (!mountedRef.current) return;
				ingestSimEvent(simId, evt);
				if (TERMINAL_SSE_TYPES.has(evt.type)) {
					refreshSimulationSnapshot(simId);
				}
			},
			onError: (err) => {
				if (!mountedRef.current) return;
				setError(err?.message || "推演 SSE 流连接失败");
				setStatus((prev) => (prev === "running" ? "failed" : prev));
			},
			onClose: ({ aborted }) => {
				if (!mountedRef.current) return;
				if (streamHandleRef.current === handle) {
					streamHandleRef.current = null;
				}
				if (!aborted) {
					refreshSimulationSnapshot(simId);
				}
			},
		});
		streamHandleRef.current = handle;
	}

	async function handleStartSimulation(overridePremise) {
		const finalPremise = String(
			overridePremise !== undefined ? overridePremise : premise,
		).trim();
		if (!finalPremise) {
			setError("请填写推演场景前提（premise）");
			return;
		}
		if (!selectedCharIds.length) {
			setError("请至少选择一位参与推演的角色");
			return;
		}
		stopStreamOnly();
		setError(null);
		setNotice(null);
		setBusyAction(true);
		setStatus("starting");
		setLiveEvents([]);
		setDisclosureGates([]);
		seqByActorRef.current = new Map();

		try {
			const res = await startSimulation(bookId, {
				premise: finalPremise,
				characterIds: selectedCharIds,
				turns: Math.max(1, Math.min(20, Number(turns) || 3)),
				branchId: branchId || undefined,
				includeCritic,
			});
			if (!mountedRef.current) return;
			const sim = res?.simulation;
			if (!sim?.id) {
				throw new Error("服务端未返回推演会话 ID");
			}
			store.clearRun(sim.id);
			setActiveSim(sim);
			setStatus(sim.status || "running");
			setSimulations((prev) => [sim, ...prev.filter((s) => s.id !== sim.id)]);
			attachStream(sim.id, 0);
		} catch (err) {
			if (!mountedRef.current) return;
			setStatus("failed");
			setError(err?.message || "启动推演失败");
		} finally {
			if (mountedRef.current) setBusyAction(false);
		}
	}

	async function handleCancel() {
		if (!activeSim?.id) return;
		setBusyAction(true);
		setError(null);
		try {
			const res = await cancelSimulation(bookId, activeSim.id);
			stopStreamOnly();
			if (!mountedRef.current) return;
			const sim = res?.simulation || { ...activeSim, status: "cancelled" };
			setActiveSim(sim);
			setStatus(sim.status || "cancelled");
			setNotice("已向后端发送取消请求，推演已中止。");
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "取消推演失败");
		} finally {
			if (mountedRef.current) setBusyAction(false);
		}
	}

	async function handleResumeContinuation() {
		if (!activeSim) return;
		const summary = (activeSim.transcript || [])
			.map((t) => `第${t.turn}回合：${t.resolution || t.observation || ""}`)
			.join("\n")
			.slice(-600);
		const continuationPremise = [
			premise.trim(),
			summary ? `【接续前情】\n${summary}` : "",
			gateDecisionNote.trim()
				? `【导演裁定/干预】${gateDecisionNote.trim()}`
				: "",
		]
			.filter(Boolean)
			.join("\n\n");
		setGateDecisionNote("");
		await handleStartSimulation(continuationPremise);
	}

	async function handlePromoteProposals() {
		if (!activeSim?.id) return;
		const idProposals = (activeSim?.scratchpad?.proposals || []).filter(
			(p) => p?.id != null,
		);
		const payload =
			idProposals.length > 0 && selectedProposalIds.length > 0
				? { proposalIds: selectedProposalIds }
				: {};
		setBusyAction(true);
		setError(null);
		try {
			const res = await promoteSimulationProposals(
				bookId,
				activeSim.id,
				payload,
			);
			if (!mountedRef.current) return;
			const promotedCount = Array.isArray(res?.promoted)
				? res.promoted.length
				: 0;
			const skippedCount = Array.isArray(res?.skipped) ? res.skipped.length : 0;
			setNotice(
				`已采纳 ${promotedCount} 条沙盒提案至「待审提案」（跳过 ${skippedCount} 条）。`,
			);
			await refreshSimulationSnapshot(activeSim.id);
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "采纳提案失败");
		} finally {
			if (mountedRef.current) setBusyAction(false);
		}
	}

	function handleDiscardSimulation() {
		stopStreamOnly();
		setActiveSim(null);
		setLiveEvents([]);
		setDisclosureGates([]);
		setStatus("idle");
		setError(null);
		setNotice("已放弃当前沙盒视图（未向正典写入任何提案）。");
	}

	async function handleSelectHistorySim(simId) {
		if (!simId) return;
		stopStreamOnly();
		setError(null);
		setNotice(null);
		try {
			const res = await getSimulation(bookId, simId);
			if (!mountedRef.current) return;
			const sim = res?.simulation;
			if (!sim) return;
			store.clearRun(sim.id);
			seqByActorRef.current = new Map();
			setActiveSim(sim);
			setStatus(sim.status || "finished");
			setLiveEvents([]);
			setDisclosureGates([]);
			for (const evt of res?.events || []) {
				ingestSimEvent(sim.id, evt);
			}
			if (sim.status === "running") {
				const lastSeq = (res?.events || []).reduce(
					(m, e) => Math.max(m, Number(e.seq) || 0),
					0,
				);
				attachStream(sim.id, lastSeq);
			}
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "加载推演会话失败");
		}
	}

	async function handleGateDecision(gate, decision) {
		if (!gate) return;
		setBusyAction(true);
		setError(null);
		try {
			const factKey = gate.leakedFactIds?.[0] || `sim_fact_${gate.seq || 1}`;
			if (decision === "reveal") {
				const res = await revealFact(bookId, {
					character_id: gate.characterId,
					fact_key: factKey,
					belief_claim:
						gateDecisionNote.trim() || `导演在推演中向该角色揭示 ${factKey}`,
					note: "来自导演推演保密门禁裁定",
					mode: "proposal",
				});
				const pid = res?.proposal?.id;
				setNotice(
					`已暂存向「${gate.characterName}」揭示事实 ${factKey} 的待审提案${pid ? `（#${pid}）` : ""}，请前往「待审提案」审核后生效（正典尚未修改）。`,
				);
			} else if (decision === "false_belief") {
				const res = await upsertBelief(bookId, {
					character_id: gate.characterId,
					fact_key: factKey,
					status: "false_belief",
					belief_claim: gateDecisionNote.trim() || `对 ${factKey} 持有误判认知`,
					note: "来自导演推演保密门禁裁定",
					mode: "proposal",
				});
				const pid = res?.proposal?.id;
				setNotice(
					`已暂存为「${gate.characterName}」写入误信状态（${factKey}）的待审提案${pid ? `（#${pid}）` : ""}，请前往「待审提案」审核后生效（正典尚未修改）。`,
				);
			} else {
				setNotice(`已保留保密隔离并跳过该门禁告警（${factKey}）。`);
			}
			setDisclosureGates((prev) =>
				prev.map((g) =>
					g.seq === gate.seq ? { ...g, resolved: true, decision } : g,
				),
			);
		} catch (err) {
			if (!mountedRef.current) return;
			setError(err?.message || "执行门禁决策失败");
		} finally {
			if (mountedRef.current) setBusyAction(false);
		}
	}

	function toggleCharacter(charId) {
		setSelectedCharIds((prev) =>
			prev.includes(charId)
				? prev.filter((id) => id !== charId)
				: [...prev, charId],
		);
	}

	const participatingActors = useMemo(() => {
		if (activeSim?.characters?.length) {
			return activeSim.characters.map((c) => ({
				id: actorKey(c.id),
				characterId: c.id,
				name: c.name,
				role: c.role || "角色",
			}));
		}
		return characters
			.filter((c) => selectedCharIds.includes(c.id))
			.map((c) => ({
				id: actorKey(c.id),
				characterId: c.id,
				name: c.name,
				role: c.role || "角色",
			}));
	}, [activeSim, characters, selectedCharIds]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: laneTick 驱动从多流存储读取最新通道快照
	const actorLanes = useMemo(
		() =>
			participatingActors.map((actor) => ({
				actor,
				lane: store.getStream(runId, actor.id),
			})),
		[participatingActors, store, runId, laneTick],
	);

	const proposals = useMemo(
		() => activeSim?.scratchpad?.proposals || [],
		[activeSim],
	);
	useEffect(() => {
		const ids = proposals.filter((p) => p?.id != null).map((p) => p.id);
		setSelectedProposalIds(ids);
	}, [proposals]);
	const proposalReviewHref = bookId
		? `#/book/${encodeURIComponent(bookId)}/workbench/proposals?source_type=simulation`
		: "#/workbench/proposals";
	const gmEvents = liveEvents.filter(
		(e) =>
			e.type === "gm_observation" ||
			e.type === "gm_resolution" ||
			e.type === "critic_review" ||
			e.type === "turn_started",
	);

	return (
		<section className="director-sandbox" aria-label="导演模拟沙盘">
			<div className="director-sandbox-head">
				<div>
					<span className="workbench-kicker">DIRECTOR SIMULATION SANDBOX</span>
					<h2>多角色导演推演沙盘</h2>
				</div>
				<div className="director-tick-controls">
					<span
						className={`director-status-pill is-${status}`}
						data-sim-status={status}
					>
						{STATUS_LABELS[status] || status}
					</span>
					<button
						type="button"
						className="btn btn-primary btn-small"
						data-sim-start="1"
						disabled={
							busyAction || status === "running" || !selectedCharIds.length
						}
						onClick={() => handleStartSimulation()}
					>
						开始真实推演
					</button>
					{status === "running" ? (
						<button
							type="button"
							className="btn btn-outline btn-small"
							data-sim-cancel="1"
							disabled={busyAction}
							onClick={handleCancel}
						>
							取消推演
						</button>
					) : null}
					{status === "paused" ? (
						<button
							type="button"
							className="btn btn-primary btn-small"
							data-sim-resume="1"
							disabled={busyAction}
							onClick={handleResumeContinuation}
						>
							继续推演
						</button>
					) : null}
					{activeSim && status !== "running" ? (
						<button
							type="button"
							className="btn btn-ghost btn-small"
							data-sim-discard="1"
							disabled={busyAction}
							onClick={handleDiscardSimulation}
						>
							清空视图
						</button>
					) : null}
				</div>
			</div>

			{error ? (
				<div className="workbench-error" role="alert">
					{error}
				</div>
			) : null}
			{notice ? (
				<div className="studio-notice" role="status">
					{notice}
				</div>
			) : null}

			<div className="director-config-grid">
				<label className="director-field">
					<span>场景前提（Premise）</span>
					<input
						type="text"
						data-sim-premise="1"
						value={premise}
						onChange={(e) => setPremise(e.target.value)}
						placeholder="描述本场推演的冲突起点与场景环境…"
					/>
				</label>
				<div className="director-inline-fields">
					<label className="director-field">
						<span>推演回合数</span>
						<input
							type="number"
							min={1}
							max={20}
							data-sim-turns="1"
							value={turns}
							onChange={(e) => setTurns(Number(e.target.value) || 1)}
						/>
					</label>
					<label className="director-field">
						<span>目标分支（可选）</span>
						<select
							aria-label="推演目标分支"
							value={branchId}
							onChange={(e) => setBranchId(e.target.value)}
						>
							<option value="">正典主线（沙盒隔离）</option>
							{branches.map((b) => (
								<option key={b.id} value={String(b.id)}>
									{b.name}
								</option>
							))}
						</select>
					</label>
					<label className="director-checkbox">
						<input
							type="checkbox"
							checked={includeCritic}
							onChange={(e) => setIncludeCritic(e.target.checked)}
						/>
						<span>启用剧情评论员</span>
					</label>
				</div>
			</div>

			<fieldset className="director-char-picker" aria-label="参与角色选择">
				<span className="director-picker-label">参与角色：</span>
				{characters.length === 0 ? (
					<span className="field-hint">
						当前书籍暂无角色，请先在「人物」工作台创建角色。
					</span>
				) : (
					characters.map((c) => {
						const checked = selectedCharIds.includes(c.id);
						return (
							<label
								key={c.id}
								className={`director-char-chip${checked ? " is-selected" : ""}`}
							>
								<input
									type="checkbox"
									data-sim-char={c.id}
									checked={checked}
									onChange={() => toggleCharacter(c.id)}
								/>
								<span>{c.name}</span>
							</label>
						);
					})
				)}
			</fieldset>

			{disclosureGates.length > 0 ? (
				<section
					className="director-disclosure-panel"
					aria-label="视角保密门禁检查点"
				>
					<h3>视角保密门禁（Disclosure Gate）</h3>
					<label className="director-field">
						<span>导演裁定备注 / 揭示说明（可选）</span>
						<input
							type="text"
							data-gate-note="1"
							value={gateDecisionNote}
							onChange={(e) => setGateDecisionNote(e.target.value)}
							placeholder="填写揭示上下文或调整后续推演指令…"
						/>
					</label>
					<ul className="director-gate-list">
						{disclosureGates.map((gate, idx) => (
							<li
								key={`${gate.seq ?? idx}-${gate.characterId}`}
								data-disclosure-gate={gate.seq ?? idx}
								className={`director-gate-item${gate.blocked ? " is-blocked" : " is-passed"}`}
							>
								<div>
									<strong>
										第 {gate.turn || "?"} 回合 ·{" "}
										{gate.characterName || `角色#${gate.characterId}`}
									</strong>
									<span className="studio-badge">{gate.outcome}</span>
									{gate.leakedFactIds.length > 0 ? (
										<p>泄露事实：{gate.leakedFactIds.join("、")}</p>
									) : null}
								</div>
								{gate.blocked && !gate.resolved ? (
									<div className="director-gate-actions">
										<button
											type="button"
											className="btn btn-primary btn-small"
											data-gate-reveal={gate.seq ?? idx}
											disabled={busyAction}
											onClick={() => handleGateDecision(gate, "reveal")}
										>
											向该角色揭示
										</button>
										<button
											type="button"
											className="btn btn-outline btn-small"
											data-gate-false-belief={gate.seq ?? idx}
											disabled={busyAction}
											onClick={() => handleGateDecision(gate, "false_belief")}
										>
											设为误信
										</button>
										<button
											type="button"
											className="btn btn-ghost btn-small"
											data-gate-skip={gate.seq ?? idx}
											disabled={busyAction}
											onClick={() => handleGateDecision(gate, "skip")}
										>
											保持隔离
										</button>
									</div>
								) : gate.resolved ? (
									<span className="field-hint">已裁定（{gate.decision}）</span>
								) : null}
							</li>
						))}
					</ul>
				</section>
			) : null}

			<div className="director-lanes-grid">
				{actorLanes.map(({ actor, lane }) => {
					const t = lane?.transcript;
					const cues = t?.cues || [];
					return (
						<article
							key={actor.id}
							data-actor-lane={actor.id}
							className="director-actor-lane"
						>
							<header className="director-lane-head">
								<div>
									<strong>{actor.name}</strong>
									<span className="director-actor-role">{actor.role}</span>
								</div>
								<span className="director-lane-status">
									{t?.status || status}
								</span>
							</header>
							{cues.length > 0 ? (
								<div className="director-lane-cues">
									{cues.map((c, idx) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: 门禁提示按序追加
										<span key={idx} className="director-cue-chip">
											{c}
										</span>
									))}
								</div>
							) : null}
							<div className="director-lane-output">
								{t?.content ||
									"点击「开始真实推演」后，此处将实时接收该角色的行动与台词流…"}
							</div>
						</article>
					);
				})}
			</div>

			{gmEvents.length > 0 ? (
				<section className="director-gm-feed" aria-label="主持人裁决时间线">
					<h3>主持人观察与回合裁决</h3>
					<ol className="director-gm-list">
						{gmEvents.map((ev, idx) => (
							<li key={ev.seq ?? idx} data-gm-event={ev.type}>
								<span className="studio-badge">{ev.type}</span>
								{ev.payload?.turn ? (
									<strong>第 {ev.payload.turn} 回合：</strong>
								) : null}
								<span>{ev.payload?.text || ""}</span>
							</li>
						))}
					</ol>
				</section>
			) : null}

			{proposals.length > 0 ? (
				<section className="director-proposals-box" aria-label="沙盒暂存提案">
					<div className="director-proposals-head">
						<h3>沙盒暂存提案（{proposals.length} 项）</h3>
						<div className="studio-row-actions">
							<a
								href={proposalReviewHref}
								className="btn btn-outline btn-small"
								data-open-proposal-review="1"
							>
								前往提案评审台
							</a>
							<button
								type="button"
								className="btn btn-primary btn-small"
								data-sim-promote="1"
								disabled={
									busyAction ||
									(proposals.some((p) => p?.id != null) &&
										selectedProposalIds.length === 0)
								}
								onClick={handlePromoteProposals}
							>
								采纳至待审提案
								{selectedProposalIds.length > 0
									? `（${selectedProposalIds.length}）`
									: ""}
							</button>
						</div>
					</div>
					<ul>
						{proposals.map((p, idx) => {
							const hasId = p?.id != null;
							const checked = hasId && selectedProposalIds.includes(p.id);
							return (
								<li key={p.id || idx}>
									{hasId ? (
										<label className="director-proposal-item">
											<input
												type="checkbox"
												data-sim-proposal-select={p.id}
												checked={checked}
												onChange={() =>
													setSelectedProposalIds((prev) =>
														prev.includes(p.id)
															? prev.filter((id) => id !== p.id)
															: [...prev, p.id],
													)
												}
											/>
											<span>
												<strong>
													{p.title || p.summary || `提案 #${idx + 1}`}
												</strong>
												{p.summary && p.title ? (
													<span> — {p.summary}</span>
												) : null}
											</span>
										</label>
									) : (
										<>
											<strong>
												{p.title || p.summary || `提案 #${idx + 1}`}
											</strong>
											{p.summary && p.title ? (
												<span> — {p.summary}</span>
											) : null}
										</>
									)}
								</li>
							);
						})}
					</ul>
				</section>
			) : null}

			{simulations.length > 0 ? (
				<section className="director-history" aria-label="历史推演会话">
					<h3>推演会话记录</h3>
					<div className="director-history-list">
						{simulations.slice(0, 8).map((sim) => (
							<button
								key={sim.id}
								type="button"
								data-sim-history={sim.id}
								className={`director-history-item${activeSim?.id === sim.id ? " active" : ""}`}
								onClick={() => handleSelectHistorySim(sim.id)}
							>
								<strong>{sim.premise?.slice(0, 36) || sim.id}</strong>
								<span>
									{STATUS_LABELS[sim.status] || sim.status} ·{" "}
									{sim.currentTurn || 0}/{sim.turns || 0} 回合
								</span>
							</button>
						))}
					</div>
				</section>
			) : null}
		</section>
	);
}
