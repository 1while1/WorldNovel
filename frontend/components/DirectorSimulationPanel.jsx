// 导演模拟沙盘（Director Simulation Sandbox）：
// 订阅 chat-event-hub 多路复用事件流存储（按 (runId, actorId) 隔离并发角色通道），
// 支持回合开始、暂停、注入导演约束/角色信念并恢复，同时展示各角色 POV 与信念状态，不阻塞写作对话流。
import { useEffect, useMemo, useRef, useState } from "react";
import { getApp } from "../lib/app-runtime.js";
import {
	createStreamStore,
	getDefaultStreamStore,
} from "../lib/chat-event-hub.js";

const DEFAULT_ACTORS = [
	{
		id: "actor-1",
		name: "主角",
		role: "主角",
		pov: "第一视角 · 谨慎试探",
		beliefs: ["城中必有内应"],
	},
	{
		id: "actor-2",
		name: "对手",
		role: "对手",
		pov: "观察视角 · 暗中布局",
		beliefs: ["钥匙仍在对方手中"],
	},
	{
		id: "actor-3",
		name: "盟友",
		role: "配角",
		pov: "侧翼视角 · 权衡利弊",
		beliefs: ["天亮前必须离开渡口"],
	},
];

export default function DirectorSimulationPanel({
	bookId,
	store: injectedStore,
	tickIntervalMs = 80,
}) {
	const storeRef = useRef(injectedStore || null);
	if (!storeRef.current) {
		storeRef.current =
			injectedStore || getDefaultStreamStore() || createStreamStore();
	}
	const store = storeRef.current;

	const [actors, setActors] = useState(DEFAULT_ACTORS);
	const [scenePrompt, setScenePrompt] = useState(
		"雨夜渡口对峙：三方各自隐瞒真实目的，等待黎明前的信号。",
	);
	const [worldConstraint, setWorldConstraint] = useState(
		"渡口已戒严，任何冲突都会惊动巡防。",
	);
	const [cueInput, setCueInput] = useState("");
	const [cueTarget, setCueTarget] = useState("all");
	const [beliefInput, setBeliefInput] = useState("");
	const [beliefActorId, setBeliefActorId] = useState(DEFAULT_ACTORS[0].id);
	const [runId, setRunId] = useState(() => `sim-${bookId || "local"}-1`);
	const [tickStatus, setTickStatus] = useState("idle"); // idle | running | paused | done
	const [tickCount, setTickCount] = useState(0);
	const [laneTick, setLaneTick] = useState(0);

	const timerRef = useRef(null);
	const pausedRef = useRef(false);
	const stepQueueRef = useRef([]);
	const seqByActorRef = useRef(new Map());

	useEffect(() => {
		if (!bookId) return;
		let alive = true;
		getApp()
			.api(
				"GET",
				`/api/books/${encodeURIComponent(bookId)}/characters?limit=12`,
			)
			.then((res) => {
				if (!alive) return;
				const items = (res?.characters || res?.items || []).slice(0, 3);
				if (items.length > 0) {
					const mapped = items.map((c, idx) => ({
						id: `char-${c.id}`,
						characterId: c.id,
						name: c.name,
						role: c.role || "角色",
						pov: c.role ? `${c.role}视角` : `视角 #${idx + 1}`,
						beliefs: c.intro
							? [String(c.intro).slice(0, 48)]
							: ["尚未设定信念"],
					}));
					setActors(mapped);
					setBeliefActorId(mapped[0].id);
				}
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [bookId]);

	useEffect(() => {
		const unsub = store.subscribe({ runId }, () => {
			setLaneTick((n) => n + 1);
		});
		return () => {
			unsub();
		};
	}, [store, runId]);

	useEffect(
		() => () => {
			if (timerRef.current) clearInterval(timerRef.current);
		},
		[],
	);

	function nextSeq(actorId) {
		const next = (seqByActorRef.current.get(actorId) || 0) + 1;
		seqByActorRef.current.set(actorId, next);
		return next;
	}

	function pumpQueue() {
		if (pausedRef.current) return;
		const batch = stepQueueRef.current.shift();
		if (!batch) {
			if (timerRef.current) {
				clearInterval(timerRef.current);
				timerRef.current = null;
			}
			setTickStatus("done");
			return;
		}
		for (const item of batch) {
			store.ingest({
				runId,
				actorId: item.actorId,
				seq: nextSeq(item.actorId),
				type: item.type,
				payload: item.payload,
			});
		}
	}

	function startTick() {
		if (timerRef.current) clearInterval(timerRef.current);
		const nextRun = `sim-${bookId || "local"}-${tickCount + 1}`;
		setTickCount((n) => n + 1);
		setRunId(nextRun);
		store.clearRun(nextRun);
		seqByActorRef.current = new Map();
		pausedRef.current = false;

		// 初始化每位角色的 POV 与信念，并按步排入并发多角色分片
		const initStep = [];
		const turnStep1 = [];
		const turnStep2 = [];
		const doneStep = [];
		for (const actor of actors) {
			initStep.push({
				actorId: actor.id,
				type: "pov",
				payload: { pov: actor.pov },
			});
			for (const b of actor.beliefs) {
				initStep.push({
					actorId: actor.id,
					type: "belief",
					payload: { belief: b },
				});
			}
			turnStep1.push({
				actorId: actor.id,
				type: "content",
				payload: {
					text: `【${actor.name}】审视局势（${scenePrompt.slice(0, 20)}…），谨记约束「${worldConstraint.slice(0, 18)}」。`,
				},
			});
			turnStep2.push({
				actorId: actor.id,
				type: "content",
				payload: {
					text: `基于信念「${actor.beliefs[0] || "保持戒备"}」，做出试探性回应。`,
				},
			});
			doneStep.push({
				actorId: actor.id,
				type: "done",
				payload: { status: "done" },
			});
		}

		// 立即同步写入首帧（确保订阅者立即可见并发角色通道）
		const firstSeqs = new Map();
		const pushWithRun = (ev) => {
			const seq = (firstSeqs.get(ev.actorId) || 0) + 1;
			firstSeqs.set(ev.actorId, seq);
			store.ingest({
				runId: nextRun,
				actorId: ev.actorId,
				seq,
				type: ev.type,
				payload: ev.payload,
			});
		};
		for (const ev of initStep) pushWithRun(ev);
		for (const ev of turnStep1) pushWithRun(ev);
		seqByActorRef.current = firstSeqs;
		stepQueueRef.current = [turnStep2, doneStep];
		setTickStatus("running");
		setLaneTick((n) => n + 1);

		timerRef.current = setInterval(() => {
			if (pausedRef.current) return;
			const batch = stepQueueRef.current.shift();
			if (!batch) {
				clearInterval(timerRef.current);
				timerRef.current = null;
				setTickStatus("done");
				return;
			}
			for (const item of batch) {
				const seq = (seqByActorRef.current.get(item.actorId) || 0) + 1;
				seqByActorRef.current.set(item.actorId, seq);
				store.ingest({
					runId: nextRun,
					actorId: item.actorId,
					seq,
					type: item.type,
					payload: item.payload,
				});
			}
		}, tickIntervalMs);
	}

	function pauseTick() {
		pausedRef.current = true;
		setTickStatus("paused");
		for (const actor of actors) {
			store.ingest({
				runId,
				actorId: actor.id,
				seq: nextSeq(actor.id),
				type: "status",
				payload: { status: "paused" },
			});
		}
	}

	function resumeTick() {
		pausedRef.current = false;
		setTickStatus("running");
		for (const actor of actors) {
			store.ingest({
				runId,
				actorId: actor.id,
				seq: nextSeq(actor.id),
				type: "status",
				payload: { status: "streaming" },
			});
		}
		if (!timerRef.current && stepQueueRef.current.length > 0) {
			timerRef.current = setInterval(pumpQueue, tickIntervalMs);
		}
	}

	function stopTick() {
		if (timerRef.current) {
			clearInterval(timerRef.current);
			timerRef.current = null;
		}
		stepQueueRef.current = [];
		pausedRef.current = false;
		setTickStatus("idle");
	}

	function injectDirectorCue(ev) {
		ev.preventDefault();
		const text = cueInput.trim();
		if (!text) return;
		const targets =
			cueTarget === "all" ? actors : actors.filter((a) => a.id === cueTarget);
		for (const actor of targets) {
			store.ingest({
				runId,
				actorId: actor.id,
				seq: nextSeq(actor.id),
				type: "director_cue",
				payload: { cue: text },
			});
			store.ingest({
				runId,
				actorId: actor.id,
				seq: nextSeq(actor.id),
				type: "content",
				payload: { text: `\n[导演干预：${text}] 调整行动策略。` },
			});
		}
		setCueInput("");
		setLaneTick((n) => n + 1);
	}

	function updateCharacterBelief(ev) {
		ev.preventDefault();
		const text = beliefInput.trim();
		if (!text || !beliefActorId) return;
		setActors((prev) =>
			prev.map((a) =>
				a.id === beliefActorId ? { ...a, beliefs: [...a.beliefs, text] } : a,
			),
		);
		store.ingest({
			runId,
			actorId: beliefActorId,
			seq: nextSeq(beliefActorId),
			type: "belief",
			payload: { belief: text },
		});
		setBeliefInput("");
		setLaneTick((n) => n + 1);
	}

	// biome-ignore lint/correctness/useExhaustiveDependencies: laneTick 驱动从多流存储读取最新通道快照
	const actorLanes = useMemo(
		() =>
			actors.map((actor) => ({
				actor,
				lane: store.getStream(runId, actor.id),
			})),
		[actors, store, runId, laneTick],
	);

	return (
		<section className="director-sandbox" aria-label="导演模拟沙盘">
			<div className="director-sandbox-head">
				<div>
					<span className="workbench-kicker">DIRECTOR SIMULATION SANDBOX</span>
					<h2>多角色导演模拟沙盘</h2>
				</div>
				<div className="director-tick-controls">
					<span className={`director-status-pill is-${tickStatus}`}>
						{tickStatus === "running"
							? "模拟进行中"
							: tickStatus === "paused"
								? "已暂停（可干预）"
								: tickStatus === "done"
									? "本回合完成"
									: "待命"}
					</span>
					<button
						type="button"
						className="btn btn-primary btn-small"
						data-sim-start="1"
						onClick={startTick}
					>
						开始模拟回合
					</button>
					{tickStatus === "running" ? (
						<button
							type="button"
							className="btn btn-outline btn-small"
							data-sim-pause="1"
							onClick={pauseTick}
						>
							暂停
						</button>
					) : null}
					{tickStatus === "paused" ? (
						<button
							type="button"
							className="btn btn-primary btn-small"
							data-sim-resume="1"
							onClick={resumeTick}
						>
							继续
						</button>
					) : null}
					{tickStatus === "running" || tickStatus === "paused" ? (
						<button
							type="button"
							className="btn btn-ghost btn-small"
							data-sim-stop="1"
							onClick={stopTick}
						>
							停止
						</button>
					) : null}
				</div>
			</div>

			<div className="director-config-grid">
				<label className="director-field">
					<span>场景设定</span>
					<input
						type="text"
						value={scenePrompt}
						onChange={(e) => setScenePrompt(e.target.value)}
					/>
				</label>
				<label className="director-field">
					<span>世界约束</span>
					<input
						type="text"
						value={worldConstraint}
						onChange={(e) => setWorldConstraint(e.target.value)}
					/>
				</label>
			</div>

			<div className="director-interventions">
				<form className="director-cue-form" onSubmit={injectDirectorCue}>
					<select
						aria-label="指令目标角色"
						value={cueTarget}
						onChange={(e) => setCueTarget(e.target.value)}
					>
						<option value="all">全部角色</option>
						{actors.map((a) => (
							<option key={a.id} value={a.id}>
								{a.name}
							</option>
						))}
					</select>
					<input
						type="text"
						data-director-cue-input="1"
						placeholder="注入导演指令或突发事件（暂停时也可立即生效）…"
						value={cueInput}
						onChange={(e) => setCueInput(e.target.value)}
					/>
					<button
						type="submit"
						className="btn btn-outline btn-small"
						data-director-cue-submit="1"
					>
						注入指令
					</button>
				</form>

				<form className="director-belief-form" onSubmit={updateCharacterBelief}>
					<select
						aria-label="更新信念角色"
						value={beliefActorId}
						onChange={(e) => setBeliefActorId(e.target.value)}
					>
						{actors.map((a) => (
							<option key={a.id} value={a.id}>
								{a.name}
							</option>
						))}
					</select>
					<input
						type="text"
						data-belief-input="1"
						placeholder="追加角色信念（如：察觉对方在说谎）…"
						value={beliefInput}
						onChange={(e) => setBeliefInput(e.target.value)}
					/>
					<button
						type="submit"
						className="btn btn-ghost btn-small"
						data-belief-submit="1"
					>
						更新信念
					</button>
				</form>
			</div>

			<div className="director-lanes-grid">
				{actorLanes.map(({ actor, lane }) => {
					const t = lane?.transcript;
					const beliefs = t?.beliefs?.length ? t.beliefs : actor.beliefs;
					const pov = t?.pov || actor.pov;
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
									{t?.status || "idle"}
								</span>
							</header>
							<div className="director-lane-pov">
								<span>POV：</span>
								<strong>{pov}</strong>
							</div>
							<div className="director-lane-beliefs">
								<span>信念：</span>
								<ul>
									{beliefs.map((b, idx) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: 信念列表按序追加
										<li key={idx}>{b}</li>
									))}
								</ul>
							</div>
							{cues.length > 0 ? (
								<div className="director-lane-cues">
									{cues.map((c, idx) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: 导演指令按序追加
										<span key={idx} className="director-cue-chip">
											{`导演：${c}`}
										</span>
									))}
								</div>
							) : null}
							<div className="director-lane-output">
								{t?.content || "点击「开始模拟回合」启动该角色并发流…"}
							</div>
						</article>
					);
				})}
			</div>
		</section>
	);
}
