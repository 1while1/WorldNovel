# 世界模型与架构缺口清单（World-Model Gaps & Phase 5–7 Roadmap）

> **基线提交**：`dev@e7c5f64`（已合入 Phase 1–4，数据库迁移 `001`–`040`，最新迁移 `040-temporal-belief-versioning.js`）  
> **配套文档**：[分阶段世界模型架构与迁移蓝图](world-model-blueprint.md) · [系统架构](architecture.md) · [项目演进历史](project-history.md)  
> **维护原则**：本文档仅记录经代码核验的真实缺口与可验证验收标准；所有演进项均须遵守 `AGENTS.md` 中的**零自动写正典（Zero-Auto-Canon）**、**单本写作单并发（`book:write:<bookId>`）**、**SQL/数据边界视角隔离（Structural Epistemic Isolation）**与**本地单文件 `node:sqlite` 持久化**护栏。

---

## 1. 概览与核验摘要

在 `dev@e7c5f64` 上，WorldNovel 已完成 Phase 1–4 的核心基础设施建设：具备类型化世界本体（`world_entities`、`entity_field_definitions`、`entity_state_values`、`world_rules`）、双时态场景与时间线分支（`scenes`、`timeline_branches`、`branch_event_tombstones`、`event_causal_edges`）、认知隔离与时间版本化信念（`event_witnesses`、`character_beliefs`、`disclosureGate.js`）、混合图谱检索与两级一致性校验（`evidence_fts`、`graphRag.js`、`consistencyInvariants.js`、`consistencyVerifier.js`）以及无头多角色推演沙盒（`simulation_sessions`、`simulation_turns`、`server/simulation/orchestrator.js`）。

但在面向**20–50 章以上长篇连载创作**的端到端实战中，经逐文件代码审计，当前仍存在 **7 项明确架构缺口**，集中表现为：
1. **底座已建但主写作链路未接通**（缺口 1、缺口 2）；
2. **本体表达力、规则求值与心智溯源深度不足**（缺口 3、缺口 4）；
3. **推演沙盒与长篇正文的导演/成稿闭环尚未打通**（缺口 5）；
4. **长篇规模性能瓶颈与量化评测体系缺失**（缺口 6）；
5. **蓝图文档尚未收录 Phase 5–7 路线图**（缺口 7）。

---

## 2. 已核验架构缺口明细

---

### 缺口 1：主写作链路尚未接入场景、POV 视角与分支隔离

#### 现状与代码证据
- **`server/llm.js`（`buildChatMessages`）**：签名支持第 6 个参数 `options = {}`，并在构建上下文 `ctx` 时仅透传了 `viewerCharacterId`（或 `viewer_character_id`）与 `epistemicMode`（或 `epistemic_mode`），**不接收也不透传** `povCharacterId`、`branchId` 或 `sceneId`。
- **`server/routes/chat.js`**：
  - `GET /:bookId/context-breakdown`、`POST /:bookId/chat`、`POST /:bookId/chat/stream` 三处调用 `buildChatMessages(book, ..., chapterId, HISTORY_MESSAGE_LIMIT, conv.id)` 时均**未传入第 6 参数 `options`**；
  - 路由层未从 `req.body` 或 `req.query` 解析 `povCharacterId` / `viewerCharacterId`、`epistemicMode`、`branchId` 或 `sceneId`。
- **`server/routes/agent.js`**：
  - `buildBookSnapshotText` 调用 `context.assembleDetailed({ book, chapterId, db, query, systemTokenBudget })` 时仅传入 `chapterId`，未透传 `viewerCharacterId`/`povCharacterId`、`epistemicMode`、`branchId`、`sceneId`；
  - `POST /chat` 与 `assembleAgentModelMessages` 同样未接受或下发上述维度参数。
- **`server/context/index.js` & `server/domain/narrativeScope.js`**：
  - `assembleDetailed(ctx)` 仅将 `viewerCharacterId` 与 `epistemicMode` 传入 `narrativeScope(...)`，未处理 `ctx.branchId` 与 `ctx.sceneId`；
  - `narrativeScope(bookId, chapterId, positions, options = {})` 仅构造 `chapterId`、`allowedIds`、`storyTimeOrder` 与 `epistemic`（`viewerCharacterId`/`epistemicMode`），**未携带 `branchId` 或 `sceneId`**（尽管 `server/evidence/graphRag.js` 的 `resolveBranchId` 已预留读取 `options.narrativeScope?.branchId`）。
- **`server/context/providers/scene.js`**：
  - `build({ book, db, chapterId })` 通过 `listScenes(book.id, { chapter_id: chapterId })` 渲染整章全部场景元数据，无法按当前激活 `sceneId` 聚焦，也无法自动将当前场景的 `pov_character_id` / `story_time_order` 绑定到上下文视角与时序边界。
- **前端写作与 Agent UI**：
  - `frontend/lib/chat-transport.js` 发送至 `/api/books/:bookId/chat/stream` 的 `body` 仅含对话与章节字段，不含 `sceneId`、`povCharacterId`/`viewerCharacterId`、`epistemicMode` 或 `branchId`；
  - `frontend/components/AgentScopeBar.jsx` 仅提供「范围 / 会话 / 剧情边界（章节）」三个下拉框，没有场景、POV 视角模式或时间线分支选择器；`ChatWorkspace.jsx` / `ChatPanel.jsx` 亦无对应控件。

#### 影响
- 作者在「场景与分支」或「认知矩阵」面板中精心维护的 `scenes`（含 `pov_character_id`、`story_time_order`）、`timeline_branches` 与 `character_beliefs`，在真正进入主写作对话或 Agent 执行时**完全不生效**；
- 写限知视角（POV）章节时，主写作上下文仍以全知视角（`omniscient`）注入其他角色的秘密与未目击事件，导致正文出现视角穿帮（POV leakage）；
- 在支线（what-if `branch_id`）上试写章节时，上下文与检索仍默认读取主干（`branch_id IS NULL`）事件，造成分支设定与正典混杂。

#### 目标设计与验收标准
- **目标架构**：
  1. **契约扩展（`narrativeScope` & `context`）**：在 `server/domain/narrativeScope.js` 中扩展 `branchId`、`sceneId` 与场景派生时序（若提供 `sceneId` 且未显式指定 `viewerCharacterId`/`storyTimeOrder`，可按需从 `scenes` 行继承 `pov_character_id` 与 `story_time_order`）；在 `server/context/index.js`、`server/llm.js` 与 `server/context/providers/scene.js` 中统一透传 `sceneId`、`branchId`、`epistemicMode` 与 `viewerCharacterId`（兼容 `povCharacterId` 别名），并使 `hub.js`、`memory.js`、`retrieval.js` 等 Provider 在存在 `branchId` 时读取对应分支态。
  2. **路由与工具贯通**：`server/routes/chat.js`（`/chat`、`/chat/stream`、`/context-breakdown`）与 `server/routes/agent.js`（`/chat`、`buildBookSnapshotText`）统一校验并透传 `{ sceneId, povCharacterId, viewerCharacterId, epistemicMode, branchId }`，并在 `executeTool` 上下文中继承同一 `narrativeScope`。
  3. **前端写作/Agent 控件**：在写作对话栏（`ChatWorkspace.jsx` / `ChatPanel.jsx` + `frontend/lib/chat-transport.js`）与 `AgentScopeBar.jsx` 增加可选的「场景 / 视角（全知或指定 POV 人物）/ 分支」选择器，默认保持「全知 + 主干」以保证向后兼容。
- **验收标准**：
  - [x] 向 `POST /api/books/:bookId/chat/stream` 与 `POST /api/agent/chat` 传入 `epistemicMode: 'pov'` + `viewerCharacterId`（或绑定含 `pov_character_id` 的 `sceneId`）时，`context-breakdown` 与实际系统提示词中**0 条**该角色未知的受控秘密或未目击事件泄漏；
  - [x] 传入 `branchId` 时，主写作检索与上下文注入反映该分支的事件与 `branch_event_tombstones` 墓碑屏蔽效果，且不污染主干；
  - [x] 未传上述字段的旧请求与前端默认状态保持 100% 行为兼容，所有既有聊天与 Agent 集成测试通过。

---

### 缺口 2：全本体自动抽取缺失

#### 现状与代码证据
- **`server/domain/chapterSummaryProposals.js`（`extractChapterProposals`）**：
  - 仅查询两张基础表作为 LLM 输入上下文：`state_field_definitions`（角色状态字段）与 `characters`（人物表）以及 `character_relations`（已有关系表）；
  - 系统提示词明确限定「只识别本章明确发生的人物状态或人物关系变化」；
  - 候选变更过滤循环（`changes.filter(...)`）仅接受 `change_kind === 'character_state'` 与 `change_kind === 'relation'`，**`else` 分支直接 `skippedChanges++` 并丢弃所有 `world_entity_state`、`thread_transition`、`plot_event` 变更**；
  - 完全未向模型提供 `world_entities`、`entity_field_definitions`、`story_threads` 或既有 `scenes` 列表，也未抽取以下世界模型要素：
    - `world_entity_state`（地点/势力/唯一道具的状态与持有者变化）；
    - `thread_transition`（伏笔/剧情线的开启、推进与回收）；
    - `plot_event`（无单角色属性变动的重大剧情事件）；
    - `scenes`（场景切分、POV 人物、地点实体、故事时间标签）；
    - `event_witnesses`（事件目击者及 `witness_role`——尽管迁移 `040-temporal-belief-versioning.js` 已在 `event_proposals` 增加 `witnesses_json` 列，但自动抽取尚未填充）；
    - `character_beliefs`（角色新获知/误判的信念变化）；
    - `event_causal_edges`（事件间 `caused_by`/`enables`/`prevents`/`resolves` 因果边）。

#### 影响
- 虽然 `server/domain/proposals.js` 与 `server/domain/storyLedger.js` 在 Phase 1–2 已支持 5 种 `change_kind` 与 `witnesses_json`，但定稿自动抽取与批量回填（`scheduleChapterExtraction` / `backfill.js`）只产出人物状态与关系提案；
- 长篇连载中，唯一道具流转、势力兴衰、伏笔推进、场景时间线、事件目击者与因果链全靠作者手工逐条录入，维护成本极高，导致世界模型账本在十余章后迅速与正文脱节。

#### 目标设计与验收标准
- **目标架构**：
  1. **全本体上下文喂入**：`extractChapterProposals` 增量加载本书启用中的 `world_entities`（含 `entity_type`、`is_unique`）、`entity_field_definitions`、活跃 `story_threads` 与近期事件摘要（供因果引用），按 token 预算受控注入提示词。
  2. **5 类 `change_kind` 全量校验与放行**：在 `chapterSummaryProposals.js` 中补全 `world_entity_state`（校验 `world_entities.id` 与 `entity_field_definitions`）、`thread_transition`（校验 `story_threads`）与 `plot_event` 的结构化校验与保留逻辑，不再静默丢弃。
  3. **扩展元数据抽取（保持零自动写正典）**：抽取结果可附带 `witnesses`（写入 `event_proposals.witnesses_json`）、建议的 `scene` 元信息（`scene_id` / `story_time_label`）、建议的信念变更（`belief_changes`）与候选因果边（`causal_edges`），全部以 `pending` 提案形态进入账本工作台等待作者审核采纳，并保留 `sourceHashAtCapture` 指纹核验与 `proposal_discards` 墓碑机制。
- **验收标准**：
  - [x] 给定包含道具易主、伏笔推进、新剧情事件及在场目击者的测试章节，`extractChapterProposals` 能稳定产出 `world_entity_state`、`thread_transition`、`plot_event` 及非空 `witnesses_json`，且 `skippedChanges` 不再误丢合法本体变更；
  - [x] 提案采纳后，对应 `entity_state_values`、`story_threads`、`event_witnesses` 及（可选）`event_causal_edges` 正确落库；正文在途修改时仍触发 `SOURCE_CHANGED` 整批作废；
  - [x] 单章抽取输出受 token 上限与重试护栏约束，解析失败率不高于基线。

---

### 缺口 3：世界本体缺少多对多关系图与 `custom_guard` 运行时求值

#### 现状与代码证据
- **缺少多对多实体关系表（`world_entity_links`）**：
  - `server/migrations/034-entity-event-ontology.js` 中的 `world_entities` 仅包含单父节点外键 `parent_entity_id`（仅能表达 1:N 树状层级，如「某城属于某国」）；
  - 全仓不存在 `world_entity_links`（或等价 M2M 实体关系表）、对应领域服务、路由接口及前端图谱/编辑 UI；
  - 实体间常见的多对多语义关系（如「势力 A 结盟/敌对 势力 B」「道具 X 封印于 地点 Y」「规则 R 约束 势力 F」「地点 A 毗邻/传送至 地点 B」）无法一等建模，也无法作为显式语义边注入 `graphRag.js`。
- **`custom_guard` 仅为枚举占位，无运行时求值器**：
  - `server/domain/worldRules.js` 中 `RULE_TYPES` 包含 `'custom_guard'`（第 9 行），`createRule` / `updateRule` 允许创建并持久化 `rule_type = 'custom_guard'` 及任意 `config_json`；
  - 但在 `validateEventRules(bookId, event, changes)` 中，实际仅实现了 `entity_ref_exists`、`life_status_guard`、`unique_item_owner`（以及 `enum_membership` 校验），**完全没有 `custom_guard` 的过滤与求值分支**——作者启用的任何 `custom_guard` 规则在提案审核与一致性校验时均静默不生效。

#### 影响
- 世界设定中的地理连通网、势力同盟/敌对矩阵、功法/神器/禁制之间的交叉约束无法结构化存储与检索，削弱多跳 GraphRAG 推理与世界一致性检查；
- UI 允许作者配置 `custom_guard` 规则却从不触发校验，形成「假生效」的信任缺口，无法支撑作品专属的硬规则（例如「筑基期角色不可持有仙器」「禁地内禁止使用火系法术」「某势力成员不可拥有敌对阵营头衔」）。

#### 目标设计与验收标准
- **目标架构**：
  1. **多对多实体关系图（迁移 `041+`）**：新增 `world_entity_links(id, book_id, source_entity_id, target_entity_id, link_type, label, metadata_json, valid_from_event_id, valid_to_event_id, created_at, updated_at)` 表与索引；在 `server/domain/worldEntities.js` 与 `server/routes/world.js` 提供 `GET/POST/PATCH/DELETE /api/books/:bookId/world/entity-links`；在 `WorldOntologyPanel.jsx` 中提供关系编辑与可视化入口，并将有效实体边接入 `server/evidence/graphRag.js` 构图。
  2. **安全、确定性的 `custom_guard` 声明式求值器**：在 `server/domain/worldRules.js` 中实现无 `eval`/无任意代码执行的声明式条件 DSL（基于 `config_json`，支持 `when` 匹配 `change_kind`/`entity_type`/`field_key` 与 `assert` 条件操作符如 `eq`/`neq`/`in`/`not_in`/`gte`/`lte`/`exists`/`forbid_combination`/`requires_link`），在 `validateEventRules` 与 `consistencyInvariants.js` 中统一求值，严格遵循 `enforcement`（`block` / `warn`）与 `severity`。
- **验收标准**：
  - [x] 支持创建、查询、更新、删除任意两个 `world_entities` 之间的多对多关系，同书校验与防孤立外键约束完整，且 `graphRag.js` 能沿 `world_entity_links` 完成 2 跳关联召回；
  - [x] 配置 `custom_guard` 规则（`enforcement: 'block'` 与 `'warn'`）后，违反规则的 `event_proposals` 在采纳/校验阶段返回明确的规则违例明细（`rule_key`、`rule_type: 'custom_guard'`、`message`、`details`），且非法 `config_json` 在创建/更新规则时即返回 `400 VALIDATION_ERROR`；
  - [x] 求值器为纯声明式 AST/操作符解释器，严禁使用 `eval`、`new Function` 或动态代码执行。

---

### 缺口 4：`character_beliefs` 未完全事件溯源 + 缺失二阶心智理论（Second-Order ToM）

#### 现状与代码证据
- **`character_beliefs` 绕过事件溯源与提案管线**：
  - `server/domain/epistemic.js` 中的 `upsertBelief` 与 `revealFact` 直接对 `character_beliefs` 表执行 `INSERT` / `UPDATE`；
  - `server/routes/epistemic.js`（`POST/PUT /epistemic/beliefs`、`POST /epistemic/reveal`）直接调用上述函数修改数据库，不生成 `event_proposals`，也不写入 `story_events` / `story_event_changes`；
  - `server/domain/proposals.js` 与 `server/domain/storyLedger.js` 的 `change_kind` 集合仅包含 `character_state`、`relation`、`world_entity_state`、`thread_transition`、`plot_event`，不含 `belief_update`（或 `epistemic_change`），因此 `rebuild-projections` 无法从事件账本重建 `character_beliefs`，且 `timeline_branches` 的分支重放与 `branch_event_tombstones` 无法天然隔离或回滚信念演变。
- **仅建模一阶信念，缺失二阶心智理论（Second-Order Theory of Mind）**：
  - `character_beliefs` 表结构仅表达「主体 `character_id` 对客体 `fact_key` 的认知状态（`known`/`suspected`/`false_belief`/`unknown`）」，即一阶信念 $B_A(p)$（A 认为 $p$ 为真/假）；
  - 无法表达嵌套的二阶心智状态 $B_A(B_B(p))$（「A 以为 B 不知道宝藏已转移」「A 怀疑 B 已经识破了卧底身份」），导致权谋、潜伏、欺骗与博弈类剧情中，角色无法基于「我对他人认知的判断」做出真实推理。

#### 影响
- 直接写表导致认知状态脱离了「事件溯源 + 提案审核 + 分支隔离 + 投影重建」的核心治理闭环：撤销某个揭秘事件或切换 what-if 分支后，角色的 `character_beliefs` 仍残留旧值，产生幽灵记忆；
- 缺少二阶心智（Second-Order ToM）使高张力智斗场景（如「甲知道乙在装傻」「丙误以为丁信任自己」）只能退化为手写备注，无法被 POV 上下文注入、推演沙盒或 `disclosureGate.js` 精确感知。

#### 目标设计与验收标准
- **目标架构**：
  1. **事件溯源化信念变更**：
     - 扩展 `story_event_changes.change_kind` 与 `event_proposal_changes.change_kind` 增加 `belief_update`（并在 `projection_watermarks` 纳入 `character_beliefs` 投影）；
     - 提案采纳或 `rebuild-projections` 时，由 `storyLedger.js` 按事件顺序投影生成/更新 `character_beliefs` 版本行，支持按 `branch_id` 隔离与 `as-of` 回放；
     - 保留 `POST /epistemic/beliefs` / `POST /epistemic/reveal` 的兼容模式，提供「经提案流转（默认推荐）」与「作者显式手工覆写（带审计来源标记）」清晰边界。
  2. **二阶心智理论（Second-Order ToM）建模**：
     - 在 `character_beliefs` 中通过向后兼容的增量列（如 `about_character_id INTEGER NULL REFERENCES characters(id)` 与 `belief_order INTEGER NOT NULL DEFAULT 1`）表达二阶信念：当 `belief_order = 2` 且 `about_character_id = B` 时，表示「`character_id`（A）认为 `about_character_id`（B）对 `fact_key` 处于 `status` 状态，认知主张为 `belief_claim`」；
     - 在 `getViewerEpistemicState`、`server/context/providers/` 的 POV 注入及 `EpistemicInspectorPanel.jsx` 中展示当前视角角色的 1 阶事实信念与 2 阶「他者认知推断」，严格保证 A 只能看到「A 认为 B 知道什么」，绝不泄漏 B 的真实心智。
- **验收标准**：
  - [x] 采纳包含 `belief_update` 的 `event_proposals` 后，`character_beliefs` 正确落库并带 `source_event_id`；执行 `POST /api/books/:bookId/ledger/rebuild-projections` 可无损重建全部事件溯源信念；
  - [x] 在分支 `branch_id` 上发生的揭秘事件（`belief_update`）仅影响该分支的 `getViewerEpistemicState`，不污染主干；
  - [x] 支持读写与展示 `belief_order = 2` + `about_character_id` 二阶信念，POV 模式下仅向 `viewerCharacterId` 暴露其自身持有的 1 阶与 2 阶信念，0% 泄漏目标角色的真实私有信念。

---

### 缺口 5：模拟引擎缺少 BDI 持久化心智、节拍导演控制与散文渲染器

#### 现状与代码证据
- **`server/simulation/orchestrator.js` & `server/routes/simulation.js`**：
  - 当前推演循环为固定回合数（`DEFAULT_TURNS = 3`、`MAX_TURNS = 20`）的「GM 观察 → 各角色公开行动 → `disclosureGate` 检测 → GM 裁决 → 可选 Critic」线性流程；
  - **缺少持久化 BDI（Belief–Desire–Intention）心智与私密内心通道**：`buildCharacterSystemPrompt(character, premise)` 仅拼装静态人物卡字段（`role`/`intro`/`personality`/`background`）与本场 `premise`；`simulation_turns` 仅存 `observation`、`actions_json`、`resolution`，没有跨回合/跨场次持久化的角色当前目标（Desire）、执行计划（Intention）、情绪/压力状态，也没有与公开台词分离的「私密内心独白（private thought channel）」；
  - **缺少运行中节拍导演控制（Beat Sheet / Mid-Run Director Control）**：`server/routes/simulation.js` 仅暴露 `POST /simulations`（启动）、`GET`（轮询/流）、`POST /cancel`（取消）、`POST /promote`（晋升提案），**不存在运行中注入导演指令（interject/nudge）、按节拍表（Beat Sheet / Abstract Acts）逐拍推进或暂停后编辑状态并恢复（resume）的接口与编排能力**；
  - **缺少散文渲染器（Prose Renderer）管线**：推演结束后仅产出结构化 `transcript` 与 `scratchpad` 提案，无法将选定的推演回合按本书已蒸馏文风包（`server/style/`）、指定 POV 视角与目标章节/场景直接渲染为连贯的小说散文草稿并挂接到 `scenes` / 章节草稿。

#### 影响
- 多回合推演中角色容易「健忘」或反复横跳，缺乏内在动机连续性与「口是心非（内心盘算 vs 公开表态）」的戏剧张力；
- 作者在推演跑偏时只能整体取消重来，无法像真实导演一样在回合间插入突发事件、调整节奏或引导走向既定剧情节拍（Beat Sheet）；
- 推演结果停留在剧本/日志形态，距离「可直接落稿到章节编辑器与 `scenes`」仍隔着一层人工转写，降低了推演沙盒在日常码字中的复用率。

#### 目标设计与验收标准
- **目标架构**：
  1. **持久化 BDI 心智与私密通道**：新增 `character_bdi_states`（或在 `simulation_sessions`/`simulation_turns` 增量持久化每角色每回合的 `{ beliefs_summary, desires, intentions, emotional_state }` 与 `private_thought` 字段）；角色 Agent 每回合结构化输出 `{ private_thought, public_action, dialogue, intention_update }`，其中 `private_thought` 仅对 GM/作者可见、**绝不广播给其他角色 Agent**。
  2. **节拍表（Beat Sheet）与运行中导演控制**：
     - 启动参数支持可选 `beats: [{ id, goal, must_happen, max_turns }]`（对齐 `scenes.abstract_act`），GM 依据当前节拍推进并标记完成度；
     - 新增 `POST /api/books/:bookId/simulations/:simId/director-note`（回合间注入导演事件/指令）与 `POST /api/books/:bookId/simulations/:simId/resume`（处理 `simulation_paused` 决策或节拍步进），并在 `DirectorSimulationPanel.jsx` 提供交互式导演控制栏。
  3. **文风对齐散文渲染器（Prose Renderer）**：
     - 新增 `server/simulation/proseRenderer.js` 与 `POST /api/books/:bookId/simulations/:simId/render-prose`；
     - 复用本书 `style` 上下文与目标 `povCharacterId`/`sceneId`，将选定推演回合（含公开行动与仅限 POV 角色的私密心理）渲染为小说正文草稿；渲染结果默认以预览/候选草稿返回或创建/附加到草稿章节（遵守乐观锁，绝不覆盖锁定章节）。
- **验收标准**：
  - [x] 推演回合中角色 A 的 `private_thought` 持久化在 `simulation_turns` 且前端导演面板可见，但在构造角色 B 的下回合提示词时 100% 过滤，零跨角色私密泄漏；
  - [x] 作者可在推演暂停或运行中通过 `/director-note` 注入新指令并通过 `/resume` 继续执行，节拍表进度随 SSE 事件实时推送至 `chat-event-hub.js`；
  - [x] `/render-prose` 能基于推演记录与指定 POV 生成散文草稿，且仅包含 POV 角色的私密心理、不泄漏其他角色的 `private_thought`，不直接修改锁定章节或正典台账。

---

### 缺口 6：GraphRAG 规模瓶颈与长篇黄金评测集缺失

#### 现状与代码证据
- **GraphRAG 内存构图上限与无持久化增量缓存（`server/evidence/graphRag.js`）**：
  - 硬编码节点上限 `DEFAULT_MAX_NODES = 600`（第 11 行）与内存 LRU 上限 `MAX_GRAPH_CACHE_ENTRIES = 16`（第 15 行）；
  - `backboneCache` 仅为进程内 `Map`，进程重启即全部失效；
  - 缓存失效依赖全局 `getDbWriteEpoch()`（`total_changes()` + `PRAGMA data_version`）与全表聚合指纹 `computeBackboneFingerprint`（每次需扫描多张表统计 `COUNT/MAX/SUM`），任意单行写入（即便是不相干的实体或章节）都会触发写纪元变化并重新执行指纹校验，命中失效时需全量重建 `buildEntityBackbone`；
  - 当长篇小说达到 30–50+ 章、累计人物/世界实体/事件/线索/段落超过 600 节点时，后续节点会被 `addNode`（`graph.nodes.size >= maxNodes`）静默截断，导致中后期伏笔与实体无法进入 PPR 图谱召回。
- **缺失长篇黄金评测基准（`test/eval/` 不存在）**：
  - 仓库 `test/` 目录下不存在 `test/eval/` 目录及对应的长篇回归评测套件；
  - 当前测试以短合成夹具（1–3 章、数个实体）为主，缺乏 20–50 章规模长篇小说的自动化黄金数据集与量化指标门禁，无法持续度量：
    - 全本体抽取精确率/召回率/F1（Extraction F1）；
    - 一致性校验召回率与误报率（Consistency Recall / Precision）；
    - POV 视角隔离泄漏率（目标：0% POV leakage）；
    - 1,000+ 实体 / 50 章规模下的检索与构图延迟（P95 latency）。

#### 影响
- 在真正的长篇连载中（50+ 章、上千事件与实体），`DEFAULT_MAX_NODES = 600` 会使 GraphRAG 在中后期出现系统性「失忆截断」，且重启冷启动或频繁编辑时反复全量扫表构图导致检索延迟抖动；
- 缺少可复现的 `test/eval/` 黄金评测集，意味着每次调整 Prompt、检索权重、PPR 参数或抽取逻辑时，团队无法量化判断长篇质量是提升还是退化。

#### 目标设计与验收标准
- **目标架构**：
  1. **持久化增量图谱存储与子图裁剪**：
     - 在本地 `node:sqlite` 中新增持久化图谱邻接表（如 `graph_nodes`、`graph_edges`、`graph_meta`），通过事务内增量维护（按变更的 `book_id` + 实体/事件 ID 局部 upsert/delete）替代重启冷重建与全表扫描；
     - 查询阶段先由 FTS5/种子实体定位相关 2 跳候选子图（支持 1,000–5,000+ 全书图谱规模，按相关性动态扩展窗口而非硬截断前 600 个按 ID 排序的节点），再在有界子图上执行 Personalized PageRank，完整保留双时态有效性与 POV 过滤。
  2. **长篇黄金评测套件（`test/eval/`）**：
     - 独立构造（不含任何私有作品内容，遵守 `AGENTS.md` 夹具规范）20–50 章级合成长篇基准数据与标注真值（含道具转移、角色生死、伏笔回收、多 POV 秘密、刻意埋设的矛盾点）；
     - 提供可离线/可注入 mock 或指定评测模型运行的评测脚本（`npm run eval` 或 `node test/eval/run-eval.js`），输出结构化 JSON/Markdown 指标报告（Extraction F1、Consistency Recall/Precision、POV Leakage Rate、1,000+ 实体查询 P95 延迟）。
- **验收标准**：
  - [x] 在 1,000+ 实体、2,000+ 边、50 章合成测试库上，持久化增量图谱更新耗时 P95 < 50ms，多跳 GraphRAG 查询 P95 < 150ms，且不再因 600 节点硬上限静默丢弃后半本书实体（实测 50 章 / 1,604 节点（1,354 实体 + 250 段落）/ 4,159 边：实体入图率 **100.0%**，末章实体存在且多跳可召回；增量更新 P95 **8.13ms**；冷启动 PPR P95 **3.35ms**；热缓存 PPR P95 **4.16ms**；离线 `searchEvidence` P95 **113.86ms**）；
  - [x] `test/eval/` 可独立运行并输出可复现的评测报告：POV 隔离泄漏率严格为 `0%`（实测 `searchEvidence`、`assembleDetailed`、`verifyDisclosure` 三面合计 **0.0%** 泄漏，干净 POV 正文误报率 **0.0%**），Tier 1 确定性一致性校验对内置硬冲突召回率达到 `100%`（实测 Tier 1 Recall **100.0%** / 0 FP，Tier 2 Recall & 综合 Precision **100.0%**，全本体 Extraction Macro F1 **100.0%** mock 基线）；
  - [x] 评测夹具 100% 为独立合成数据，不引入外部服务依赖，不拖慢常规 `npm test` CI 耗时（通过 `npm run eval` 独立入口执行，每次在临时 `NOVEL_DB_FILE` 中运行并在 `finally` 中清理）。

---

### 缺口 7：蓝图文档缺少 Phase 5–7 路线图

#### 现状与代码证据
- `docs/world-model-blueprint.md` 当前结构仅覆盖已交付的 **Phase 1–4**（第 4 节至第 5 节的模块映射表与依赖图均止步于 Phase 4），未说明 Phase 4 之后面向长篇实战闭环的演进阶段划分与优先级。

#### 影响
- 后续迭代缺少统一的阶段坐标与前后置依赖视图，容易出现局部修补与目标漂移。

#### 目标设计与验收标准
- **目标架构**：在 `docs/world-model-blueprint.md` 的 Phase 4 之后新增「Phase 5–7 演进路线图」章节，明确 Phase 5（主写作链路融合与全本体自动抽取）、Phase 6（多对多关系图、声明式规则求值、事件溯源二阶心智与 BDI 导演/散文模拟管线）、Phase 7（GraphRAG 持久化增量扩展与 `test/eval/` 长篇黄金评测基准），并直接链接至本文档（`docs/world-model-gaps.md`）。
- **验收标准**：
  - [x] `docs/world-model-gaps.md` 已建立并经 `dev@e7c5f64` 源码核验；
  - [x] `docs/world-model-blueprint.md` 已补充 Phase 5–7 路线图并直链 `docs/world-model-gaps.md`，且 `test/world-model-docs-contract.test.js` 全部通过。

---

## 3. 串行迭代执行清单（Serial Iteration Plan）

> 后续每个迭代 PR 完成后，请同步更新下表对应步骤的状态标记（`[ ]` → `[x]`）并附上合并提交或 PR 编号，保持文档与 `dev` 分支同频。

| Step | 对应阶段 | 对应缺口 | 核心交付物 | 关键涉及模块 | 状态 |
|---|---|---|---|---|---|
| **Step 0** | 基线规划 | 缺口 7 | 核验 `dev@e7c5f64` 现状，创建 `docs/world-model-gaps.md` 并在 `docs/world-model-blueprint.md` 补充 Phase 5–7 路线图 | `docs/world-model-gaps.md`, `docs/world-model-blueprint.md` | `[x]` |
| **Step 1** | Phase 5 | 缺口 1 | 主写作链路（Chat/Agent/LLM/Context）与前端写作 UI 端到端接入 `sceneId`、`povCharacterId`/`viewerCharacterId`、`epistemicMode`、`branchId` | `server/routes/chat.js`, `server/routes/agent.js`, `server/llm.js`, `server/context/index.js`, `server/context/providers/scene.js`, `server/domain/narrativeScope.js`, `frontend/lib/chat-transport.js`, `frontend/components/AgentScopeBar.jsx`, `frontend/components/ChatPanel.jsx` | `[x]`（PR #49 / #50 + Wave 2 路由与工具贯通） |
| **Step 2** | Phase 5 | 缺口 2 | 全本体自动抽取升级：支持 `world_entity_state`、`thread_transition`、`plot_event` 及 `scenes`/`event_witnesses`/`character_beliefs`/`event_causal_edges` 候选提案与 World Studio 提案评审台 | `server/domain/chapterSummaryProposals.js`, `server/domain/proposals.js`, `server/domain/backfill.js`, `frontend/lib/world-model-api.js`, `frontend/lib/proposal-review.js`, `frontend/components/ProposalReviewWorkspace.jsx` | `[x]` |
| **Step 3** | Phase 6 | 缺口 3 | 新增 `world_entity_links` M2M 关系表/API/UI/GraphRAG/FTS5/锚点接入，并在 `customGuardEvaluator.js` + `worldRules.js` 实现安全的声明式 `custom_guard` 运行时求值器、统一规则校验与 Dry-Run 编辑器 | `server/migrations/042-world-entity-links.js`, `server/domain/worldEntities.js`, `server/domain/customGuardEvaluator.js`, `server/domain/worldRules.js`, `server/routes/world.js`, `server/evidence/graphRag.js`, `server/evidence/anchors.js`, `frontend/lib/world-model-api.js`, `frontend/lib/ontology-helpers.js`, `frontend/components/WorldOntologyPanel.jsx` | `[x]` |
| **Step 4** | Phase 6 | 缺口 4 | `character_beliefs` 全面事件溯源（迁移 `043-epistemic-ledger-and-tom.js`、`belief_update` 账本/重放/投影重建/分支隔离）、二阶心智理论（`belief_order = 2`、`about_character_id`、领域/API/`disclosureGate`/消费者）与升级版 `EpistemicInspectorPanel.jsx` 认知矩阵工作台及提案暂存治理 | `server/migrations/043-epistemic-ledger-and-tom.js`, `server/domain/epistemic.js`, `server/domain/disclosureGate.js`, `server/domain/proposals.js`, `server/domain/storyLedger.js`, `server/routes/epistemic.js`, `frontend/lib/world-model-api.js`, `frontend/components/EpistemicInspectorPanel.jsx`, `frontend/components/DirectorSimulationPanel.jsx` | `[x]` |
| **Step 5** | Phase 6 | 缺口 5 | 模拟引擎升级：持久化 BDI 心智与私密内心通道（`simulation_character_states`）、节拍表与运行中导演控制（`/intervene`、`/resume`、每回合 Critic 门控）、文风对齐散文渲染器与显式导出（`/render`、`/renders`、`/renders/:renderId/export`）及前端导演沙盘工作流 | `server/migrations/044-simulation-bdi-beats-renders.js`, `server/simulation/orchestrator.js`, `server/simulation/scratchpad.js`, `server/simulation/proseRenderer.js`, `server/routes/simulation.js`, `frontend/components/DirectorSimulationPanel.jsx`, `frontend/lib/world-model-api.js` | `[x]` |
| **Step 6** | Phase 7 | 缺口 6 | GraphRAG 本地 `node:sqlite` 持久化增量图谱缓存与动态子图扩展 + `test/eval/` 30–50 章长篇黄金评测集（Extraction F1 / Consistency / 0% POV Leakage / 1,000+ 实体延迟） | `server/migrations/045-persistent-graph-cache.js`, `server/evidence/graphIndex.js`, `server/evidence/graphRag.js`, `test/eval/`, `package.json` | `[x]` |
