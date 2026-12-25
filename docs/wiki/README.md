# WorldNovel 技术 Wiki（`dev@408c662`）

> **WorldNovel（世界小说系统）** 是一套本地优先（Local-First）的 AI 长篇创作工作台与多智能体世界推演引擎，基于 **React 19 + Vite 8 + Express 5 + Node.js 内置 `node:sqlite`（WAL + FTS5）** 构建。所有文档内容均直接锚定 `1while1/WorldNovel` 仓库 `dev@408c662` 的真实代码、路由、迁移脚本与测试契约。

- **在线 / 离线交互式阅读**：直接用浏览器打开同目录下的单文件离线百科 [`index.html`](./index.html)（零外部 CDN 依赖，支持 `file://` 本地打开、亮暗主题切换、全文搜索、SVG 架构图与可筛选 API/文件速查表）。
- **既有架构文档**：[`docs/architecture.md`](../architecture.md)、[`docs/world-model-blueprint.md`](../world-model-blueprint.md)、[`docs/world-model-gaps.md`](../world-model-gaps.md)、[`docs/distillation.md`](../distillation.md)、[`docs/privacy.md`](../privacy.md)。

---

## 目录与 8 大核心模块导航

| 编号 | 模块文档 | 核心职责与覆盖范围 | 关键入口文件 |
| --- | --- | --- | --- |
| **01** | [全局架构与核心数据流](./01-architecture-and-dataflow.md) | 全栈分层架构、启动恢复链、`node:sqlite` 持久化、迁移 `001`–`052`（共 51 个迁移文件，跳过 `022`）演进全景、环境变量与开发构建命令 | `server/index.js`, `server/app.js`, `server/db.js`, `server/migrations/index.js` |
| **02** | [前端工作台与交互组件](./02-frontend-workbench.md) | 单根 `AppRouter` 11 条 Hash 路由、写作壳与阅读器、Agent 面板、World Studio 推演/本体/认知/提案审阅面板、核心 Hooks 与 SSE/API 客户端 | `frontend/AppRouter.jsx`, `frontend/pages/WorkbenchPage.jsx`, `frontend/lib/world-model-api.js`, `frontend/lib/chat-event-hub.js` |
| **03** | [世界模型核心引擎](./03-world-model-engine.md) | 实体本体与多对多关系图谱、零 `eval` JSON-AST 声明式规则引擎（`customGuardEvaluator`）、双时态场景与因果 DAG、时间线分支/墓碑隔离台账 | `server/domain/worldEntities.js`, `server/domain/worldRules.js`, `server/domain/customGuardEvaluator.js`, `server/domain/branches.js` |
| **04** | [认知隔离与心智理论 (Epistemic & ToM)](./04-epistemic-and-tom.md) | 事件溯源 `character_beliefs` 与 `event_witnesses`、二阶心智理论（ToM）与戏剧反讽、POV 叙事视角投影、确定性+语义泄露门控 `disclosureGate` | `server/domain/epistemic.js`, `server/domain/narrativeScope.js`, `server/domain/disclosureGate.js`, `server/domain/mentalState.js` |
| **05** | [多智能体推演与成稿管线](./05-multi-agent-simulation.md) | BDI 角色决策输入、节拍导演与 Critic 干预、世界时钟/动作裁决/因果传播、社会传播与离屏演化、故事线规划、双视角渲染与双向事实验证、`offscreen_enabled`/`world-state` 持久化 | `server/simulation/orchestrator.js`, `server/domain/worldClock.js`, `server/domain/offscreenEngine.js`, `server/simulation/proseRenderer.js`, `server/simulation/proseFactVerifier.js` |
| **06** | [检索与上下文工程](./06-retrieval-and-context.md) | 持久化图缓存 + CSR Personalized PageRank（GraphRAG）、SQLite FTS5 与本地向量混合检索、Token Budget Wave 1–3（截断策略、能力注册表、水漫灌组装器、分层工具画像、预算化 AI Runner）与 `evalCostBudget` | `server/evidence/graphRag.js`, `server/evidence/ftsIndex.js`, `server/context/index.js`, `server/agent/token-budget.js`, `server/tools/profiles/tiered.js`, `server/evalCostBudget.js` |
| **07** | [章节自动抽取与备份恢复](./07-extraction-and-backup.md) | `chapterSummaryProposals` 两阶段自动抽取管线、段落吸附与回填断点续跑、提案治理；`bookBackup` v1–v5 全书导出/预览/恢复与环状外键两遍回填兼容 | `server/domain/chapterSummaryProposals.js`, `server/domain/backfill.js`, `server/domain/proposals.js`, `server/bookBackup.js` |
| **08** | [评测、严格验收与 CI/CD](./08-eval-acceptance-and-ci.md) | 30–50 章长程合成评测 `test/eval/`、零剧透连续沙盒 `eval-continuous-sandbox.js`、端到端 6 阶段严格验收 `tools/run-world-model-acceptance.js`、契约测试与 GitHub Actions 门禁 | `test/eval/run-eval.js`, `test/eval/eval-continuous-sandbox.js`, `tools/run-world-model-acceptance.js`, `.github/workflows/ci.yml` |

---

## 全系统核心设计不变量（Core Invariants）

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│                         Author / React 19 + Vite 8                          │
│   AppRouter (11 Hash Routes) │ Writing Shell │ World Studio │ Agent Panel   │
└───────────────────┬──────────────────────────────────┬───────────────────────┘
                    │ REST JSON                        │ SSE (chat-event-hub)
┌───────────────────▼──────────────────────────────────▼───────────────────────┐
│                    Express 5 API (server/app.js, 29 Routers)                 │
│   DNS-Rebinding & Origin/Sec-Fetch-Site Guard (server/urlGuard.js)           │
├──────────────────────────────────────────────────────────────────────────────┤
│  Domain & World Model (server/domain/)     │ Simulation (server/simulation/) │
│  • Story Ledger & Event Proposals          │ • BDI + Beat Director + Critic  │
│  • Ontology, Links & customGuardEvaluator  │ • World Clock & Adjudicator     │
│  • Bitemporal Scenes & Branch Tombstones   │ • Offscreen Evolution & Clues   │
│  • Epistemic Ledger, 2nd-Order ToM & Gate  │ • Storyline → Render → Verify   │
├──────────────────────────────────────────────────────────────────────────────┤
│  Context & Retrieval (server/context/, server/evidence/, server/vector/)     │
│  • Water-Filling Context Assembler + Tiered Tool Profiles (8K–128K+)         │
│  • FTS5 Lexical + Local Transformers.js Vectors + Persistent CSR GraphRAG    │
├──────────────────────────────────────────────────────────────────────────────┤
│  Storage: Node.js built-in node:sqlite (DatabaseSync, WAL + FTS5)            │
│  • 51 Versioned Migrations (001–052, skipping 022) + Critical Index Healing  │
│  • Single-Instance Lock + Book Backup v1–v5 (30-Day Retention)               │
└──────────────────────────────────────────────────────────────────────────────┘
```

1. **事件溯源 + 提案准入（Proposal-Gated Canon）**：无论来自章节自动抽取、Agent 工具、分支晋升还是多智能体推演，正典事实变更都必须经过 `event_proposals` 暂存并经作者显式采纳（accept）后写入 `story_events`，再投影到角色状态、实体状态、关系、线索与认知表。
2. **并发隔离与安全重启**：单书写作流受 `book:write:<bookId>` 串行锁保护（`server/runtime/run-service.js`），返回 `CHAT_BUSY` 而非覆盖；多智能体推演使用独立的 `sim:session:<simId>`（及可选 `branch:write:<bookId>:<branchId>`）锁，不阻塞作者写作。
3. **POV 视角与认知边界**：所有检索（`server/evidence/search.js`、`graphRag.js`）、上下文拼装（`server/context/`）与推演提示词（`server/simulation/decisionInput.js`）均遵守 `narrativeScope`、时间线分支墓碑与 `disclosureGate` 门控。
4. **严格 Token 与成本预算**：所有交互式与推演式 LLM 调用均通过 `token-budget.js`、`step-budget-guard.js`、`budgetedAiRunner.js` 与 `evalCostBudget.js` 进行前置预算预留、防饿死水漫灌与后置日志/成本结算。

---

## 推荐阅读路径

- **新接入开发者**：`01 全局架构` → `02 前端工作台` → `06 检索与上下文工程` → `08 评测与 CI/CD`。
- **世界模型与推演研究者**：`03 世界模型核心引擎` → `04 认知隔离与心智理论` → `05 多智能体推演与成稿管线` → `08 评测与 CI/CD`。
- **数据安全与资产运维**：`01 全局架构`（迁移与持久化）→ `07 章节自动抽取与备份恢复`。
