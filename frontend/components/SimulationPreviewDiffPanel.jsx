// 导演推演决策输入预览、秘密边界检查、双快照 Diff 与反事实对照面板（#67 AC1/AC3 & #70）
// 对接 Wave 2A 接口：
// - POST /api/books/:bookId/simulations/preview-input
// - GET  /api/books/:bookId/simulations/:simId/decision-inputs
// - POST /api/books/:bookId/simulations/diff-inputs
// - POST /api/books/:bookId/simulations/counterfactual-diff
import { useEffect, useMemo, useState } from "react";
import {
	diffSimulationInputs,
	getSimulationDecisionInputs,
	previewSimulationInput,
	runCounterfactualDiff,
} from "../lib/world-model-api.js";

const FIELD_LABELS = {
	personality: "性格",
	traits: "性格特质",
	values: "核心价值观",
	camp: "阵营",
	loyalty_target_id: "忠诚对象",
	loyalty: "忠诚对象",
	goals: "长期目标",
	relations: "社会关系",
	resources: "资源 / 持有物",
	possession: "资源 / 持有物",
	capabilities: "能力",
	constraints: "约束",
	beliefs: "认知 / 信念",
	visibleInfo: "可见信息",
	secretBoundaries: "秘密边界",
	motivations: "行动动机",
};

function formatFieldLabel(field) {
	return FIELD_LABELS[field] || field;
}

function formatPreviewValue(val) {
	if (val == null) return "（无）";
	if (
		typeof val === "string" ||
		typeof val === "number" ||
		typeof val === "boolean"
	) {
		return String(val);
	}
	if (Array.isArray(val)) {
		if (val.length === 0) return "（空）";
		return val
			.map((item) =>
				typeof item === "string"
					? item
					: item?.title ||
						item?.name ||
						item?.claim ||
						item?.belief_claim ||
						item?.fact_key ||
						item?.summary ||
						JSON.stringify(item),
			)
			.join("；");
	}
	try {
		return JSON.stringify(val, null, 2);
	} catch {
		return String(val);
	}
}

function normalizeDiffEntries(diffRes) {
	if (!diffRes || typeof diffRes !== "object") return [];
	if (Array.isArray(diffRes.diffs)) {
		return diffRes.diffs.map((d, idx) => ({
			field: d.field || d.path || `field_${idx}`,
			before: d.before ?? d.old ?? d.a ?? d.from,
			after: d.after ?? d.new ?? d.b ?? d.to,
			summary: d.summary || d.message || "",
		}));
	}
	if (diffRes.diffs && typeof diffRes.diffs === "object") {
		return Object.entries(diffRes.diffs).map(([field, val]) => ({
			field,
			before: val?.before ?? val?.old ?? val?.a ?? val?.from,
			after: val?.after ?? val?.new ?? val?.b ?? val?.to,
			summary: val?.summary || val?.message || "",
		}));
	}
	if (Array.isArray(diffRes.changedFields)) {
		return diffRes.changedFields.map((field) => ({
			field: typeof field === "string" ? field : field?.field || "unknown",
			before: typeof field === "object" ? field.before : undefined,
			after: typeof field === "object" ? field.after : undefined,
			summary: "",
		}));
	}
	return [];
}

export default function SimulationPreviewDiffPanel({
	bookId,
	selectedCharIds = [],
	characters = [],
	premise = "",
	branchId = "",
	storyTimeOrder = "",
	proactiveMode = false,
	activeSimId = "",
	onDecisionInputsLoaded,
}) {
	const [previewLoading, setPreviewLoading] = useState(false);
	const [previewError, setPreviewError] = useState(null);
	const [previewData, setPreviewData] = useState(null);
	const [expandedCompiled, setExpandedCompiled] = useState({});

	// Snapshot Pool for Diff (preview snapshots + historical decision-inputs)
	const [capturedSnapshots, setCapturedSnapshots] = useState([]);
	const [historySnapshots, setHistorySnapshots] = useState([]);
	const [historyLoading, setHistoryLoading] = useState(false);
	const [snapshotAKey, setSnapshotAKey] = useState("");
	const [snapshotBKey, setSnapshotBKey] = useState("");
	const [diffLoading, setDiffLoading] = useState(false);
	const [diffError, setDiffError] = useState(null);
	const [diffResult, setDiffResult] = useState(null);

	// Counterfactual Diff (#70)
	const [cfOpen, setCfOpen] = useState(false);
	const [cfTargetCharId, setCfTargetCharId] = useState("");
	const [cfField, setCfField] = useState("loyalty_target_id");
	const [cfValue, setCfValue] = useState("");
	const [cfNote, setCfNote] = useState("");
	const [cfLoading, setCfLoading] = useState(false);
	const [cfError, setCfError] = useState(null);
	const [cfResult, setCfResult] = useState(null);

	useEffect(() => {
		if (!cfTargetCharId && selectedCharIds.length > 0) {
			setCfTargetCharId(String(selectedCharIds[0]));
		}
	}, [selectedCharIds, cfTargetCharId]);

	const allSnapshots = useMemo(
		() => [...capturedSnapshots, ...historySnapshots],
		[capturedSnapshots, historySnapshots],
	);

	async function handlePreviewInput() {
		if (!bookId || selectedCharIds.length === 0) return;
		setPreviewLoading(true);
		setPreviewError(null);
		try {
			const payload = {
				participantIds: selectedCharIds,
				premise: premise.trim() || undefined,
				branchId: branchId || undefined,
				storyTimeOrder:
					storyTimeOrder !== "" && Number.isFinite(Number(storyTimeOrder))
						? Number(storyTimeOrder)
						: undefined,
				proactiveMode,
			};
			const res = await previewSimulationInput(bookId, payload);
			const normalized =
				res && typeof res === "object" ? res : { characters: [] };
			setPreviewData(normalized);
			const chars = Array.isArray(normalized.characters)
				? normalized.characters
				: [];
			if (chars.length > 0) {
				const ts = normalized.generatedAt || new Date().toISOString();
				const newEntries = chars.map((ch) => ({
					key: `preview:${ts}:${ch.characterId}`,
					label: `[预览 ${ts.slice(11, 19) || "当前"}] ${ch.characterName || `角色#${ch.characterId}`}`,
					characterId: ch.characterId,
					snapshot: ch,
				}));
				setCapturedSnapshots((prev) => {
					const merged = [...newEntries, ...prev].slice(0, 20);
					return merged;
				});
				if (!snapshotAKey && newEntries[0]) {
					setSnapshotAKey(newEntries[0].key);
				} else if (!snapshotBKey && newEntries[0]) {
					setSnapshotBKey(newEntries[0].key);
				}
			}
		} catch (err) {
			setPreviewError(err?.message || "获取决策输入预览失败");
		} finally {
			setPreviewLoading(false);
		}
	}

	async function handleLoadHistoryInputs() {
		if (!bookId || !activeSimId) return;
		setHistoryLoading(true);
		setDiffError(null);
		try {
			const res = await getSimulationDecisionInputs(bookId, activeSimId);
			const items = Array.isArray(res?.items) ? res.items : [];
			const mapped = items.map((item, idx) => ({
				key: `history:${activeSimId}:${item.characterId}:${item.turn}:${idx}`,
				label: `[会话 ${activeSimId} · 第 ${item.turn ?? "?"} 回合] 角色#${item.characterId}`,
				characterId: item.characterId,
				turn: item.turn,
				snapshot: item.decisionInput || item,
				planState: item.planState,
				provenance: item.provenance,
			}));
			setHistorySnapshots(mapped);
			onDecisionInputsLoaded?.(items);
			if (mapped.length >= 2 && (!snapshotAKey || !snapshotBKey)) {
				setSnapshotAKey(mapped[0].key);
				setSnapshotBKey(mapped[1].key);
			} else if (mapped.length === 1 && !snapshotBKey) {
				setSnapshotBKey(mapped[0].key);
			}
		} catch (err) {
			setDiffError(err?.message || "加载历史决策输入失败");
		} finally {
			setHistoryLoading(false);
		}
	}

	function assignSnapshot(slot, charPreview) {
		const key = `pinned:${slot}:${charPreview.characterId}:${Date.now()}`;
		const entry = {
			key,
			label: `[快照${slot}] ${charPreview.characterName || `角色#${charPreview.characterId}`}`,
			characterId: charPreview.characterId,
			snapshot: charPreview,
		};
		setCapturedSnapshots((prev) => [entry, ...prev].slice(0, 20));
		if (slot === "A") setSnapshotAKey(key);
		else setSnapshotBKey(key);
	}

	async function handleRunDiff() {
		const entryA = allSnapshots.find((s) => s.key === snapshotAKey);
		const entryB = allSnapshots.find((s) => s.key === snapshotBKey);
		if (!entryA || !entryB) {
			setDiffError("请先选择要对比的快照 A 与快照 B。");
			return;
		}
		setDiffLoading(true);
		setDiffError(null);
		try {
			const res = await diffSimulationInputs(bookId, {
				snapshotA: entryA.snapshot,
				snapshotB: entryB.snapshot,
			});
			setDiffResult(res || {});
		} catch (err) {
			setDiffError(err?.message || "快照 Diff 对比失败");
		} finally {
			setDiffLoading(false);
		}
	}

	async function handleRunCounterfactual(e) {
		if (e && typeof e.preventDefault === "function") e.preventDefault();
		if (!bookId || !cfTargetCharId || selectedCharIds.length === 0) return;
		setCfLoading(true);
		setCfError(null);
		try {
			const perturbation = {
				field: cfField,
				value: cfValue.trim(),
				note: cfNote.trim() || undefined,
			};
			const payload = {
				participantIds: selectedCharIds,
				targetCharacterId: Number(cfTargetCharId),
				premise: premise.trim() || undefined,
				branchId: branchId || undefined,
				storyTimeOrder:
					storyTimeOrder !== "" && Number.isFinite(Number(storyTimeOrder))
						? Number(storyTimeOrder)
						: undefined,
				perturbation,
			};
			const res = await runCounterfactualDiff(bookId, payload);
			setCfResult(res || {});
		} catch (err) {
			setCfError(err?.message || "反事实对照推演失败");
		} finally {
			setCfLoading(false);
		}
	}

	const previewCharacters = Array.isArray(previewData?.characters)
		? previewData.characters
		: [];
	const diffEntries = useMemo(
		() => normalizeDiffEntries(diffResult),
		[diffResult],
	);
	const changedFieldsList = Array.isArray(diffResult?.changedFields)
		? diffResult.changedFields
		: diffEntries.map((d) => d.field);

	return (
		<div className="director-wb-tools">
			{/* 1. Decision Input Preview & Secret Boundary Check */}
			<section
				className="director-preview-panel"
				data-sim-preview-panel="1"
				aria-label="首次推演前决策输入预览"
			>
				<div className="director-subpanel-head">
					<div>
						<h3>推演前决策输入预览与秘密边界检查（零 LLM 调用）</h3>
						<p className="field-hint">
							在消耗模型调用前，逐角色检视实际可见信息、被隔离的秘密边界与行动动机。
						</p>
					</div>
					<div className="director-subpanel-actions">
						<button
							type="button"
							className="btn btn-outline btn-small"
							data-sim-preview-btn="1"
							disabled={previewLoading || selectedCharIds.length === 0}
							onClick={handlePreviewInput}
						>
							{previewLoading ? "预览编排中…" : "预览决策输入"}
						</button>
						<button
							type="button"
							className="btn btn-ghost btn-small"
							data-counterfactual-toggle="1"
							onClick={() => setCfOpen((v) => !v)}
						>
							{cfOpen ? "收起反事实对照" : "反事实对照"}
						</button>
					</div>
				</div>

				{previewError ? (
					<div className="workbench-error" role="alert">
						{previewError}
					</div>
				) : null}

				{previewCharacters.length > 0 ? (
					<div className="director-preview-grid">
						{previewCharacters.map((ch) => {
							const passed = ch?.secretLeakCheck?.passed !== false;
							const violations = Array.isArray(ch?.secretLeakCheck?.violations)
								? ch.secretLeakCheck.violations
								: [];
							const isExpanded = Boolean(expandedCompiled[ch.characterId]);
							return (
								<article
									key={ch.characterId}
									className="director-preview-card"
									data-preview-char-card={ch.characterId}
								>
									<header className="director-preview-card-head">
										<div>
											<strong>
												{ch.characterName || `角色 #${ch.characterId}`}
											</strong>
											<span
												className={`director-secret-badge ${passed ? "is-passed" : "is-failed"}`}
												data-secret-leak-badge={ch.characterId}
												data-secret-passed={passed ? "1" : "0"}
											>
												{passed ? "秘密隔离通过 ✓" : "存在泄密风险！"}
											</span>
										</div>
										<div className="director-preview-pin-actions">
											<button
												type="button"
												className="btn btn-ghost btn-small"
												data-pin-snapshot-a={ch.characterId}
												onClick={() => assignSnapshot("A", ch)}
											>
												设为快照 A
											</button>
											<button
												type="button"
												className="btn btn-ghost btn-small"
												data-pin-snapshot-b={ch.characterId}
												onClick={() => assignSnapshot("B", ch)}
											>
												设为快照 B
											</button>
										</div>
									</header>

									{!passed && violations.length > 0 ? (
										<div
											className="director-preview-violations"
											data-secret-violations={ch.characterId}
										>
											<strong>秘密边界违规：</strong>
											<ul>
												{violations.map((v, i) => (
													// biome-ignore lint/suspicious/noArrayIndexKey: 违规列表静态展示
													<li key={i}>
														{typeof v === "string"
															? v
															: v?.message || v?.factKey || JSON.stringify(v)}
													</li>
												))}
											</ul>
										</div>
									) : null}

									<div className="director-preview-section">
										<h4>可见信息（Visible Info）</h4>
										<p data-preview-visible={ch.characterId}>
											{formatPreviewValue(ch.visibleInfo)}
										</p>
									</div>

									<div className="director-preview-section">
										<h4>秘密边界（Secret Boundaries）</h4>
										<p data-preview-secrets={ch.characterId}>
											{formatPreviewValue(ch.secretBoundaries)}
										</p>
									</div>

									<div className="director-preview-section">
										<h4>行动动机（Motivations）</h4>
										<p data-preview-motivations={ch.characterId}>
											{formatPreviewValue(ch.motivations)}
										</p>
									</div>

									{ch.compiledInput || ch.systemPrompt ? (
										<div className="director-preview-raw">
											<button
												type="button"
												className="btn btn-ghost btn-small"
												onClick={() =>
													setExpandedCompiled((prev) => ({
														...prev,
														[ch.characterId]: !prev[ch.characterId],
													}))
												}
											>
												{isExpanded
													? "▾ 收起编排输入原文"
													: "▸ 查看编排输入 / System Prompt"}
											</button>
											{isExpanded ? (
												<pre className="director-preview-pre">
													{typeof ch.compiledInput === "string"
														? ch.compiledInput
														: JSON.stringify(
																ch.compiledInput || ch.systemPrompt,
																null,
																2,
															)}
												</pre>
											) : null}
										</div>
									) : null}
								</article>
							);
						})}
					</div>
				) : null}
			</section>

			{/* 2. Side-by-Side Snapshot Diff View */}
			<section
				className="director-diff-panel"
				data-sim-diff-panel="1"
				aria-label="决策输入双快照对照"
			>
				<div className="director-subpanel-head">
					<div>
						<h3>决策输入双快照对照（Snapshot Diff）</h3>
						<p className="field-hint">
							对比任意两次预览或历史回合的决策输入，定位性格、忠诚对象、目标、关系、资源与认知变化。
						</p>
					</div>
					{activeSimId ? (
						<button
							type="button"
							className="btn btn-outline btn-small"
							data-load-decision-inputs="1"
							disabled={historyLoading}
							onClick={handleLoadHistoryInputs}
						>
							{historyLoading ? "加载中…" : "加载当前会话回合快照"}
						</button>
					) : null}
				</div>

				<div className="director-diff-controls">
					<label className="director-field">
						<span>快照 A（基线）</span>
						<select
							aria-label="选择快照 A"
							data-diff-snapshot-a="1"
							value={snapshotAKey}
							onChange={(e) => setSnapshotAKey(e.target.value)}
						>
							<option value="">请选择快照 A…</option>
							{allSnapshots.map((s) => (
								<option key={s.key} value={s.key}>
									{s.label}
								</option>
							))}
						</select>
					</label>
					<label className="director-field">
						<span>快照 B（对照）</span>
						<select
							aria-label="选择快照 B"
							data-diff-snapshot-b="1"
							value={snapshotBKey}
							onChange={(e) => setSnapshotBKey(e.target.value)}
						>
							<option value="">请选择快照 B…</option>
							{allSnapshots.map((s) => (
								<option key={s.key} value={s.key}>
									{s.label}
								</option>
							))}
						</select>
					</label>
					<button
						type="button"
						className="btn btn-primary btn-small"
						data-diff-run-btn="1"
						disabled={diffLoading || !snapshotAKey || !snapshotBKey}
						onClick={handleRunDiff}
					>
						{diffLoading ? "对比中…" : "对比快照 Diff"}
					</button>
				</div>

				{diffError ? (
					<div className="workbench-error" role="alert">
						{diffError}
					</div>
				) : null}

				{diffResult ? (
					<div className="director-diff-result" data-diff-result="1">
						<div className="director-diff-summary-bar">
							{diffResult.secretLeakCheck ? (
								<span
									className={`director-secret-badge ${diffResult.secretLeakCheck.passed !== false ? "is-passed" : "is-failed"}`}
									data-diff-secret-check="1"
								>
									{diffResult.secretLeakCheck.passed !== false
										? "秘密隔离校验通过 ✓"
										: "秘密隔离存在告警"}
								</span>
							) : null}
							{diffResult.summary ? (
								<span className="director-diff-summary-text">
									{diffResult.summary}
								</span>
							) : null}
							{changedFieldsList.length > 0 ? (
								<div
									className="director-diff-field-chips"
									data-diff-changed-fields="1"
								>
									{changedFieldsList.map((field) => (
										<span
											key={field}
											className="studio-badge is-changed"
											data-diff-field-chip={field}
										>
											{formatFieldLabel(field)}
										</span>
									))}
								</div>
							) : null}
						</div>

						{diffEntries.length > 0 ? (
							<div className="director-diff-table">
								{diffEntries.map((entry) => (
									<div
										key={entry.field}
										className="director-diff-row"
										data-diff-field-row={entry.field}
									>
										<div className="director-diff-field-name">
											<strong>{formatFieldLabel(entry.field)}</strong>
											<code>{entry.field}</code>
										</div>
										<div className="director-diff-side is-before">
											<span className="director-diff-side-label">快照 A</span>
											<pre>{formatPreviewValue(entry.before)}</pre>
										</div>
										<div className="director-diff-side is-after">
											<span className="director-diff-side-label">快照 B</span>
											<pre>{formatPreviewValue(entry.after)}</pre>
										</div>
									</div>
								))}
							</div>
						) : (
							<p className="field-hint">两份快照之间未检测到字段差异。</p>
						)}
					</div>
				) : null}
			</section>

			{/* 3. Counterfactual Diff (#70) */}
			{cfOpen ? (
				<section
					className="director-counterfactual-panel"
					data-counterfactual-panel="1"
					aria-label="反事实对照推演"
				>
					<div className="director-subpanel-head">
						<div>
							<h3>反事实决策对照（Counterfactual Diff）</h3>
							<p className="field-hint">
								固定同伴与环境，仅扰动目标角色的忠诚对象、目标优先级或可见信息，观察可解释的决策差异。
							</p>
						</div>
					</div>
					<form
						className="director-diff-controls"
						onSubmit={handleRunCounterfactual}
					>
						<label className="director-field">
							<span>目标角色</span>
							<select
								aria-label="反事实目标角色"
								data-counterfactual-target="1"
								value={cfTargetCharId}
								onChange={(e) => setCfTargetCharId(e.target.value)}
							>
								<option value="">选择角色…</option>
								{characters
									.filter((c) => selectedCharIds.includes(c.id))
									.map((c) => (
										<option key={c.id} value={String(c.id)}>
											{c.name}
										</option>
									))}
							</select>
						</label>
						<label className="director-field">
							<span>扰动维度</span>
							<select
								aria-label="扰动维度"
								data-counterfactual-field="1"
								value={cfField}
								onChange={(e) => setCfField(e.target.value)}
							>
								<option value="loyalty_target_id">
									忠诚对象（loyalty_target_id）
								</option>
								<option value="goal_priority">
									目标优先级（goal_priority）
								</option>
								<option value="personality">性格倾向（personality）</option>
								<option value="visible_info">可用信息（visible_info）</option>
							</select>
						</label>
						<label className="director-field">
							<span>扰动值</span>
							<input
								type="text"
								data-counterfactual-value="1"
								value={cfValue}
								onChange={(e) => setCfValue(e.target.value)}
								placeholder="例如：6 或 提高求生目标优先级至 95"
							/>
						</label>
						<label className="director-field">
							<span>说明（可选）</span>
							<input
								type="text"
								data-counterfactual-note="1"
								value={cfNote}
								onChange={(e) => setCfNote(e.target.value)}
								placeholder="记录本次实验意图…"
							/>
						</label>
						<button
							type="submit"
							className="btn btn-primary btn-small"
							data-counterfactual-run="1"
							disabled={cfLoading || !cfTargetCharId || !cfValue.trim()}
						>
							{cfLoading ? "对照分析中…" : "运行反事实对照"}
						</button>
					</form>

					{cfError ? (
						<div className="workbench-error" role="alert">
							{cfError}
						</div>
					) : null}

					{cfResult ? (
						<div
							className="director-counterfactual-result"
							data-counterfactual-result="1"
						>
							{cfResult.secretLeakCheck ? (
								<span
									className={`director-secret-badge ${cfResult.secretLeakCheck.passed !== false ? "is-passed" : "is-failed"}`}
								>
									{cfResult.secretLeakCheck.passed !== false
										? "秘密隔离通过 ✓"
										: "存在秘密泄露风险"}
								</span>
							) : null}
							{cfResult.explanation ? (
								<p className="director-counterfactual-explanation">
									<strong>决策差异解释：</strong>
									{cfResult.explanation}
								</p>
							) : null}
							<div className="director-diff-table">
								<div className="director-diff-row">
									<div className="director-diff-field-name">
										<strong>决策对比</strong>
									</div>
									<div className="director-diff-side is-before">
										<span className="director-diff-side-label">
											基线（Baseline）
										</span>
										<pre>{formatPreviewValue(cfResult.baseline)}</pre>
									</div>
									<div className="director-diff-side is-after">
										<span className="director-diff-side-label">
											变体（Variant）
										</span>
										<pre>{formatPreviewValue(cfResult.variant)}</pre>
									</div>
								</div>
							</div>
						</div>
					) : null}
				</section>
			) : null}
		</div>
	);
}
