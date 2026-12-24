// 导出前双向事实核对与门禁展示区（Issue #76）：
// 展示独立指标 claimSupportRate（正文断言支持率）与 keyEventCoverageRate（关键事件覆盖率）、
// 争议列表（带原文引用、段落索引、来源回合链接、严重级别与阻断项逐条确认勾选）、
// 修辞/传闻/误信/独白豁免项，以及正文编辑后的过期告警。

const DISPUTE_TYPE_LABELS = {
	state_conflict: "状态冲突",
	unsupported_addition: "无依据新增",
	omission: "遗漏关键事件",
};

const EXEMPTION_MODALITY_LABELS = {
	metaphor: "比喻/修辞",
	rumor: "人物传闻",
	false_belief: "错误信念",
	character_monologue: "角色独白",
};

function formatPercent(rate) {
	const num = Number(rate);
	if (!Number.isFinite(num)) return "--";
	return `${(Math.max(0, Math.min(1, num)) * 100).toFixed(1)}%`;
}

export function isBlockingDispute(dispute) {
	return Boolean(
		dispute && (dispute.severity === "blocking" || dispute.blocking === true),
	);
}

export default function ProseFactVerificationSection({
	verification = null,
	isStale = false,
	loading = false,
	verifying = false,
	confirmedDisputeIds = [],
	onVerify,
	onToggleConfirmDispute,
	disabled = false,
}) {
	const disputes = Array.isArray(verification?.disputes)
		? verification.disputes
		: [];
	const exemptions = Array.isArray(verification?.exemptions)
		? verification.exemptions
		: [];
	const blockingDisputes = disputes.filter(isBlockingDispute);
	const confirmedSet = new Set(confirmedDisputeIds);
	const unconfirmedCount = blockingDisputes.filter(
		(d) => !confirmedSet.has(String(d.id || "")),
	).length;

	return (
		<section
			className="prose-verify-section"
			data-prose-verify-section="1"
			aria-label="导出前双向事实核对"
		>
			<div className="prose-verify-head">
				<div>
					<h4>导出前双向事实核对（Pre-Export Fact Verification · #76）</h4>
					<p className="field-hint">
						正向核查正文客观陈述是否获推演支持，逆向核查推演关键事件是否被遗漏；导出前需完成核对并确认所有阻断性争议。
					</p>
				</div>
				<div className="prose-verify-actions">
					<button
						type="button"
						className="btn btn-outline btn-small"
						data-prose-verify-btn="1"
						disabled={disabled || verifying || loading}
						onClick={onVerify}
					>
						{verifying
							? "核对中…"
							: verification
								? "重新核对 / Re-Verify"
								: "核对事实 / Verify Facts"}
					</button>
				</div>
			</div>

			{loading ? (
				<p className="field-hint" data-verification-loading="1">
					正在加载已保存的核对记录…
				</p>
			) : null}

			{isStale ? (
				<div
					className="prose-verify-stale-banner"
					role="alert"
					data-verification-stale="1"
				>
					⚠
					正文已修改，请重新核对后再导出（当前核对结果已过期，导出按钮已禁用）。
				</div>
			) : null}

			{!loading && !verification ? (
				<p className="field-hint" data-verification-empty="1">
					尚未对此渲染草稿执行事实核对。请点击「核对事实 / Verify
					Facts」以解锁导出。
				</p>
			) : null}

			{verification ? (
				<div
					className="prose-verify-body"
					data-verification-id={verification.id}
				>
					<div className="prose-verify-metrics">
						<span
							className="prose-verify-metric-badge"
							data-metric-claim-support="1"
						>
							<span className="prose-verify-metric-label">正文断言支持率</span>
							<strong>{formatPercent(verification.claimSupportRate)}</strong>
						</span>
						<span
							className="prose-verify-metric-badge"
							data-metric-event-coverage="1"
						>
							<span className="prose-verify-metric-label">关键事件覆盖率</span>
							<strong>
								{formatPercent(verification.keyEventCoverageRate)}
							</strong>
						</span>
						{!isStale && unconfirmedCount === 0 ? (
							<span
								className="studio-badge is-passed"
								data-verification-ready="1"
							>
								✓ 已满足导出门禁
							</span>
						) : !isStale && unconfirmedCount > 0 ? (
							<span
								className="studio-badge is-warning"
								data-verification-blocked="1"
							>
								待确认阻断争议：{unconfirmedCount} 项
							</span>
						) : null}
					</div>

					<div className="prose-verify-disputes" data-verification-disputes="1">
						<h5>事实争议（Disputes · {disputes.length}）</h5>
						{disputes.length === 0 ? (
							<p className="field-hint">
								未发现事实冲突、无依据新增或关键事件遗漏。
							</p>
						) : (
							<ul className="prose-verify-list">
								{disputes.map((dispute) => {
									const id = String(dispute.id || "");
									const blocking = isBlockingDispute(dispute);
									const checked = confirmedSet.has(id);
									const quote = dispute.span?.quote || dispute.claimText || "";
									const paraIdx = dispute.span?.paragraphIndex;
									const link = dispute.sourceTurnLink || null;
									return (
										<li
											key={id || `${dispute.type}-${dispute.reason}`}
											className={`prose-verify-dispute-item${blocking ? " is-blocking" : " is-warning"}`}
											data-dispute-item={id}
										>
											<div className="prose-verify-item-head">
												<span className="studio-badge">
													{DISPUTE_TYPE_LABELS[dispute.type] ||
														dispute.type ||
														"事实争议"}
												</span>
												<span
													className={`studio-badge ${blocking ? "is-blocked" : "is-warning"}`}
													data-dispute-severity={dispute.severity || "blocking"}
												>
													{blocking ? "阻断（blocking）" : "提示（warning）"}
												</span>
												{typeof paraIdx === "number" ? (
													<span
														className="prose-verify-para-tag"
														data-dispute-paragraph={paraIdx}
													>
														第 {paraIdx + 1} 段
													</span>
												) : null}
												{link ? (
													<span
														className="prose-verify-turn-link"
														data-dispute-source-turn={link.turn ?? ""}
													>
														来源：第 {link.turn ?? "?"} 回合
														{link.actor ? ` · ${link.actor}` : ""}
														{link.eventRef ? ` · ${link.eventRef}` : ""}
													</span>
												) : null}
											</div>

											<p className="prose-verify-reason">
												{dispute.reason || dispute.summary}
											</p>

											{quote ? (
												<blockquote
													className="prose-verify-quote"
													data-dispute-quote={id}
												>
													「{quote}」
												</blockquote>
											) : dispute.summary ? (
												<p className="field-hint">
													关键事件：{dispute.summary}
												</p>
											) : null}

											{blocking ? (
												<label className="director-checkbox prose-verify-confirm-check">
													<input
														type="checkbox"
														data-dispute-confirm={id}
														checked={checked}
														disabled={isStale || verifying}
														onChange={() => onToggleConfirmDispute?.(id)}
													/>
													<span>我已核查此阻断争议，确认保留并允许导出</span>
												</label>
											) : null}
										</li>
									);
								})}
							</ul>
						)}
					</div>

					{exemptions.length > 0 ? (
						<div
							className="prose-verify-exemptions"
							data-verification-exemptions="1"
						>
							<h5>已豁免文学/主观表达（Exemptions · {exemptions.length}）</h5>
							<ul className="prose-verify-list">
								{exemptions.map((ex) => {
									const exKey =
										ex.id || `${ex.modality || "ex"}-${ex.claimText || ""}`;
									const quote = ex.span?.quote || ex.claimText || "";
									return (
										<li
											key={exKey}
											className="prose-verify-exemption-item"
											data-exemption-item={ex.id || ex.modality || "exempt"}
										>
											<div className="prose-verify-item-head">
												<span
													className="studio-badge is-exempt"
													data-exemption-modality={ex.modality}
												>
													{EXEMPTION_MODALITY_LABELS[ex.modality] ||
														ex.modality ||
														"豁免"}
												</span>
												{typeof ex.span?.paragraphIndex === "number" ? (
													<span className="prose-verify-para-tag">
														第 {ex.span.paragraphIndex + 1} 段
													</span>
												) : null}
											</div>
											{quote ? (
												<span className="prose-verify-exemption-quote">
													「{quote}」
												</span>
											) : null}
											{ex.reason ? (
												<span className="field-hint"> — {ex.reason}</span>
											) : null}
										</li>
									);
								})}
							</ul>
						</div>
					) : null}
				</div>
			) : null}
		</section>
	);
}
