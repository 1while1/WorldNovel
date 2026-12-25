# 04. 认知隔离与心智理论 (Epistemic & ToM)

> 上一篇：[03. 世界模型核心引擎](./03-world-model-engine.md) · 返回主目录：[WorldNovel 技术 Wiki](./README.md) · 下一篇：[05. 多智能体推演与成稿管线](./05-multi-agent-simulation.md)

## 模块概述

长篇小说创作与多智能体推演中最常见的崩溃是**全知视角剧透（Omniscient Leak）**——角色说出了自己尚未目击的秘密，或违背了当前持有的错误信念。WorldNovel 在 `server/domain/epistemic.js`、`narrativeScope.js`、`mentalState.js` 与 `disclosureGate.js` 中实现了完整的**认知隔离与二阶心智理论（Second-Order Theory of Mind, ToM）体系**。

整个认知层同样遵循**事件溯源架构**：见证关系（`event_witnesses`）、一阶信念与二阶信念（`character_beliefs`）及社会信息传播（`epistemic_transmissions`）均可随故事时间回放、版本化取代，并在检索、提示词组装与成稿输出三道防线上严格拦截秘密泄露。

---

## 认知隔离与泄露门控数据流

```text
  story_events + story_event_changes (epistemic / witness / mental_state 变更)
        │
        ├──> event_witnesses (谁目击了哪条事件, role & visibility)
        ├──> character_beliefs (双时态版本化信念, 支持 1st-order & 2nd-order ToM)
        │      • status: known / suspected / false_belief / unaware / concealed ...
        │      • supersedes_belief_id / superseded_by / salience / decay
        └──> epistemic_transmissions (传播来源、失真类型 distortion_type、采信结果)
                      │
        ┌─────────────┴──────────────────────────────┐
        ▼                                            ▼
  narrativeScope.js (前置视角投影)             disclosureGate.js (后置泄露门控)
  • epistemicMode: 'omniscient' | 'pov'       • collectGatedSecrets(viewer, listeners)
  • chapterClause + branchOverlay             • Stage 1: checkDeterministic (关键词/短语/实体对)
  • isEventVisibleToViewer                    • Stage 2: runLlmSemanticCheck (4 类违规判定)
  • isRelationVisibleToViewer                 • gateAndRewrite (安全反馈重写闭环)
  • 驱动 GraphRAG / FTS5 / Context / BDI
```

---

## 核心机制详解

### 1. 事件溯源 `character_beliefs` 与 `event_witnesses`（`server/domain/epistemic.js`）
- **演进历程**：
  - 迁移 `037-epistemic-beliefs.js`：引入 `event_witnesses` 与 `character_beliefs`。
  - 迁移 `040-temporal-belief-versioning.js`：为 `character_beliefs` 引入双时态版本化，支持同一主题随故事推进产生信念演化而非原地覆盖。
  - 迁移 `043-epistemic-ledger-and-tom.js`：将信念与见证正式接入事件溯源台账（`story_event_changes` / `event_proposal_changes` / `projection_watermarks`），并支持二阶 ToM 归因信念。
  - 迁移 `048-social-propagation-offscreen-longrun.js`：新增 `epistemic_transmissions` 传播表，并在 `character_beliefs` 增加传播链路、显著度（salience）与衰减（decay）支持。
- **核心投影逻辑**：`applyBeliefProjectionInTransaction`、`rebuildBeliefProjectionInternal`、`rebuildWitnessProjectionInternal` 与 `resolveActiveBeliefs` 按章节叙事序与故事时间序重放，确保任何更正或撤回都能确定性重建角色当时的认知快照。

### 2. 二阶心智理论（Second-Order ToM）与信息传播
- **二阶信念建模**：不仅记录“角色 A 知道/误信事实 X”，还记录“角色 A 认为角色 B 对事实 X 持何种认知状态”（`GET/POST /api/books/:bookId/epistemic/second-order`）。
- **认知鸿沟与戏剧反讽**：
  - `GET /epistemic/gaps`：计算目标角色集合之间的知识不对称差集。
  - `GET /epistemic/dramatic-irony`：识别读者/全知台账已知但特定视角角色尚未知晓或持有 `false_belief` 的高张力冲突点。
  - `POST /epistemic/reveal`：显式记录秘密揭露事件，驱动受众信念状态跃迁。
- **社会信息传播与失真（`epistemic_transmissions`）**：支持记录口耳相传、密信、偷听等 `TRANSMISSION_SOURCE_TYPES`，结合角色间定向信任度（`GET/PUT /api/books/:bookId/relations/trust`）计算采信结果（`ADOPTION_OUTCOMES`）与信息失真（`DISTORTION_TYPES`），并支持传播链追溯（`/transmissions/:transmissionId/chain`）、消融实验（`/transmissions/ablation`）、信念纠偏（`/beliefs/correct`）与显著度衰减（`/beliefs/salience`、`/beliefs/decay`）。

### 3. POV 真相投影与心理状态（`narrativeScope.js` & `mentalState.js`）
- **`server/domain/narrativeScope.js`**：全系统统一的视角作用域解析器。根据 `bookId`、当前章节、`viewerCharacterId`、`epistemicMode`（`pov` 或 `omniscient`）、`storyTimeOrder` 与 `branchId`，生成受限的 `allowedIdSet`、`chapterClause` 与分支叠加视图，直接约束：
  - 混合检索（`server/evidence/search.js`、`ftsIndex.js`、`graphRag.js`）
  - 写作上下文组装（`server/context/providers/`）
  - 推演角色决策输入（`server/simulation/decisionInput.js`）
- **`server/domain/mentalState.js`（迁移 `046`）**：事件溯源管理角色的动态心理状态（`character_mental_states`）、时间约束承诺（`character_commitments`）与计划修订（`character_plan_revisions`），保证角色动机与认知状态一致。

### 4. `disclosureGate` 双层泄露门控（`server/domain/disclosureGate.js`）
在推演角色发言或文本生成落盘前，`verifyDisclosure` / `gateAndRewrite` 执行**确定性 + LLM 语义**双层校验，覆盖 4 类严格违规类型（`VIOLATION_TYPES`）：

| 违规类型 | 含义说明 |
| --- | --- |
| `first_order_leak` | 视角角色泄露或暗示了 `gated_secrets` 中自己尚未知晓的秘密 |
| `interlocutor_concealment` | 说话者向不知情听众（`listenerCharacterIds`）泄露了按意图应隐瞒的事实 |
| `premature_shared_knowledge` | 说话者过早预设听众已共享某项尚未传达的知识 |
| `false_belief_contradiction` | 发言内容违背了说话者当前坚信的 `false_belief` |

- **Stage 1（`checkDeterministic`）**：提取秘密关键词（`secret_keywords`）、信念短语（`extractPhrases`）及关联事件/关系实体对，零延迟拦截显性泄露。
- **Stage 2（`runLlmSemanticCheck`）**：在 `DISCLOSURE_OUTPUT_FLOOR = 2048` / `DISCLOSURE_RETRY_OUTPUT_FLOOR = 4096` 预算下，调用 LLM 语义审查器核查隐晦暗示与二阶 ToM 违背；若检测到违规，`gateAndRewrite` 构造 `buildSafeRewriteFeedback` 驱动安全重写。

---

## 核心文件映射表

| 文件路径 | 核心导出符号 | 职责说明 |
| --- | --- | --- |
| `server/domain/epistemic.js` | `resolveActiveBeliefs`, `applyBeliefProjectionInTransaction`, `recordWitnessViaLedger`, `getViewerEpistemicState` | 事件溯源信念/见证投影、二阶 ToM、信息传播与显著度衰减 |
| `server/domain/disclosureGate.js` | `VIOLATION_TYPES`, `collectGatedSecrets`, `checkDeterministic`, `runLlmSemanticCheck`, `verifyDisclosure`, `gateAndRewrite` | 一阶/二阶认知泄露双层门控与安全重写 |
| `server/domain/narrativeScope.js` | `narrativeScope`, `allowsHit`, `resolveBranchOverlay`, `parseAndValidateScopeParams`, `containsSecretKeyword` | 全局 POV / 分支 / 故事时间作用域解析与命中过滤 |
| `server/domain/mentalState.js` | `applyMentalStateProjectionInTransaction`, `replayCharacterMentalState`, `mentalStateChecksum` | 角色心理状态、承诺与计划修订投影 |
| `server/domain/relations.js` | `getDirectionalTrust`, `setDirectionalTrust`, `recordRelationChange` | 角色关系与定向信任度（驱动信息采信与传播） |
| `server/routes/epistemic.js` | Express Router（22 个端点） | 认知矩阵、见证、信念、二阶 ToM、传播链、泄露检查与衰减接口 |

---

## 关键 API 端点（`server/routes/epistemic.js`）

- **认知矩阵与见证**：`GET /:bookId/epistemic/matrix`、`GET/POST /:bookId/epistemic/witnesses`、`DELETE /:bookId/epistemic/witnesses/:witnessId`
- **一阶信念与历史**：`GET/POST/PUT /:bookId/epistemic/beliefs`、`GET /:bookId/epistemic/beliefs/history`、`DELETE /:bookId/epistemic/beliefs/:beliefId`、`POST /:bookId/epistemic/beliefs/correct`
- **二阶 ToM 与戏剧反讽**：`GET/POST /:bookId/epistemic/second-order`、`GET /:bookId/epistemic/gaps`、`GET /:bookId/epistemic/dramatic-irony`、`POST /:bookId/epistemic/reveal`
- **泄露检查与传播链**：`POST /:bookId/epistemic/disclosure-check`、`GET/POST /:bookId/epistemic/transmissions`、`GET /:bookId/epistemic/transmissions/:transmissionId/chain`、`POST /:bookId/epistemic/transmissions/ablation`
- **显著度与衰减**：`GET /:bookId/epistemic/beliefs/salience`、`POST /:bookId/epistemic/beliefs/decay`

---

## 相关页面

- [03. 世界模型核心引擎](./03-world-model-engine.md)
- [05. 多智能体推演与成稿管线](./05-multi-agent-simulation.md)
- [06. 检索与上下文工程](./06-retrieval-and-context.md)
- [08. 评测、严格验收与 CI/CD](./08-eval-acceptance-and-ci.md)
