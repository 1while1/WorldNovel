# 01. 全局架构与核心数据流

> 返回主目录：[WorldNovel 技术 Wiki](./README.md) · 下一篇：[02. 前端工作台与交互组件](./02-frontend-workbench.md)

## 模块概述

WorldNovel 采用 **单机本地优先（Local-First）全栈架构**：前端基于 **React 19 + React Router 8 + Vite 8 + Tailwind CSS 4 + Three.js**，构建产物输出至 `public/` 并由后端静态托管；后端基于 **Express 5 + Node.js 内置 `node:sqlite`（`DatabaseSync` + WAL + FTS5）** 与 **Vercel AI SDK（`ai` + `@ai-sdk/openai-compatible`）**，本地向量检索使用 `@huggingface/transformers`。

系统默认仅监听回环地址 `127.0.0.1:3000`，所有路由前置部署 DNS Rebinding、跨站 `Origin` 与 `Sec-Fetch-Site` 防护中间件（`server/urlGuard.js`），无需外部数据库服务即可完成从长篇写作、世界本体建模、多智能体推演到整书备份恢复的完整闭环。

---

## 全栈架构与核心数据流

```text
                           ┌─────────────────────────────────────────┐
                           │     Browser (React 19 SPA / HashRouter) │
                           │  frontend/entry.jsx -> AppRouter.jsx    │
                           │  • BookShell / WorkbenchPage / ReadPage │
                           │  • AgentWorkspace / StyleLab / StartPage│
                           └──────────┬──────────────────┬───────────┘
                                      │ HTTP JSON        │ SSE Stream
                                      │ (fetch)          │ (chat-event-hub.js)
┌─────────────────────────────────────▼──────────────────▼─────────────────────┐
│                        Express 5 Server (server/app.js)                      │
│  [1] Security Guard: isAllowedHost / isAllowedOrigin / isAllowedFetchSite    │
│  [2] Body Parser (express.json limit: 10mb) + Static (public/)               │
│  [3] 29 Route Modules under /api/books/*, /api/agent, /api/conversations ... │
│  [4] Health Probe: GET /api/health -> db.getPersistenceStatus()              │
└──────┬───────────────────┬─────────────────────┬────────────────────┬────────┘
       │                   │                     │                    │
       ▼                   ▼                     ▼                    ▼
┌──────────────┐   ┌────────────────┐   ┌────────────────┐   ┌────────────────┐
│ Domain Layer │   │ Context & RAG  │   │ Agent & Tools  │   │ Simulation Hub │
│ server/domain│   │ server/context │   │ server/agent/  │   │ server/        │
│ • storyLedger│   │ server/evidence│   │ server/tools/  │   │  simulation/   │
│ • proposals  │   │ server/vector/ │   │ • registry.js  │   │ • orchestrator │
│ • epistemic  │   │ • FTS5 + PPR   │   │ • tiered.js    │   │ • proseRenderer│
│ • worldRules │   │ • Water-Filling│   │ • executor.js  │   │ • factVerifier │
└──────┬───────┘   └───────┬────────┘   └───────┬────────┘   └───────┬────────┘
       │                   │                    │                    │
       └───────────────────┴─────────┬──────────┴────────────────────┘
                                     ▼
            ┌──────────────────────────────────────────────────┐
            │  SQLite Persistence (server/db.js, node:sqlite)  │
            │  • WAL Mode + PRAGMA foreign_keys = ON           │
            │  • 51 Versioned Migrations (001–052, skip 022)   │
            │  • Critical Index Auto-Healing + Pre-Mig Backup  │
            └──────────────────────────────────────────────────┘
```

### 服务启动与故障自愈流（`server/index.js`）

进程启动时按严格顺序执行初始化与中断恢复，任何异步后台任务失败均不会阻塞 HTTP 服务可用性：

1. `db.init()`：打开 `NOVEL_DB_FILE`（默认本地数据库路径），初始化 `node:sqlite` `DatabaseSync`、开启 WAL 与外键约束，执行 `server/migrations/index.js` 的 `applyPending()` 与 `ensureCriticalIndexes()`。
2. `run-service.recoverInterruptedRuns()`：将上次进程异常退出残留的 `running` 状态运行标记为 `interrupted`（不暗中续写），保留 `awaiting_confirmation`。
3. `actionStore.recoverInterruptedActions()`：将执行中断的确认卡标记为 `interrupted`，对已有 durable 结算凭据的按凭据恢复为 `approved` / `failed`。
4. `simulationControl.recoverInterruptedSimulations(db)`：将残留的 `running` 推演会话安全转为 `paused` 并保留最新检查点。
5. `app.listen(PORT, HOST)` 后异步触发：`vector/embed.warmUp()`（预热本地 Embedding 运行时）、`backfillMissingIndexes()`（为 `locked=1` 且缺向量的章节补索引）与 `domain/backfill.resumeInterrupted()`（断点续跑中断的历史回填任务）。

---

## SQLite 迁移 `001`–`052` 全景与演进阶段

`server/migrations/index.js` 注册了 **51 个版本化迁移文件**（编号 `001` 至 `052`，其中不存在 `022`）。迁移系统具备三大工程保障：

- **文件内容 SHA-256 校验与自愈**：`computeContentChecksum` 对每个迁移源码计算 `sha256:` 哈希写入 `schema_versions`；兼容历史手写校验串，漂移时告警并自愈记录而不阻塞启动。
- **迁移前自动备份与外键核验**：若库文件已存在，执行新迁移前先 `PRAGMA wal_checkpoint(TRUNCATE)` 并备份至同级 `backups/` 目录；标记 `disableForeignKeys` 的表重建迁移在 `finally` 中重新开启外键并执行 `PRAGMA foreign_key_check`。
- **关键索引自愈（`CRITICAL_INDEXES`）**：每次启动核查 14 个核心索引（覆盖 `messages`、`embeddings`、`story_events`、`llm_calls`、`chapters`、`story_event_changes` 等），缺失时自动补建。

| 演进阶段 | 迁移范围 | 迁移文件全清单 | 核心新增表 / 列与能力 |
| --- | --- | --- | --- |
| **Phase A：人物中枢与提案治理** | `001`–`004` | `001-character-hub.js`, `002-relock-pending.js`, `003-proposal-governance.js`, `004-ledger-repair.js` | `character_aliases`, `state_field_definitions`, `relation_type_definitions`, `story_events`, `story_event_changes`, `character_state_values`, `character_relations`, `event_proposals`, `event_proposal_changes`, `story_threads`, `advisor_*`, `projection_watermarks`, `tool_audit_logs`, `proposal_revisions`, `chapter_extraction_runs` |
| **Phase B：LLM 可观测性与会话持久化** | `005`–`017` | `005-llm-observability.js`, `006-llm-call-parts.js`, `007-llm-call-schema.js`, `008-messages-book-index.js`, `009-chapter-versions-fk.js`, `010-polish-history-fk.js`, `011-chat-actions-persistence.js`, `012-volume-summary-propagation.js`, `013-backfill-jobs-persistence.js`, `014-book-summary-propagation.js`, `015-message-tools-persistence.js`, `016-chat-actions-lifecycle.js`, `017-message-source.js` | `model_info`, `llm_calls`（含 `parts_json`/`schema_tokens`）, `chat_actions`, `backfill_jobs`, 卷/书摘要 `stale` 传播列, `messages.tools_json`/`source`, 外键重建 |
| **Phase C：文风工坊与作家卡** | `018`–`023` | `018-ai-style-samples.js`, `019-style-packs.js`, `020-style-rules-general.js`, `021-writer-cards.js`, `023-corpus-tables.js` | `ai_style_samples`, `style_packs`, `style_rules`, `style_samples`, `book_style_packs`, `corpus_sources`, `corpus_docs`, `distill_jobs`（注：无 `022`） |
| **Phase D：Agent 运行时、多会话与证据** | `024`–`033` | `024-chapter-revision.js`, `025-chapter-recycle.js`, `026-agent-runs.js`, `027-action-recovery.js`, `028-conversations.js`, `029-planning-handoffs.js`, `030-proposal-discard-ledger.js`, `031-llm-call-conversations.js`, `032-read-evidence.js`, `033-embedding-runtime-q8.js` | `chapters.revision`, `chapter_recycle`, `agent_runs`, `agent_run_events`, `conversations`, `conversation_summaries`, `planning_notes`, `handoffs`, `proposal_discards`, `run_read_evidence`, q8 嵌入运行时升级 |
| **Phase E：世界本体、双时态与分支** | `034`–`036` | `034-entity-event-ontology.js`, `035-core-fk-indexes.js`, `036-bitemporal-scenes-branches.js` | `world_entities`, `entity_field_definitions`, `entity_state_values`, `world_rules`, `scenes`, `timeline_branches`, `branch_event_tombstones`, `event_causal_edges` |
| **Phase F：认知隔离、FTS5 与推演底座** | `037`–`041` | `037-epistemic-beliefs.js`, `038-hybrid-rag-fts5.js`, `039-simulation-sessions.js`, `040-temporal-belief-versioning.js`, `041-proposal-ontology-staging.js` | `event_witnesses`, `character_beliefs`（含双时态版本化）, `evidence_fts`（FTS5 虚表）, `simulation_sessions`, `simulation_turns`, 提案本体暂存字段 |
| **Phase G：多对多图谱、二阶 ToM 与 BDI** | `042`–`046` | `042-world-entity-links.js`, `043-epistemic-ledger-and-tom.js`, `044-simulation-bdi-beats-renders.js`, `045-persistent-graph-cache.js`, `046-character-setup-mental-state-proactive.js` | `world_entity_links`, 信念/见证事件溯源与二阶 ToM, `simulation_character_states`, `simulation_renders`, `graph_nodes`/`graph_edges`/`graph_meta`, `character_worldbuilding_profiles`, `character_mental_states`, `character_commitments`, `character_plan_revisions`, `simulation_counterfactual_diffs` |
| **Phase H：时钟裁决、离屏演化与成稿验证** | `047`–`049` | `047-world-clock-adjudication-causality.js`, `048-social-propagation-offscreen-longrun.js`, `049-simulation-storylines-and-verifications.js` | `world_clocks`, `scheduled_events`, `scheduled_event_runs`, `action_execution_snapshots`, `causal_propagation_runs`, `branch_causal_invalidations`, `epistemic_transmissions`, `actor_evolution_profiles`, `offscreen_events`/`offscreen_clues`/`offscreen_watermarks`, `simulation_checkpoints`/`simulation_action_ledger`/`simulation_llm_cassettes`, `simulation_storylines`, `simulation_render_verifications` |
| **Phase I：预算可观测与推演持久化收口** | `050`–`052` | `050-token-budget-observability.js`, `051-simulation-offscreen-enabled.js`, `052-simulation-world-state-persistence.js` | `model_info.max_output_tokens`, `llm_calls.truncated`/`error_code`, `simulation_sessions.offscreen_enabled`, `simulation_sessions.start_world_day`/`days_per_turn`/`protagonist_id`/`protagonist_location_id`/`present_character_ids_json` |

---

## 核心文件映射表

| 文件路径 | 职责说明 |
| --- | --- |
| `server/index.js` | 进程入口、重启恢复钩子（runs/actions/simulations/backfill）与端口监听 |
| `server/app.js` | Express 5 应用工厂、安全中间件、29 个路由挂载与统一错误处理 |
| `server/db.js` | Node.js 内置 `node:sqlite`（`DatabaseSync`）封装、事务/Savepoint 与持久化状态 |
| `server/persistence.js` | 数据库显式落盘与持久化健康度控制 |
| `server/urlGuard.js` | `isAllowedHost`、`isAllowedOrigin`、`isAllowedFetchSite` 与 SSRF 防护 |
| `server/migrations/index.js` | 51 个版本化迁移调度器、SHA-256 校验自愈、迁移前备份与 `CRITICAL_INDEXES` 自愈 |
| `server/runtime/run-service.js` | 单书写作并发锁（`book:write:<bookId>`）、运行事件流与中断恢复 |
| `server/actionStore.js` | 高危写操作确认卡（`chat_actions`）生命周期与 durable 凭据恢复 |
| `vite.config.mjs` | Vite 8 + React + Tailwind CSS 4 构建与开发代理配置 |
| `package.json` | 依赖声明、npm 脚本与 `lint-staged` 配置 |

---

## 关键 API 挂载前缀与基础端点

| 挂载前缀 | 路由文件 | 核心职责 |
| --- | --- | --- |
| `/api/health` | `server/app.js` | 服务与 SQLite 持久化健康检查（返回 `db.getPersistenceStatus()`） |
| `/api/persistence` | `server/routes/persistence.js` | `POST /flush` 强制落盘 |
| `/api/books` | 20 个书内路由模块：`server/routes/books.js`, `server/routes/health.js`, `server/routes/chapters.js`, `server/routes/volumes.js`, `server/routes/polish.js`, `server/routes/state.js`, `server/routes/characters.js`, `server/routes/advisor.js`, `server/routes/ledger.js`, `server/routes/scenes.js`, `server/routes/branches.js`, `server/routes/relations.js`, `server/routes/epistemic.js`, `server/routes/offscreen.js`, `server/routes/evidence.js`, `server/routes/sidebar.js`, `server/routes/world.js`, `server/routes/outline.js`, `server/routes/chat.js`, `server/routes/simulation.js` | 书库与回收站、书级健康度、卷章与润色、书级状态、人物与顾问、事件台账、场景、分支、关系、认知隔离、离屏演化、混合证据、侧栏偏好、世界本体、大纲、写作流、多智能体推演 |
| `/api/agent` | `server/routes/agent.js` | 全局 Agent 对话、工具列表与确认卡恢复 |
| `/api/conversations` | `server/routes/conversations.js` | 多会话管理、消息历史、压缩与还原 |
| `/api/runs` | `server/routes/runs.js` | 运行状态查询、SSE 事件回放与已读证据（`read-evidence`） |
| `/api/resources` | `server/routes/resources.js` | 受控只读资源目录（与 Agent 只读工具同源） |
| `/api` | `server/routes/handoffs.js` | `/api/planning-notes` 与 `/api/handoffs` 规划交接草案 |
| `/api/settings` | `server/routes/settings.js` | LLM Provider 配置、Model Profiles 与模型列表刷新 |
| `/api/style-lab` | `server/routes/styleLab.js` | 文风检测（朱雀检测器）、样本库、文风包与作家卡绑定 |
| `/api/start` | `server/routes/start.js` | 启动页 3D 世界引导与流式向导 |

---

## 环境变量与开发/构建命令

### 环境变量（均来自 `server/` 源码实测）

| 变量名 | 默认值 / 作用 |
| --- | --- |
| `PORT` | 默认 `3000`，Express 服务监听端口 |
| `HOST` | 默认 `127.0.0.1`，仅回环监听；需局域网访问时需显式设置 |
| `NOVEL_DB_FILE` | SQLite 数据库文件路径；运行测试或脚本时**必须**指向临时路径 |
| `NOVEL_ALLOWED_HOSTS` | 扩展允许的 `Host`/`Origin` 白名单（配合 `server/urlGuard.js`） |
| `NOVEL_ALLOW_PRIVATE_BASE_URL` | 是否允许 LLM/检索 Base URL 指向内网私有地址 |
| `NOVEL_EMBED_CACHE_DIR` | 本地 Hugging Face Transformers.js 嵌入模型缓存目录 |
| `HF_ENDPOINT` | Hugging Face 镜像或官方端点（如 `https://huggingface.co`） |
| `ANYSEARCH_API_KEY` / `ANYSEARCH_ENDPOINT` | 联网检索服务密钥与端点（`server/websearch.js`） |
| `ZHUQUE_API_KEY` / `ZHUQUE_ENDPOINT` | 朱雀 AI 文本检测服务密钥与端点（`server/detectors/zhuque.js`） |

### 常用开发、构建与测试命令（`package.json`）

```bash
# 生产启动 / 前端开发服务器 / 前端生产构建
npm start
npm run dev
npm run build

# 后端全量测试（务必隔离 NOVEL_DB_FILE）
NOVEL_DB_FILE=/tmp/worldnovel-test.db npm test

# 数据库迁移专项测试
NOVEL_DB_FILE=/tmp/worldnovel-mig.db npm run test:db

# 前端 Vitest 单测与 Biome 检查
npm run test:fe -- --no-file-parallelism
npx biome check frontend

# 30–50 章世界模型离线基准评测、端到端冒烟与严格验收
npm run eval -- --fail-on-regression
npm run test:e2e
npm run test:acceptance
```

---

## 相关页面

- [返回主目录](./README.md)
- [02. 前端工作台与交互组件](./02-frontend-workbench.md)
- [07. 章节自动抽取与备份恢复](./07-extraction-and-backup.md)
- [08. 评测、严格验收与 CI/CD](./08-eval-acceptance-and-ci.md)
