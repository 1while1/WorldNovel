# 第 03 章：双时态坐标、反事实分支与因果 DAG

> **核心源码锚点**：`server/domain/scenes.js` · `server/domain/storyLedger.js` · `server/domain/branches.js` · `server/domain/causalGraph.js` · `server/domain/causalPropagation.js` · `server/migrations/036-bitemporal-scenes-branches.js` · `server/migrations/047-world-clock-adjudication-causality.js`

---

## 1. 双时态坐标（Bitemporal Coordinates）

小说天然存在两条独立的时间轴：
- **故事时间轴（Story Time / Diegetic Time）**：事件在小说世界内部真实发生的先后顺序（`story_time_order`、`story_time_label`）。
- **叙事时间轴（Narrative Order / Discourse Time）**：读者翻阅章节、卷与场景时看到它们的先后顺序（卷序 → 章序 → 场景序 → 事件 ID）。

当作者写下一段**倒叙**（第 10 章回忆三年前的伏笔）或**多线并行**（第 5 章与第 6 章发生在同一天），如果仅按章节顺序重放状态，三年前的事件会错误覆盖第 9 章的当前状态。

### 1.1 `scenes` 与 `story_events` 的双时态排序 SQL

在 `server/domain/scenes.js` 中，每个场景同时锚定章节叙事位置（`chapter_id`, `scene_index`，无卷归属时默认 `UNVOLUMED_SORT_ORDER = 2147483647`）与故事时间坐标（`story_time_order`, `story_time_label`）。

在 `server/domain/storyLedger.js` 中，系统明确定义了两条并行的 SQL 排序规约：

```js
// server/domain/storyLedger.js
// 1. 故事时间序（CHRONOLOGICAL_ORDER_SQL）：
//    优先按 COALESCE(e.story_time_order, sc.story_time_order) 升序，
//    NULL 排在有数值之后（CASE WHEN ... IS NULL THEN 1 ELSE 0 END），再按章节/事件ID稳定决胜。
const TIMELINE_ORDER_STORY_TIME = `ORDER BY ${CHRONOLOGICAL_ORDER_SQL}`;

// 2. 叙事时间序（NARRATIVE_ORDER_SQL）：
//    按卷序 -> 章序 -> 场景序 -> 事件ID 排序（无 chapter_id 排在末尾）。
const TIMELINE_ORDER_NARRATIVE = `ORDER BY ${NARRATIVE_ORDER_SQL}`;
```

- **正典投影与 As-Of 查询**：`storyLedger.js` 的 `getTimeline`、`getTimelinePage`、`effectiveEvents` 以及 `GET /:bookId/ledger/as-of` 均支持按故事时间或叙事时间切片回放状态。
- **事件主体来源与能动性分类**：`storyLedger.js` 还记录事件来源 `ORIGINS`（`manual`, `proposal`, `advisor`, `import`, `cascade`, `offscreen`）与事件能动性 `EVENT_AGENCIES`（`intentional_action`, `natural_event`, `accidental_event`, `system_consequence`），用于区分角色主动行为与系统因果级联。

---

## 2. 反事实分支与墓碑隔离（Branches & Tombstones）

作者经常需要探索「What-If」假设：*“如果第 12 章主角没有交出暗礁海图，三十天后局势会如何演变？”* 为保证实验绝不污染正典，`server/domain/branches.js` 实现了**写时复制语义 + 墓碑屏蔽**的反事实分支机制。

### 2.1 分支生命周期与表结构

```js
// server/domain/branches.js
const BRANCH_STATUSES = new Set(['active', 'archived', 'promoted']);
```

核心数据表（`036-bitemporal-scenes-branches.js` 与 `047`）：
1. **`timeline_branches`**：记录 `book_id`, `name`, `status`（`active`/`archived`/`promoted`）, `fork_event_id`（分叉点事件）, `fork_story_time_order`, `description`。
2. **`story_events.branch_id`**：正典事件的 `branch_id IS NULL`；分支专属事件携带 `branch_id = <branchId>`，并可通过 `replaces_canonical_event_id` 声明替代某条正典事件。
3. **`branch_event_tombstones`**：当分支需要逻辑删除某条正典事件时，**不修改正典表行**，而是在墓碑表中插入 `(branch_id, canonical_event_id, reason)`。
4. **`branch_causal_invalidations`**（`047`）：当墓碑屏蔽了上游正典事件时，记录受影响的下游正典事件及其解决状态。

### 2.2 分支核心操作与正典零污染保证

```text
                Canonical Timeline (branch_id IS NULL)
   E1 ----------> E2 ----------> E3 (caused_by E2) ----------> E4
                   \
                    +-- fork_event_id = E1 --> Branch B (active)
                         ├── Tombstone(E2)  [正典 E2 保持不变]
                         ├── Auto-Detect -> branch_causal_invalidations(E3: needs_review)
                         └── Branch Event E2' (branch_id = B) -> E3' (branch_id = B)
```

`server/domain/branches.js` 提供的完整操作闭环：
- **创建分叉**：`createBranch`（按正典事件或故事时间分叉）与 `createBranchFromCheckpoint`（从多智能体推演检查点直接拉出平行分支）。
- **分支写入与屏蔽**：`commitBranchEvent`（仅写入 `branch_id = branchId`）与 `tombstoneCanonicalEvent`（写入墓碑并调用 `causalGraph.evaluateBranchCausalInvalidations` 标记下游失效）。
- **状态合成与差异对比**：
  - `getBranchState(bookId, branchId)`：在内存中合成「正典有效事件 − 分支墓碑 + 分支事件」的完整状态快照（角色状态、实体状态、信念等），零写入正典。
  - `diffBranchAgainstCanon(bookId, branchId)`：结构化对比分支与正典在事件、角色状态、实体状态上的精确差异。
- **晋升合入**：`promoteBranchEvents(bookId, branchId)`：仅在作者显式确认后，将分支事件晋升为正典并将分支标记为 `promoted`。

---

## 3. 因果 DAG 管理与自动传播（Causal DAG & Propagation）

### 3.1 四类因果边与完整性守卫（`causalGraph.js`）

```js
// server/domain/causalGraph.js
const EDGE_TYPES = new Set(['caused_by', 'enables', 'prevents', 'resolves']);
const DEPENDENCY_EDGE_TYPES = new Set(['caused_by', 'enables']);
```

表 `event_causal_edges`（经 `047` 升级支持分支作用域唯一索引 `idx_event_causal_edges_scoped_unique` 与删除联动触发器 `trg_story_events_causal_delete`）维护故事事件之间的有向因果图。

在 `createCausalEdge` / `createCausalEdgeInTransaction` 中强制执行两项核心图论不变量：
1. **无环校验（DAG Acyclicity）**：沿现有边做可达性遍历，若新边会导致环（A → … → B → A），立即拒绝写入。
2. **因果时序校验（Causal-Temporal Ordering）**：原因事件（`source_event_id`）的 `story_time_order` 必须早于或等于结果事件（`target_event_id`），杜绝「果在因前」的逻辑悖论。

### 3.2 下游影响分析与分支因果失效

- `getDownstreamImpact(bookId, eventId)`：沿 `DEPENDENCY_EDGE_TYPES`（`caused_by`, `enables`）BFS 遍历所有直接与间接下游事件。
- `flagDownstreamEvents` & `clearCausalReviewFlag`：当上游事件被纠错（`correctEvent`）或撤回（`retractEvent`）时，自动将下游事件的 `needs_causal_review` 置位，提示作者复核；复核完成后通过 `POST /:bookId/ledger/events/:eventId/clear-causal-review` 清除。
- `evaluateBranchCausalInvalidations`：在分支对正典事件落墓碑后，自动将依赖该正典事件的下游事件写入 `branch_causal_invalidations`，并可通过 `resolveBranchCausalInvalidation` 逐条消解。

### 3.3 因果自动传播引擎（`causalPropagation.js`）

`server/domain/causalPropagation.js` 基于 `world_rules` 中的 `consequence_rule`（见第 02 章）实现可控的因果级联：
- `propagateFromEvent(bookId, eventId, opts)`：当某个事件触发 `consequence_rule` 时，按规则的 `traverse` 配置沿 `world_entity_links` 扩散，生成 `origin = 'cascade'`、`event_agency = 'system_consequence'` 的衍生事件，并自动连接 `event_causal_edges`。
- **可暂停/恢复/取消的传播运行**：传播过程持久化到 `causal_propagation_runs`，支持 `listPropagationRuns`、`getPropagationRun`、`pausePropagationRun`、`resumePropagationRun`、`cancelPropagationRun`，并通过 `dedupe_key_template` 防止重复级联爆炸。

---

## 4. 相关 HTTP API 路由

- **场景（`server/routes/scenes.js`）**：`GET/POST /:bookId/scenes`、`GET/PATCH/DELETE /:bookId/scenes/:sceneId`、`GET/POST /:bookId/chapters/:chapterId/scenes`
- **分支（`server/routes/branches.js`）**：`GET/POST /:bookId/branches`、`POST /:bookId/branches/:branchId/tombstones`、`GET /:bookId/branches/:branchId/state`、`GET /:bookId/branches/:branchId/diff`、`POST /:bookId/branches/:branchId/promote`、`GET /:bookId/branches/:branchId/causal-invalidations`
- **因果图与传播（`server/routes/ledger.js`）**：`GET/POST /:bookId/ledger/causal-edges`、`DELETE /:bookId/ledger/causal-edges/:edgeId`、`GET /:bookId/ledger/events/:eventId/impact`、`GET/POST /:bookId/causal-propagation/runs/...`

---

## 5. 本章小结与延伸阅读

- **核心收获**：双时态排序彻底解耦了「写书顺序」与「故事时间」；分支 + 墓碑 + 因果失效表让反事实假设在 0 污染正典的前提下可计算、可对比；因果 DAG 保证无环与时序合法。
- **下一章**：进入 [第 04 章：事件溯源认知隔离与二阶心智理论](./04-epistemic-isolation-and-tom.md)，揭秘系统如何实现 0% 全知视角泄露。
