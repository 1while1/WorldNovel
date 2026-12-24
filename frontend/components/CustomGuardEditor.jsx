// custom_guard 声明式规则配置编辑器与试运行（Dry-Run）测试器：
// 支持：模板预填、结构化模式 / 原始 JSON 切换、客户端即时 AST 校验、试运行测试（不落库）。
import { useMemo, useState } from "react";
import {
	buildStructuredGuardConfig,
	CUSTOM_GUARD_SCOPES,
	CUSTOM_GUARD_TEMPLATES,
	DEFAULT_DRY_RUN_SAMPLE,
	formatApiError,
	parseGuardConfigToStructured,
	validateCustomGuardConfig,
} from "../lib/ontology-helpers.js";
import { testWorldRule } from "../lib/world-model-api.js";

const CLAUSE_OPS = [
	{ key: "eq", label: "等于 (eq)" },
	{ key: "neq", label: "不等于 (neq)" },
	{ key: "in", label: "属于列表 (in)" },
	{ key: "not_in", label: "不属于列表 (not_in)" },
	{ key: "gt", label: "大于 (gt)" },
	{ key: "gte", label: "大于等于 (gte)" },
	{ key: "lt", label: "小于 (lt)" },
	{ key: "lte", label: "小于等于 (lte)" },
	{ key: "exists", label: "存在 (exists)" },
	{ key: "contains", label: "包含 (contains)" },
	{ key: "link_exists", label: "存在关系边 (link_exists)" },
	{ key: "link_count", label: "关系边数量 (link_count)" },
];

function ClauseBuilder({ title, clause, onChange, prefix }) {
	const isLinkOp = clause.op === "link_exists" || clause.op === "link_count";
	const needsValue = clause.op !== "exists" && clause.op !== "link_exists";

	return (
		<div className="ontology-clause-box">
			<div className="ontology-clause-head">
				<label className="director-checkbox">
					<input
						type="checkbox"
						data-guard-clause-toggle={prefix}
						checked={Boolean(clause.enabled)}
						onChange={(e) => onChange({ ...clause, enabled: e.target.checked })}
					/>
					<strong>{title}</strong>
				</label>
			</div>
			{clause.enabled ? (
				<div className="ontology-clause-grid">
					<select
						aria-label={`${title} 操作符`}
						data-guard-clause-op={prefix}
						value={clause.op}
						onChange={(e) => onChange({ ...clause, op: e.target.value })}
					>
						{CLAUSE_OPS.map((o) => (
							<option key={o.key} value={o.key}>
								{o.label}
							</option>
						))}
					</select>
					{isLinkOp ? (
						<input
							type="text"
							data-guard-clause-linktype={prefix}
							placeholder="link_type（如 controls）"
							value={clause.link_type || ""}
							onChange={(e) =>
								onChange({ ...clause, link_type: e.target.value })
							}
						/>
					) : (
						<input
							type="text"
							data-guard-clause-path={prefix}
							placeholder="上下文路径（如 change.new_value）"
							value={clause.path || ""}
							onChange={(e) => onChange({ ...clause, path: e.target.value })}
						/>
					)}
					{needsValue ? (
						<input
							type="text"
							data-guard-clause-value={prefix}
							placeholder={
								clause.op === "in" || clause.op === "not_in"
									? "逗号分隔值（如 元婴, 化神）"
									: clause.op === "link_count"
										? "最小边数（如 1）"
										: "比较值"
							}
							value={clause.value ?? ""}
							onChange={(e) => onChange({ ...clause, value: e.target.value })}
						/>
					) : null}
				</div>
			) : null}
		</div>
	);
}

export default function CustomGuardEditor({
	bookId,
	configText,
	onChangeConfigText,
	ruleMeta,
	idPrefix = "create",
}) {
	const [editorMode, setEditorMode] = useState("structured");
	const [selectedTemplate, setSelectedTemplate] = useState("");
	const [dryRunMode, setDryRunMode] = useState("event");
	const [sampleText, setSampleText] = useState(() =>
		JSON.stringify(DEFAULT_DRY_RUN_SAMPLE, null, 2),
	);
	const [dryRunBusy, setDryRunBusy] = useState(false);
	const [dryRunResult, setDryRunResult] = useState(null);
	const [dryRunError, setDryRunError] = useState(null);

	const validation = useMemo(
		() => validateCustomGuardConfig(configText),
		[configText],
	);

	const structured = useMemo(
		() =>
			parseGuardConfigToStructured(
				validation.config || CUSTOM_GUARD_TEMPLATES[0].config,
			),
		[validation.config],
	);

	function updateStructured(patch) {
		const nextForm = { ...structured, ...patch };
		const nextConfig = buildStructuredGuardConfig(nextForm);
		onChangeConfigText(JSON.stringify(nextConfig, null, 2));
		setDryRunResult(null);
	}

	function handleApplyTemplate(templateKey) {
		setSelectedTemplate(templateKey);
		const tpl = CUSTOM_GUARD_TEMPLATES.find((t) => t.key === templateKey);
		if (!tpl) return;
		onChangeConfigText(JSON.stringify(tpl.config, null, 2));
		setDryRunResult(null);
		setDryRunError(null);
	}

	async function handleDryRun() {
		setDryRunError(null);
		setDryRunResult(null);
		if (!validation.valid || !validation.config) {
			setDryRunError("请先修正 custom_guard 配置校验错误再试运行。");
			return;
		}
		let parsedSample = {};
		if (dryRunMode === "event" && sampleText.trim()) {
			try {
				parsedSample = JSON.parse(sampleText);
			} catch (err) {
				setDryRunError(`样例事件 JSON 语法错误：${err?.message || "无法解析"}`);
				return;
			}
		}
		setDryRunBusy(true);
		try {
			const payload = {
				rule_type: "custom_guard",
				config: validation.config,
				mode: dryRunMode,
				...(ruleMeta?.name ? { name: ruleMeta.name } : {}),
				...(ruleMeta?.rule_key ? { rule_key: ruleMeta.rule_key } : {}),
				...(ruleMeta?.enforcement ? { enforcement: ruleMeta.enforcement } : {}),
				...(ruleMeta?.severity ? { severity: ruleMeta.severity } : {}),
				...(dryRunMode === "event"
					? {
							event: parsedSample.event || parsedSample,
							changes: Array.isArray(parsedSample.changes)
								? parsedSample.changes
								: [],
						}
					: {}),
			};
			const res = await testWorldRule(bookId, payload);
			setDryRunResult(res);
		} catch (err) {
			setDryRunError(formatApiError(err, "试运行测试失败"));
		} finally {
			setDryRunBusy(false);
		}
	}

	return (
		<div className="ontology-guard-editor" data-custom-guard-editor={idPrefix}>
			<div className="ontology-guard-toolbar">
				<select
					aria-label="选择 custom_guard 模板"
					data-guard-template-select={idPrefix}
					value={selectedTemplate}
					onChange={(e) => handleApplyTemplate(e.target.value)}
				>
					<option value="">套用入门模板…</option>
					{CUSTOM_GUARD_TEMPLATES.map((tpl) => (
						<option key={tpl.key} value={tpl.key}>
							{tpl.label}
						</option>
					))}
				</select>
				<div className="studio-row-actions">
					<button
						type="button"
						className={`btn btn-small ${editorMode === "structured" ? "btn-primary" : "btn-outline"}`}
						data-guard-mode-structured={idPrefix}
						onClick={() => setEditorMode("structured")}
					>
						结构化配置
					</button>
					<button
						type="button"
						className={`btn btn-small ${editorMode === "json" ? "btn-primary" : "btn-outline"}`}
						data-guard-mode-json={idPrefix}
						onClick={() => setEditorMode("json")}
					>
						原始 JSON
					</button>
				</div>
			</div>

			{editorMode === "structured" ? (
				<div className="ontology-structured-fields">
					<div className="ontology-clause-grid">
						<label className="director-field">
							<span>作用范围（scope）</span>
							<select
								aria-label="规则作用范围"
								data-guard-scope={idPrefix}
								value={structured.scope}
								onChange={(e) => updateStructured({ scope: e.target.value })}
							>
								{CUSTOM_GUARD_SCOPES.map((sc) => (
									<option key={sc.key} value={sc.key}>
										{sc.label}
									</option>
								))}
							</select>
						</label>
						<label className="director-field">
							<span>变更类型（change_kinds）</span>
							<input
								type="text"
								data-guard-change-kinds={idPrefix}
								placeholder="character_state, world_entity_state"
								value={structured.changeKinds}
								onChange={(e) =>
									updateStructured({ changeKinds: e.target.value })
								}
							/>
						</label>
					</div>
					<div className="ontology-clause-grid">
						<label className="director-field">
							<span>实体类型（entity_types）</span>
							<input
								type="text"
								data-guard-entity-types={idPrefix}
								placeholder="item, faction, location"
								value={structured.entityTypes}
								onChange={(e) =>
									updateStructured({ entityTypes: e.target.value })
								}
							/>
						</label>
						<label className="director-field">
							<span>字段键（field_keys）</span>
							<input
								type="text"
								data-guard-field-keys={idPrefix}
								placeholder="realm, owner, status"
								value={structured.fieldKeys}
								onChange={(e) =>
									updateStructured({ fieldKeys: e.target.value })
								}
							/>
						</label>
					</div>

					<ClauseBuilder
						title="触发条件（when）"
						prefix={`${idPrefix}-when`}
						clause={structured.when}
						onChange={(next) => updateStructured({ when: next })}
					/>
					<ClauseBuilder
						title="断言约束（assert）"
						prefix={`${idPrefix}-assert`}
						clause={structured.assert}
						onChange={(next) => updateStructured({ assert: next })}
					/>

					<label className="director-field">
						<span>违例提示语（violation_message）</span>
						<input
							type="text"
							data-guard-violation-msg={idPrefix}
							placeholder="触发规则违例时展示给作者的提示"
							value={structured.violationMessage}
							onChange={(e) =>
								updateStructured({ violationMessage: e.target.value })
							}
						/>
					</label>
				</div>
			) : (
				<label className="director-field">
					<span>custom_guard 配置 JSON（version: 1）</span>
					<textarea
						rows={8}
						className="ontology-code-area"
						data-guard-json-input={idPrefix}
						value={configText}
						onChange={(e) => {
							onChangeConfigText(e.target.value);
							setDryRunResult(null);
						}}
					/>
				</label>
			)}

			<div className="ontology-guard-status">
				{validation.valid ? (
					<span className="studio-badge is-ok" data-guard-valid={idPrefix}>
						校验通过（节点 {validation.stats.nodeCount}/64 · 深度{" "}
						{validation.stats.maxDepth}/6）
					</span>
				) : (
					<div
						className="ontology-guard-errors"
						role="alert"
						data-guard-errors={idPrefix}
					>
						<strong>配置校验未通过：</strong>
						<ul>
							{validation.errors.map((msg) => (
								<li key={msg}>{msg}</li>
							))}
						</ul>
					</div>
				)}
			</div>

			<div className="ontology-dryrun-box" data-guard-dryrun-box={idPrefix}>
				<div className="ontology-guard-toolbar">
					<strong>试运行测试（Dry-Run）</strong>
					<div className="studio-row-actions">
						<select
							aria-label="试运行模式"
							data-guard-dryrun-mode={idPrefix}
							value={dryRunMode}
							onChange={(e) => setDryRunMode(e.target.value)}
						>
							<option value="event">样例事件（event）</option>
							<option value="audit">当前书本状态审计（audit）</option>
						</select>
						{dryRunMode === "event" ? (
							<button
								type="button"
								className="btn btn-ghost btn-small"
								onClick={() =>
									setSampleText(JSON.stringify(DEFAULT_DRY_RUN_SAMPLE, null, 2))
								}
							>
								重置样例
							</button>
						) : null}
						<button
							type="button"
							className="btn btn-outline btn-small"
							data-guard-dryrun-btn={idPrefix}
							disabled={dryRunBusy || !validation.valid}
							onClick={handleDryRun}
						>
							{dryRunBusy ? "测试中…" : "试运行测试 (Dry-Run)"}
						</button>
					</div>
				</div>

				{dryRunMode === "event" ? (
					<textarea
						rows={4}
						className="ontology-code-area"
						aria-label="试运行样例事件 JSON"
						data-guard-dryrun-sample={idPrefix}
						value={sampleText}
						onChange={(e) => setSampleText(e.target.value)}
					/>
				) : (
					<p className="field-hint">
						将基于本书当前实体与状态快照执行只读审计试运行，不修改任何数据库记录。
					</p>
				)}

				{dryRunError ? (
					<div
						className="workbench-error"
						role="alert"
						data-guard-dryrun-error={idPrefix}
					>
						{dryRunError}
					</div>
				) : null}

				{dryRunResult ? (
					<div
						className="ontology-dryrun-result"
						data-guard-dryrun-result={idPrefix}
					>
						<div className="studio-meta-row">
							<span className="studio-badge is-ok">
								配置合法：{String(dryRunResult.valid ?? true)}
							</span>
							<span className="studio-badge">
								命中规则：{dryRunResult.matched ? "是" : "否"}
							</span>
							<span
								className={`studio-badge${(dryRunResult.violations || []).length > 0 ? " is-danger" : " is-ok"}`}
							>
								违例数：{(dryRunResult.violations || []).length}
							</span>
						</div>
						{(dryRunResult.violations || []).length > 0 ? (
							<ul className="studio-kv-list">
								{dryRunResult.violations.map((v, idx) => (
									<li key={v.rule_key || v.message || idx}>
										<strong>{v.rule_key || "custom_guard"}</strong>：
										<span>{v.message || JSON.stringify(v)}</span>
									</li>
								))}
							</ul>
						) : (
							<p className="field-hint">本次试运行未触发规则违例。</p>
						)}
					</div>
				) : null}
			</div>
		</div>
	);
}
