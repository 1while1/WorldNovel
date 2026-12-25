# 06. 检索与上下文工程

> 上一篇：[05. 多智能体推演与成稿管线](./05-multi-agent-simulation.md) · 返回主目录：[WorldNovel 技术 Wiki](./README.md) · 下一篇：[07. 章节自动抽取与备份恢复](./07-extraction-and-backup.md)

## 模块概述

面对数十章乃至百万字的长篇上下文，WorldNovel 将**多路混合检索（Hybrid GraphRAG + FTS5 + 本地向量）**与**全链路 Token 预算工程（Wave 1–3）**深度耦合，使系统既能在 128K 大窗口下充分利用知识图谱与长历史，也能在 8K / 16K 紧窗口下不溢出、不截断、不饿死关键上下文，并在评测与验收中执行硬性 USD 成本上限控制。

---

## 混合检索与 Token 预算架构图

```text
                      User Query + narrativeScope (POV / Branch / Chapter)
                                              │
        ┌─────────────────────────────────────┼─────────────────────────────────────┐
        ▼                                     ▼                                     ▼
  [1] SQLite FTS5 Lexical             [2] Local Dense Vectors               [3] Structured Search
  server/evidence/ftsIndex.js         server/vector/embed.js + search.js    server/evidence/structured.js
  • evidence_fts (迁移 038)           • @huggingface/transformers (q8)      • 人物/事件/线索/世界条目
  • CJK 分词 + BM25 兜底              • embeddings 表相似度检索              • draftLexical.js 草稿检索
        └─────────────────────────────────────┼─────────────────────────────────────┘
                                              ▼
                               server/evidence/fusion.js (多路融合)
                                              │ Seed Entities & Passages
                                              ▼
                         [4] Persistent Graph Cache + CSR PPR (GraphRAG)
                         server/evidence/graphIndex.js -> graph_nodes / graph_edges / graph_meta (045)
                         server/evidence/graphRag.js   -> 3-hop 子图提取 (cap=512) + CSR TypedArray PPR
                         • alpha=0.85, maxIter=15, eps=1e-4, 严格遵循 POV/双时态/分支墓碑
                                              │ Anchored Evidence (anchors.js)
                                              ▼
  ═══════════════════════════════════════════════════════════════════════════════════════════════
                         Token Budget Architecture (Wave 1 – Wave 3)
  ┌─────────────────────────────────────────────────────────────────────────────────────────────┐
  │ Pre-Flight Allocator: server/agent/token-budget.js (allocateInteractiveTokenBudget)         │
  │  • 扣除固定开销: Tiered Tool Schema (tiered.js) + System Guide + History Facts + Output Res │
  │  • 分层工具画像: >=32K 全量 (writing=43 / agent=72 / discuss=43); <=16K 核心+意图域包       │
  ├─────────────────────────────────────────────────────────────────────────────────────────────┤
  │ Water-Filling Context Assembler: server/context/index.js (12 Providers)                     │
  │  • Pass 1 保底配额 (PROVIDER_FLOORS) -> Pass 2 加权水漫灌 (PROVIDER_WEIGHTS)                │
  │  • KV-Cache 前缀稳定性: STATIC_EMIT_ORDER [identity, style, outline] 永远先于 DYNAMIC       │
  ├─────────────────────────────────────────────────────────────────────────────────────────────┤
  │ Mid-Run & Gateway Guards:                                                                   │
  │  • step-budget-guard.js: 多步工具循环折叠旧只读输出 (foldOlderReadOnlyToolOutputs)          │
  │  • llm.js / budgetedAiRunner.js: 截断检测 (LLM_TRUNCATED_OUTPUT) + llm_calls 日志 (050)     │
  │  • evalCostBudget.js: AsyncLocalStorage 预留/结算硬性 USD 预算与严格定价表                  │
  └─────────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 一、混合检索与 CSR GraphRAG

### 1. 持久化 SQLite 图缓存与 CSR Personalized PageRank
- **增量图索引（`server/evidence/graphIndex.js`，迁移 `045-persistent-graph-cache.js`）**：在 `graph_nodes`、`graph_edges`、`graph_meta` 表持久化维护单书知识图谱，无需外部图数据库。每当人物、世界观、实体、实体链接、世界规则、故事事件、因果边、事件见证、关系、线索、正文段落或分支墓碑变化时，通过 `sync*` 函数增量同步并递增 `bumpGraphRevision`。
- **CSR TypedArray PPR（`server/evidence/graphRag.js`）**：
  - `buildEntityPassageGraph` 以检索种子为中心执行受限多跳子图提取（`DEFAULT_MAX_NODES = 600`、`DEFAULT_SUBGRAPH_CAP = 512`，1/2/3 跳度数上限 `64/48/16`），在提取时即严格剔除被取代事件、分支墓碑事件及对当前 POV 不可见的事件/关系。
  - `runPersonalizedPageRank` 将子图压缩为 CSR（Compressed Sparse Row）TypedArray，以 `DEFAULT_ALPHA = 0.85`、`DEFAULT_MAX_ITERATIONS = 15`、`DEFAULT_EPSILON = 1e-4` 运行个性化 PageRank，`expandWithGraphPpr` 输出多跳联想证据并由 `anchors.js` 解析为标准证据锚点。

### 2. SQLite FTS5 词法索引与本地向量检索
- **FTS5 检索（`server/evidence/ftsIndex.js`，迁移 `038-hybrid-rag-fts5.js`）**：在 `evidence_fts` 虚表建立带 CJK 友好的词法分词索引（`tokenizeForStorage` / `buildFtsMatchQuery`），支持按书增量同步（`syncBookFts` / `invalidateBookFts`）；若运行环境未启用 FTS5，自动无缝降级到内存 `fallbackLexicalSearch`（BM25）。
- **本地向量检索（`server/vector/`，迁移 `033-embedding-runtime-q8.js`）**：使用 `@huggingface/transformers`（q8 量化运行时）在本地计算定稿章节分块向量，存入 `embeddings` 表（支持离线缓存目录 `NOVEL_EMBED_CACHE_DIR`）。
- **证据融合与锚点解析（`server/evidence/search.js`, `fusion.js`, `anchors.js`）**：`searchEvidence` 融合结构化、FTS5 词法、向量语义与 GraphRAG 多跳结果，并经 `GET /api/books/:bookId/evidence/anchors/:anchor` 解析任意锚点（支持章节、人物、关系、事件、线索、世界实体、规则、链接、信念等）。

---

## 二、Token Budget 架构（Wave 1 – Wave 3）

### Wave 1：网关截断策略、能力注册表与水漫灌上下文组装
1. **网关截断策略与可观测性（`server/llm.js` + 迁移 `050-token-budget-observability.js`）**：
   - `server/llm.js` 显式区分 `EMPTY_OUTPUT_CODE`（`LLM_EMPTY_OUTPUT`）与 `TRUNCATED_OUTPUT_CODE`（`LLM_TRUNCATED_OUTPUT`），严禁将 `finish_reason === 'length'` 的截断响应静默当作正常完成。
   - 迁移 `050` 为 `model_info` 增加 `max_output_tokens`，为 `llm_calls` 增加 `truncated` 与 `error_code`，全量落盘每次调用的截断与错误遥测。
2. **模型能力注册表（`server/modelInfo.js`, `server/modelProfiles.js`, `server/runtime/model-options.js`）**：
   - `modelInfo.js` 缓存官方上下文窗口（`getOfficialContextWindow`）与最大输出上限（`getCachedMaxOutputTokens`），`modelProfiles.js` 将窗口同步到当前激活模型档案，`buildModelOptions` 统一计算各操作的安全 `max_tokens`。
3. **水漫灌上下文组装器（`server/context/index.js`）**：
   - 调度 12 个上下文 Provider：`identity`, `writingTarget`, `style`, `worldview`, `scene`, `characters`, `hub`, `threads`, `outline`, `memory`, `storyState`, `retrieval`。
   - **Pass 1（保底配额 `PROVIDER_FLOORS`）**：为 `memory(800)`、`hub(500)`、`characters(400)`、`retrieval(400)`、`outline(350)`、`worldview/storyState/threads(300)`、`writingTarget/scene(200)` 预留保底 token，防止超长人设或文风包饿死核心上下文（同时对 `identity` 设 `IDENTITY_SOFT_SHARE = 0.40` 软上限）。
   - **Pass 2（加权水漫灌 `PROVIDER_WEIGHTS`）**：按权重将剩余窗口平滑分配给各活跃节，码点安全截断（`truncateToTokens` + `server/utils/truncate.js`）。
   - **KV-Cache 前缀稳定性**：按 `STATIC_EMIT_ORDER = ['identity', 'style', 'outline']` 永远排在 `DYNAMIC_EMIT_ORDER` 之前输出，最大化跨轮 Prompt Cache 命中率。

### Wave 2：交互式预分配、分层工具画像、步级守卫与预算化 AI Runner
1. **交互式预分配器（`server/agent/token-budget.js`）**：`allocateInteractiveTokenBudget` 与 `allocateAgentTokenBudget` 使用 CJK 感知估算器（`server/contextBudget.js`）先扣除所有固定开销（当前活跃工具 Schema、系统提示词、历史工具事实、摘要归档、按窗口缩放的必读章节预留 `requiredReadReservePerChapter`、当前用户消息与自适应输出预留 `resolveAdaptiveOutputReserve`），再按 `DEFAULT_SNAPSHOT_SHARE = 0.55` 划分书级快照与对话历史预算。
2. **分层意图路由工具画像（`server/tools/profiles/tiered.js`）**：
   - 当上下文窗口 `>= 32768` 时，默认加载全量画像（`writing = 43`、`agent = 72`、`agent-discuss = 43`）。
   - 当窗口 `<= 16384`（`TIERED_WINDOW_THRESHOLD`）时，`resolveTieredToolSelection` 仅加载精简核心集 `CORE_PROFILES`（8–9 个工具，约 900–1,250 tokens）+ 按用户意图确定性挂载的 `DOMAIN_PACKS`，并与基础白名单求交（`agent-discuss` 额外强制 `mutation === 'read'`），严格受 `DEFAULT_TIGHT_SCHEMA_CAP_8K = 2200` / `DEFAULT_TIGHT_SCHEMA_CAP_16K = 2450` 约束，并配合 `compactToolGuide` 压缩工具指南。
3. **多步工具循环守卫（`server/agent/step-budget-guard.js`）**：在多步 Agent 循环中每步调用 `evaluateStepBudget`，输入逼近窗口上限时自动通过 `foldOlderReadOnlyToolOutputs` 折叠较早的只读工具输出，保住 `DEFAULT_MIN_OUTPUT_FLOOR`。
4. **预算化 AI Runner（`server/simulation/budgetedAiRunner.js`）**：推演辅助模块（`storylinePlanner`、`proseRenderer`、`proseFactVerifier`）统一通过 `runBudgetedGenerateText` 调用 AI SDK，强制 `buildModelOptions`、`maxRetries: 0`、`abortSignal` 透传、截断检查以及成败必写 `llmCallLog.record`。

### Wave 3：多档位验证与严格成本控制器（`server/evalCostBudget.js`）
- **`CostBudgetController` + `AsyncLocalStorage`**：`runWithBudgetContext` 将共享预算控制器注入整条调用链（覆盖 `server/llm.js`、`server/agent/model.js`、`server/agent/agent.js`、`budgetedAiRunner.js`、`orchestrator.js`、`test/eval/run-eval.js` 与 `tools/run-world-model-acceptance.js`）。
- **前置上界预留 + 后置精确结算**：每次 LLM 调用前估算上界成本，超限时立即抛出不可重试的 `EvalBudgetExceededError`（`EVAL_BUDGET_EXCEEDED`）；在严格/live 模式下对未登记定价的模型抛出 `UnknownModelPricingError`（`UNKNOWN_MODEL_PRICING`），拒绝静默兜底定价（支持通过 `--pricing-file` 注入自定义费率表）。

---

## 核心文件映射表

| 文件路径 | 核心导出符号 | 职责说明 |
| --- | --- | --- |
| `server/evidence/graphIndex.js` | `ensureBookGraphHydrated`, `hydrateBookGraph`, `syncStoryEvent`, `syncWorldEntityLink`, `bumpGraphRevision` | 持久化 SQLite 知识图谱缓存与增量同步 |
| `server/evidence/graphRag.js` | `buildEntityPassageGraph`, `runPersonalizedPageRank`, `expandWithGraphPpr`, `getGraphCacheStats` | 种子子图提取与 CSR TypedArray 个性化 PageRank |
| `server/evidence/ftsIndex.js` | `syncBookFts`, `searchFts`, `fallbackLexicalSearch`, `isFts5Available` | SQLite FTS5 词法索引与 BM25 降级检索 |
| `server/evidence/search.js` | `searchEvidence`, `semanticHit` | 混合证据检索主入口 |
| `server/evidence/anchors.js` | `parseAnchor`, `chapterAnchor`, `worldEntity`, `belief` | 统一证据锚点编码与解析 |
| `server/context/index.js` | `assemble`, `assembleDetailed`, `PROVIDER_FLOORS`, `PROVIDER_WEIGHTS`, `STATIC_EMIT_ORDER` | 12 Provider 水漫灌上下文组装器与 KV-Cache 稳定排序 |
| `server/contextBudget.js` | `estimateTokens`, `estimateMessagesTokens`, `estimateContextUsage` | CJK 感知 Token 估算器 |
| `server/agent/token-budget.js` | `allocateInteractiveTokenBudget`, `resolveAdaptiveOutputReserve`, `requiredReadReservePerChapter` | 写作与 Agent 统一前置 Token 预算分配器 |
| `server/agent/step-budget-guard.js` | `evaluateStepBudget`, `foldOlderReadOnlyToolOutputs`, `projectStepInputTokens` | 多步 Agent 工具循环预算守卫与旧输出折叠 |
| `server/tools/profiles/tiered.js` | `resolveTieredToolSelection`, `detectIntentPacks`, `CORE_PROFILES`, `DOMAIN_PACKS`, `compactToolGuide` | 8K/16K 紧窗口分层意图路由工具画像 |
| `server/simulation/budgetedAiRunner.js` | `runBudgetedGenerateText`, `resolveInputTokenBudget`, `extractAiUsage` | 推演子系统统一预算化 AI SDK 执行器 |
| `server/evalCostBudget.js` | `CostBudgetController`, `runWithBudgetContext`, `EvalBudgetExceededError`, `UnknownModelPricingError` | 跨调用链 USD 成本预算预留/结算与严格定价校验 |

---

## 关键 API 端点

- `POST /api/books/:bookId/evidence/search` — 执行混合证据检索（支持 `narrativeScope` / POV / branch 参数）
- `GET /api/books/:bookId/evidence/anchors/:anchor` — 解析任意证据锚点详情
- `GET /api/books/:bookId/context-status` & `GET /api/books/:bookId/context-breakdown` — 查看当前上下文预算占用与各 Provider 分项明细
- `GET /api/books/:bookId/vector-status` & `POST /api/books/:bookId/chapters/reindex` — 查询本地向量索引状态与触发重建
- `POST /api/settings/refresh-models` — 刷新并缓存模型官方上下文窗口与最大输出 token 上限

---

## 相关页面

- [04. 认知隔离与心智理论](./04-epistemic-and-tom.md)
- [05. 多智能体推演与成稿管线](./05-multi-agent-simulation.md)
- [08. 评测、严格验收与 CI/CD](./08-eval-acceptance-and-ci.md)
