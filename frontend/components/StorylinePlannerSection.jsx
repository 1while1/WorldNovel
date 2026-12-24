// 故事线规划与弧线编排区（Issue #75）：
// 负责在 Prose Renderer 弹窗中展示候选故事线切换、节拍列表（区分可变叙事序与不可变客观时间序）、
// 绑定来源回合/角色动机/因果后果/未解冲突/伏笔、压缩日常回合摘要及证据缺口告警。

const GAP_TYPE_LABELS = {
	missing_source_turn: "缺少来源回合",
	unsupported_motive: "动机缺少依据",
	missing_causal_link: "因果链缺口",
};

function resolveCharacterName(charId, characters) {
	const found = (characters || []).find((c) => String(c.id) === String(charId));
	return found?.name || `角色#${charId}`;
}

function formatCharacterGoal(goalItem, characters) {
	if (typeof goalItem === "string") return goalItem;
	if (!goalItem || typeof goalItem !== "object") return "";
	const charName =
		goalItem.characterName ||
		goalItem.character_name ||
		(goalItem.characterId != null
			? resolveCharacterName(goalItem.characterId, characters)
			: "");
	const goalText = String(
		goalItem.goal || goalItem.text || goalItem.summary || "",
	).trim();
	if (!goalText) return "";
	return charName ? `${charName}：${goalText}` : goalText;
}

export default function StorylinePlannerSection({
	storylines = [],
	activeStoryline = null,
	useStorylineForRender = false,
	onToggleUseStoryline,
	onSelectStoryline,
	onGenerateStoryline,
	onSelectCandidate,
	onMoveBeat,
	characters = [],
	turnStart = 1,
	turnEnd = 1,
	busy = false,
	error = null,
}) {
	const candidates = Array.isArray(activeStoryline?.candidates)
		? activeStoryline.candidates
		: [];
	const selectedCandidateId = activeStoryline?.selectedCandidateId || "";
	const orderedBeats = Array.isArray(activeStoryline?.beats)
		? [...activeStoryline.beats].sort(
				(a, b) =>
					Number(a.narrativeOrder || 0) - Number(b.narrativeOrder || 0) ||
					Number(a.chronologicalOrder || 0) - Number(b.chronologicalOrder || 0),
			)
		: [];
	const compressedTurns = Array.isArray(activeStoryline?.compressedTurns)
		? activeStoryline.compressedTurns
		: [];
	const globalEvidenceGaps = Array.isArray(activeStoryline?.evidenceGaps)
		? activeStoryline.evidenceGaps
		: [];

	return (
		<section
			className="storyline-planner-section"
			data-storyline-planner="1"
			aria-label="故事线规划与弧线编排"
		>
			<div className="storyline-planner-head">
				<div>
					<h4>故事线规划与弧线编排（Storyline Planner · #75）</h4>
					<p className="field-hint">
						从第 {turnStart}-{turnEnd}{" "}
						回合提炼候选故事线、压缩日常回合、标记证据缺口，并可在不改动客观时间序的前提下重排叙事顺序。
					</p>
				</div>
				<div className="storyline-planner-actions">
					<button
						type="button"
						className="btn btn-outline btn-small"
						data-storyline-generate="1"
						disabled={busy}
						onClick={onGenerateStoryline}
					>
						{busy ? "规划中…" : "生成候选故事线"}
					</button>
				</div>
			</div>

			{error ? (
				<div className="workbench-error" role="alert" data-storyline-error="1">
					{error}
				</div>
			) : null}

			{storylines.length > 0 ? (
				<div className="storyline-planner-toolbar">
					{storylines.length > 1 ? (
						<label className="director-field storyline-history-field">
							<span>已保存规划记录（{storylines.length}）</span>
							<select
								aria-label="选择已保存的故事线规划"
								data-storyline-history-select="1"
								value={activeStoryline?.id || ""}
								disabled={busy}
								onChange={(e) => onSelectStoryline?.(e.target.value)}
							>
								{storylines.map((stl) => (
									<option key={stl.id} value={stl.id}>
										{stl.id} · 第 {stl.turnStart}-{stl.turnEnd} 回合（
										{stl.candidates?.length || 0} 候选）
									</option>
								))}
							</select>
						</label>
					) : null}

					<label className="director-checkbox storyline-use-toggle">
						<input
							type="checkbox"
							data-storyline-use-for-render="1"
							checked={Boolean(useStorylineForRender && activeStoryline)}
							disabled={!activeStoryline || busy}
							onChange={(e) => onToggleUseStoryline?.(e.target.checked)}
						/>
						<span>按当前故事线叙事序渲染正文（关闭则按原始回合顺序渲染）</span>
					</label>
				</div>
			) : (
				<p className="field-hint" data-storyline-empty="1">
					尚未规划故事线。点击「生成候选故事线」提炼主线弧线，或直接按原始回合生成散文预览。
				</p>
			)}

			{activeStoryline ? (
				<div className="storyline-planner-body">
					{candidates.length > 0 ? (
						<div
							className="storyline-candidate-tabs"
							data-storyline-candidates="1"
							role="tablist"
							aria-label="候选故事线列表"
						>
							{candidates.map((cand) => {
								const isSelected = cand.candidateId === selectedCandidateId;
								const beatCount = Array.isArray(cand.beats)
									? cand.beats.length
									: 0;
								return (
									<button
										key={cand.candidateId}
										type="button"
										role="tab"
										aria-selected={isSelected}
										data-storyline-candidate={cand.candidateId}
										className={`storyline-candidate-tab${isSelected ? " is-active" : ""}`}
										disabled={busy}
										onClick={() => {
											if (!isSelected) {
												onSelectCandidate?.(cand.candidateId);
											}
										}}
									>
										<div className="storyline-candidate-tab-head">
											<strong>{cand.title || cand.candidateId}</strong>
											<span className="studio-badge">{beatCount} 节拍</span>
										</div>
										{cand.summary || cand.angle ? (
											<span className="storyline-candidate-sub">
												{cand.summary || cand.angle}
											</span>
										) : null}
									</button>
								);
							})}
						</div>
					) : null}

					{globalEvidenceGaps.length > 0 ? (
						<div
							className="storyline-global-gaps"
							data-storyline-global-gaps="1"
							role="status"
						>
							<strong>
								全局证据缺口告警（{globalEvidenceGaps.length} 项）
							</strong>
							<ul>
								{globalEvidenceGaps.map((gap) => (
									<li
										key={
											gap.id ||
											`${gap.type || "gap"}-${gap.beatId || "all"}-${gap.message || ""}`
										}
									>
										<span className="studio-badge is-warning">
											{GAP_TYPE_LABELS[gap.type] || gap.type || "证据缺口"}
										</span>{" "}
										<span>{gap.message || gap.type}</span>
									</li>
								))}
							</ul>
						</div>
					) : null}

					{orderedBeats.length > 0 ? (
						<ol className="storyline-beat-list" data-storyline-beats="1">
							{orderedBeats.map((beat, idx) => {
								const turnIds = Array.isArray(beat.sourceTurnIds)
									? beat.sourceTurnIds
									: [];
								const charIds = Array.isArray(beat.characterIds)
									? beat.characterIds
									: [];
								const goals = (
									Array.isArray(beat.characterGoals) ? beat.characterGoals : []
								)
									.map((g) => formatCharacterGoal(g, characters))
									.filter(Boolean);
								const consequences = Array.isArray(beat.consequences)
									? beat.consequences
									: [];
								const unresolvedConflicts = Array.isArray(
									beat.unresolvedConflicts,
								)
									? beat.unresolvedConflicts
									: [];
								const foreshadowing = Array.isArray(beat.foreshadowing)
									? beat.foreshadowing
									: [];
								const beatGaps = Array.isArray(beat.evidenceGaps)
									? beat.evidenceGaps
									: [];

								return (
									<li
										key={beat.beatId}
										className="storyline-beat-card"
										data-storyline-beat={beat.beatId}
									>
										<div className="storyline-beat-head">
											<div className="storyline-beat-badges">
												<span
													className="studio-badge is-narrative"
													data-beat-narrative-order={beat.narrativeOrder}
												>
													叙事 #{beat.narrativeOrder}
												</span>
												<span
													className="studio-badge is-chrono"
													data-beat-chrono-order={beat.chronologicalOrder}
													title="客观时间序不可篡改"
												>
													时间序 #{beat.chronologicalOrder}
												</span>
												<strong className="storyline-beat-title">
													{beat.title}
												</strong>
											</div>
											<div className="storyline-beat-reorder">
												<button
													type="button"
													className="btn btn-ghost btn-small"
													aria-label={`上移节拍 ${beat.title}`}
													data-storyline-beat-up={beat.beatId}
													disabled={busy || idx === 0}
													onClick={() => onMoveBeat?.(beat.beatId, -1)}
												>
													↑ 上移
												</button>
												<button
													type="button"
													className="btn btn-ghost btn-small"
													aria-label={`下移节拍 ${beat.title}`}
													data-storyline-beat-down={beat.beatId}
													disabled={busy || idx === orderedBeats.length - 1}
													onClick={() => onMoveBeat?.(beat.beatId, 1)}
												>
													↓ 下移
												</button>
											</div>
										</div>

										{beat.summary ? (
											<p className="storyline-beat-summary">{beat.summary}</p>
										) : null}

										<div className="storyline-beat-meta">
											{turnIds.length > 0 ? (
												<span
													className="storyline-meta-chip"
													data-beat-source-turns={turnIds.join(",")}
												>
													来源回合：{turnIds.map((t) => `T${t}`).join("、")}
												</span>
											) : null}
											{charIds.length > 0 ? (
												<span className="storyline-meta-chip">
													参与角色：
													{charIds
														.map((cid) => resolveCharacterName(cid, characters))
														.join("、")}
												</span>
											) : null}
										</div>

										<div className="storyline-beat-details">
											{goals.length > 0 ? (
												<div>
													<strong>角色动机：</strong>
													<span>{goals.join("；")}</span>
												</div>
											) : null}
											{consequences.length > 0 ? (
												<div>
													<strong>因果后果：</strong>
													<span>{consequences.join("；")}</span>
												</div>
											) : null}
											{unresolvedConflicts.length > 0 ? (
												<div>
													<strong>未解冲突：</strong>
													<span>{unresolvedConflicts.join("；")}</span>
												</div>
											) : null}
											{foreshadowing.length > 0 ? (
												<div>
													<strong>伏笔呼应：</strong>
													<span>{foreshadowing.join("；")}</span>
												</div>
											) : null}
										</div>

										{beatGaps.length > 0 ? (
											<div
												className="storyline-beat-gaps"
												data-beat-evidence-gaps={beat.beatId}
											>
												{beatGaps.map((gap) => (
													<span
														key={
															gap.id ||
															`${beat.beatId}-${gap.type || "gap"}-${gap.message || ""}`
														}
														className="studio-badge is-warning"
														data-beat-evidence-gap="1"
													>
														⚠ {GAP_TYPE_LABELS[gap.type] || gap.type}：
														{gap.message || gap.type}
													</span>
												))}
											</div>
										) : null}
									</li>
								);
							})}
						</ol>
					) : null}

					{compressedTurns.length > 0 ? (
						<div
							className="storyline-compressed-box"
							data-storyline-compressed="1"
						>
							<strong>已压缩日常回合摘要（{compressedTurns.length} 组）</strong>
							<ul>
								{compressedTurns.map((group) => {
									const ids = Array.isArray(group.turnIds)
										? group.turnIds
										: Array.isArray(group.turns)
											? group.turns
											: [];
									const key =
										group.id ||
										`${ids.join("-")}-${group.summary || "compressed"}`;
									return (
										<li key={key}>
											{ids.length > 0 ? (
												<span className="studio-badge">
													{ids.map((t) => `T${t}`).join(", ")}
												</span>
											) : null}{" "}
											<span>{group.summary || group.reason || "日常过渡"}</span>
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
