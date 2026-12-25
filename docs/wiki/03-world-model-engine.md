# 03. 世界模型核心引擎

> 上一篇：[02. 前端工作台与交互组件](./02-frontend-workbench.md) · 返回主目录：[WorldNovel 技术 Wiki](./README.md) · 下一篇：[04. 认知隔离与心智理论](./04-epistemic-and-tom.md)

## 模块概述

世界模型核心引擎位于 `server/domain/`，构建在事件溯源故事台账（`story_events` / `story_event_changes`）之上，将小说的静态设定升级为**可计算、可验证、可分叉的动态状态机**。它包含四大支柱：

1. **结构化实体本体与多对多图谱（`worldEntities.js`）**：以类型化实体、字段定义、状态投影及带时态有效期的实体链接建模世界。
2. **声明式世界规则与安全求值器（`worldRules.js` + `customGuardEvaluator.js`）**：零 `eval`、零 `RegExp` 的 JSON-AST 规则引擎，支持前置阻塞校验与因果后果推演。
3. **双时态场景与因果 DAG（`scenes.js` + `temporalState.js` + `storyLedger.js` + `causalGraph.js`）**：区分叙事序（`narrative_sequence`）与故事内时间序（`story_time_order`），支持任意时刻 `as-of` 状态回放与下游因果影响标记。
4. **时间线分支与墓碑隔离台账（`branches.js`）**：支持从任意事件或推演检查点分叉平行世界，通过墓碑（`branch_event_tombstones`）隐藏主线事件、独立提交分支事件、对比差异并经由提案晋升回主线。

---

## 核心架构与事件投影流

```text
  event_proposals (待审提案) ──[accept]──> story_events + story_event_changes
                                                │
           ┌────────────────────────────────────┼──────────────────────────────────┐
           │ Pre-Commit Validation              │ Transactional Projections        │
           ▼                                    ▼                                  ▼
  worldRules.js +                      ┌─────────────────────┐          ┌────────────────────┐
  customGuardEvaluator.js              │ character_state_    │          │ entity_state_      │
  • JSON-AST (depth≤6, nodes≤64)       │   values            │          │   values           │
  • 22 ALLOWED_OPS                     │ character_relations │          │ world_entity_links │
  • Shortest Passable Path             │ story_threads       │          │ event_causal_edges │
  • hard_block / soft_warn             └──────────┬──────────┘          └─────────┬──────────┘
                                                  │                               │
                                                  └───────────────┬───────────────┘
                                                                  ▼
                                               temporalState.js / branches.js
                                               • getAsOfState(narrative | chronological)
                                               • resolveBranchOverlay(fork + tombstones)
                                               • branch_causal_invalidations
```

---

## 四大子系统详解

### 1. 本体与多对多图谱（`server/domain/worldEntities.js`）
- **数据表（迁移 `034`、`042`、`047`）**：`world_entities`（类型化实体，支持从旧 `world_entries` 同步归档）、`entity_field_definitions`（字段类型与数值边界）、`entity_state_values`（当前投影值，含校验和 `entityStateChecksum` 与水位线 `projection_watermarks`）、`world_entity_links`（多对多有向/无向图谱边，带 `valid_from_event_id`、`valid_to_event_id`、`branch_id`、通行性 `passable` 与旅行耗时等属性）。
- **核心操作**：`createEntity`、`listMergedWorldview`（融合结构化实体与自由世界观条目）、`applyEntityStateProjection`、`adjustEntityNumericResource`（支持数值资源增减与非负约束）、`rebuildEntityStateProjectionInternal`、以及链接 CRUD 与图查询。

### 2. 声明式规则与 `customGuardEvaluator`（`server/domain/worldRules.js` & `customGuardEvaluator.js`）
- **安全不变量**：`customGuardEvaluator.js` 是纯同步、无副作用的 JSON-AST 校验与求值器，**严格禁止 `eval`、`new Function`、`vm` 与用户态 `RegExp`**；强制限制 `MAX_AST_DEPTH = 6`、`MAX_NODE_COUNT = 64`、`MAX_ARRAY_LENGTH = 100`，并拒绝 `__proto__`、`constructor`、`prototype` 路径段。
- **22 个白名单算子（`ALLOWED_OPS`）**：
  - 逻辑：`all`, `any`, `not`
  - 比较与集合：`eq`, `neq`, `in`, `not_in`, `gt`, `gte`, `lt`, `lte`, `exists`, `contains`
  - 图链接与路径：`link_exists`, `link_count`, `path_exists`, `travel_duration_lte`（底层调用 `findShortestPassablePath`）
  - 数值与增量：`add`, `sub`, `post_delta_gte`, `post_delta_lte`, `delta_non_negative`
- **路径前缀白名单（`ALLOWED_PATH_PREFIXES`）**：仅允许访问 `change`、`event`、`subject`、`state`、`links`。
- **两类规则形态**：
  - **守卫规则（`validateCustomGuardConfig` / `evaluateCustomGuard`）**：支持 `scope`（`event` / `audit` / `both`），返回阻塞或警告结果，可通过 `POST /api/books/:bookId/world/rules/test` 沙盒测试。
  - **后果规则（`validateConsequenceRuleConfig`）**：支持 `deterministic` 与 `optional_reaction`（`ALLOWED_CONSEQUENCE_KINDS`），通过 `traverse` 多跳遍历图谱并按 `then` 模板生成延迟因果事件或状态变更。

### 3. 双时态场景与因果 DAG（`scenes.js`, `temporalState.js`, `storyLedger.js`, `causalGraph.js`）
- **双时态坐标（迁移 `036`）**：`scenes` 将章节细分为场景，同时记录叙事顺序（`chapter_id` + `scene_order` / `narrative_sequence`）与故事内时间序（`story_time_order`）。`storyLedger.js` 提供 `NARRATIVE_ORDER_SQL` 与 `CHRONOLOGICAL_ORDER_SQL` 两种回放序。
- **任意时刻回放（`temporalState.js`）**：`getAsOfState` 支持按叙事进度或故事时间点精确重放角色与实体状态，自动跳过被 `supersedes_event_id` 取代或被撤回的事件。
- **因果依赖图（`causalGraph.js`）**：在 `event_causal_edges` 表维护事件间因果边，提供 `getDownstreamImpact`（下游影响波及分析）、`flagDownstreamEvents`（主线修改后标记下游待复核）与 `evaluateBranchCausalInvalidations`。

### 4. 时间线分支与分叉台账（`server/domain/branches.js`）
- **Overlay 分支模型（迁移 `036`、`047`）**：每个分支记录在 `timeline_branches`（含 `fork_event_id` / `fork_scene_id` 与状态 `BRANCH_STATUSES`）。分支**不复制全书历史**，而是通过 `resolveBranchOverlay` 叠加：
  1. 分叉点之前的正典事件（排除 `branch_event_tombstones` 墓碑标记的隐藏事件）；
  2. 该分支独有的 `story_events`（带 `branch_id`）。
- **分支操作闭环**：支持 `createBranch`、`createBranchFromCheckpoint`、`commitBranchEvent`、`tombstoneCanonicalEvent`、`getBranchState`、`diffBranchAgainstCanon`、`listBranchCausalInvalidations` / `resolveBranchCausalInvalidation`，以及 `promoteBranchEvents`（将分支成果打包为 `event_proposals` 供主线审阅采纳，绝不越过提案门禁直接污染主线）。

---

## 核心文件映射表

| 文件路径 | 核心导出符号 | 职责说明 |
| --- | --- | --- |
| `server/domain/worldEntities.js` | `createEntity`, `listMergedWorldview`, `applyEntityStateProjection`, `adjustEntityNumericResource`, `createEntityLink` | 世界实体本体、字段定义、状态投影与多对多图谱边 |
| `server/domain/worldRules.js` | `createRule`, `evaluateEventRules`, `validateEventRules`, `testCustomGuardRule`, `validateTravelAction` | 声明式规则 CRUD、事件前校验、路径可达性与审计收集 |
| `server/domain/customGuardEvaluator.js` | `validateCustomGuardConfig`, `validateConsequenceRuleConfig`, `evaluateCustomGuard`, `findShortestPassablePath` | 零 `eval` JSON-AST 守卫与后果规则求值引擎 |
| `server/domain/storyLedger.js` | `commitEvent`, `correctEvent`, `retractEvent`, `getTimeline`, `rebuildProjections` | 事件溯源故事台账、更正/撤回与全量投影重建 |
| `server/domain/scenes.js` | `createScene`, `listScenes`, `updateScene`, `deleteScene` | 双时态场景管理 |
| `server/domain/temporalState.js` | `getAsOfState`, `resolveBranchOverlay`, `compareNarrative`, `compareChronological` | 双时态 `as-of` 状态重建与分支可见性叠加 |
| `server/domain/causalGraph.js` | `createCausalEdge`, `getDownstreamImpact`, `flagDownstreamEvents`, `evaluateBranchCausalInvalidations` | 因果 DAG 维护与下游失效检测 |
| `server/domain/branches.js` | `createBranch`, `createBranchFromCheckpoint`, `tombstoneCanonicalEvent`, `diffBranchAgainstCanon`, `promoteBranchEvents` | 时间线分支、墓碑隔离、差异对比与晋升提案 |
| `server/domain/consistencyInvariants.js` | `checkChapterInvariants`, `checkProposalInvariants` | Tier 1 确定性 SQLite 不变量检查（如已死亡角色状态阻断） |
| `server/domain/consistencyVerifier.js` | `verifyChapterConsistency`, `runTier2Verification`, `decomposeAtomicClaims` | Tier 2 基于证据的原子主张一致性核验 |

---

## 关键 API 端点

| 路由文件 | 代表端点 |
| --- | --- |
| `server/routes/world.js` | `GET/POST /api/books/:bookId/world/entities`, `GET /world/entities/:entityId/states`, `GET/POST /world/entity-fields`, `GET/POST/PATCH/DELETE /world/entity-links`, `GET/POST/PATCH/DELETE /world/rules`, `POST /world/rules/test` |
| `server/routes/scenes.js` | `GET/POST /api/books/:bookId/scenes`, `GET/PATCH/DELETE /scenes/:sceneId`, `GET/POST /chapters/:chapterId/scenes` |
| `server/routes/branches.js` | `GET/POST /api/books/:bookId/branches`, `POST /branches/:branchId/tombstones`, `GET /branches/:branchId/state`, `GET /branches/:branchId/diff`, `POST /branches/:branchId/promote`, `GET /branches/:branchId/causal-invalidations` |
| `server/routes/ledger.js` | `GET/POST /api/books/:bookId/ledger/events`, `POST /ledger/events/:eventId/corrections`, `POST /ledger/events/:eventId/retraction`, `GET /ledger/as-of`, `GET/POST /ledger/causal-edges`, `GET /ledger/events/:eventId/impact`, `POST /ledger/rebuild-projections` |

---

## 相关页面

- [02. 前端工作台与交互组件](./02-frontend-workbench.md)
- [04. 认知隔离与心智理论](./04-epistemic-and-tom.md)
- [05. 多智能体推演与成稿管线](./05-multi-agent-simulation.md)
- [06. 检索与上下文工程](./06-retrieval-and-context.md)
