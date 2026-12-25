# 02. 前端工作台与交互组件

> 上一篇：[01. 全局架构与核心数据流](./01-architecture-and-dataflow.md) · 返回主目录：[WorldNovel 技术 Wiki](./README.md) · 下一篇：[03. 世界模型核心引擎](./03-world-model-engine.md)

## 模块概述

前端位于 `frontend/`，采用 **React 19 + React Router 8 + Tailwind CSS 4 + Radix UI + Lucide Icons + Three.js**，通过 `frontend/entry.jsx` 挂载统一单根路由树 `frontend/AppRouter.jsx`。所有页面按路由动态 `import()` 懒加载，具备脏表单离开守卫（`WorkspaceState.beforeNavigate()`）与竞态令牌防串页（`applySeq` / `tokenRef`）。

核心前端能力分为四大块：**书内写作工作台（`BookShell` + `ChatWorkspace`）**、**阅读视图（`ReadPage`）**、**全局 Agent 面板（`AgentWorkspace`）**，以及位于 `WorkbenchPage` 下的 **World Studio 多维管理面板**（涵盖导演推演、世界本体、认知审查、提案审阅、时间线分支、因果图、一致性校验与离屏演化）。

---

## 路由与前端数据流架构

```text
frontend/entry.jsx
  └─ frontend/AppRouter.jsx (HashRouter + resolveRoute 11 条路由 + beforeNavigate 守卫)
       ├─ #/                          -> ShelfPage.jsx (书架)
       ├─ #/start                     -> StartPage.jsx (Three.js 3D 交互岛屿向导)
       ├─ #/profile                   -> ProfilePage.jsx (个人与统计)
       ├─ #/settings                  -> SettingsPage.jsx (Provider / ModelProfilesPanel)
       ├─ #/agent                     -> AgentWorkspace.jsx (全局 Agent 执行/讨论台)
       ├─ #/book/:id                  -> BookShell.jsx (写作壳: 卷章树 + 编辑器 + ChatWorkspace)
       ├─ #/book/:id/read/:cid?       -> ReadPage.jsx (沉浸阅读与章节渲染)
       ├─ #/book/:id/cards            -> CardsPage.jsx (作家卡管理)
       ├─ #/book/:id/stylelab         -> StyleLabPage.jsx (文风检测与样本工坊)
       ├─ #/book/:id/characters/:cid/timeline -> CharacterTimelinePanel.jsx (人物全页时间线)
       └─ #/book/:id/workbench/:mod   -> WorkbenchPage.jsx (工作台外壳)
            ├─ characters -> CharacterWorkbenchPanel.jsx + RelationMap.jsx
            ├─ ledger     -> LedgerWorkbenchPanel.jsx + ProposalReviewWorkspace.jsx
            ├─ outline    -> OutlineWorkbenchPanel.jsx + OutlineTimelinePanel.jsx
            └─ world      -> WorldWorkbenchPanel.jsx (World Studio 聚合面板)
                              ├─ WorldOntologyPanel.jsx (本体/字段/链接/CustomGuardEditor)
                              ├─ ScenesBranchesPanel.jsx (双时态场景与分支对比)
                              ├─ EpistemicInspectorPanel.jsx (认知矩阵/ToM/传播链)
                              ├─ CausalTimelinePanel.jsx (因果 DAG 影响分析)
                              ├─ ConsistencyVerifierPanel.jsx (两层一致性校验)
                              ├─ DirectorSimulationPanel.jsx (导演推演/控制/故事线/渲染)
                              └─ OffscreenEvolutionPanel.jsx (离屏演化档案与线索发现)

统一传输与状态总线:
  frontend/lib/chat-transport.js  ──┐
  frontend/lib/world-model-api.js ──┼──> frontend/lib/chat-event-hub.js (统一 SSE 解析 + 多路复用 StreamStore)
  frontend/hooks/use-chat-*.js    ──┘
```

---

## 核心页面与 World Studio 组件详解

### 1. 写作工作台与阅读视图
- **写作壳（`frontend/pages/BookShell.jsx`）**：承载左侧 `BookRail.jsx` / `ChapterListChrome.jsx`、中间 `EditorChrome.jsx`（含 `DiffOverlay.jsx`、`FocusModeOverlay.jsx`、`StatusBar.jsx`）与右侧 AI 写作助手 `ChatWorkspace.jsx`。通过 `frontend/lib/editor-bridge.js` 与 `workspace-state.js` 协调修订号冲突防护、未保存提示与视角切换。
- **聊天面板组件群**：`ChatWorkspace.jsx` 组合 `ChatPanel.jsx`、`ChatMessageList.jsx`、`ChatLiveBubble.jsx`、`ChatStepItem.jsx`、`ChatToolEventBlock.jsx`、`ChatActionCard.jsx`（高危工具确认卡）、`ChatAiPanes.jsx`、`ChatExpiredBanner.jsx` 与 `ChatJumpBottom.jsx`。
- **沉浸阅读视图（`frontend/pages/ReadPage.jsx`）**：支持按卷/章定位阅读（`#/book/:bookId/read/:chapterId?`）、主题排版偏好与零干扰渲染。

### 2. 全局 Agent 面板
- **`frontend/components/AgentWorkspace.jsx`**：支持跨书只读讨论（`discuss` 模式）与受控执行（`execute` 模式），配合 `use-agent-workspace.js` 与 `use-agent-handoff.js` 完成规划笔记（`planning_notes`）沉淀及向书内写作台的显式交接（`handoffs`）。

### 3. World Studio 核心交互面板
- **`DirectorSimulationPanel.jsx`**：导演多智能体推演主面板。支持世界前置校验、BDI 决策输入预览与差异对比（`SimulationPreviewDiffPanel.jsx`）、实时流式推演监控、导演干预/暂停/恢复/分叉/回放（`SimulationControlPanel.jsx`）、故事线规划（`StorylinePlannerSection.jsx`）、双视角散文渲染、双向事实验证（`ProseFactVerificationSection.jsx`）及提案晋升。
- **`WorldOntologyPanel.jsx`**：管理 `world_entities`（地点、势力、物品、概念等）、自定义字段定义、`world_entity_links` 多对多图谱边，以及内嵌 `CustomGuardEditor.jsx` 可视化编辑并即时测试 `custom_guard` JSON-AST 规则。
- **`EpistemicInspectorPanel.jsx`**：展示角色认知矩阵（`known` / `false_belief` / `unaware`）、事件见证人、二阶心智理论（A 认为 B 知道什么）、戏剧反讽视图，并内嵌 `EpistemicPropagationSection.jsx` 追踪信息传播链与消融对比。
- **`ProposalReviewWorkspace.jsx`**：集中审阅来自自动抽取、Agent 或推演晋升的 `event_proposals`，支持单条/批量审阅（accept/reject/merge）、修订历史查看、乐观锁冲突检测、预提交规则告警与丢弃台账追踪。
- **其他协同面板**：`ScenesBranchesPanel.jsx`（场景与时间线分支/墓碑）、`CausalTimelinePanel.jsx`（因果边与下游影响审查）、`ConsistencyVerifierPanel.jsx`（Tier 1 确定性不变量 + Tier 2 原子主张核验）、`OffscreenEvolutionPanel.jsx`（离屏角色演化与线索发现）、`ModelProfilesPanel.jsx`（多模型配置档案）、`RelationMap.jsx`（角色关系图谱）。

---

## 核心 Hooks 与 API/SSE 客户端架构

### 核心 Hooks（`frontend/hooks/`）

| Hook 文件 | 导出符号 | 核心职责 |
| --- | --- | --- |
| `frontend/hooks/use-chat-workspace.js` | `useChatWorkspace`, `createChatWorkspaceController` | 管理书内写作对话列表、消息流、确认卡、上下文状态与并发重试 |
| `frontend/hooks/use-chat-transport.js` | `useChatTransport` | 封装写作 SSE 订阅、取消信号、`CHAT_BUSY` 自动退避重连与运行状态同步 |
| `frontend/hooks/use-agent-workspace.js` | `useAgentWorkspace` | 管理全局 Agent 会话、讨论/执行模式切换、工具事件折叠与确认恢复 |
| `frontend/hooks/use-agent-handoff.js` | `useAgentHandoff` | 管理规划笔记编辑、交接草案预览与幂等采纳流程 |
| `frontend/hooks/use-writing-prefs.js` | `useWritingPrefs`, `useNarrativeScope` | 持久化写作偏好与当前叙事视角/POV/时间线分支作用域 |
| `frontend/hooks/use-appearance.js` | `useAppearance` | 管理亮暗外观主题、字体与布局设置 |

### 客户端传输与 API 契约（`frontend/lib/`）

- **`frontend/lib/chat-event-hub.js`**：全前端**唯一**的 SSE 解析与多路复用中心（`readSSE`、`consumeBookStream`、`consumeAgentStream`、`consumeMultiplexedStream`、`createStreamStore`、`foldEvent`）。统一规范化版本化信封（`ENVELOPE_VERSION`），严禁页面另起独立 SSE 解析器。
- **`frontend/lib/chat-transport.js`**：封装写作流请求 ID、409 `CHAT_BUSY` 重试策略（`BUSY_RETRY_MAX` / `BUSY_RETRY_DELAY_MS`）、断流恢复与咨询（`consult`）通道。
- **`frontend/lib/world-model-api.js`**：类型清晰的世界模型 REST + SSE 客户端，封装所有 `/api/books/:bookId/world/*`、`/scenes/*`、`/branches/*`、`/epistemic/*`、`/offscreen/*`、`/ledger/*`、`/evidence/*` 与 `/simulations/*` 接口（如 `startSimulation`、`streamSimulation`、`planSimulationStoryline`、`renderSimulationProse`、`verifySimulationRender` 等）。
- **`frontend/lib/resolve-route.js`**：纯函数 Hash 路由解析器，按固定优先级匹配 11 条路由并处理异常百分号编码的兜底重定向。

---

## 核心文件映射表

| 文件路径 | 职责说明 |
| --- | --- |
| `frontend/entry.jsx` | React 19 应用启动入口 |
| `frontend/AppRouter.jsx` | 单根 HashRouter、11 条动态懒加载路由与离开守卫 |
| `frontend/pages/BookShell.jsx` | 书内写作主壳（卷章树、正文编辑器、AI 聊天侧栏） |
| `frontend/pages/WorkbenchPage.jsx` | 工作台外壳（人物/台账/大纲/世界四模块切换与任务铃铛） |
| `frontend/pages/ReadPage.jsx` | 沉浸式章节阅读页 |
| `frontend/components/DirectorSimulationPanel.jsx` | 多智能体导演推演全流程面板 |
| `frontend/components/WorldOntologyPanel.jsx` | 世界实体本体、多对多链接与规则管理面板 |
| `frontend/components/EpistemicInspectorPanel.jsx` | 角色认知矩阵、二阶 ToM 与信息传播审查面板 |
| `frontend/components/ProposalReviewWorkspace.jsx` | 事实提案批量审阅、核验与采纳工作区 |
| `frontend/components/CustomGuardEditor.jsx` | `custom_guard` JSON-AST 规则可视化编辑器 |
| `frontend/shell/CommandPalette.jsx` | 全局命令面板（基于 `cmdk`） |
| `frontend/lib/world-model-api.js` | 世界模型与多智能体推演前端 API 客户端 |
| `frontend/lib/chat-event-hub.js` | 统一 SSE 事件总线与多路复用 StreamStore |

---

## 相关页面

- [01. 全局架构与核心数据流](./01-architecture-and-dataflow.md)
- [03. 世界模型核心引擎](./03-world-model-engine.md)
- [04. 认知隔离与心智理论](./04-epistemic-and-tom.md)
- [05. 多智能体推演与成稿管线](./05-multi-agent-simulation.md)
