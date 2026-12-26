# 第 05 章：多智能体推演引擎

> **核心源码锚点**：`server/simulation/orchestrator.js` · `server/simulation/decisionInput.js` · `server/simulation/storylinePlanner.js` · `server/simulation/proseRenderer.js` · `server/simulation/proseFactVerifier.js` · `server/simulation/scratchpad.js` · `server/simulation/budgetedAiRunner.js` · `server/domain/mentalState.js` · `server/domain/worldClock.js` · `server/domain/actionAdjudicator.js` · `server/domain/offscreenEngine.js` · `server/routes/simulation.js` · `server/routes/offscreen.js`

---

## 1. 推演引擎定位：从「写故事」到「让世界运转后采集故事」

在 WorldNovel 中，多智能体推演引擎（`server/simulation/`）并不是简单的多角色聊天室，而是一个**由世界时钟驱动、受确定性规则裁决、严格认知隔离、支持长程断点续跑与反事实对比**的叙事沙盒：

- 支持最长 `MAX_TURNS = 365` 回合 / `MAX_HORIZON_DAYS = 365` 天的长程演化；
- 支持三种回放模式 `VALID_REPLAY_MODES = Set(['live', 'record', 'replay'])`，通过 `simulation_llm_cassettes` 实现确定性卡带录制与零费用重放；
- 所有推演中间态（`simulation_sessions`、`simulation_turns`、`simulation_checkpoints`、`simulation_action_ledger`）均持久化于 SQLite，中断或 v5 备份恢复后可幂等续跑。

---

## 2. BDI 角色心智与决策输入编译（`mentalState.js` & `decisionInput.js`）

### 2.1 事件溯源 BDI 心智状态（`server/domain/mentalState.js`）

迁移 `046` 为角色引入完整的 BDI（Belief-Desire-Intention）数据模型，并与正典账本绑定投影校验和：

```js
// server/domain/mentalState.js
const MENTAL_KINDS = new Set(['goal', 'plan', 'emotion']);
const MENTAL_STATUSES = new Set(['active', 'completed', 'expired', 'abandoned', 'superseded']);
const COMMITMENT_STATUSES = new Set(['active', 'fulfilled', 'broken', 'expired', 'abandoned']);
const PLAN_DECISIONS = new Set(['continue', 'adjust', 'abandon', 'complete']);
const TARGET_TYPES = new Set(['mental_state', 'commitment', 'plan_revision']);
```

- **三张核心表**：`character_mental_states`（目标/计划/情绪）、`character_commitments`（带期限的承诺与契约）、`character_plan_revisions`（计划修订决策审计）。
- **核心接口**：`normalizeMentalStateChange`、`applyMentalStateProjectionInTransaction`、`rebuildMentalStateProjectionInternal`、`replayCharacterMentalState`、`mentalStateChecksum`。
- **主动模式（Proactive Mode）**：当推演以 `proactiveMode: true` 且空 `premise` 启动时，角色行动完全由 `character_decision_profiles.goals_json` 与 `character_mental_states` 中的未完成目标/承诺自发驱动，而非依赖主持人硬塞剧情前提。

### 2.2 角色决策输入编译与反事实对比（`server/simulation/decisionInput.js`）

每回合调用角色 LLM 前，`compileCharacterDecisionInput` 为单个角色组装**字节受限（`MAX_DECISION_INPUT_BYTES = 32 * 1024`）且严格视角隔离**的决策输入快照：
1. 调用 `epistemic.getViewerEpistemicState` 仅注入该角色已知事实与二阶 ToM 认知；
2. 通过 `formatBdiBlock` 格式化当前活跃目标、计划、情绪与未履约承诺；
3. 截取最近 `CHAR_HISTORY_RECENT_TURNS = 6` 轮的受控历史（`buildBoundedCharacterHistory`），杜绝输入无限膨胀；
4. 持久化快照供 `GET /:bookId/simulations/:simId/decision-inputs`、`diffDecisionInputs` 与 `runCounterfactualDiff` 做单变量反事实对比（验证除控制变量外其余输入 100% 一致）。

---

## 3. 导演节拍、角色双通道输出与 Critic 干预循环（`orchestrator.js`）

`server/simulation/orchestrator.js`（6,095 行）是推演主循环中枢，单回合执行如下状态机：

```text
[World Clock 推进 & Scheduled Events 触发]
          │
          ▼
[Offscreen Engine 幕后角色演化 (若 offscreen_enabled=1)]
          │
          ▼
[角色智能体并行/分步决策] ──> parseCharacterDualChannelOutput (inner_thought + public_action + action_intent + plan_decision)
          │                      └──> disclosureGate 门禁核查 (违规重写 / REDACTED_ACTION_TEXT)
          ▼
[Action Adjudicator 确定性动作裁决] ──> worldRules 校验 + 资源/位置/状态落账 + 快照留存
          │                               └──> 若 blocked，最多重试 DEFAULT_MAX_BLOCKED_RETRIES=2 (上限 5)
          ▼
[GM 主持人结算 & Beat Sheet 节拍校验] ──> parseGmActionOutcomes / parseBeatVerdict
          │                                  └──> 观察文本经 disclosureGate 脱敏 (REDACTED_OBSERVATION_TEXT)
          ▼
[Critic 评论家审校] ──> VALID_CRITIC_ACTIONS:
          │               ├── 'approve'          -> 落盘 simulation_turns & simulation_checkpoints
          │               ├── 'steer_next_turn'  -> 注入导演引导指令到下一回合
          │               ├── 'retry_turn'       -> 回滚重试本回合（默认最多 DEFAULT_MAX_TURN_RETRIES=1，上限 3）
          │               └── 'pause_for_author' -> 暂停会话等待作者人工干预 (/intervene, /director-note, /resume)
          ▼
[社交传播 epistemic_transmissions & 因果传播 causalPropagation]
```

- **实时流式推送与会话管理**：通过 `POST /:bookId/simulations`（返回 `202` 异步启动）与 `GET /:bookId/simulations/:simId/stream`（SSE）向前端 `DirectorSimulationPanel.jsx` 推送回合事件；内存会话带 TTL（`DEFAULT_SESSION_TTL_MS = 30 min`）与容量上限（`DEFAULT_MAX_CACHED_SESSIONS = 100`）。
- **检查点与工作区隔离**：通过 `listSimulationCheckpoints`、`getSimulationDiff`、`rejectSimulationDeltas`、`branchSimulationFromCheckpoint` 与 `promoteSimulationProposals`，作者可以随时拒绝某段推演、从任意检查点拉出反事实分支，或将推演成果晋升为正式提案。

---

## 4. 世界时钟、动作裁决与幕后演化

### 4.1 世界时钟与定时日程（`server/domain/worldClock.js`）
- 维护书级/分支级时间坐标（`world_clocks`，状态 `CLOCK_STATUSES = Set(['running', 'paused'])`）与未来日程队列（`scheduled_events`，状态 `pending`/`triggered`/`rescheduled`/`cancelled`/`invalidated`）。
- `advanceClockTo(bookId, targetTime, opts)`：按时间序逐步触发到期的日程事件（默认单次上限 `DEFAULT_MAX_STEPS = 500`），每次触发前通过 `evaluatePreconditions` 检查前置世界状态；`previewTimeSkip`（默认上限 `200` 步）支持只读预览快进后果而不修改数据库。
- `getWorldClock` 在未初始化时返回 `{ current_story_time: 0, persisted: false }`，避免未落盘的 `0` 误过滤正时间事件。

### 4.2 确定性动作裁决与回放（`server/domain/actionAdjudicator.js`）
- `adjudicateTurnActions`：接收角色 `action_intent.changes`，逐项校验 `state_field_definitions`（不存在或未启用则拒绝并返回 `STATE_FIELD_NOT_FOUND`）、`worldEntities.normalizeEntityStateChange`（实体与资源字段）以及 `worldRules.validateEventRules`。
- `captureExecutionSnapshot` & `replayConfirmedActions`：将裁决前后状态快照写入 `action_execution_snapshots`，支持确定性重放验证。

### 4.3 幕后角色自主演化（`server/domain/offscreenEngine.js`）
- 针对当前场景未出场的角色或阵营（`ACTOR_TYPES = Set(['character', 'faction'])`），按重要性分级（`IMPORTANCE_TIERS = Set(['primary', 'secondary', 'background'])`）配置 `actor_evolution_profiles`。
- `runOffscreenEvolution`：在世界时钟推进期间为幕后角色独立推进目标与行动，生成 `offscreen_events`（可见性 `hidden`/`clue_only`/`public`）与可被主角后续发现的 `offscreen_clues`，并用 `offscreen_watermarks` 保证不重复演化。
- `discoverOffscreenClues`：当主角到达特定地点时将相关 `offscreen_clues` 转化为目击/信念事件，实现「离场角色并非冻结，归来时已有独立经历与痕迹」。

---

## 5. 故事线规划、双视角渲染与双向事实核验

推演完成后，系统并不是直接把原始 JSON 丢给读者，而是通过迁移 `049` 引入的三段式文学化管线输出可发布正文：

1. **故事线规划（`server/simulation/storylinePlanner.js`）**：
   - `planSimulationStoryline`：从多回合推演日志中识别转折点（`TURNING_POINT_KEYWORDS`）、冲突（`CONFLICT_KEYWORDS`）、伏笔（`FORESHADOW_KEYWORDS`）并压缩例行流水账（`ROUTINE_KEYWORDS`），生成结构化节拍大纲落库 `simulation_storylines`；同时通过 `detectEvidenceGapsForBeats` 标出缺乏事件支撑的节拍缺口。
2. **双视角正文渲染（`server/simulation/proseRenderer.js`）**：
   - `renderSimulationProse`：基于指定故事线与目标 **POV 视角角色**渲染文学正文，严格限定仅使用该视角角色可见的事实与体验；支持超长章节自动续写（`MAX_PROSE_CONTINUATIONS = 3`）并拒绝原始 JSON 泄漏输出（`looksLikeRawJsonPayload`），结果存入 `simulation_renders`。
3. **导出前双向事实核验（`server/simulation/proseFactVerifier.js`）**：
   - `verifySimulationRenderProse`：计算渲染正文哈希（`computeProseContentHash`），执行**双向核验**：
     - **正向核验（Claim Support）**：抽取正文原子陈述，区分豁免模态（`EXEMPT_MODALITIES`：比喻、传闻、伪信念、内心独白）与客观陈述，校验客观陈述是否得到推演账本支撑且无状态矛盾（`STATE_CONFLICT_PAIRS`）。
     - **反向覆盖（Key Event Coverage）**：校验故事线中的关键事件（`KEY_EVENT_SIGNAL_RE`）是否被正文完整覆盖而未遗漏。
     - **视角零泄露检查**：校验正文未泄露该 POV 角色未知的受控秘密。
   - **强门禁导出**：`exportSimulationRender`（`POST /:bookId/simulations/:simId/renders/:renderId/export`，支持 `VALID_EXPORT_MODES = Set(['new_chapter', 'append_chapter', 'scene_only'])`）在缺乏最新通过的 `simulation_render_verifications` 记录时会直接返回 `409` 拒绝导出。

---

## 6. 本章小结与延伸阅读

- **核心收获**：多智能体推演引擎把 BDI 心智、世界时钟、动作裁决、Critic 审校、幕后演化、故事线压缩、双视角渲染与双向事实核验串成了一条可暂停、可回放、可分支、可审计的工业级叙事流水线。
- **下一章**：进入 [第 06 章：混合检索与 Token 预算工程](./06-hybrid-retrieval-and-token-budget.md)，深入持久化 GraphRAG + CSR PPR、CJK FTS5、12 Provider 编排与 Wave 1–3 Token 预算控制。
