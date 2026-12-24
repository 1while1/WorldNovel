// Issue #78 长程可控运行：实时预算仪表盘、暂停原因、检查点列表、差异审查（Diff）、逐条拒绝（Reject）、检查点分支（Branch）与 Cassette 确定性回放（Replay）
import { useCallback, useEffect, useMemo, useState } from "react";
import {
	branchSimulationFromCheckpoint,
	getSimulationDiff,
	listSimulationCheckpoints,
	rejectSimulationDelta,
	replaySimulation,
} from "../lib/world-model-api.js";

const PAUSE_REASON_LABELS = {
	llm_call_budget: "LLM 调用次数预算耗尽",
	token_budget: "Token 预算耗尽",
	cost_budget: "预估费用预算耗尽",
	time_budget: "运行时间上限到达",
	pause_for_author: "等待作者审批（Critic / 导演介入）",
	user_paused: "作者手动暂停",
	server_restart_recovery: "服务重启自动恢复暂停",
	interrupted_by_restart: "服务中断自动恢复暂停",
};

function extractBudgetMetrics(sim) {
	if (!sim || typeof sim !== "object") return null;
	const b = sim.budgets && typeof sim.budgets === "object" ? sim.budgets : {};
	const maxCalls =
		sim.max_llm_calls ?? b.max_llm_calls ?? b.maxLlmCalls ?? null;
	const usedCalls = Number(
		sim.used_llm_calls ?? b.used_llm_calls ?? b.usedLlmCalls ?? 0,
	);
	const maxTokens = sim.max_tokens ?? b.max_tokens ?? b.maxTokens ?? null;
	const usedTokens = Number(
		sim.used_tokens ?? b.used_tokens ?? b.usedTokens ?? 0,
	);
	const maxCost = sim.max_cost_usd ?? b.max_cost_usd ?? b.maxCostUsd ?? null;
	const usedCost = Number(
		sim.used_cost_usd ?? b.used_cost_usd ?? b.usedCostUsd ?? 0,
	);
	const worldDay = sim.world_clock_day ?? sim.worldDay ?? sim.story_day ?? null;
	const horizonDays = sim.horizon_days ?? sim.horizonDays ?? null;
	const pauseReason = sim.pause_reason ?? sim.pauseReason ?? sim.reason ?? "";
	return {
		maxCalls: maxCalls != null ? Number(maxCalls) : null,
		usedCalls,
		remainingCalls:
			maxCalls != null ? Math.max(0, Number(maxCalls) - usedCalls) : null,
		maxTokens: maxTokens != null ? Number(maxTokens) : null,
		usedTokens,
		remainingTokens:
			maxTokens != null ? Math.max(0, Number(maxTokens) - usedTokens) : null,
		maxCost: maxCost != null ? Number(maxCost) : null,
		usedCost,
		remainingCost:
			maxCost != null ? Math.max(0, Number(maxCost) - usedCost) : null,
		worldDay,
		horizonDays,
		pauseReason,
	};
}

function fmtVal(v) {
	if (v === null || v === undefined || v === "") return "（空）";
	if (typeof v === "object") return JSON.stringify(v);
	return String(v);
}

export default function SimulationControlPanel({
	bookId,
	activeSim,
	onBranchCreated,
}) {
	const simId = activeSim?.id || "";
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState(null);
	const [notice, setNotice] = useState(null);

	const [checkpoints, setCheckpoints] = useState([]);
	const [selectedCheckpointId, setSelectedCheckpointId] = useState("");
	const [diffData, setDiffData] = useState(null);
	const [rejectReason, setRejectReason] = useState("");
	const [branchName, setBranchName] = useState("");
	const [branchResult, setBranchResult] = useState(null);
	const [replayResult, setReplayResult] = useState(null);

	const metrics = useMemo(() => extractBudgetMetrics(activeSim), [activeSim]);

	const loadCheckpoints = useCallback(async () => {
		if (!bookId || !simId) return;
		try {
			const res = await listSimulationCheckpoints(bookId, simId);
			const items = Array.isArray(res?.items)
				? res.items
				: Array.isArray(res?.checkpoints)
					? res.checkpoints
					: [];
			setCheckpoints(items);
			if (items.length > 0) {
				setSelectedCheckpointId(
					(prev) => prev || String(items[items.length - 1].id),
				);
			}
		} catch {
			// 忽略旧会话无检查点接口的情况
		}
	}, [bookId, simId]);

	useEffect(() => {
		setCheckpoints([]);
		setSelectedCheckpointId("");
		setDiffData(null);
		setBranchResult(null);
		setReplayResult(null);
		if (bookId && simId) {
			loadCheckpoints();
		}
	}, [bookId, simId, loadCheckpoints]);

	if (!activeSim?.id) return null;

	async function handleInspectDiff(checkpointIdOverride) {
		setBusy(true);
		setError(null);
		try {
			const cpId = checkpointIdOverride ?? selectedCheckpointId;
			const res = await getSimulationDiff(
				bookId,
				simId,
				cpId ? { checkpoint_id: cpId } : undefined,
			);
			setDiffData(res || null);
		} catch (err) {
			setError(err?.message || "加载推演差异失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleRejectDelta(deltaId) {
		if (!deltaId) return;
		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			const res = await rejectSimulationDelta(bookId, simId, {
				delta_id: deltaId,
				reason: rejectReason.trim() || "作者在差异审查中拒绝该增量",
			});
			if (res?.diff) {
				setDiffData(res.diff);
			} else {
				await handleInspectDiff();
			}
			setNotice(`已拒绝增量 ${deltaId}，后续采纳正典时将自动排除。`);
		} catch (err) {
			setError(err?.message || "拒绝增量失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleCreateBranch(checkpointOverride) {
		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			const cp =
				checkpointOverride ||
				checkpoints.find((c) => String(c.id) === String(selectedCheckpointId));
			const payload = {
				...(cp?.id ? { checkpoint_id: cp.id } : {}),
				...(cp?.turn_index != null ? { turn: cp.turn_index } : {}),
				name:
					branchName.trim() ||
					`检查点分支 #${cp?.seq ?? activeSim.currentTurn ?? 1}`,
			};
			const res = await branchSimulationFromCheckpoint(bookId, simId, payload);
			setBranchResult(res || null);
			setBranchName("");
			setNotice(
				`已从检查点建立独立分支：${res?.branch?.name || `#${res?.branch?.id ?? "?"}`}`,
			);
			onBranchCreated?.(res?.branch);
		} catch (err) {
			setError(err?.message || "从检查点创建分支失败");
		} finally {
			setBusy(false);
		}
	}

	async function handleReplayCassette() {
		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			const res = await replaySimulation(bookId, simId, {
				...(selectedCheckpointId
					? { checkpoint_id: Number(selectedCheckpointId) }
					: {}),
			});
			setReplayResult(res || null);
			setNotice(
				res?.equivalent === false
					? `Cassette 回放完成：检测到 ${res?.diff_count ?? 1} 处轨迹差异。`
					: "Cassette 确定性回放完成：轨迹与原运行完全等价（0 差异）。",
			);
		} catch (err) {
			setError(err?.message || "执行 Cassette 确定性回放失败");
		} finally {
			setBusy(false);
		}
	}

	const pauseLabel = metrics?.pauseReason
		? PAUSE_REASON_LABELS[metrics.pauseReason] || metrics.pauseReason
		: "";

	return (
		<section
			className="director-control-panel studio-card"
			data-sim-control-panel="1"
			aria-label="长程预算与检查点审查"
		>
			<div className="studio-detail-head">
				<div>
					<span className="workbench-kicker">
						LONG-RUN CONTROL · BUDGETS · CHECKPOINTS · CASSETTE REPLAY
					</span>
					<h3>长程运行预算、检查点差异审查与回放</h3>
				</div>
				<div className="studio-row-actions">
					<button
						type="button"
						className="btn btn-ghost btn-small"
						data-sim-refresh-checkpoints="1"
						disabled={busy}
						onClick={loadCheckpoints}
					>
						刷新检查点
					</button>
					<button
						type="button"
						className="btn btn-outline btn-small"
						data-sim-diff-btn="1"
						disabled={busy}
						onClick={() => handleInspectDiff()}
					>
						检查差异（Diff）
					</button>
					<button
						type="button"
						className="btn btn-outline btn-small"
						data-sim-branch-btn="1"
						disabled={busy}
						onClick={() => handleCreateBranch()}
					>
						从检查点建立分支
					</button>
					<button
						type="button"
						className="btn btn-outline btn-small"
						data-sim-replay-btn="1"
						disabled={busy}
						onClick={handleReplayCassette}
					>
						Cassette 确定性回放
					</button>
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

			{/* 实时预算与暂停原因 */}
			{metrics ? (
				<div className="sim-budget-bar" data-sim-budget-bar="1">
					{metrics.worldDay != null ? (
						<span className="studio-badge" data-sim-world-day="1">
							世界日：Day {metrics.worldDay}
							{metrics.horizonDays ? ` / ${metrics.horizonDays} 天` : ""}
						</span>
					) : null}
					<span className="studio-badge" data-sim-budget-calls="1">
						LLM 调用：{metrics.usedCalls}
						{metrics.maxCalls != null
							? ` / ${metrics.maxCalls}（剩余 ${metrics.remainingCalls}）`
							: "（不限）"}
					</span>
					<span className="studio-badge" data-sim-budget-tokens="1">
						Tokens：{metrics.usedTokens}
						{metrics.maxTokens != null
							? ` / ${metrics.maxTokens}（剩余 ${metrics.remainingTokens}）`
							: "（不限）"}
					</span>
					<span className="studio-badge" data-sim-budget-cost="1">
						预估费用：${metrics.usedCost.toFixed(4)}
						{metrics.maxCost != null
							? ` / $${metrics.maxCost.toFixed(4)}（剩余 $${metrics.remainingCost.toFixed(4)}）`
							: "（不限）"}
					</span>
					{pauseLabel ? (
						<span
							className="studio-badge is-pause-reason"
							data-sim-pause-reason={metrics.pauseReason}
						>
							暂停原因：{pauseLabel}
						</span>
					) : null}
				</div>
			) : null}

			{/* 检查点列表与分支命名 */}
			<div className="director-inline-fields">
				<label className="director-field">
					<span>选择检查点（共 {checkpoints.length} 个）</span>
					<select
						aria-label="选择推演检查点"
						data-sim-checkpoint-select="1"
						value={selectedCheckpointId}
						onChange={(e) => setSelectedCheckpointId(e.target.value)}
					>
						<option value="">最新检查点</option>
						{checkpoints.map((cp) => (
							<option key={cp.id} value={String(cp.id)}>
								#{cp.seq} · Turn {cp.turn_index} · Day {cp.world_day} (
								{cp.phase})
							</option>
						))}
					</select>
				</label>
				<label className="director-field">
					<span>新分支名称（可选）</span>
					<input
						type="text"
						data-sim-branch-name="1"
						placeholder="例如：第 15 天分歧线"
						value={branchName}
						onChange={(e) => setBranchName(e.target.value)}
					/>
				</label>
				<label className="director-field">
					<span>拒绝原因备注（可选）</span>
					<input
						type="text"
						data-sim-reject-reason="1"
						placeholder="用于逐条拒绝增量时记录…"
						value={rejectReason}
						onChange={(e) => setRejectReason(e.target.value)}
					/>
				</label>
			</div>

			{checkpoints.length > 0 ? (
				<ul className="wb-compact-list" data-sim-checkpoint-list="1">
					{checkpoints.map((cp) => (
						<li key={cp.id} data-sim-checkpoint-item={cp.id}>
							<strong>
								检查点 #{cp.seq}（Turn {cp.turn_index} · Day {cp.world_day}）
							</strong>{" "}
							<span className="studio-badge">{cp.phase}</span>{" "}
							<button
								type="button"
								className="btn btn-ghost btn-small"
								onClick={() => handleInspectDiff(cp.id)}
							>
								查看差异
							</button>{" "}
							<button
								type="button"
								className="btn btn-ghost btn-small"
								onClick={() => handleCreateBranch(cp)}
							>
								从此分支
							</button>
						</li>
					))}
				</ul>
			) : null}

			{/* 差异审查与逐条拒绝 */}
			{diffData ? (
				<div className="studio-detail-box" data-sim-diff-result="1">
					<div className="studio-detail-head">
						<strong>
							未采纳增量差异（总计{" "}
							{diffData.total_deltas ?? (diffData.deltas || []).length} · 待审{" "}
							{(diffData.pending_deltas || []).length} · 已拒绝{" "}
							{(diffData.rejected_deltas || []).length}）
						</strong>
						<button
							type="button"
							className="btn btn-ghost btn-small"
							onClick={() => setDiffData(null)}
						>
							收起差异
						</button>
					</div>
					{(diffData.deltas || []).length === 0 ? (
						<p className="field-hint">当前检查点暂无待审增量差异。</p>
					) : (
						<ul className="sim-diff-list">
							{(diffData.deltas || []).map((d) => (
								<li
									key={d.id}
									className={`sim-diff-row${d.status === "rejected" ? " is-rejected" : ""}`}
									data-sim-diff-delta={d.id}
								>
									<div>
										<span className="studio-badge">{d.kind}</span>{" "}
										<strong>{d.target || d.summary || d.id}</strong>
										{d.field ? ` · ${d.field}` : ""}：<s>{fmtVal(d.before)}</s>{" "}
										→ <span>{fmtVal(d.after)}</span>
									</div>
									<div>
										{d.status === "rejected" ? (
											<span className="studio-badge" data-delta-rejected={d.id}>
												已拒绝
											</span>
										) : (
											<button
												type="button"
												className="btn btn-outline btn-small"
												data-sim-reject-delta={d.id}
												disabled={busy}
												onClick={() => handleRejectDelta(d.id)}
											>
												拒绝（Reject）
											</button>
										)}
									</div>
								</li>
							))}
						</ul>
					)}
				</div>
			) : null}

			{/* 分支创建结果 */}
			{branchResult ? (
				<div className="studio-detail-box is-ok" data-sim-branch-result="1">
					<strong>
						已创建检查点分支：
						{branchResult.branch?.name || `#${branchResult.branch?.id ?? "?"}`}
					</strong>
					{branchResult.simulation?.id ? (
						<p className="field-hint">
							新分支推演会话：{branchResult.simulation.id}
						</p>
					) : null}
				</div>
			) : null}

			{/* Cassette 回放结果 */}
			{replayResult ? (
				<div
					className={`studio-detail-box${replayResult.equivalent === false ? " is-danger" : " is-ok"}`}
					data-sim-replay-result="1"
				>
					<strong>
						Cassette 确定性回放结果：
						{replayResult.equivalent === false
							? `存在 ${replayResult.diff_count ?? 1} 处差异`
							: "轨迹完全等价（0 差异）"}
					</strong>
					{Array.isArray(replayResult.diffs) &&
					replayResult.diffs.length > 0 ? (
						<ul className="wb-compact-list">
							{replayResult.diffs.map((d, idx) => (
								<li key={d.field ?? idx}>
									字段 <code>{d.field}</code>：基准 {fmtVal(d.baseline)} vs 回放{" "}
									{fmtVal(d.replay)}
								</li>
							))}
						</ul>
					) : null}
				</div>
			) : null}
		</section>
	);
}
