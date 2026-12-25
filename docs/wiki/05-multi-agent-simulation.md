# 05. 多智能体推演与成稿管线

> 上一篇：[04. 认知隔离与心智理论](./04-epistemic-and-tom.md) · 返回主目录：[WorldNovel 技术 Wiki](./README.md) · 下一篇：[06. 检索与上下文工程](./06-retrieval-and-context.md)

## 模块概述

多智能体推演与成稿管线横跨 `server/simulation/` 与 `server/domain/`，将“作者设定世界规则与角色动机 → 多角色在沙盒中自主博弈演化 → 导演审阅与故事线规划 → 多视角散文成稿 → 双向事实验证 → 显式导出/提案晋升”打通为完整、可暂停、可分叉、可回放的工程闭环。

整个推演运行在独立的 `sim:session:<simId>`（及可选 `branch:write:<bookId>:<branchId>`）锁下，绝不占用书内写作锁 `book:write:<bookId>`，所有状态变更默认隔离在沙盒中，直至作者显式晋升（promote）或导出（export）。

---

## 多智能体推演与成稿全链路数据流

```text
  [1] 前置校验与世界配置
      worldbuildingSetup.js + worldbuildingValidator.js
      simulation_sessions (迁移 039 / 051 offscreen_enabled / 052 world-state 持久化列)
                      │
                      ▼
  [2] 回合编排主循环 (server/simulation/orchestrator.js + scratchpad.js)
      ┌─────────────────────────────────────────────────────────────────────────┐
      │ a) World Clock 推进 (worldClock.js: advanceClockTo / scheduled_events) │
      │ b) 离屏演化 (offscreenEngine.js: runOffscreenEvolution, 受 051 控制)   │
      │ c) BDI 角色决策输入编译 (decisionInput.js: compileCharacterDecisionInput│
      │      + POV 认知隔离 + 2nd-order ToM + BDI 心理状态与承诺)               │
      │ d) 角色发言与行动 -> disclosureGate 泄露拦截 -> actionAdjudicator 裁决  │
      │ e) 因果传播 (causalPropagation.js) + 信息传播 (epistemic_transmissions) │
      │ f) Beat Director / Critic 审查与干预 (pause / intervene / director-note)│
      │ g) 检查点 & 幂等账本 & LLM Cassette (simulationControl.js)              │
      └────────────────────────────────────┬────────────────────────────────────┘
                                           │
         ┌─────────────────────────────────┼──────────────────────────────────┐
         ▼                                 ▼                                  ▼
  [3] 故事线规划                    [4] 双视角散文渲染                [5] 双向事实验证与导出
  storylinePlanner.js              proseRenderer.js                 proseFactVerifier.js
  • planSimulationStoryline        • renderSimulationProse          • verifySimulationRenderProse
  • detectEvidenceGapsForBeats     • budgetedAiRunner.js            • computeProseContentHash
  • simulation_storylines          • MAX_PROSE_CONTINUATIONS        • VALID_MODALITIES
                                   • simulation_renders             • exportSimulationRender
```

---

## 核心子系统详解

### 1. BDI 角色建模与决策输入（`decisionInput.js`, `worldbuildingSetup.js`, `worldbuildingValidator.js`）
- **世界观角色设定（迁移 `046`）**：`character_worldbuilding_profiles`、`character_mental_states`、`character_commitments`、`character_plan_revisions` 为每个角色维护信念（Beliefs）、欲望（Desires）与意图/承诺（Intentions）。
- **决策输入编译（`server/simulation/decisionInput.js`）**：`compileCharacterDecisionInput` 在 `MAX_DECISION_INPUT_BYTES` 字节上限内，严格按该角色的 POV 视角、二阶 ToM 归因（`ATTRIBUTED_STATUS_LABELS`）与 BDI 块（`formatBdiBlock`）组装系统提示词（`buildCharacterSystemPrompt`）。
- **反事实对比（`runCounterfactualDiff` / `diffDecisionInputs`）**：支持修改单一初始条件（如秘密知晓状态或信任度），量化对比角色决策签名差异并记录至 `simulation_counterfactual_diffs`。

### 2. 节拍导演、Critic 干预与会话控制（`orchestrator.js`, `scratchpad.js`, `simulationControl.js`）
- **沙盒草稿本（`server/simulation/scratchpad.js`）**：`createScratchpad` 在内存中维护当前推演会话的临时状态增量、角色 BDI 轨迹与待晋升提案，避免未确认推演污染主线台账。
- **导演与 Critic 干预**：`orchestrator.js` 支持每回合由 Beat Director / Critic 评估戏剧张力、目标推进度与违规风险，并向作者暴露实时 SSE 流（`GET /:bookId/simulations/:simId/stream`）及控制接口：
  - `pauseSimulation` / `resumeSimulation` / `cancelSimulation`
  - `interveneSimulation` / `director-note`（中途注入导演指令）
  - `branchSimulationFromCheckpoint`（从任意检查点 `simulation_checkpoints` 分叉新分支）
  - `replaySimulationFromCassette`（基于 `simulation_llm_cassettes` 录制内容确定性回放并 `compareReplayTrajectories`）
- **幂等与断点恢复（`server/domain/simulationControl.js`）**：通过 `simulation_action_ledger`（`hasCompletedAction` / `recordActionOnce`）与 `simulation_checkpoints` 确保中断恢复后不重复执行已结算动作；服务异常重启时由 `recoverInterruptedSimulations(db)` 自动将 `running` 会话转为 `paused`。

### 3. 世界时钟、动作裁决与因果传播（`worldClock.js`, `actionAdjudicator.js`, `causalPropagation.js`）
- **世界时钟（`server/domain/worldClock.js`，迁移 `047`）**：在 `world_clocks` 维护故事内时间线状态（`pauseWorldClock` / `resumeWorldClock` / `advanceClockTo` / `previewTimeSkip`），并在 `scheduled_events` / `scheduled_event_runs` 管理定时触发事件与前置条件评估（`evaluatePreconditions`）。
- **动作裁决器（`server/domain/actionAdjudicator.js`）**：`adjudicateTurnActions` 结合 `worldRules.js`、`customGuardEvaluator.js` 与实体数值资源对角色动作进行规则裁决，生成 `action_execution_snapshots` 快照并支持 `replayConfirmedActions`。
- **级联因果传播（`server/domain/causalPropagation.js`）**：`propagateFromEvent` 根据后果规则沿图谱展开多跳因果传播，记录至 `causal_propagation_runs`，支持 `pause` / `resume` / `cancel` 人工介入。

### 4. 社会信息传播与离屏演化（`offscreenEngine.js` & `epistemic.js`）
- **离屏演化引擎（`server/domain/offscreenEngine.js`，迁移 `048`）**：当角色不在当前主角场景时，按 `actor_evolution_profiles` 的重要度层级（`IMPORTANCE_TIERS` / `DEFAULT_TIER_POLICY`）与水位线（`offscreen_watermarks`）在后台推进其目标行动，产出 `offscreen_events` 与可被主角后续发现的 `offscreen_clues`（`discoverOffscreenClues`）。支持 `compareOffscreenEvolution` 对比开启/关闭离屏演化的世界差异。

### 5. `offscreen_enabled` 与世界状态持久化（迁移 `051` & `052`）
为确保“中断 → v5 备份 → 删除 → 恢复 → 续跑”与原生连续运行严格等价：
- **迁移 `051-simulation-offscreen-enabled.js`**：向 `simulation_sessions` 添加可空 `offscreen_enabled INTEGER` 列（历史行 `NULL` 还原为 `true`，新会话显式持久化 `0` 或 `1`）。
- **迁移 `052-simulation-world-state-persistence.js`**：向 `simulation_sessions` 添加 `start_world_day`、`days_per_turn`、`protagonist_id`、`protagonist_location_id`、`present_character_ids_json` 五列，使跨重启/跨备份恢复后的世界时钟步进与在场角色判定完全一致。

### 6. 故事线规划、散文渲染与双向事实验证（`storylinePlanner.js`, `proseRenderer.js`, `proseFactVerifier.js`）
- **故事线规划（`server/simulation/storylinePlanner.js`，迁移 `049`）**：`planSimulationStoryline` 将推演回合编排为结构化节拍表（`simulation_storylines`），并用 `detectEvidenceGapsForBeats` 检测缺少台账证据支撑的节拍。
- **散文渲染（`server/simulation/proseRenderer.js`，迁移 `044`）**：`renderSimulationProse` 通过 `budgetedAiRunner.js` 执行受预算约束的多视角散文生成（支持自动续写 `MAX_PROSE_CONTINUATIONS`、拒绝裸 JSON 输出 `looksLikeRawJsonPayload`），落盘至 `simulation_renders`。
- **双向事实验证（`server/simulation/proseFactVerifier.js`，迁移 `049`）**：`verifySimulationRenderProse` 对渲染正文计算 `computeProseContentHash`，区分情态类别（`VALID_MODALITIES` / `EXEMPT_MODALITIES`），同时验证**正向支撑（正文中每个事实主张是否被推演事件/台账支持）**与**反向覆盖（关键推演事实是否遗漏或歪曲）**，结果存入 `simulation_render_verifications`，校验通过后方可显式导出至章节（`exportSimulationRender`）。

---

## 核心文件映射表

| 文件路径 | 核心导出符号 | 职责说明 |
| --- | --- | --- |
| `server/simulation/orchestrator.js` | `startSimulation`, `runSimulation`, `pauseSimulation`, `resumeSimulation`, `interveneSimulation`, `promoteSimulationProposals`, `branchSimulationFromCheckpoint`, `replaySimulationFromCassette` | 多智能体推演会话编排、SSE 订阅、控制与晋升 |
| `server/simulation/decisionInput.js` | `compileCharacterDecisionInput`, `buildCharacterSystemPrompt`, `diffDecisionInputs`, `runCounterfactualDiff` | POV 隔离的 BDI 决策输入编译与反事实差异分析 |
| `server/simulation/scratchpad.js` | `createScratchpad` | 推演沙盒内存状态与增量暂存 |
| `server/simulation/storylinePlanner.js` | `planSimulationStoryline`, `detectEvidenceGapsForBeats`, `updateSimulationStoryline` | 推演回合到结构化节拍的故事线规划 |
| `server/simulation/proseRenderer.js` | `renderSimulationProse`, `exportSimulationRender`, `rejectSimulationRender` | 受预算控制的多视角散文渲染与显式导出 |
| `server/simulation/proseFactVerifier.js` | `verifySimulationRenderProse`, `computeProseContentHash`, `listRenderVerifications` | 渲染正文双向事实验证与内容哈希绑定 |
| `server/simulation/budgetedAiRunner.js` | `runBudgetedGenerateText`, `resolveInputTokenBudget`, `extractAiUsage` | 推演管线统一预算化 AI SDK 执行器 |
| `server/domain/worldClock.js` | `getWorldClock`, `advanceClockTo`, `scheduleEvent`, `previewTimeSkip` | 世界时钟与定时事件调度 |
| `server/domain/actionAdjudicator.js` | `adjudicateTurnActions`, `captureExecutionSnapshot`, `replayConfirmedActions` | 回合动作规则裁决与快照回放 |
| `server/domain/causalPropagation.js` | `propagateFromEvent`, `pausePropagationRun`, `resumePropagationRun` | 后果规则多跳级联因果传播 |
| `server/domain/offscreenEngine.js` | `runOffscreenEvolution`, `discoverOffscreenClues`, `compareOffscreenEvolution` | 离屏角色后台演化与线索投放发现 |
| `server/domain/simulationControl.js` | `saveSimulationCheckpoint`, `recordActionOnce`, `recordLlmCassette`, `recoverInterruptedSimulations` | 检查点、幂等动作账本、LLM 录播与重启恢复 |

---

## 关键 API 端点

- **推演全生命周期（`server/routes/simulation.js`，30 个端点）**：
  - 校验与预览：`POST /:bookId/simulations/validate-setup`、`POST /preview-input`、`POST /diff-inputs`、`POST /counterfactual-diff`
  - 运行与控制：`POST/GET /:bookId/simulations`、`GET /:simId/stream`、`POST /:simId/pause|resume|cancel|intervene|director-note|branch|replay|promote|reject`、`GET /:simId/checkpoints|diff|decision-inputs`
  - 故事线、渲染与验证：`POST/GET /:simId/storylines`、`POST /:simId/render-prose`、`POST /:simId/renders/:renderId/verify`、`POST /:simId/renders/:renderId/export`
- **离屏演化（`server/routes/offscreen.js`）**：`GET/PUT /:bookId/offscreen/profiles`、`POST /offscreen/run`、`POST /offscreen/discover`、`GET /offscreen/watermarks|events|clues`、`POST /offscreen/compare`
- **时钟、裁决与因果传播（`server/routes/ledger.js`）**：`GET/PUT /:bookId/clock`、`POST /clock/advance|pause|resume|preview-skip`、`GET/POST /scheduled-events`、`POST /adjudicate`、`GET /causal-propagation/runs`

---

## 相关页面

- [04. 认知隔离与心智理论](./04-epistemic-and-tom.md)
- [06. 检索与上下文工程](./06-retrieval-and-context.md)
- [07. 章节自动抽取与备份恢复](./07-extraction-and-backup.md)
- [08. 评测、严格验收与 CI/CD](./08-eval-acceptance-and-ci.md)
