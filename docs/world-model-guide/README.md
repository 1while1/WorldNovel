# 世界小说模型系统（World-Model Novel System）深度学习指南

> **源码基准**：`1while1/WorldNovel` · `dev` 分支（`@b64f5b5`）  
> **架构定位**：本地优先（Local-First）的长篇小说世界模型引擎——将「设定、人物、时间线、因果、认知边界、多智能体推演、混合检索与评测门禁」收敛为可验证、可回放、可审计的单一事实源（Single Source of Truth）。

本套学习文档严格基于仓库真实源码、SQLite 迁移脚本（`server/migrations/001-character-hub.js` – `server/migrations/052-simulation-world-state-persistence.js`）与评测门禁（`test/eval/run-eval.js`、`tools/run-world-model-acceptance.js`）编写，适合希望系统掌握 **World-Model Novel System** 设计哲学、数据模型与核心代码调用链的工程师与架构师。

---

## 1. 学习路径导航（Reading Paths）

### 路径 A：30 分钟快速架构导览（适合首次接触）
1. 先打开离线交互式导览页 [`index.html`](./index.html)（支持双击直接通过 `file://` 打开，零外链），浏览 **6 张可缩放交互架构图** 与 **核心概念卡片**。
2. 阅读 [第 01 章：系统全景与演进脉络](./01-system-overview-and-evolution.md) —— 理解为何传统长篇 LLM 写作会遭遇上下文坍塌，以及本系统如何通过 6 条核心不变量破局。
3. 速览 [第 05 章：多智能体推演引擎](./05-multi-agent-simulation-engine.md) 与 [第 06 章：混合检索与 Token 预算工程](./06-hybrid-retrieval-and-token-budget.md)，建立「推演 → 渲染 → 检索 → 预算」的全局直觉。

### 路径 B：源码深度精读（适合二次开发与系统改造）
按依赖自底向上顺序精读全部 7 章，并对照文中给出的精确源码锚点（文件路径、函数名、表结构与常量）：
1. [01 — 系统全景与演进脉络](./01-system-overview-and-evolution.md)（架构分层与 `001`–`052` 迁移演进）
2. [02 — 统一本体图谱与确定性规则引擎](./02-ontology-and-rule-engine.md)（`worldEntities.js`、`worldRules.js`、`customGuardEvaluator.js`）
3. [03 — 双时态坐标、反事实分支与因果 DAG](./03-bitemporal-branching-and-causality.md)（`scenes.js`、`branches.js`、`causalGraph.js`、`causalPropagation.js`）
4. [04 — 事件溯源认知隔离与二阶心智理论](./04-epistemic-isolation-and-tom.md)（`epistemic.js`、`disclosureGate.js`）
5. [05 — 多智能体推演引擎](./05-multi-agent-simulation-engine.md)（`server/simulation/*`、`mentalState.js`、`worldClock.js`、`actionAdjudicator.js`、`offscreenEngine.js`）
6. [06 — 混合检索与 Token 预算工程](./06-hybrid-retrieval-and-token-budget.md)（`graphIndex.js`、`graphRag.js`、`ftsIndex.js`、`server/vector/*`、`server/context/index.js`、`evalCostBudget.js`、`model-options.js`）
7. [07 — 自动抽取、提案治理、v5 备份与严格评测验收](./07-extraction-governance-backup-and-eval.md)（`chapterSummaryProposals.js`、`proposals.js`、`bookBackup.js`、`test/eval/run-eval.js`、`tools/run-world-model-acceptance.js`）

---

## 2. 六大核心架构不变量（Design Invariants）

| 编号 | 核心不变量 | 源码防线 | 详细章节 |
|---|---|---|---|
| **I-1** | **事件溯源单一事实源（Event-Sourced Canon）**：角色状态、实体状态、信念、目击、心理状态均由 `story_events` + `story_event_changes` 投影重放生成，可通过 `rebuildProjections` 确定性重建 | `server/domain/storyLedger.js`、`server/domain/worldEntities.js`、`server/domain/mentalState.js` | [01](./01-system-overview-and-evolution.md)、[02](./02-ontology-and-rule-engine.md) |
| **I-2** | **零 `eval` 确定性规则守卫（Fail-Closed AST）**：`custom_guard` / `consequence_rule` 仅允许白名单 JSON-AST（22 个操作符、深度 ≤ 6、节点 ≤ 64、数组 ≤ 100），禁止原型链访问与动态代码执行 | `server/domain/customGuardEvaluator.js`、`server/domain/worldRules.js` | [02](./02-ontology-and-rule-engine.md) |
| **I-3** | **双时态与反事实零污染（Bitemporal & Branch Isolation）**：严格区分 `story_time_order`（故事内时间）与叙事顺序（卷/章/场景），分支通过 `branch_event_tombstones` 与 `branch_id` 隔离，绝不污染正典 | `server/domain/scenes.js`、`server/domain/branches.js`、`server/domain/causalGraph.js` | [03](./03-bitemporal-branching-and-causality.md) |
| **I-4** | **视角认知隔离与防全知泄露（Zero POV Leakage）**：角色仅能看到其直接目击或经由 `epistemic_transmissions` 传播的事实；输出前由 `disclosureGate` 执行确定性 + LLM 语义双重核查与重写 | `server/domain/epistemic.js`、`server/domain/disclosureGate.js` | [04](./04-epistemic-isolation-and-tom.md) |
| **I-5** | **先验预算与零饥饿装配（Pre-Call Budget & KV-Cache Stability）**：12 路 Provider 两遍分配（保底配额 + 加权漫灌），静态节与动态节严格分序；调用前按硬成本上限拦截并适配推理模型看门狗 | `server/context/index.js`、`server/contextBudget.js`、`server/evalCostBudget.js`、`server/runtime/model-options.js` | [06](./06-hybrid-retrieval-and-token-budget.md) |
| **I-6** | **提案治理与双向验证闭环（Governance & Bidirectional Verification）**：章节抽取先入提案队列、经预检与乐观锁确认再落账；推演渲染须经 `proseFactVerifier` 双向事实验证方可执行导出 | `server/domain/proposals.js`、`server/simulation/proseFactVerifier.js`、`server/bookBackup.js` | [05](./05-multi-agent-simulation-engine.md)、[07](./07-extraction-governance-backup-and-eval.md) |

---

## 3. 章节地图（Chapter Map）

| 章节 | 主题 | 核心源码模块 | 核心数据表 |
|---|---|---|---|
| [01 — 系统全景与演进脉络](./01-system-overview-and-evolution.md) | 痛点分析、设计哲学、分层架构、`001`–`052` 迁移演进 | `server/index.js`、`server/app.js`、`server/db.js`、`server/migrations/index.js` | `books`、`chapters`、`story_events`、`story_event_changes` |
| [02 — 统一本体图谱与确定性规则引擎](./02-ontology-and-rule-engine.md) | 5 类实体、7 类字段、有向实体关系图、22 操作符零 `eval` JSON-AST | `server/domain/worldEntities.js`、`server/domain/worldRules.js`、`server/domain/customGuardEvaluator.js` | `world_entities`、`entity_field_definitions`、`entity_state_values`、`world_entity_links`、`world_rules` |
| [03 — 双时态坐标、反事实分支与因果 DAG](./03-bitemporal-branching-and-causality.md) | 故事时序 vs 叙事时序、分支与墓碑、因果 DAG 与自动传播 | `server/domain/scenes.js`、`server/domain/branches.js`、`server/domain/causalGraph.js`、`server/domain/causalPropagation.js`、`server/domain/storyLedger.js` | `scenes`、`timeline_branches`、`branch_event_tombstones`、`event_causal_edges`、`branch_causal_invalidations`、`causal_propagation_runs` |
| [04 — 事件溯源认知隔离与二阶心智理论](./04-epistemic-isolation-and-tom.md) | 目击账本、信念版本化、二阶 ToM、社交传播、防泄露门禁 | `server/domain/epistemic.js`、`server/domain/disclosureGate.js` | `event_witnesses`、`character_beliefs`、`epistemic_transmissions` |
| [05 — 多智能体推演引擎](./05-multi-agent-simulation-engine.md) | BDI 心智、导演节拍、Critic 干预、世界时钟、动作裁决、幕后演化、故事线、双视角渲染与事实核验 | `server/simulation/orchestrator.js`、`decisionInput.js`、`storylinePlanner.js`、`proseRenderer.js`、`proseFactVerifier.js`、`server/domain/mentalState.js`、`worldClock.js`、`actionAdjudicator.js`、`offscreenEngine.js` | `simulation_sessions`、`simulation_turns`、`character_mental_states`、`character_commitments`、`world_clocks`、`scheduled_events`、`offscreen_events`、`simulation_storylines`、`simulation_renders`、`simulation_render_verifications` |
| [06 — 混合检索与 Token 预算工程](./06-hybrid-retrieval-and-token-budget.md) | 持久化 GraphRAG + CSR PPR、CJK FTS5、本地向量、12 Provider 编排、Wave 1–3 预算与推理模型兼容 | `server/evidence/graphIndex.js`、`graphRag.js`、`ftsIndex.js`、`fusion.js`、`search.js`、`server/vector/*`、`server/context/index.js`、`server/contextBudget.js`、`server/evalCostBudget.js`、`server/runtime/model-options.js` | `graph_nodes`、`graph_edges`、`graph_meta`、`evidence_fts`、`vector_chunks`、`llm_calls` |
| [07 — 自动抽取、提案治理、v5 备份与严格评测验收](./07-extraction-governance-backup-and-eval.md) | 全本体章节抽取、提案状态机、v5 两阶段环状外键备份、35 项 `run-eval` 门禁与 6 阶段验收 | `server/domain/chapterSummaryProposals.js`、`server/domain/proposals.js`、`server/bookBackup.js`、`test/eval/run-eval.js`、`test/eval/eval-continuous-sandbox.js`、`tools/run-world-model-acceptance.js` | `event_proposals`、`event_proposal_changes`、`proposal_revisions`、`chapter_extraction_runs` |

---

## 4. 核心术语表（Glossary）

| 术语 | 英文 / 代码标识 | 精确含义 |
|---|---|---|
| **正典账本** | Canonical Ledger (`story_events`) | 按不可变追加（Append-Only）+ 纠错/撤回（`supersedes_event_id`）方式记录的故事事实主账本，所有当前态均由其投影计算。 |
| **统一本体** | Unified Ontology (`world_entities`) | 将 `location`、`faction`、`item`、`rule`、`lore` 5 类世界元素统一建模为可带状态字段与有向链接的实体图谱。 |
| **零 `eval` 守卫** | Custom Guard (`customGuardEvaluator.js`) | 纯同步、无副作用的 JSON-AST 规则求值器，提供 22 种白名单操作符与严格深度/节点上限，异常时 fail-closed。 |
| **双时态坐标** | Bitemporal Coordinates | 同时追踪 `story_time_order`（故事内发生先后）与叙事位置（卷/章/场景顺序），支持倒叙、插叙而不破坏因果计算。 |
| **墓碑机制** | Tombstone (`branch_event_tombstones`) | 在反事实分支中逻辑屏蔽某条正典事件，同时保留正典原貌，并触发下游因果失效检测（`branch_causal_invalidations`）。 |
| **二阶心智理论** | 2nd-Order ToM (`about_character_id`) | 在 `character_beliefs` 中表达「角色 A 认为角色 B 相信/知晓事实 F」，用于支撑伪装、试探、隐瞒与戏剧反讽。 |
| **披露门禁** | Disclosure Gate (`disclosureGate.js`) | 防止全知视角泄露的双阶段门禁，检测 `first_order_leak`、`interlocutor_concealment`、`premature_shared_knowledge`、`false_belief_contradiction`。 |
| **BDI 心智** | Belief-Desire-Intention (`mentalState.js`) | 通过目标（`goal`）、计划（`plan`）、情绪（`emotion`）、承诺（`character_commitments`）与计划修订（`character_plan_revisions`）驱动角色自主决策。 |
| **CSR 个性化 PageRank** | CSR PPR (`graphRag.js`) | 将持久化知识图谱压缩为邻接索引数组执行个性化 PageRank（`alpha=0.85`、`maxIterations=15`），实现亚百毫秒级多跳证据扩展。 |
| **Wave 1–3 预算工程** | Token Budget Waves | 覆盖上下文装配防饥饿、历史窗口压缩、先验成本控制器（`CostBudgetController`）与推理模型线协议/看门狗兼容的端到端预算体系。 |
| **v5 两阶段备份** | Two-Phase Circular-FK Backup | `server/bookBackup.js`（`BACKUP_VERSION = 5`）覆盖 72 张书内表，对 6 张存在跨表环/自引用外键的表执行「先置 NULL 插入 → 事务内回填 UPDATE」。 |

---

## 5. 离线交互式 HTML 指南使用说明

[`docs/world-model-guide/index.html`](./index.html) 是一个 **100% 离线自包含** 的单文件交互学习手册：

- **零外部依赖**：不包含任何 CDN 脚本、外部样式表、外链图片或 Web Font，直接用任意现代浏览器打开 `file:///.../docs/world-model-guide/index.html` 即可完整运行。
- **核心交互功能**：
  - **目录导航与进度追踪**：桌面端左侧可折叠目录树（自动高亮当前阅读章节），移动端自适应抽屉导航。
  - **核心概念卡片库**：支持按领域标签筛选与展开/折叠，直连设计不变量、SQLite 表名与源码路径。
  - **6 张交互式内联 SVG 架构图**：每张图均支持放大 / 缩小 / 重置与灯箱全屏检视，且随浅色/深色主题自动适配配色。
  - **全文实时搜索与快捷键**：按 `/` 快速聚焦搜索框，实时高亮匹配关键词并统计命中数；按 `Escape` 清空搜索或关闭灯箱弹窗。
  - **浅色 / 深色主题切换**：偏好自动持久化至 `localStorage`。
