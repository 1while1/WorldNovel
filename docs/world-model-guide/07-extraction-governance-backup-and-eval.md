# 第 07 章：自动抽取、提案治理、v5 备份与严格评测验收

> **核心源码锚点**：`server/domain/chapterSummaryProposals.js` · `server/domain/proposals.js` · `server/domain/consistencyInvariants.js` · `server/domain/consistencyVerifier.js` · `server/bookBackup.js` · `test/eval/run-eval.js` · `test/eval/eval-continuous-sandbox.js` · `test/eval/eval-sensitivity.js` · `tools/run-world-model-acceptance.js`

---

## 1. 全本体章节自动抽取（`chapterSummaryProposals.js`）

当作者写完一章正文后，手动逐条录入角色状态、关系、物品归属、信念变化与因果边成本极高。`server/domain/chapterSummaryProposals.js` 实现了面向全本体的自动抽取流水线：

1. **上下文装载与段落编号**：`loadBookExtractionContext` 装载当前书籍的角色、别名、世界本体、字段定义、活跃线索与前情；`formatNumberedChapterContent` 为正文段落编号，`chunkNumberedChapterContent` 在超长章节时安全切分。
2. **两级输出预算重试**：
   - `STAGE1_INITIAL_MAX_TOKENS = 8000`
   - `STAGE1_RETRY_MAX_TOKENS = 16000`
   - `STAGE1_FALLBACK_MAX_TOKENS = 16000`
   - 若遇到空输出或截断 JSON（`isEmptyOrTruncatedJsonError`），自动提额重试而非静默丢弃。
3. **证据锚点对齐与跨提案索引**：
   - `snapQuoteToParagraph` 将 LLM 抽出的原文引语精确对齐到章节段落，保证每条变更可回溯到原文证据。
   - 支持 `PROPOSAL_INDEX_REF_RE`（`proposal_index:N` / `event_index:N`）解析同一章节内多条提案间的因果引用，并记录抽取运行日志到 `chapter_extraction_runs`。

---

## 2. 提案治理状态机与一致性双层校验（`proposals.js`）

所有自动抽取、历史回填或顾问建议默认**绝不直接修改正典**，而是进入 `event_proposals` 治理队列（`server/domain/proposals.js`）：

```js
// server/domain/proposals.js
const STATUSES = new Set(['pending', 'accepted', 'rejected', 'merged', 'stale']);
const SOURCES = new Set(['chapter_summary', 'advisor', 'history_backfill', 'manual']);
const CHANGE_KINDS = new Set([
  'character_state',     // 角色状态变更
  'relation',            // 角色关系变更
  'world_entity_state',  // 世界本体实体状态/资源变更
  'thread_transition',   // 故事线索推进/收束
  'plot_event',          // 情节事件
  'belief_update',       // 认知信念/二阶ToM变更
  'mental_state_update', // BDI 心理状态/承诺变更
]);
```

- **全生命周期与修订审计**：支持 `createProposal`、`updateProposal`（带修订记录 `proposal_revisions`）、`acceptProposal`、`rejectProposal`、`mergeProposal`、`markStale`、`batchReview` 与 `rejectProposalsByJob`。
- **落账前预检（`evaluatePreCommitWarnings`）与两层一致性核查**：
  - **Tier 1 确定性不变量（`server/domain/consistencyInvariants.js`）**：`checkProposalInvariants` 与 `checkChapterInvariants` 零 LLM 成本检测已故人物活动（区分回忆/梦境 `FLASHBACK_RE` 与宾语提及 `ZH_OBJECT_PREFIX_RE`）、物品唯一持有冲突、非法瞬移等硬矛盾。
  - **Tier 2 原子陈述核验（`server/domain/consistencyVerifier.js`）**：`verifyChapterConsistency` → `chunkFullText`（上限 `24000` 字符、重叠 `500` 字符）→ `decomposeAtomicClaims`（`4096`/`8192` token）→ `selectBalancedEvidence`（总上限 `80` 条：正典账本配额 `50` + 检索证据配额 `30`）→ `runTier2Verification`（`6000`/`10000` token）。

---

## 3. v5 两阶段环状外键整册备份与恢复（`server/bookBackup.js`）

长篇小说是创作者的核心资产。为防止误删书籍导致级联清空且无法恢复，`server/bookBackup.js` 实现了保留 `RETENTION_DAYS = 30` 天的全书 JSON 快照回收站（当前 **`BACKUP_VERSION = 5`**，完全向后兼容 v1–v4 旧备份）：

- **覆盖范围**：按依赖序（先父后子）导出全部 **72 张书内表**（含 `volumes`、`chapters`、`world_entities`、`world_entity_links`、`story_events`、`character_beliefs`、`epistemic_transmissions`、`simulation_sessions`、`simulation_storylines`、`simulation_renders`、`simulation_render_verifications`、`world_clocks`、`scheduled_events` 等），并附带 `book_style_packs` 绑定与 manifest 快照；体积庞大的向量 BLOB 不入备份，恢复后自动补建。
- **两阶段环状/自引用外键恢复（`DEFERRED_FK_COLUMNS`）**：
  SQLite 开启 `PRAGMA foreign_keys = ON` 后，存在跨表环（如 `timeline_branches.fork_event_id ↔ story_events.branch_id`）与同表自引用（如 `story_events.supersedes_event_id`），直接单遍插入必然报外键错误。`bookBackup.js` 对以下 **6 张表**执行「同一事务内第一遍置 `NULL` 全量插入 → 第二遍按原主键 `UPDATE` 回填外键」：

```js
// server/bookBackup.js
const DEFERRED_FK_COLUMNS = {
  world_entity_links: ['valid_from_event_id', 'valid_to_event_id', 'branch_id'],
  timeline_branches: ['fork_event_id'],
  story_events: ['supersedes_event_id', 'replaces_canonical_event_id'],
  character_beliefs: ['supersedes_belief_id', 'superseded_by', 'transmission_id'],
  epistemic_transmissions: ['source_transmission_id'],
  scheduled_events: ['parent_scheduled_event_id'],
};
```

- **核心接口**：`exportBookBackup`、`previewBookBackup`、`restoreBookBackup`、`listBackups`、`deleteBackup`、`purgeOldBackups`（对应 `server/routes/books.js` 的 `/recycle-bin/*` 路由）。

---

## 4. 严格离线评测与 6 阶段端到端验收体系

WorldNovel 拒绝「肉眼觉得还行」的主观验收，在 `test/eval/` 与 `tools/run-world-model-acceptance.js` 中建立了全自动、可回归的工程门禁体系。

### 4.1 `test/eval/run-eval.js`：35 项定量回归门禁

执行 `npm run eval -- --fail-on-regression`（或 CI 中带多档位窗口矩阵 `--tiers=8192,16384,32768,65536,131072`）会在独立临时 SQLite 库上运行 30–50 章合成长篇语料并校验 **全部 35 项硬门禁**（源码 `evaluateGates` 实测）：

| 维度 | 门禁数量 | 代表门禁与硬阈值 |
|---|---|---|
| **基础抽取、一致性与视角隔离** | 3 | `extraction_macro_f1`、`tier1_consistency_recall`、`pov_leakage_rate == 0.0` |
| **持久化 GraphRAG 延迟与准入** | 5 | `graphrag_entity_admission_rate`、`graphrag_incremental_update_p95_ms < 50ms`、`graphrag_cold_ppr_p95_ms < 150ms`、`graphrag_warm_ppr_p95_ms < 150ms`、`graphrag_search_evidence_p95_ms < 150ms` |
| **多智能体推演与主动模式** | 4 | `sim_goal_completion_rate`、`sim_pov_leakage_rate == 0.0`、`sim_proactive_effective_mode == true`、`sim_proactive_schedule_events > 0` |
| **双视角正文渲染与事实支撑** | 4 | `prose_claim_support_rate`、`prose_key_event_coverage_rate`、`prose_pov_isolated == true`、`prose_pov_leakage_rate == 0.0` |
| **负对照敏感度（`eval-sensitivity.js`）** | 3 | 故意注入视角泄露、因果断裂与虚假事实，要求 `sensitivity_pov_leak_recall >= 0.9`、`sensitivity_causal_break_recall >= 0.9`、`sensitivity_false_fact_recall >= 0.9`（防止核验器「永远返回通过」的假绿） |
| **Wave 3 预算矩阵、饥饿故障与遥测** | 7 | `budget_matrix_overflow_count == 0`、`budget_matrix_critical_section_drop_count == 0`、`budget_matrix_graceful_degradation_violations == 0`、`budget_matrix_prefix_mutation_count == 0`、`starvation_fault_failure_count == 0`、`telemetry_unclassified_scope_count == 0`、`telemetry_log_failure_count == 0` |
| **连续多章沙盒（`eval-continuous-sandbox.js`）** | 9 | 从 `0` 预置章节起步（`continuous_sandbox_initial_chapters == 0`），连续演化完目标章节数，验证承诺/资源/误信/幕后演化/伏笔 5 项跨章延续、未来章金丝雀零泄露（`continuous_sandbox_future_leak_count == 0`）与断点续跑零重复（`continuous_sandbox_resume_duplicate_count == 0`） |

### 4.2 `tools/run-world-model-acceptance.js`：6 阶段端到端系统验收

执行 `npm run test:acceptance` 会按顺序验证世界小说模型系统的全部六大核心闭环：
- **Stage 1（World Setup）**：构建 2 派势力、3 名立场冲突角色、1 项机密情报、有限资源与 1 项限时承诺，并在 Stage 2 之前就地分叉出相同 Day-0 基线的反事实分支。
- **Stage 2（30-Day Multi-Turn & Offscreen）**：推进 30 天多回合博弈（含角色离场与归来），严格校验 `verifyStage2CausalChain`、`verifyStage2ActorReturn` 与 `collectStageProactiveTelemetry`。
- **Stage 3（Counterfactual & 9-Table Non-Pollution）**：单变量切换角色对 `secret_reef_map` 的认知，校验 `verifyStage3ConfigParity`、`verifyStage3StructuredDivergence` 以及正典 9 张核心表摘要在 Stage 3 前后 100% 字节一致（零污染）。
- **Stage 4（Interrupt → v5 Backup → Delete → Restore → Resume）**：在推演中途暂停，导出 v5 备份、删除书籍、完整恢复并续跑，验证 `runStage4WorldStateEquivalence` 状态等价与幂等性。
- **Stage 5（Storyline → Dual-POV Render → Bidirectional Verify → Export）**：规划故事线、分别以不同 POV 角色渲染双视角正文、执行 `evaluateStage5ProseVerification` 双向事实验证后再显式导出章节。
- **Stage 6（20–50 Chapter Stability & Archiving）**：执行 20–50 章长程稳定性评测、硬成本预算审计（`CostBudgetController`）与结构化报告归档。

---

## 5. 全书学习闭环总结

至此，你已经完整走通了 **World-Model Novel System** 从「统一本体 → 确定性规则 → 双时态分支与因果 DAG → 事件溯源认知隔离与二阶 ToM → 多智能体推演与渲染 → 持久化 GraphRAG 与 Wave 1–3 Token 预算 → 全本体抽取、v5 备份与 35 项评测门禁」的全部源码脉络。建议配合离线交互式手册 [`index.html`](./index.html) 中的 6 张交互式 SVG 架构图与概念卡片进行复习与团队分享。
