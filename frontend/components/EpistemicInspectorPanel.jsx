// 视角认知隔离与保密边界检查器（Epistemic Partitioning Inspector）：
// 对接 /api/books/:bookId/epistemic/matrix、/beliefs、/reveal、/disclosure-check，
// 展示人物×事实知识矩阵、支持写入/更新主观信念、向指定角色揭示秘密事实，以及对草稿进行视角泄密检查。
import { useEffect, useState } from "react";
import {
	checkDisclosure,
	deleteBelief,
	getEpistemicMatrix,
	revealFact,
	upsertBelief,
} from "../lib/world-model-api.js";
import {
	getNarrativeScope,
	setNarrativeScope,
	subscribeNarrativeScope,
} from "../lib/writing-prefs.js";

const STATUS_LABELS = {
	known: "已知",
	suspected: "怀疑",
	false_belief: "误信",
	unknown: "未知",
};

export default function EpistemicInspectorPanel({ bookId }) {
	const [matrix, setMatrix] = useState({ characters: [], facts: [] });
	const initialScope = getNarrativeScope(bookId);
	const [viewerFilter, setViewerFilter] = useState(
		initialScope.epistemicMode === "pov" &&
			initialScope.viewerCharacterId != null
			? String(initialScope.viewerCharacterId)
			: "",
	);

	function selectSharedViewer(nextVal) {
		const str = nextVal ? String(nextVal) : "";
		setViewerFilter(str);
		if (bookId != null) {
			setNarrativeScope(
				bookId,
				str
					? {
							viewerCharacterId: Number(str),
							povCharacterId: Number(str),
							epistemicMode: "pov",
						}
					: {
							viewerCharacterId: null,
							povCharacterId: null,
							epistemicMode: "omniscient",
						},
			);
		}
	}

	useEffect(() => {
		const syncFromShared = () => {
			const sc = getNarrativeScope(bookId);
			setViewerFilter(
				sc.epistemicMode === "pov" && sc.viewerCharacterId != null
					? String(sc.viewerCharacterId)
					: "",
			);
		};
		syncFromShared();
		return subscribeNarrativeScope(syncFromShared);
	}, [bookId]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState(null);
	const [notice, setNotice] = useState(null);
	const [busy, setBusy] = useState(false);

	// 写入/更新信念表单
	const [beliefCharId, setBeliefCharId] = useState("");
	const [beliefFactKey, setBeliefFactKey] = useState("");
	const [beliefStatus, setBeliefStatus] = useState("false_belief");
	const [beliefClaim, setBeliefClaim] = useState("");
	const [beliefKeywords, setBeliefKeywords] = useState("");

	// 视角保密门禁测试表单
	const [checkCharId, setCheckCharId] = useState("");
	const [checkText, setCheckText] = useState("");
	const [checkResult, setCheckResult] = useState(null);

	async function loadMatrix(aliveRef) {
		if (!bookId) return;
		setLoading(true);
		setError(null);
		try {
			const res = await getEpistemicMatrix(
				bookId,
				viewerFilter ? { character_id: viewerFilter } : undefined,
			);
			if (aliveRef && !aliveRef.alive) return;
			const chars = res?.characters || [];
			const facts = res?.facts || [];
			setMatrix({ characters: chars, facts });
			if (chars.length > 0) {
				setBeliefCharId((prev) => prev || String(chars[0].id));
				setCheckCharId((prev) => prev || String(chars[0].id));
			}
		} catch (err) {
			if (aliveRef && !aliveRef.alive) return;
			setError(err?.message || "加载视角认知矩阵失败");
		} finally {
			if (!aliveRef || aliveRef.alive) setLoading(false);
		}
	}

	// biome-ignore lint/correctness/useExhaustiveDependencies: bookId 或视角筛选变化时重载知识矩阵
	useEffect(() => {
		const ref = { alive: true };
		loadMatrix(ref);
		return () => {
			ref.alive = false;
		};
	}, [bookId, viewerFilter]);

	async function handleUpsertBelief(ev) {
		ev.preventDefault();
		if (!beliefCharId || !beliefFactKey.trim()) return;
		setBusy(true);
		setError(null);
		try {
			await upsertBelief(bookId, {
				character_id: Number(beliefCharId),
				fact_key: beliefFactKey.trim(),
				status: beliefStatus,
				belief_claim: beliefClaim.trim(),
				secret_keywords: beliefKeywords.trim()
					? beliefKeywords
							.split(/[,，、]+/)
							.map((s) => s.trim())
							.filter(Boolean)
					: undefined,
			});
			setBeliefFactKey("");
			setBeliefClaim("");
			setBeliefKeywords("");
			setNotice("角色主观信念已保存（正典未受影响）。");
			await loadMatrix();
		} catch (err) {
			setError(err?.message || "保存角色信念失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleReveal(fact, characterId) {
		setBusy(true);
		setError(null);
		try {
			await revealFact(bookId, {
				character_id: characterId,
				event_id:
					fact.subject_kind === "event" ? Number(fact.subject_ref) : undefined,
				subject_kind: fact.subject_kind,
				subject_ref: fact.subject_ref,
				fact_key: fact.fact_key,
				belief_claim: fact.summary || fact.title,
			});
			setNotice(`已向角色 #${characterId} 揭示「${fact.title}」。`);
			await loadMatrix();
		} catch (err) {
			setError(err?.message || "揭示事实失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleDeleteBelief(beliefId) {
		if (!beliefId) return;
		setBusy(true);
		setError(null);
		try {
			await deleteBelief(bookId, beliefId);
			setNotice(`已移除信念记录 #${beliefId}。`);
			await loadMatrix();
		} catch (err) {
			setError(err?.message || "删除信念失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleDisclosureCheck(ev) {
		ev.preventDefault();
		if (!checkCharId || !checkText.trim()) return;
		setBusy(true);
		setError(null);
		try {
			const res = await checkDisclosure(bookId, {
				viewer_character_id: Number(checkCharId),
				text: checkText.trim(),
			});
			setCheckResult(res);
		} catch (err) {
			setError(err?.message || "视角泄密检查失败");
		} finally {
			setBusy(false);
		}
	}

	const characters = matrix.characters || [];
	const facts = matrix.facts || [];

	return (
		<section className="studio-panel" aria-label="视角认知与保密边界">
			<header className="studio-panel-head">
				<div>
					<span className="workbench-kicker">
						EPISTEMIC PARTITIONING · DISCLOSURE GATE
					</span>
					<h2>角色视角认知矩阵与保密边界</h2>
				</div>
				<label className="studio-inline-select">
					<span>筛选角色视角：</span>
					<select
						aria-label="筛选角色视角"
						data-epistemic-viewer-filter="1"
						value={viewerFilter}
						onChange={(e) => selectSharedViewer(e.target.value)}
					>
						<option value="">全部角色</option>
						{characters.map((c) => (
							<option key={c.id} value={String(c.id)}>
								{c.name}
							</option>
						))}
					</select>
				</label>
			</header>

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

			{loading ? (
				<div className="workbench-loading">正在加载角色认知矩阵…</div>
			) : (
				<>
					<div className="studio-card">
						<h3>知识与秘密矩阵（{facts.length} 项事实）</h3>
						{facts.length === 0 || characters.length === 0 ? (
							<div className="workbench-empty-card">
								暂无保密关系、事件或角色信念数据。可在下方添加角色信念。
							</div>
						) : (
							<div className="studio-table-wrap">
								<table
									className="studio-matrix-table"
									aria-label="视角知识矩阵"
								>
									<thead>
										<tr>
											<th>事实 / 秘密</th>
											{characters.map((c) => (
												<th key={c.id}>{c.name}</th>
											))}
										</tr>
									</thead>
									<tbody>
										{facts.map((fact) => (
											<tr key={fact.fact_key} data-fact-row={fact.fact_key}>
												<td>
													<strong>{fact.title}</strong>
													<div className="field-hint">
														<code>{fact.fact_key}</code>
														{fact.secrecy === "secret" ? " · 保密" : ""}
													</div>
												</td>
												{characters.map((c) => {
													const cell = fact.states?.[c.id] || {
														status: "unknown",
													};
													return (
														<td
															key={c.id}
															data-matrix-cell={`${fact.fact_key}:${c.id}`}
														>
															<div className="studio-matrix-cell">
																<span
																	className={`epistemic-pill is-${cell.status}`}
																>
																	{STATUS_LABELS[cell.status] || cell.status}
																</span>
																{cell.witness_role ? (
																	<span className="field-hint">
																		见证：{cell.witness_role}
																	</span>
																) : null}
																{cell.belief_claim ? (
																	<span className="field-hint">
																		{cell.belief_claim}
																	</span>
																) : null}
																<div className="studio-cell-actions">
																	{cell.status !== "known" ? (
																		<button
																			type="button"
																			className="btn btn-ghost btn-small"
																			data-reveal-cell={`${fact.fact_key}:${c.id}`}
																			disabled={busy}
																			onClick={() => handleReveal(fact, c.id)}
																		>
																			揭示
																		</button>
																	) : null}
																	{cell.belief_id ? (
																		<button
																			type="button"
																			className="btn btn-ghost btn-small"
																			data-delete-belief={cell.belief_id}
																			disabled={busy}
																			onClick={() =>
																				handleDeleteBelief(cell.belief_id)
																			}
																		>
																			清除
																		</button>
																	) : null}
																</div>
															</div>
														</td>
													);
												})}
											</tr>
										))}
									</tbody>
								</table>
							</div>
						)}
					</div>

					<div className="studio-two-col">
						<form className="studio-card" onSubmit={handleUpsertBelief}>
							<h3>写入 / 更新角色主观信念</h3>
							<label className="director-field">
								<span>目标角色</span>
								<select
									aria-label="信念目标角色"
									data-belief-char="1"
									value={beliefCharId}
									onChange={(e) => setBeliefCharId(e.target.value)}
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
								<span>事实标识（fact_key）</span>
								<input
									type="text"
									data-epistemic-fact-key="1"
									placeholder="如：secret_key_location 或 event:3"
									value={beliefFactKey}
									onChange={(e) => setBeliefFactKey(e.target.value)}
								/>
							</label>
							<label className="director-field">
								<span>认知状态</span>
								<select
									aria-label="认知状态"
									data-epistemic-status="1"
									value={beliefStatus}
									onChange={(e) => setBeliefStatus(e.target.value)}
								>
									<option value="known">已知（known）</option>
									<option value="suspected">怀疑（suspected）</option>
									<option value="false_belief">误信（false_belief）</option>
									<option value="unknown">未知（unknown）</option>
								</select>
							</label>
							<label className="director-field">
								<span>主观认知内容</span>
								<input
									type="text"
									data-epistemic-claim="1"
									placeholder="例如：误以为密道钥匙已被销毁"
									value={beliefClaim}
									onChange={(e) => setBeliefClaim(e.target.value)}
								/>
							</label>
							<label className="director-field">
								<span>保密关键词（逗号分隔，可选）</span>
								<input
									type="text"
									data-epistemic-keywords="1"
									placeholder="如：青铜钥匙, 北门暗道"
									value={beliefKeywords}
									onChange={(e) => setBeliefKeywords(e.target.value)}
								/>
							</label>
							<button
								type="submit"
								className="btn btn-primary btn-small"
								data-epistemic-belief-submit="1"
								disabled={busy || !beliefCharId || !beliefFactKey.trim()}
							>
								保存角色信念
							</button>
						</form>

						<form className="studio-card" onSubmit={handleDisclosureCheck}>
							<h3>视角泄密检查（Disclosure Gate）</h3>
							<label className="director-field">
								<span>发言 / 视角角色</span>
								<select
									aria-label="泄密检查角色"
									data-disclosure-char="1"
									value={checkCharId}
									onChange={(e) => setCheckCharId(e.target.value)}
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
								<span>待检测台词或段落</span>
								<textarea
									rows={4}
									data-disclosure-text="1"
									placeholder="输入该角色即将说出的台词或心理描写，检测是否泄露其未知秘密…"
									value={checkText}
									onChange={(e) => setCheckText(e.target.value)}
								/>
							</label>
							<button
								type="submit"
								className="btn btn-primary btn-small"
								data-disclosure-submit="1"
								disabled={busy || !checkCharId || !checkText.trim()}
							>
								检测视角泄密
							</button>

							{checkResult ? (
								<div
									className={`studio-detail-box${checkResult.blocked ? " is-danger" : " is-ok"}`}
									data-disclosure-result="1"
								>
									<strong>
										{checkResult.passed
											? "✓ 未检测到视角泄密"
											: "⚠ 触发视角保密门禁（已拦截）"}
									</strong>
									{checkResult.leakedFactIds?.length ? (
										<p>泄露事实 ID：{checkResult.leakedFactIds.join("、")}</p>
									) : null}
									{checkResult.violations?.length ? (
										<ul className="studio-kv-list">
											{checkResult.violations.map((v, idx) => (
												<li key={v.factId || idx}>
													{v.reason || v.matchedKeyword || JSON.stringify(v)}
												</li>
											))}
										</ul>
									) : null}
								</div>
							) : null}
						</form>
					</div>
				</>
			)}
		</section>
	);
}
