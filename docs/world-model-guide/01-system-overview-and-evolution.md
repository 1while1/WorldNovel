# 第 01 章：系统全景与演进脉络

> **核心源码锚点**：`server/index.js` · `server/app.js` · `server/db.js` · `server/migrations/index.js` · `server/migrations/001-character-hub.js` – `052-simulation-world-state-persistence.js` · `server/domain/storyLedger.js`

---

## 1. 问题起点：长篇小说写作中的 LLM 上下文坍塌

在传统基于 LLM 的长篇小说辅助写作中，当作品长度超过 10 万字（30–50 章以上）时，单纯依赖「长上下文窗口 + 文本摘要」必然出现五类结构性失真：

1. **状态漂移（State Drift）**：角色已重伤、死亡或失去某件唯一信物，后续章节仍将其写为完好持有，因为摘要丢失了精确状态变更。
2. **全知视角泄露（Omniscient / POV Leakage）**：A 角色在密室获知的秘密，被未在场的 B 角色在下一章自然说出——LLM 的上下文窗口对所有角色都是透明的，缺乏「谁知道什么」的隔离边界。
3. **时间与因果断裂（Temporal & Causal Discontinuity）**：使用倒叙、插叙或多线并行时，文本顺序（叙事顺序）与故事内发生顺序（故事时间）错位，导致前因后果颠倒。
4. **检索退化与预算饥饿（Retrieval Degradation & Budget Starvation）**：在 8K–128K 不同上下文窗口下，过长的系统设定或历史对话挤占了关键大纲、状态簿与多跳证据的配额；纯向量检索难以捕捉跨章节的实体多跳关系。
5. **不可验证与不可回放（Unverifiable Generation）**：生成内容缺乏确定性规则守卫、缺乏提案审批流，一旦出错只能人工全文翻找，无法像工程系统一样审计、回滚或反事实推演。

---

## 2. World-Model Novel System 的设计哲学

`1while1/WorldNovel` 通过 **世界小说模型系统（World-Model Novel System）** 给出了一套工程化解法：**不把小说当作一团无结构的自然语言文本，而是将其建模为一个运行在本地 SQLite 上的事件溯源、双时态、认知隔离、规则受限的多智能体世界状态机。**

其核心设计原则包括：

- **本地优先与单一事实源（Local-First & SSOT）**：后端基于 Express 5（`express@^5.2.1`）与 Node.js 内置 `node:sqlite`（`server/db.js`），全部作品数据、世界状态、推演快照与向量索引均存储在本地 SQLite 数据库中，绝不依赖外部云数据库。
- **事件溯源 + 确定性投影（Event Sourcing + Deterministic Projections）**：任何事实变化都以不可变事件（`story_events`）与原子变更（`story_event_changes`）写入正典账本；当前角色状态、实体状态、信念、目击、心理状态均为可重建的物化投影（`projection_watermarks` 追踪水位线）。
- **先治理后落账（Proposal-First Governance）**：AI 抽取或顾问建议默认进入 `event_proposals` 队列，经过一致性不变量与世界规则预检、乐观锁校验后，由作者确认（`acceptProposal`）才提交至正典账本。
- **确定性守卫优先于 Prompt 祈祷（Deterministic Guards over Prompting）**：死人不能行动、唯一物品不能双持、枚举值不可越界、未目击事实不可泄露、跨表环状外键可完整恢复——所有关键不变量均在代码层与数据库约束层强制执行。

---

## 3. 系统分层架构（Layered Architecture）

```text
+-----------------------------------------------------------------------------+
|  Layer 6: 前端工作台 (React 19 + Vite + World Studio Panels)                 |
|  frontend/AppRouter.jsx | frontend/lib/world-model-api.js                   |
|  DirectorSimulationPanel | CausalTimelinePanel | WorldOntologyPanel | ...   |
+-----------------------------------------------------------------------------+
                                      | HTTP / SSE (chat-event-hub.js)
+-----------------------------------------------------------------------------+
|  Layer 5: 路由与运行时网关 (Express 5 Routes & Runtime)                      |
|  server/app.js | server/routes/{world,ledger,scenes,branches,epistemic,     |
|  simulation,evidence,offscreen,chat,books}.js                               |
|  server/runtime/{model-options,thinking-mode,run-service}.js                |
+-----------------------------------------------------------------------------+
                                      |
+-------------------------------------+---------------------------------------+
|  Layer 4A: 多智能体推演与渲染引擎    |  Layer 4B: 混合检索与上下文预算编排   |
|  server/simulation/                 |  server/evidence/ & server/vector/    |
|  - orchestrator.js (导演/Critic循环) |  - graphIndex.js / graphRag.js (PPR)  |
|  - decisionInput.js (BDI编译/脱敏)   |  - ftsIndex.js (CJK FTS5)             |
|  - storylinePlanner.js (故事线规划)  |  - fusion.js / search.js (RRF融合)    |
|  - proseRenderer.js (双视角渲染)     |  server/context/index.js (12 Provider)|
|  - proseFactVerifier.js (双向核验)   |  server/contextBudget.js              |
|  - budgetedAiRunner.js (先验预算)    |  server/evalCostBudget.js             |
+-------------------------------------+---------------------------------------+
                                      |
+-----------------------------------------------------------------------------+
|  Layer 3: 世界模型领域引擎 (server/domain/)                                  |
|  - storyLedger.js (正典账本/双时态排序) | worldEntities.js (统一本体图谱)     |
|  - worldRules.js + customGuardEvaluator.js (零eval 22操作符 JSON-AST守卫)    |
|  - scenes.js + branches.js (双时态/分支/墓碑) | causalGraph.js + Propagation |
|  - epistemic.js + disclosureGate.js (认知账本/二阶ToM/防泄露门禁)            |
|  - mentalState.js + worldClock.js + actionAdjudicator.js + offscreenEngine  |
|  - chapterSummaryProposals.js + proposals.js (全本体抽取/提案治理)           |
|  - consistencyInvariants.js + consistencyVerifier.js (Tier1/Tier2 一致性)    |
+-----------------------------------------------------------------------------+
                                      |
+-----------------------------------------------------------------------------+
|  Layer 2: 持久化、迁移与备份层                                               |
|  server/db.js (node:sqlite WAL + FK) | server/migrations/index.js (51迁移)  |
|  server/bookBackup.js (v5 72表两阶段环状FK备份恢复)                          |
+-----------------------------------------------------------------------------+
                                      |
+-----------------------------------------------------------------------------+
|  Layer 1: 离线评测与严格验收体系                                             |
|  test/eval/run-eval.js (35项回归门禁) | eval-continuous-sandbox.js          |
|  tools/run-world-model-acceptance.js (6阶段端到端验收 + 负对照)              |
+-----------------------------------------------------------------------------+
```

### 应用启动与路由装配链路
在 `server/index.js` → `server/app.js` 中，服务启动时按以下顺序初始化：
1. `server/db.js` 打开由 `NOVEL_DB_FILE`（或默认本地路径）指定的 SQLite 文件，开启 `PRAGMA foreign_keys = ON` 与 WAL 模式。
2. `server/migrations/index.js` 校验已发货迁移的 `checksum`，并在事务内按顺序应用缺失的迁移脚本。
3. `server/app.js` 挂载世界模型核心 API 路由群组：
   - `server/routes/world.js`（21 个路由：本体实体、字段、链接、规则）
   - `server/routes/ledger.js`（55 个路由：正典事件、因果边、提案、世界时钟、日程、裁决、因果传播）
   - `server/routes/scenes.js`（7 个路由：场景双时态管理）
   - `server/routes/branches.js`（14 个路由：反事实分支、墓碑、差异对比、晋升）
   - `server/routes/epistemic.js`（22 个路由：目击、信念、二阶 ToM、披露检查、社交传播、遗忘衰减）
   - `server/routes/simulation.js`（30 个路由：推演会话、SSE 流、干预、检查点、卡带回放、故事线、渲染与核验）
   - `server/routes/offscreen.js`（8 个路由：幕后演化档案、线索发现、水位线）
   - `server/routes/evidence.js`（2 个路由：混合证据检索与锚点解析）
   - `server/routes/books.js`（10 个路由：书籍管理与 v5 回收站备份恢复）

---

## 4. 数据库迁移演进脉络（`001` – `052`，共 51 个迁移文件）

`server/migrations/` 当前包含 **51 个编号迁移文件**（编号 `001` 至 `052`，其中历史跳过 `022`），完整记录了系统从基础写作工具演进为世界小说模型系统的四个阶段：

| 演进阶段 | 迁移范围 | 核心能力里程碑 | 关键新增表 / 架构变化 |
|---|---|---|---|
| **Phase 0：写作底座与治理雏形** | `001` – `033` | 人物中枢、提案治理、LLM 调用可观测、文风包、回收站、Agent 运行、多会话与 Q8 本地嵌入 | `characters`、`story_events`、`event_proposals`、`llm_calls`、`conversations`、`planning_notes`、`handoffs` |
| **Phase 1：统一本体、双时态、认知与混合 RAG** | `034` – `042` | 建立 5 类世界本体与规则引擎、双时态场景与反事实分支、初始认知信念、CJK FTS5、推演会话、信念时态版本化、提案本体暂存与有向实体链接 | `world_entities`、`entity_field_definitions`、`entity_state_values`、`world_rules`、`scenes`、`timeline_branches`、`branch_event_tombstones`、`event_causal_edges`、`event_witnesses`、`character_beliefs`、`evidence_fts`、`simulation_sessions`、`world_entity_links` |
| **Phase 2：事件溯源认知、二阶 ToM、BDI 与持久化 GraphRAG** | `043` – `046` | 认知与目击升级为事件溯源投影并引入二阶 ToM；推演引入 BDI、节拍与渲染；知识图谱持久化缓存；角色设定、心理状态、承诺与主动模式 | `graph_nodes`、`graph_edges`、`graph_meta`、`simulation_renders`、`character_worldbuilding_profiles`、`character_mental_states`、`character_commitments`、`character_plan_revisions` |
| **Phase 3：世界时钟、动作裁决、因果传播、幕后演化与预算可观测** | `047` – `052` | 世界时钟与日程事件、确定性动作裁决与快照回放、因果自动传播与分支失效；社交传播、幕后演化与长程检查点/卡带；故事线与渲染核验；Token 预算可观测；幕后开关与世界状态持久化 | `world_clocks`、`scheduled_events`、`action_execution_snapshots`、`causal_propagation_runs`、`branch_causal_invalidations`、`epistemic_transmissions`、`actor_evolution_profiles`、`offscreen_events`、`offscreen_clues`、`simulation_checkpoints`、`simulation_action_ledger`、`simulation_llm_cassettes`、`simulation_storylines`、`simulation_render_verifications` |

> **关键工程约束（源自 `server/migrations/index.js`）**：所有已发货迁移均绑定固定 `checksum`；修改表结构必须新增迁移文件（例如 `047`/`048` 通过新建 `*_new` 表 + 数据拷贝 + 重命名表 + 重建触发器 `trg_story_events_causal_delete` 完成安全演进），严禁篡改历史迁移文件。

---

## 5. 本章小结与延伸阅读

- **核心收获**：WorldNovel 的核心创新在于用「事件溯源正典账本 + 确定性规则与认知隔离 + 多智能体推演 + 混合检索与预算工程」替代传统纯文本提示词工程。
- **下一章**：进入 [第 02 章：统一本体图谱与确定性规则引擎](./02-ontology-and-rule-engine.md)，深入拆解 `world_entities`、`world_entity_links` 与零 `eval` 的 `customGuardEvaluator.js`。
