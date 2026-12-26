# 第 02 章：统一本体图谱与确定性规则引擎

> **核心源码锚点**：`server/domain/worldEntities.js` · `server/domain/worldRules.js` · `server/domain/customGuardEvaluator.js` · `server/migrations/034-entity-event-ontology.js` · `server/migrations/042-world-entity-links.js` · `server/migrations/047-world-clock-adjudication-causality.js` · `server/routes/world.js`

---

## 1. 统一本体图谱（Unified Ontology Graph）

在传统设定集中，地点、阵营、道具、法则、传闻往往以非结构化 Markdown 文本存放，程序无法推理「某把唯一神剑当前在谁手里」「某条航道当前是否封锁」。迁移 `034` 与 `042` 将世界设定升级为**强类型本体 + 动态状态投影 + 有向关系图**。

### 1.1 五类本体与七类值类型

在 `server/domain/worldEntities.js` 中，本体集合被严格限定：

```js
// server/domain/worldEntities.js
const ENTITY_TYPES = new Set(['location', 'faction', 'item', 'rule', 'lore']);
const VALUE_TYPES = new Set(['text', 'enum', 'list', 'level', 'entity_ref', 'number', 'resource']);
const REF_TARGET_TYPES = new Set(['', 'any', 'character', 'location', 'faction', 'item', 'rule', 'lore']);
```

- **5 类实体（`ENTITY_TYPES`）**：`location`（地点）、`faction`（阵营）、`item`（物品）、`rule`（规则/法则）、`lore`（传闻/典籍）。
- **7 类字段值类型（`VALUE_TYPES`）**：在 `034` 初始 5 类（`text`、`enum`、`list`、`level`、`entity_ref`）基础上，`047` 扩展了 `number` 与 `resource`（支持数值增减与资源下限守卫，通过 `adjustEntityNumericResource` 操作）。
- **默认预置字段（`034-entity-event-ontology.js` `DEFAULT_ENTITY_FIELDS`）**：
  - `item`：`holder`（`entity_ref -> character`）、`location`（`entity_ref -> location`）、`status`（`enum`: 完好/受损/损毁/遗失/封印）
  - `location`：`status`（正常/戒严/战乱/废弃/毁灭）、`controller`（`entity_ref -> faction`）、`accessibility`（开放/受限/封锁/隐秘）
  - `faction`：`status`（活跃/蛰伏/分裂/覆灭）、`leader`（`character`）、`headquarters`（`location`）、`power_tier`（微弱/地方/区域/顶尖/霸主）
  - `rule`：`status`（生效/受限/失效/被打破）、`scope`（`text`）
  - `lore`：`status`（流传/证实/存疑/证伪）、`source`（`text`）

### 1.2 核心 Schema 与索引设计

| 数据表 | 核心字段 | 关键约束与索引 |
|---|---|---|
| `world_entities` | `id`, `book_id`, `entity_type`, `name`, `summary`, `parent_entity_id`, `is_unique`, `legacy_world_entry_id`, `archived_at` | `idx_world_entities_book_type(book_id, entity_type, archived_at)`；`idx_world_entities_legacy` 局部唯一索引（兼容旧 `world_entries` 双向同步 `syncFromWorldEntry`）；`idx_world_entities_parent` 支持层级地点/组织树 |
| `entity_field_definitions` | `book_id`, `entity_type`, `field_key`, `label`, `value_type`, `options_json`, `ref_target_type`, `enabled` | `UNIQUE(book_id, entity_type, field_key)` |
| `entity_state_values` | `book_id`, `entity_id`, `field_key`, `value_json`, `source_event_id`, `last_event_id` | `PRIMARY KEY (book_id, entity_id, field_key)`；`source_event_id` / `last_event_id` 外键指向 `story_events(id)`，保证所有状态变化可溯源 |
| `world_entity_links` (`042`) | `book_id`, `source_entity_id`, `target_entity_id`, `link_type`, `properties_json`, `valid_from_event_id`, `valid_to_event_id`, `branch_id` | 有向带属性边，支持时间有效期区间与分支作用域；例如地点间 `route` 边可携带 `travel_duration`、`passable` 属性，供最短路径与旅行时长校验使用 |

### 1.3 状态投影与校验和（Projection & Checksum）

`worldEntities.js` 实现了与角色状态同构的事件溯源投影机制：
- `normalizeEntityStateChange`：校验实体存在性、字段定义、`value_type` 与数值增量格式。
- `applyEntityStateProjection`：在事务内将 `story_event_changes`（`change_kind = 'world_entity_state'`）写入 `entity_state_values`。
- `rebuildEntityStateProjectionInternal` & `computeExpectedEntityStates` & `entityStateChecksum`：在正典事件发生纠错/撤回或结构变更后，从零重放所有有效事件重建实体当前态，并更新 `projection_watermarks`。

---

## 2. 确定性世界规则引擎（`worldRules.js`）

`server/domain/worldRules.js` 负责在事件提交、提案验证、动作裁决及全局审计时执行确定性规则检查。

### 2.1 六种规则类型与执行策略

```js
// server/domain/worldRules.js
const RULE_TYPES = new Set([
  'enum_membership',    // 枚举/层级字段值必须在 options_json 候选项内
  'unique_item_owner',  // is_unique=1 的物品同一时刻至多只能有一位持有者
  'entity_ref_exists',  // entity_ref 字段必须指向本书存在且未归档的目标实体/人物
  'life_status_guard',  // 已故人物禁止变更 location/goal/possession，除非同事件将其复活
  'custom_guard',       // 作者/设定自定义的零 eval JSON-AST 守卫规则
  'consequence_rule',   // 迁移 047 引入：满足条件时自动触发因果传播衍生事件
]);
const ENFORCEMENTS = new Set(['block', 'warn']);
const SEVERITIES = new Set(['high', 'medium', 'low']);
```

- **默认 4 条内置阻断规则**（`034` 自动为每本书种入）：`enum_membership`、`unique_item_owner`、`entity_ref_exists`、`life_status_guard`，默认均为 `enforcement = 'block'`, `severity = 'high'`。
- **旅行与拓扑校验**：`worldRules.js` 导出 `loadActiveBookLinks`、`findShortestPassablePath` 与 `validateTravelAction`，基于 `world_entity_links` 中的可通行边计算最短路径与耗时，防止角色瞬间跨越被封锁的地理屏障。
- **核心入口函数**：
  - `evaluateEventRules(bookId, draftEvent, opts)`：评估单条事件变更命中的所有规则，返回违规列表（区分 `block` 与 `warn`）。
  - `validateEventRules(bookId, draftEvent, opts)`：若存在任意 `isRuleBlocking(rule)` 的违规，直接抛出 `DomainError` 阻止落账。
  - `testCustomGuardRule(bookId, config, sampleContext)`：通过 `POST /:bookId/world/rules/test` 提供离线沙盒试跑。
  - `collectWorldRuleAuditIssues(bookId)`：面向全局状态审计收集全书规则违例。

---

## 3. 零 `eval` JSON-AST 规则求值器（`customGuardEvaluator.js`）

为了允许作者自由编写复杂世界观法则（如「无通行令不得进入戒严区」「消耗灵石后余额不得为负」「跨城移动耗时不得超过 3 天」），同时彻底杜绝代码注入与 ReDoS 风险，`server/domain/customGuardEvaluator.js` 实现了一个**纯同步、无副作用、零 `eval` / 零 `new Function` / 零 `vm` / 零用户正则**的确定性 JSON-AST 求值器。

### 3.1 安全边界与硬性上限

```js
// server/domain/customGuardEvaluator.js
const MAX_AST_DEPTH = 6;       // AST 最大嵌套深度
const MAX_NODE_COUNT = 64;     // 单条规则最大节点总数
const MAX_ARRAY_LENGTH = 100;  // 条件数组/候选列表最大长度

const ALLOWED_SCOPES = new Set(['event', 'audit', 'both']);
const ALLOWED_PATH_PREFIXES = new Set(['change', 'event', 'subject', 'state', 'links']);
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_DIRECTIONS = new Set(['outgoing', 'incoming', 'any']);
```

1. **原型链污染免疫**：`validatePath` 与 `validateNode` 严格拒绝 `__proto__`、`constructor`、`prototype` 段，且仅接受 `Object.prototype` 或 `null` 原型的普通对象（`isPlainObject`）；路径段正则固定为 `/^[A-Za-z0-9_-]+$/`。
2. **上下文路径白名单**：仅允许访问 `change.*`、`event.*`、`subject.*`、`state.*`、`links.*` 五个根前缀，任何越界路径在校验期即被拒绝。
3. **Fail-Closed 执行语义**：
   - 规则配置在保存前必须通过 `validateCustomGuardConfig` 或 `validateConsequenceRuleConfig` 校验。
   - 求值时若遇到未知操作符、缺失必要路径或运行时异常，**默认视为不通过（fail-closed）**而非静默放行，确保高危守卫不会被畸形配置绕过。

### 3.2 全部 22 个白名单操作符（`ALLOWED_OPS`）

| 分类 | 操作符列表 | 典型语义 |
|---|---|---|
| **逻辑组合（3）** | `all`, `any`, `not` | 递归组合子条件数组/单条件，受 `MAX_AST_DEPTH = 6` 与 `MAX_NODE_COUNT = 64` 约束 |
| **比较与成员（9）** | `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `not_in`, `exists`, `contains`（注：含 `exists`/`contains` 共 10 个基础谓词） | 支持字面量 `value`/`values` 或动态路径 `value_path` 对比 |
| **图谱关系（2）** | `link_exists`, `link_count` | 基于 `world_entity_links` 校验指定 `link_type` 与 `direction`（`outgoing`/`incoming`/`any`）的存在性与计数范围（`min`/`max`/`eq`/`gt` 等） |
| **数值与资源守卫（5）** | `add`, `sub`, `post_delta_gte`, `post_delta_lte`, `delta_non_negative` | 校验资源增减后的新值是否满足下限/上限，防止负资源透支 |
| **地理拓扑与旅行（2）** | `path_exists`, `travel_duration_lte` | 调用 `findShortestPassablePath`（Dijkstra/BFS），验证两点间在 `max_hops` / `require_passable` / `max_duration` 约束下是否存在可行路径 |

### 3.3 规则求值调用链

```text
commitEvent / acceptProposal / adjudicateTurnActions
  └── worldRules.validateEventRules(bookId, draftEvent)
        ├── 内置 4 类守卫 (enum_membership / unique_item_owner / entity_ref_exists / life_status_guard)
        └── 遍历 enabled custom_guard 规则
              └── customGuardEvaluator.evaluateCustomGuard(ruleConfig, evalCtx)
                    ├── target 过滤 (change_kinds / entity_types / field_keys)
                    ├── evaluatePredicate(when, evalCtx)   // 前置触发条件
                    └── evaluatePredicate(assert, evalCtx) // 断言条件（false => 触发违规）
```

### 3.4 后果规则（`consequence_rule`）扩展

在 `customGuardEvaluator.js` 中，除 `custom_guard` 外还提供了 `validateConsequenceRuleConfig`，支持 `ALLOWED_CONSEQUENCE_KINDS = Set(['deterministic', 'optional_reaction'])` 与 `traverse`（`link_type`, `direction`, `max_hops`, `target_entity_type`, `require_passable`, `include_source`）及 `then` 模板字段，直接服务于第 03 章的因果自动传播引擎（`causalPropagation.js`）。

---

## 4. 相关 HTTP API 路由（`server/routes/world.js`）

- 实体管理：`GET/POST /:bookId/world/entities`、`GET/PATCH/DELETE /:bookId/world/entities/:entityId`、`GET /:bookId/world/entities/:entityId/states`
- 字段定义：`GET/POST /:bookId/world/entity-fields`
- 实体链接：`GET/POST /:bookId/world/entity-links`、`PATCH/DELETE /:bookId/world/entity-links/:linkId`
- 世界规则：`GET/POST /:bookId/world/rules`、`POST /:bookId/world/rules/test`、`PATCH/DELETE /:bookId/world/rules/:ruleId`

---

## 5. 本章小结与延伸阅读

- **核心收获**：统一本体把世界设定从「死文本」转化为「可计算图谱」；零 `eval` 的 22 操作符 JSON-AST 规则引擎在保证安全边界的同时，为状态变更、资源消耗与地理旅行提供确定性护栏。
- **下一章**：进入 [第 03 章：双时态坐标、反事实分支与因果 DAG](./03-bitemporal-branching-and-causality.md)，了解系统如何在多线叙事、倒叙与平行宇宙假设中保持因果一致性。
