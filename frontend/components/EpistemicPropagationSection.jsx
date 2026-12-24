// Issue #74 信息传播、定向信任、信念纠错历史与记忆显著性衰减子工作台
// 挂载于 EpistemicInspectorPanel 的「传播与信任」标签页中，严格遵循：
// - 定向信任（GET/PUT /relations/trust）独立建模 A->B 与 B->A 信任度；
// - 转述台账（POST/GET /epistemic/transmissions、/chain、/ablation）区分本人所信与对外所说、失真类型与采信理由；
// - 同锚点信念纠错（POST /epistemic/beliefs/correct）保留完整历史版本链（GET /epistemic/beliefs/history）；
// - 记忆显著性衰减（GET /epistemic/beliefs/salience、POST /epistemic/beliefs/decay）仅影响主观回忆，不改写客观事实。
import { useCallback, useEffect, useMemo, useState } from "react";
import {
	compareTransmissionAblation,
	correctBelief,
	decayBeliefSalience,
	getBeliefSalience,
	getDirectionalTrust,
	getTransmissionChain,
	listBeliefHistory,
	listTransmissions,
	recordTransmission,
	setDirectionalTrust,
} from "../lib/world-model-api.js";

const DISTORTION_LABELS = {
	truthful: "如实转述（truthful）",
	lie: "蓄意撒谎（lie）",
	exaggeration: "夸大其词（exaggeration）",
	omission: "刻意隐瞒（omission）",
};

const SOURCE_TYPE_LABELS = {
	hearsay: "口耳相传（hearsay）",
	direct: "当面告知（direct）",
	rumor: "坊间流言（rumor）",
	letter: "书信密报（letter）",
	intercepted: "截获情报（intercepted）",
};

const ADOPTION_LABELS = {
	accepted: "已采信（accepted）",
	false_belief: "形成误信（false_belief）",
	suspected: "存疑观望（suspected）",
	rejected: "已拒绝（rejected）",
};

const STATUS_LABELS = {
	known: "已知",
	suspected: "怀疑",
	false_belief: "误信",
	unknown: "未知",
};

function fmtTrust(val) {
	const num = Number(val);
	if (!Number.isFinite(num)) return "0.50";
	return num.toFixed(2);
}

function fmtPct(val) {
	const num = Number(val);
	if (!Number.isFinite(num)) return "100%";
	return `${Math.round(Math.max(0, Math.min(1, num)) * 100)}%`;
}

export default function EpistemicPropagationSection({
	bookId,
	characters = [],
	branchId = "",
	onDataChanged,
}) {
	const [error, setError] = useState(null);
	const [notice, setNotice] = useState(null);
	const [busy, setBusy] = useState(false);

	// 1. Directional Trust
	const [trustFromId, setTrustFromId] = useState("");
	const [trustToId, setTrustToId] = useState("");
	const [trustScore, setTrustScore] = useState("0.5");
	const [trustInfo, setTrustInfo] = useState(null);

	// 2. Transmissions & Provenance Chain & Ablation
	const [transmissions, setTransmissions] = useState([]);
	const [transLoading, setTransLoading] = useState(false);
	const [transFactFilter, setTransFactFilter] = useState("");
	const [speakerId, setSpeakerId] = useState("");
	const [listenerId, setListenerId] = useState("");
	const [transFactKey, setTransFactKey] = useState("");
	const [transSourceType, setTransSourceType] = useState("hearsay");
	const [transParentId, setTransParentId] = useState("");
	const [transWorldDay, setTransWorldDay] = useState("1");
	const [speakerBelieved, setSpeakerBelieved] = useState("");
	const [statedContent, setStatedContent] = useState("");
	const [distortionType, setDistortionType] = useState("truthful");
	const [deceptionMotive, setDeceptionMotive] = useState("");
	const [selectedChain, setSelectedChain] = useState(null);
	const [ablationResult, setAblationResult] = useState(null);

	// 3. Same-Anchor Belief Correction & History Timeline
	const [correctCharId, setCorrectCharId] = useState("");
	const [correctFactKey, setCorrectFactKey] = useState("");
	const [correctNewStatus, setCorrectNewStatus] = useState("known");
	const [correctNewClaim, setCorrectNewClaim] = useState("");
	const [correctEvidenceId, setCorrectEvidenceId] = useState("");
	const [correctNote, setCorrectNote] = useState("");
	const [correctionHistory, setCorrectionHistory] = useState([]);

	// 4. Memory Salience Decay (subjective recall only)
	const [salienceCharId, setSalienceCharId] = useState("");
	const [salienceElapsedDays, setSalienceElapsedDays] = useState("15");
	const [salienceMinThreshold, setSalienceMinThreshold] = useState("0.25");
	const [salienceReport, setSalienceReport] = useState(null);

	const charNameById = useMemo(() => {
		const map = new Map();
		for (const c of characters) {
			map.set(Number(c.id), c.name);
		}
		return map;
	}, [characters]);

	useEffect(() => {
		if (!characters.length) return;
		if (!trustFromId) setTrustFromId(String(characters[0].id));
		if (!trustToId && characters.length > 1) {
			setTrustToId(String(characters[1].id));
		}
		if (!speakerId) setSpeakerId(String(characters[0].id));
		if (!listenerId && characters.length > 1) {
			setListenerId(String(characters[1].id));
		}
		if (!correctCharId) setCorrectCharId(String(characters[0].id));
	}, [
		characters,
		trustFromId,
		trustToId,
		speakerId,
		listenerId,
		correctCharId,
	]);

	const loadTransmissionsList = useCallback(async () => {
		if (!bookId) return;
		setTransLoading(true);
		try {
			const res = await listTransmissions(bookId, {
				...(branchId ? { branch_id: branchId } : {}),
				...(transFactFilter.trim() ? { fact_key: transFactFilter.trim() } : {}),
			});
			setTransmissions(Array.isArray(res?.items) ? res.items : []);
		} catch (err) {
			setError(err?.message || "加载转述记录失败");
		} finally {
			setTransLoading(false);
		}
	}, [bookId, branchId, transFactFilter]);

	useEffect(() => {
		loadTransmissionsList();
	}, [loadTransmissionsList]);

	const loadDirectionalTrust = useCallback(
		async (fromId, toId) => {
			if (!bookId || !fromId || !toId || fromId === toId) return;
			try {
				const res = await getDirectionalTrust(bookId, {
					from_character_id: fromId,
					to_character_id: toId,
				});
				setTrustInfo(res || null);
				if (res?.trust_score !== undefined) {
					setTrustScore(String(res.trust_score));
				}
			} catch (err) {
				setError(err?.message || "查询定向信任失败");
			}
		},
		[bookId],
	);

	useEffect(() => {
		if (trustFromId && trustToId && trustFromId !== trustToId) {
			loadDirectionalTrust(trustFromId, trustToId);
		}
	}, [trustFromId, trustToId, loadDirectionalTrust]);

	async function handleSaveTrust(ev) {
		ev.preventDefault();
		if (!trustFromId || !trustToId || trustFromId === trustToId) {
			setError("请选择两位不同的角色以配置定向信任度");
			return;
		}
		const parsed = Number(trustScore);
		if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
			setError("定向信任度必须是 0.00 到 1.00 之间的数值");
			return;
		}
		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			const res = await setDirectionalTrust(bookId, {
				from_character_id: Number(trustFromId),
				to_character_id: Number(trustToId),
				trust_score: parsed,
			});
			setTrustInfo(res || null);
			setNotice(
				`已保存定向信任：${charNameById.get(Number(trustFromId)) || trustFromId} → ${charNameById.get(Number(trustToId)) || trustToId} = ${fmtTrust(res?.trust_score ?? parsed)}`,
			);
		} catch (err) {
			setError(err?.message || "保存定向信任失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleRecordTransmission(ev) {
		ev.preventDefault();
		if (!speakerId || !listenerId || speakerId === listenerId) {
			setError("说话者与听者必须是两位不同的角色");
			return;
		}
		if (!transFactKey.trim()) {
			setError("请填写转述涉及的 fact_key");
			return;
		}
		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			const payload = {
				speaker_id: Number(speakerId),
				listener_id: Number(listenerId),
				fact_key: transFactKey.trim(),
				source_type: transSourceType,
				distortion_type: distortionType,
				speaker_believed_content: speakerBelieved.trim(),
				stated_content: statedContent.trim(),
				deception_motive: deceptionMotive.trim(),
				...(transParentId
					? { source_transmission_id: Number(transParentId) }
					: {}),
				...(transWorldDay !== "" ? { world_day: Number(transWorldDay) } : {}),
				...(branchId ? { branch_id: Number(branchId) } : {}),
			};
			const res = await recordTransmission(bookId, payload);
			const outcome =
				res?.adoption?.adoption_outcome ||
				res?.transmission?.adoption_outcome ||
				"recorded";
			setNotice(
				`已记录转述 #${res?.transmission?.id ?? "?"}（采信结果：${ADOPTION_LABELS[outcome] || outcome}）`,
			);
			setStatedContent("");
			setDeceptionMotive("");
			await loadTransmissionsList();
			onDataChanged?.();
		} catch (err) {
			setError(err?.message || "记录信息转述失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleInspectChain(transmissionId) {
		if (!transmissionId) return;
		setBusy(true);
		setError(null);
		try {
			const res = await getTransmissionChain(bookId, transmissionId);
			setSelectedChain(res || null);
		} catch (err) {
			setError(err?.message || "加载转述来源链失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleRunAblation(transmissionId) {
		if (!transmissionId) return;
		setBusy(true);
		setError(null);
		try {
			const res = await compareTransmissionAblation(bookId, {
				remove_transmission_ids: [Number(transmissionId)],
				...(transFactFilter.trim() ? { fact_key: transFactFilter.trim() } : {}),
				...(branchId ? { branch_id: Number(branchId) } : {}),
			});
			setAblationResult(res || null);
		} catch (err) {
			setError(err?.message || "执行转述消融对照失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleLoadCorrectionHistory() {
		if (!correctCharId || !correctFactKey.trim()) {
			setError("请选择角色并填写 fact_key 以查询纠错历史");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const res = await listBeliefHistory(bookId, {
				character_id: Number(correctCharId),
				fact_key: correctFactKey.trim(),
				...(branchId ? { branch_id: Number(branchId) } : {}),
			});
			setCorrectionHistory(Array.isArray(res?.items) ? res.items : []);
		} catch (err) {
			setError(err?.message || "加载信念纠错历史失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleCorrectBelief(ev) {
		ev.preventDefault();
		if (!correctCharId || !correctFactKey.trim()) {
			setError("请选择角色并填写 fact_key");
			return;
		}
		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			const res = await correctBelief(bookId, {
				character_id: Number(correctCharId),
				fact_key: correctFactKey.trim(),
				new_status: correctNewStatus,
				new_claim: correctNewClaim.trim(),
				...(correctEvidenceId.trim()
					? { contradicting_evidence_id: Number(correctEvidenceId) }
					: {}),
				note: correctNote.trim() || "新证据纠错更新",
				...(branchId ? { branch_id: Number(branchId) } : {}),
			});
			const history = Array.isArray(res?.history) ? res.history : [];
			setCorrectionHistory(history);
			setNotice(
				`已追加纠错版本 v${res?.current_belief?.version ?? history.length}，原信念历史已完整保留。`,
			);
			setCorrectNote("");
			onDataChanged?.();
		} catch (err) {
			setError(err?.message || "执行信念纠错失败");
		} finally {
			setBusy(false);
		}
	}

	async function handlePreviewSalience() {
		setBusy(true);
		setError(null);
		try {
			const res = await getBeliefSalience(bookId, {
				...(salienceCharId ? { character_id: Number(salienceCharId) } : {}),
				elapsed_days: Number(salienceElapsedDays) || 0,
				min_salience: Number(salienceMinThreshold) || 0.25,
				...(branchId ? { branch_id: Number(branchId) } : {}),
			});
			setSalienceReport(res || null);
		} catch (err) {
			setError(err?.message || "预览记忆显著性衰减失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleApplySalienceDecay() {
		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			const res = await decayBeliefSalience(bookId, {
				...(salienceCharId ? { character_id: Number(salienceCharId) } : {}),
				elapsed_days: Number(salienceElapsedDays) || 0,
				min_salience: Number(salienceMinThreshold) || 0.25,
				persist: true,
				...(branchId ? { branch_id: Number(branchId) } : {}),
			});
			setSalienceReport(res || null);
			setNotice(
				`已更新 ${res?.updated_count ?? 0} 条主观记忆显著性（仅影响主观回忆，不改写客观事实）。`,
			);
			onDataChanged?.();
		} catch (err) {
			setError(err?.message || "执行记忆衰减失败");
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="epistemic-propagation-stack" data-epistemic-propagation="1">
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

			{/* 1. 定向信任编辑器 */}
			<form
				className="studio-card"
				data-directional-trust-panel="1"
				onSubmit={handleSaveTrust}
			>
				<h3>定向信任度配置（Directional Trust）</h3>
				<p className="field-hint">
					A 对 B 的信任度与 B 对 A
					的信任度相互独立（0.00–1.00），决定转述采信阈值（≥0.60 采信，0.35–0.59
					存疑，&lt;0.35 拒绝）。
				</p>
				<div className="director-inline-fields">
					<label className="director-field">
						<span>信任方（听者）</span>
						<select
							aria-label="信任方角色"
							data-trust-from="1"
							value={trustFromId}
							onChange={(e) => setTrustFromId(e.target.value)}
						>
							<option value="">选择角色…</option>
							{characters.map((c) => (
								<option key={c.id} value={String(c.id)}>
									{c.name}
								</option>
							))}
						</select>
					</label>
					<label className="director-field">
						<span>被信任方（说话者）</span>
						<select
							aria-label="被信任方角色"
							data-trust-to="1"
							value={trustToId}
							onChange={(e) => setTrustToId(e.target.value)}
						>
							<option value="">选择角色…</option>
							{characters.map((c) => (
								<option key={c.id} value={String(c.id)}>
									{c.name}
								</option>
							))}
						</select>
					</label>
					<label className="director-field">
						<span>定向信任度（0.00 - 1.00）</span>
						<div className="propagation-slider-row">
							<input
								type="range"
								min="0"
								max="1"
								step="0.05"
								aria-label="定向信任度滑块"
								value={trustScore}
								onChange={(e) => setTrustScore(e.target.value)}
							/>
							<input
								type="number"
								min="0"
								max="1"
								step="0.01"
								data-trust-score="1"
								aria-label="定向信任度数值"
								value={trustScore}
								onChange={(e) => setTrustScore(e.target.value)}
							/>
						</div>
					</label>
				</div>
				<div className="studio-row-actions">
					<button
						type="submit"
						className="btn btn-primary btn-small"
						data-trust-save="1"
						disabled={
							busy || !trustFromId || !trustToId || trustFromId === trustToId
						}
					>
						保存定向信任
					</button>
					{trustInfo ? (
						<span className="studio-badge" data-trust-readout="1">
							当前：{fmtTrust(trustInfo.trust_score)}
							{trustInfo.trust_a_to_b !== undefined
								? `（A→B ${fmtTrust(trustInfo.trust_a_to_b)} / B→A ${fmtTrust(trustInfo.trust_b_to_a)}）`
								: ""}
							{trustInfo.relation_public_id
								? ` · 关系 ${trustInfo.relation_public_id}`
								: " · 默认中性"}
						</span>
					) : null}
				</div>
			</form>

			{/* 2. 信息传播与转述台账 */}
			<div className="studio-card" data-transmission-panel="1">
				<div className="studio-detail-head">
					<h3>信息转述与传播链（Information Transmissions）</h3>
					<div className="studio-row-actions">
						<input
							type="text"
							placeholder="按 fact_key 筛选…"
							aria-label="按 fact_key 筛选转述"
							data-trans-filter-fact="1"
							value={transFactFilter}
							onChange={(e) => setTransFactFilter(e.target.value)}
						/>
						<button
							type="button"
							className="btn btn-ghost btn-small"
							onClick={loadTransmissionsList}
							disabled={transLoading}
						>
							刷新转述
						</button>
					</div>
				</div>

				<form
					className="propagation-subform"
					onSubmit={handleRecordTransmission}
				>
					<div className="director-inline-fields">
						<label className="director-field">
							<span>说话者（Speaker）</span>
							<select
								aria-label="转述说话者"
								data-trans-speaker="1"
								value={speakerId}
								onChange={(e) => setSpeakerId(e.target.value)}
							>
								<option value="">选择角色…</option>
								{characters.map((c) => (
									<option key={c.id} value={String(c.id)}>
										{c.name}
									</option>
								))}
							</select>
						</label>
						<label className="director-field">
							<span>听者（Listener）</span>
							<select
								aria-label="转述听者"
								data-trans-listener="1"
								value={listenerId}
								onChange={(e) => setListenerId(e.target.value)}
							>
								<option value="">选择角色…</option>
								{characters.map((c) => (
									<option key={c.id} value={String(c.id)}>
										{c.name}
									</option>
								))}
							</select>
						</label>
						<label className="director-field">
							<span>事实键（fact_key）</span>
							<input
								type="text"
								data-trans-fact-key="1"
								placeholder="例如：fact:granary_fire"
								value={transFactKey}
								onChange={(e) => setTransFactKey(e.target.value)}
							/>
						</label>
						<label className="director-field">
							<span>失真类型（distortion_type）</span>
							<select
								aria-label="失真类型"
								data-trans-distortion="1"
								value={distortionType}
								onChange={(e) => setDistortionType(e.target.value)}
							>
								{Object.entries(DISTORTION_LABELS).map(([k, label]) => (
									<option key={k} value={k}>
										{label}
									</option>
								))}
							</select>
						</label>
					</div>

					<div className="director-inline-fields">
						<label className="director-field">
							<span>渠道类型</span>
							<select
								aria-label="转述渠道类型"
								data-trans-source-type="1"
								value={transSourceType}
								onChange={(e) => setTransSourceType(e.target.value)}
							>
								{Object.entries(SOURCE_TYPE_LABELS).map(([k, label]) => (
									<option key={k} value={k}>
										{label}
									</option>
								))}
							</select>
						</label>
						<label className="director-field">
							<span>上游转述 ID（多跳可选）</span>
							<select
								aria-label="上游转述记录"
								data-trans-parent="1"
								value={transParentId}
								onChange={(e) => setTransParentId(e.target.value)}
							>
								<option value="">无上游（首跳）</option>
								{transmissions.map((t) => (
									<option key={t.id} value={String(t.id)}>
										#{t.id} {t.speaker_name || `#${t.speaker_id}`} →{" "}
										{t.listener_name || `#${t.listener_id}`} ({t.fact_key})
									</option>
								))}
							</select>
						</label>
						<label className="director-field">
							<span>故事日（world_day）</span>
							<input
								type="number"
								min="1"
								data-trans-world-day="1"
								value={transWorldDay}
								onChange={(e) => setTransWorldDay(e.target.value)}
							/>
						</label>
						<label className="director-field">
							<span>隐瞒/欺骗动机（可选）</span>
							<input
								type="text"
								data-trans-motive="1"
								placeholder="例如：抬高粮价谋利"
								value={deceptionMotive}
								onChange={(e) => setDeceptionMotive(e.target.value)}
							/>
						</label>
					</div>

					<div className="director-inline-fields">
						<label className="director-field">
							<span>本人所信（Speaker Believed）</span>
							<input
								type="text"
								data-trans-believed="1"
								placeholder="说话者内心真实相信的内容…"
								value={speakerBelieved}
								onChange={(e) => setSpeakerBelieved(e.target.value)}
							/>
						</label>
						<label className="director-field">
							<span>对外所说（Stated Claim）</span>
							<input
								type="text"
								data-trans-stated="1"
								placeholder="说话者对听者实际宣称的内容…"
								value={statedContent}
								onChange={(e) => setStatedContent(e.target.value)}
							/>
						</label>
					</div>

					<button
						type="submit"
						className="btn btn-primary btn-small"
						data-trans-submit="1"
						disabled={busy || !speakerId || !listenerId || !transFactKey.trim()}
					>
						记录转述并评估采信
					</button>
				</form>

				{transLoading ? (
					<div className="workbench-loading">正在加载转述台账…</div>
				) : transmissions.length === 0 ? (
					<div className="workbench-empty-card">
						暂无信息转述记录。可在上方记录首跳或多跳转述，系统将按定向信任自动评估听者采信结果。
					</div>
				) : (
					<ul className="propagation-list" data-transmission-list="1">
						{transmissions.map((t) => {
							const spName =
								t.speaker_name ||
								charNameById.get(Number(t.speaker_id)) ||
								`角色 #${t.speaker_id}`;
							const liName =
								t.listener_name ||
								charNameById.get(Number(t.listener_id)) ||
								`角色 #${t.listener_id}`;
							return (
								<li
									key={t.id}
									className="propagation-item"
									data-transmission-item={t.id}
								>
									<div className="propagation-item-head">
										<strong>
											#{t.id} {spName} → {liName}
										</strong>
										<code>{t.fact_key}</code>
										{t.world_day != null ? (
											<span className="studio-badge">Day {t.world_day}</span>
										) : null}
										{t.source_transmission_id != null ? (
											<span className="studio-badge">
												上游 #{t.source_transmission_id}
											</span>
										) : null}
										<span
											className={`studio-badge is-distortion-${t.distortion_type || "truthful"}`}
											data-trans-distortion-badge={t.distortion_type}
										>
											{DISTORTION_LABELS[t.distortion_type] ||
												t.distortion_type}
										</span>
										<span
											className={`studio-badge is-adoption-${t.adoption_outcome || "accepted"}`}
											data-trans-outcome-badge={t.adoption_outcome}
										>
											{ADOPTION_LABELS[t.adoption_outcome] ||
												t.adoption_outcome}
										</span>
										<span className="field-hint">
											信任度：{fmtTrust(t.trust_score_used)}
										</span>
									</div>
									<div className="propagation-belief-compare">
										<div>
											<span className="field-hint">本人所信：</span>
											<span>{t.speaker_believed_content || "（未填写）"}</span>
										</div>
										<div>
											<span className="field-hint">对外所说：</span>
											<span>{t.stated_content || "（未填写）"}</span>
										</div>
									</div>
									{t.deception_motive ? (
										<p className="field-hint">动机：{t.deception_motive}</p>
									) : null}
									{t.adoption_reason ? (
										<p className="field-hint" data-trans-adoption-reason={t.id}>
											采信理由：{t.adoption_reason}
										</p>
									) : null}
									<div className="studio-row-actions">
										<button
											type="button"
											className="btn btn-outline btn-small"
											data-trans-chain-btn={t.id}
											disabled={busy}
											onClick={() => handleInspectChain(t.id)}
										>
											查看来源链
										</button>
										<button
											type="button"
											className="btn btn-ghost btn-small"
											data-trans-ablation-btn={t.id}
											disabled={busy}
											onClick={() => handleRunAblation(t.id)}
										>
											消融对照
										</button>
									</div>
								</li>
							);
						})}
					</ul>
				)}

				{selectedChain ? (
					<div className="studio-detail-box" data-transmission-chain="1">
						<div className="studio-detail-head">
							<strong>
								转述来源链（目标 #{selectedChain.target_transmission_id} · 共{" "}
								{selectedChain.hop_count} 跳 ·{" "}
								{selectedChain.has_distortion ? "含失真/欺骗" : "全程如实"}）
							</strong>
							<button
								type="button"
								className="btn btn-ghost btn-small"
								onClick={() => setSelectedChain(null)}
							>
								收起
							</button>
						</div>
						<ol className="wb-compact-list">
							{(selectedChain.chain || []).map((hop, idx) => (
								<li key={hop.id ?? idx}>
									<strong>
										第 {idx + 1} 跳（#{hop.id}）：
										{hop.speaker_name || `#${hop.speaker_id}`} →{" "}
										{hop.listener_name || `#${hop.listener_id}`}
									</strong>{" "}
									[{hop.distortion_type}] 声称：「{hop.stated_content}」 →{" "}
									{ADOPTION_LABELS[hop.adoption_outcome] ||
										hop.adoption_outcome}
								</li>
							))}
						</ol>
					</div>
				) : null}

				{ablationResult ? (
					<div className="studio-detail-box" data-transmission-ablation="1">
						<div className="studio-detail-head">
							<strong>
								转述消融对照（移除转述{" "}
								{(ablationResult.ablated_transmission_ids || []).join(", ")} ·
								受影响角色 {ablationResult.affected_character_count ?? 0} 位）
							</strong>
							<button
								type="button"
								className="btn btn-ghost btn-small"
								onClick={() => setAblationResult(null)}
							>
								收起
							</button>
						</div>
						{(ablationResult.diffs || []).length === 0 ? (
							<p className="field-hint">移除该转述后无角色最终信念发生变化。</p>
						) : (
							<ul className="wb-compact-list">
								{ablationResult.diffs.map((d) => (
									<li key={`${d.character_id}-${d.fact_key}`}>
										<strong>
											{d.character_name || `角色 #${d.character_id}`}
										</strong>{" "}
										（<code>{d.fact_key}</code>）：有转述{" "}
										<code>{d.with_transmission?.status}</code> → 无转述{" "}
										<code>{d.without_transmission?.status}</code>
									</li>
								))}
							</ul>
						)}
					</div>
				) : null}
			</div>

			{/* 3. 同锚点信念纠错与版本历史时间线 */}
			<div className="studio-card" data-belief-correction-panel="1">
				<h3>同锚点信念纠错与历史时间线（Belief Correction History）</h3>
				<p className="field-hint">
					当角色在同一章节或同一时间点获得反证并纠正误信时，系统以追加版本（append-only）保存完整纠错链，不覆盖原记录。
				</p>
				<form className="propagation-subform" onSubmit={handleCorrectBelief}>
					<div className="director-inline-fields">
						<label className="director-field">
							<span>角色</span>
							<select
								aria-label="纠错目标角色"
								data-correct-char="1"
								value={correctCharId}
								onChange={(e) => setCorrectCharId(e.target.value)}
							>
								<option value="">选择角色…</option>
								{characters.map((c) => (
									<option key={c.id} value={String(c.id)}>
										{c.name}
									</option>
								))}
							</select>
						</label>
						<label className="director-field">
							<span>事实键（fact_key）</span>
							<input
								type="text"
								data-correct-fact-key="1"
								placeholder="例如：fact:granary_fire"
								value={correctFactKey}
								onChange={(e) => setCorrectFactKey(e.target.value)}
							/>
						</label>
						<label className="director-field">
							<span>纠错后状态</span>
							<select
								aria-label="纠错后状态"
								data-correct-status="1"
								value={correctNewStatus}
								onChange={(e) => setCorrectNewStatus(e.target.value)}
							>
								<option value="known">已知（known）</option>
								<option value="suspected">怀疑（suspected）</option>
								<option value="false_belief">误信（false_belief）</option>
							</select>
						</label>
						<label className="director-field">
							<span>反证事件 ID（可选）</span>
							<input
								type="number"
								min="1"
								data-correct-evidence="1"
								placeholder="contradicted_by_event_id"
								value={correctEvidenceId}
								onChange={(e) => setCorrectEvidenceId(e.target.value)}
							/>
						</label>
					</div>
					<div className="director-inline-fields">
						<label className="director-field">
							<span>纠错后的认知内容</span>
							<input
								type="text"
								data-correct-claim="1"
								placeholder="例如：实地查验粮仓完好，确认先前传言为伪"
								value={correctNewClaim}
								onChange={(e) => setCorrectNewClaim(e.target.value)}
							/>
						</label>
						<label className="director-field">
							<span>纠错备注</span>
							<input
								type="text"
								data-correct-note="1"
								placeholder="例如：亲眼核实后更正"
								value={correctNote}
								onChange={(e) => setCorrectNote(e.target.value)}
							/>
						</label>
					</div>
					<div className="studio-row-actions">
						<button
							type="submit"
							className="btn btn-primary btn-small"
							data-correct-submit="1"
							disabled={busy || !correctCharId || !correctFactKey.trim()}
						>
							追加信念纠错版本
						</button>
						<button
							type="button"
							className="btn btn-outline btn-small"
							data-correct-load-history="1"
							disabled={busy || !correctCharId || !correctFactKey.trim()}
							onClick={handleLoadCorrectionHistory}
						>
							查询纠错历史时间线
						</button>
					</div>
				</form>

				{correctionHistory.length > 0 ? (
					<ol
						className="epistemic-provenance-list"
						data-correction-timeline="1"
					>
						{correctionHistory.map((item) => (
							<li
								key={item.id || `${item.version}-${item.fact_key}`}
								className="epistemic-provenance-item"
								data-correction-version={item.version ?? 1}
							>
								<div className="epistemic-pill-row">
									<span className="epistemic-version-badge">
										v{item.version ?? 1}
									</span>
									<span
										className={`epistemic-pill is-${item.status || "unknown"}`}
									>
										{STATUS_LABELS[item.status] || item.status}
									</span>
									{item.is_current ? (
										<span className="studio-badge">当前生效</span>
									) : (
										<span className="field-hint">历史版本</span>
									)}
									{item.salience != null ? (
										<span className="field-hint">
											显著性：{fmtPct(item.salience)}
										</span>
									) : null}
								</div>
								{item.belief_claim ? (
									<p className="epistemic-provenance-claim">
										{item.belief_claim}
									</p>
								) : null}
								<div className="epistemic-provenance-meta">
									{item.revision_reason ? (
										<span>变更原因：{item.revision_reason}</span>
									) : null}
									{item.supersedes_belief_id != null ? (
										<span>替代版本：#{item.supersedes_belief_id}</span>
									) : null}
									{item.contradicted_by_event_id != null ? (
										<span>反证事件：#{item.contradicted_by_event_id}</span>
									) : null}
								</div>
							</li>
						))}
					</ol>
				) : null}
			</div>

			{/* 4. 记忆显著性衰减指示 */}
			<div className="studio-card" data-salience-panel="1">
				<h3>记忆显著性衰减（Memory Salience Decay）</h3>
				<div className="studio-notice" data-salience-canon-guard="1">
					<strong>客观正典保护：</strong>
					记忆衰减<strong>仅影响主观回忆，不改写客观事实</strong>
					（只更新角色主观认知显著性，绝不修改 <code>story_events</code>{" "}
					正典记录）。
				</div>
				<div className="director-inline-fields">
					<label className="director-field">
						<span>筛选角色（可选）</span>
						<select
							aria-label="记忆衰减筛选角色"
							data-salience-char="1"
							value={salienceCharId}
							onChange={(e) => setSalienceCharId(e.target.value)}
						>
							<option value="">全部角色</option>
							{characters.map((c) => (
								<option key={c.id} value={String(c.id)}>
									{c.name}
								</option>
							))}
						</select>
					</label>
					<label className="director-field">
						<span>经过天数（elapsed_days）</span>
						<input
							type="number"
							min="0"
							data-salience-days="1"
							value={salienceElapsedDays}
							onChange={(e) => setSalienceElapsedDays(e.target.value)}
						/>
					</label>
					<label className="director-field">
						<span>主动回忆阈值（min_salience）</span>
						<input
							type="number"
							min="0"
							max="1"
							step="0.05"
							data-salience-threshold="1"
							value={salienceMinThreshold}
							onChange={(e) => setSalienceMinThreshold(e.target.value)}
						/>
					</label>
				</div>
				<div className="studio-row-actions">
					<button
						type="button"
						className="btn btn-outline btn-small"
						data-salience-preview="1"
						disabled={busy}
						onClick={handlePreviewSalience}
					>
						只读预览衰减
					</button>
					<button
						type="button"
						className="btn btn-primary btn-small"
						data-salience-apply="1"
						disabled={busy}
						onClick={handleApplySalienceDecay}
					>
						应用主观记忆衰减
					</button>
				</div>

				{salienceReport ? (
					<div className="salience-report" data-salience-report="1">
						<div className="studio-row-actions">
							<span className="studio-badge">
								活跃回忆：{(salienceReport.active_recall || []).length}
							</span>
							<span className="studio-badge">
								已淡忘：{(salienceReport.faded_beliefs || []).length}
							</span>
							<span className="field-hint">
								阈值：{fmtPct(salienceReport.min_salience)}
							</span>
						</div>
						<ul className="salience-list">
							{(salienceReport.beliefs || []).map((b) => {
								const pct = Math.round(
									Math.max(
										0,
										Math.min(
											1,
											Number(b.effective_salience ?? b.salience ?? 1),
										),
									) * 100,
								);
								return (
									<li
										key={b.id}
										className={`salience-row${b.faded ? " is-faded" : ""}`}
										data-salience-belief={b.id}
									>
										<div className="salience-row-meta">
											<strong>
												{b.character_name || `角色 #${b.character_id}`}
											</strong>
											<code>{b.fact_key}</code>
											<span>
												{b.belief_claim || STATUS_LABELS[b.status] || b.status}
											</span>
											<span className="studio-badge">
												{b.faded ? "已淡忘（低于回忆阈值）" : "活跃回忆"} ·{" "}
												{pct}%
											</span>
										</div>
										<div
											className="salience-meter"
											role="progressbar"
											aria-valuenow={pct}
											aria-valuemin={0}
											aria-valuemax={100}
										>
											<div
												className="salience-meter-fill"
												style={{ width: `${pct}%` }}
											/>
										</div>
									</li>
								);
							})}
						</ul>
					</div>
				) : null}
			</div>
		</div>
	);
}
