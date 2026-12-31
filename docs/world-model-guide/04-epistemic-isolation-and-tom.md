# 第 04 章：事件溯源认知隔离与二阶心智理论

> **核心源码锚点**：`server/domain/epistemic.js` · `server/domain/disclosureGate.js` · `server/domain/narrativeScope.js` · `server/migrations/037-epistemic-beliefs.js` · `server/migrations/040-temporal-belief-versioning.js` · `server/migrations/043-epistemic-ledger-and-tom.js` · `server/migrations/048-social-propagation-offscreen-longrun.js` · `server/routes/epistemic.js`

---

## 1. 为什么必须建立「事件溯源」的认知隔离？

在长篇悬疑、权谋或群像小说中，**「客观事实」与「角色主观认知」天然分离**：
- 事实 F（例如「暗礁航道已被封锁」或「某人实为内应」）在客观世界中已发生；
- 角色 A 亲眼目击了事件，因此 `known`；
- 角色 B 从未在场，因此 `unknown`；
- 角色 C 听信了角色 A 故意放出的假消息，持有 `false_belief`；
- 角色 A 还推测「角色 B 并不知情」（二阶心智理论 `2nd-order ToM`）。

如果仅把全部事实堆进 LLM 提示词并写一句「请不要让 B 知道这个秘密」，LLM 极易在潜意识措辞、动机推理或对话细节中发生**全知视角泄露（Omniscient / POV Leakage）**。WorldNovel 通过 `epistemic.js` + `disclosureGate.js` 构建了从**数据存储 → 视图裁剪 → 生成核验 → 自动脱敏重写**的四层硬防线。

---

## 2. 事件溯源认知账本（`epistemic.js`）

经过迁移 `037`（初版信念表）、`040`（时态版本化）、`043`（升级为事件溯源账本与二阶 ToM）和 `048`（引入社交传播 `epistemic_transmissions`），认知层与正典账本彻底同构。

### 2.1 三张核心数据表与关键索引

| 数据表 | 核心职责 | 关键字段与索引（`043` / `048`） |
|---|---|---|
| `event_witnesses` | 记录「谁以何种角色目击了哪条事件」 | `book_id`, `event_id`, `character_id`, `witness_role`（如 `direct`、`heard` 等）, `visibility`；由 `recordWitnessViaLedger` / `rebuildWitnessProjectionInternal` 与正典事件同步投影 |
| `character_beliefs` | 记录一阶信念与二阶 ToM 信念及其版本演进 | `book_id`, `character_id`, `about_character_id`（NULL = 一阶信念，非 NULL = 二阶 ToM）, `fact_key`, `belief_status`, `confidence`, `salience`, `source_event_id`, `supersedes_belief_id`, `superseded_by`, `branch_id`, `transmission_id`；8 个复合索引覆盖 `book_char_status`、`temporal`、`tom_lookup`、`branch`、`current`、`transmission` |
| `epistemic_transmissions` (`048`) | 记录角色间的知识传递链、信任度采纳与失真 | `book_id`, `fact_key`, `speaker_character_id`, `listener_character_id`, `source_type`（`TRANSMISSION_SOURCE_TYPES`）, `distortion_type`（`DISTORTION_TYPES`）, `adoption_outcome`（`ADOPTION_OUTCOMES`）, `source_transmission_id`（溯源多跳传谣链） |

### 2.2 事件溯源写入与确定性重放

在 `server/domain/epistemic.js` 中，所有信念与目击变更均遵循 `story_events` 投影模型：
- `commitBeliefViaLedger` / `upsertBelief` / `deleteBeliefViaLedger`：将 `belief_update` 写入 `story_event_changes`，并在事务内调用 `applyBeliefProjectionInTransaction` 更新 `character_beliefs` 与水位线 `updateBeliefWatermark`。
- `resolveActiveBeliefs` & `computeExpectedBeliefs` & `rebuildBeliefProjectionInternal`：按 `CHRONOLOGICAL_ORDER_SQL` 与 `compareBeliefReplayRows` 确定性重放任意时间点（As-Of）或分支的活跃信念集，并支持 `listBeliefHistory` / `getBeliefHistory` 审计演进轨迹。
- `getViewerEpistemicState(bookId, viewerCharacterId, opts)`：为指定视角角色构造**严格裁剪后的主观世界视图**，配合 `isRelationVisibleToViewer`（区分公开关系 `public` 与隐秘关系 `secret`）与 `isEventVisibleToViewer`，确保视角之外的隐藏信息绝不进入该角色的上下文。

---

## 3. 二阶心智理论（2nd-Order ToM）、社交传播与记忆衰减

### 3.1 二阶心智理论（`2nd-Order ToM`）

当 `character_beliefs.about_character_id` 指向另一名角色时，系统表达的是嵌套信念 **「持有者 `character_id` 认为目标角色 `about_character_id` 对 `fact_key` 持有何种认知状态」**：
- 写入与查询接口：`upsertSecondOrderBelief`、`getSecondOrderBeliefs`（对应 `GET/POST /:bookId/epistemic/second-order`）。
- 信息差与戏剧反讽分析：
  - `computeEpistemicGap`（`GET /:bookId/epistemic/gaps`）：计算任意两名角色之间或角色与客观正典之间的知识鸿沟。
  - `computeDramaticIrony`（`GET /:bookId/epistemic/dramatic-irony`）：自动识别「读者/客观世界已知但关键角色持有 `false_belief` 或 `unknown`」的戏剧反讽张力点。

### 3.2 信任加权社交传播与失真链（`048`）

在长程多智能体推演中，秘密并非凭空广播，而是通过 `epistemic_transmissions` 逐跳传播：
1. `evaluateTrustAdoption`：依据听众与说话者的关系信任度、信息来源类型评估听众是 `accepted`、`suspected`、`rejected` 还是形成 `false_belief`。
2. `recordTransmission` & `getTransmissionChain`：记录传播边并支持追溯完整谣言/情报传播链（`source_transmission_id`）。
3. `correctBelief`：当新证据推翻旧信念时，以版本链（`supersedes_belief_id` / `superseded_by`）完成信念修正。
4. `compareTransmissionAblation`（`POST /:bookId/epistemic/transmissions/ablation`）：支持消融对比「开启传播链 vs 关闭传播链」对角色认知分布的影响。

### 3.3 记忆显著性衰减（Salience Decay）

`computeMemorySalience` 与 `decayBeliefSalience`（`GET /:bookId/epistemic/beliefs/salience`、`POST /:bookId/epistemic/beliefs/decay`）随故事时间推进衰减低优先级边缘记忆的显著性，避免早期琐碎信息永久挤占角色决策上下文。

---

## 4. 防全知泄露门禁（`disclosureGate.js`）

即使输入提示词已经做过认知裁剪，LLM 仍可能因为训练先验或跨轮残留而「猜出并泄露」受控秘密。`server/domain/disclosureGate.js` 作为输出侧的硬门禁，负责拦截、分类并重写违规内容。

### 4.1 四类违规语义（`VIOLATION_TYPES`）

```js
// server/domain/disclosureGate.js
const DISCLOSURE_OUTPUT_FLOOR = 2048;
const DISCLOSURE_RETRY_OUTPUT_FLOOR = 4096;

const VIOLATION_TYPES = new Set([
  'first_order_leak',             // 视角角色泄露或暗示自己尚未知晓的受控秘密
  'interlocutor_concealment',     // 角色向理应隐瞒的听众泄露了保密事实
  'premature_shared_knowledge',   // 说话者过早预设听众已共享某项知识
  'false_belief_contradiction',   // 角色言行违背其当前坚信的 false_belief
]);
```

### 4.2 双阶段核查与安全重写闭环

```text
候选生成文本 (角色动作 / 对话 / 渲染正文)
  │
  ▼
[1] collectGatedSecrets(bookId, viewerCharacterId, opts)
    收集视角角色不可见的秘密、隐秘关系、二阶隐瞒约束与当前 false_belief
  │
  ▼
[2] checkDeterministic(candidateText, gatedSecrets)
    确定性短语切分与规范化匹配（零 LLM 延迟、100% 确定性拦截明文泄露）
  │
  ▼
[3] runLlmSemanticCheck(candidateText, boundedPayload)
    boundDisclosurePayload 裁剪载荷 -> 语义核查器（输出预算保底 2048 / 重试 4096）
    识别隐晦暗示、过早共享预设与伪信念矛盾
  │
  ▼
[4] verifyDisclosure -> gateAndRewrite
    若 leaked === true：
      ├── buildSafeRewriteFeedback(violations) 构造「绝不透露秘密本体」的安全重写反馈
      ├── 触发受控重写重试
      └── 重试耗尽仍违规 -> 推演引擎强制脱敏替换为 REDACTED_ACTION_TEXT / REDACTED_OBSERVATION_TEXT
```

- **推理模型输出预算保底**：`DISCLOSURE_OUTPUT_FLOOR = 2048`、`DISCLOSURE_RETRY_OUTPUT_FLOOR = 4096`，防止推理模型思考链路耗尽输出 token 导致空返回或截断 JSON（结合 `EMPTY_OUTPUT_CODE` / `TRUNCATED_OUTPUT_CODE` 处理）。
- **端到端强制执行点**：
  1. **推演引擎（`server/simulation/orchestrator.js`）**：对角色双通道输出与主持人观察均执行门禁拦截，超限则替换为 `REDACTED_ACTION_TEXT` / `REDACTED_OBSERVATION_TEXT`。
  2. **双视角正文渲染（`server/simulation/proseRenderer.js`）**：渲染指定 POV 角色正文时按该角色视角过滤上下文并接受 `proseFactVerifier` 与 `pov-audit.js` 校验。
  3. **独立 API（`POST /:bookId/epistemic/disclosure-check`）**：供前端 `EpistemicInspectorPanel.jsx` 或外部评测脚本直接调用。

---

## 5. 本章小结与延伸阅读

- **核心收获**：认知隔离不是 Prompt 里的客套话，而是「`event_witnesses` + `character_beliefs`（含二阶 ToM）+ `epistemic_transmissions` + `disclosureGate` 双阶段门禁」构成的端到端工程防线，直接支撑 `run-eval.js` 中 `pov_leakage_rate == 0.0`、`sim_pov_leakage_rate == 0.0` 与 `prose_pov_leakage_rate == 0.0` 三大零泄露门禁。
- **下一章**：进入 [第 05 章：多智能体推演引擎](./05-multi-agent-simulation-engine.md)，拆解 BDI 心智、导演节拍、Critic 干预、世界时钟、动作裁决、幕后演化与双视角渲染。
