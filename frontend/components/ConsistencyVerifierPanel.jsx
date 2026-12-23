// 双层一致性核验与规范证据锚点面板（Consistency Verifier & Canonical Evidence Anchors）：
// 对接 POST /api/books/:bookId/verify-consistency（以及 /chapters/:id/verify-consistency）
// 与 GET /api/books/:bookId/evidence/anchors/:anchor，
// 展示 Tier 1 零成本确定性不变量与 Tier 2 证据锚定漂移告警，并支持点击任意规范锚点
// （char:<id>:<field> / rel:<public_id> / world:<id> / thread:<id> / ev:<id> / ch:<id>:p<n>）
// 即时解析并展示底层正典证据原文。
import { useEffect, useState } from "react";
import { getApp } from "../lib/app-runtime.js";
import {
	resolveEvidenceAnchor,
	verifyChapterConsistency,
	verifyConsistency,
} from "../lib/world-model-api.js";

function isResolvableAnchor(anchor) {
	return Boolean(
		anchor &&
			typeof anchor === "string" &&
			anchor.trim() &&
			anchor.trim() !== "unanchored",
	);
}

export default function ConsistencyVerifierPanel({ bookId }) {
	const [chapters, setChapters] = useState([]);
	const [selectedChapterId, setSelectedChapterId] = useState("");
	const [draftTitle, setDraftTitle] = useState("");
	const [draftContent, setDraftContent] = useState("");
	const [runTier1, setRunTier1] = useState(true);
	const [runTier2, setRunTier2] = useState(false);

	const [running, setRunning] = useState(false);
	const [error, setError] = useState(null);
	const [report, setReport] = useState(null);

	// 证据锚点解析器状态
	const [manualAnchor, setManualAnchor] = useState("");
	const [activeAnchor, setActiveAnchor] = useState(null);
	const [evidenceLoading, setEvidenceLoading] = useState(false);
	const [evidenceError, setEvidenceError] = useState(null);
	const [resolvedEvidence, setResolvedEvidence] = useState(null);

	useEffect(() => {
		if (!bookId) return;
		let alive = true;
		getApp()
			.api("GET", `/api/books/${encodeURIComponent(bookId)}/chapters`)
			.then((res) => {
				if (!alive) return;
				setChapters(res?.chapters || res?.items || []);
			})
			.catch(() => {
				if (alive) setChapters([]);
			});
		return () => {
			alive = false;
		};
	}, [bookId]);

	async function handleRunVerify(ev) {
		ev.preventDefault();
		setRunning(true);
		setError(null);
		try {
			let res;
			if (selectedChapterId && !draftContent.trim()) {
				res = await verifyChapterConsistency(bookId, selectedChapterId, {
					run_tier1: runTier1,
					run_tier2: runTier2,
				});
			} else {
				res = await verifyConsistency(bookId, {
					chapter_id: selectedChapterId ? Number(selectedChapterId) : undefined,
					title: draftTitle.trim(),
					content: draftContent,
					run_tier1: runTier1,
					run_tier2: runTier2,
				});
			}
			setReport(res);
		} catch (err) {
			setError(err?.message || "执行一致性核验失败");
		} finally {
			setRunning(false);
		}
	}

	async function handleInspectAnchor(anchor) {
		const raw = String(anchor || "").trim();
		if (!raw) return;
		setActiveAnchor(raw);
		setEvidenceLoading(true);
		setEvidenceError(null);
		try {
			const res = await resolveEvidenceAnchor(bookId, raw);
			setResolvedEvidence(res);
		} catch (err) {
			setResolvedEvidence(null);
			setEvidenceError(err?.message || `解析证据锚点 ${raw} 失败`);
		} finally {
			setEvidenceLoading(false);
		}
	}

	const tier1Findings = report?.tier1?.findings || [];
	const tier2Findings = report?.tier2?.findings || [];
	const allFindings = report?.findings || [...tier1Findings, ...tier2Findings];

	return (
		<section className="studio-panel" aria-label="双层一致性核验与证据锚点">
			<header className="studio-panel-head">
				<div>
					<span className="workbench-kicker">
						CONSISTENCY VERIFIER · CANONICAL ANCHORS
					</span>
					<h2>双层一致性核验与规范证据锚点</h2>
				</div>
			</header>

			{error ? (
				<div className="workbench-error" role="alert">
					{error}
				</div>
			) : null}

			<div className="studio-two-col">
				<div className="studio-card">
					<form onSubmit={handleRunVerify}>
						<h3>核验目标</h3>
						<label className="director-field">
							<span>选择章节（可选，留空正文将直接核验所选章节）</span>
							<select
								aria-label="核验章节"
								data-verify-chapter="1"
								value={selectedChapterId}
								onChange={(e) => setSelectedChapterId(e.target.value)}
							>
								<option value="">自定义草稿正文</option>
								{chapters.map((ch) => (
									<option key={ch.id} value={String(ch.id)}>
										{ch.title || `章节 #${ch.id}`}
									</option>
								))}
							</select>
						</label>
						<label className="director-field">
							<span>草稿标题（可选）</span>
							<input
								type="text"
								data-verify-title="1"
								value={draftTitle}
								onChange={(e) => setDraftTitle(e.target.value)}
								placeholder="输入待核验章节或段落标题"
							/>
						</label>
						<label className="director-field">
							<span>待核验草稿内容</span>
							<textarea
								rows={5}
								data-verify-content="1"
								value={draftContent}
								onChange={(e) => setDraftContent(e.target.value)}
								placeholder="粘贴待核验草稿文本；若已选择章节且此处留空，则直接核验该章节…"
							/>
						</label>
						<div className="studio-row-actions">
							<label className="director-checkbox">
								<input
									type="checkbox"
									data-verify-tier1="1"
									checked={runTier1}
									onChange={(e) => setRunTier1(e.target.checked)}
								/>
								<span>Tier 1 确定性不变量</span>
							</label>
							<label className="director-checkbox">
								<input
									type="checkbox"
									data-verify-tier2="1"
									checked={runTier2}
									onChange={(e) => setRunTier2(e.target.checked)}
								/>
								<span>Tier 2 证据锚定漂移检测</span>
							</label>
							<button
								type="submit"
								className="btn btn-primary btn-small"
								data-verify-submit="1"
								disabled={
									running || (!selectedChapterId && !draftContent.trim())
								}
							>
								{running ? "核验中…" : "运行一致性核验"}
							</button>
						</div>
					</form>

					{report ? (
						<div className="studio-verify-results" data-verify-report="1">
							<div className="studio-meta-row">
								<span
									className={`studio-badge${report.blocked ? " is-danger" : " is-ok"}`}
								>
									{report.blocked ? "存在阻断冲突" : "核验通过"}
								</span>
								<span>共 {report.summary?.total ?? allFindings.length} 项</span>
								<span>高危 {report.summary?.high ?? 0}</span>
								<span>中危 {report.summary?.medium ?? 0}</span>
								<span>低危 {report.summary?.low ?? 0}</span>
							</div>

							{allFindings.length === 0 ? (
								<div className="workbench-empty-card">
									未发现 Tier 1 不变量违例或 Tier 2 事实漂移。
								</div>
							) : (
								<ul className="studio-rule-list">
									{allFindings.map((f) => {
										const anchor = f.source_anchor || f.anchor || "";
										return (
											<li
												key={`${f.tier || 1}-${f.rule || "rule"}-${anchor}-${f.message || ""}`}
												data-finding-tier={f.tier || 1}
												className={`studio-rule-item${f.blocking ? " is-blocking" : ""}`}
											>
												<div>
													<div className="studio-meta-row">
														<span className="studio-badge">
															Tier {f.tier || 1}
														</span>
														<span className="studio-badge">
															{f.severity || "medium"}
														</span>
														{f.category ? (
															<span className="studio-badge">{f.category}</span>
														) : null}
														{f.rule ? <code>{f.rule}</code> : null}
													</div>
													<p>{f.message}</p>
													{f.conflicting_quote ? (
														<blockquote className="proposal-quote">
															草稿原句：{f.conflicting_quote}
														</blockquote>
													) : null}
													{f.suggestion ? (
														<p className="field-hint">建议：{f.suggestion}</p>
													) : null}
													{isResolvableAnchor(anchor) ? (
														<button
															type="button"
															className="studio-anchor-chip"
															data-evidence-anchor={anchor}
															onClick={() => handleInspectAnchor(anchor)}
														>
															证据锚点：{anchor}
														</button>
													) : null}
												</div>
											</li>
										);
									})}
								</ul>
							)}
						</div>
					) : null}
				</div>

				<section className="studio-card" aria-label="规范证据锚点解析器">
					<h3>规范证据锚点解析（Evidence Inspector）</h3>
					<form
						className="studio-inline-form"
						onSubmit={(ev) => {
							ev.preventDefault();
							handleInspectAnchor(manualAnchor);
						}}
					>
						<input
							type="text"
							data-manual-anchor-input="1"
							placeholder="输入锚点（如 char:1:role / rel:r1 / world:2 / thread:5）"
							value={manualAnchor}
							onChange={(e) => setManualAnchor(e.target.value)}
						/>
						<button
							type="submit"
							className="btn btn-outline btn-small"
							data-manual-anchor-submit="1"
							disabled={evidenceLoading || !manualAnchor.trim()}
						>
							解析锚点
						</button>
					</form>

					{evidenceLoading ? (
						<div className="workbench-loading">正在解析证据锚点…</div>
					) : evidenceError ? (
						<div className="workbench-error" role="alert">
							{evidenceError}
						</div>
					) : resolvedEvidence ? (
						<article
							className="studio-detail-box"
							data-resolved-evidence={resolvedEvidence.anchor || activeAnchor}
						>
							<div className="studio-meta-row">
								<code>{resolvedEvidence.anchor || activeAnchor}</code>
								<span className="studio-badge">{resolvedEvidence.type}</span>
								{resolvedEvidence.stale ? (
									<span className="studio-badge is-danger">已过期/变更</span>
								) : null}
							</div>
							<h4>{resolvedEvidence.title}</h4>
							<blockquote className="proposal-quote">
								{resolvedEvidence.quote || "（无原文摘录）"}
							</blockquote>
							{resolvedEvidence.metadata ? (
								<pre className="studio-json-preview">
									{JSON.stringify(resolvedEvidence.metadata, null, 2)}
								</pre>
							) : null}
						</article>
					) : (
						<div className="workbench-empty-card">
							点击核验结果中的规范锚点（如 <code>char:1:role</code>、
							<code>rel:pub_1</code>、<code>world:3</code>、
							<code>thread:2</code>），或手动输入锚点查看底层正典证据。
						</div>
					)}
				</section>
			</div>
		</section>
	);
}
