# 第 06 章：混合检索与 Token 预算工程

> **核心源码锚点**：`server/evidence/graphIndex.js` · `server/evidence/graphRag.js` · `server/evidence/ftsIndex.js` · `server/evidence/fusion.js` · `server/evidence/search.js` · `server/vector/embed.js` · `server/vector/indexer.js` · `server/vector/search.js` · `server/context/index.js` · `server/context/history-budget.js` · `server/contextBudget.js` · `server/evalCostBudget.js` · `server/simulation/budgetedAiRunner.js` · `server/runtime/model-options.js`

---

## 1. 混合证据检索架构（Hybrid Retrieval）

单靠向量检索（Dense Retrieval）无法解决长篇小说的两大刚需：**精确专有名词匹配**（人名、地名、法宝、时间标签）与**跨章节多跳关系推理**（例如「从一把遗失的玉佩 → 查到旧主人 → 查到三年前的盟约事件 → 查到对应伏笔段落」）。WorldNovel 在 `server/evidence/` 与 `server/vector/` 中构建了 **四路协同 + 融合重排** 的本地混合检索引擎：

```text
查询 Query (含可选 bookId / viewerCharacterId / branchId)
  ├── [1] 结构化锚点检索 (server/evidence/structured.js)  -> 精确命中角色/实体/事件/设定条目
  ├── [2] CJK FTS5 词法检索 (server/evidence/ftsIndex.js) -> 汉字 n-gram + 英文词元 BM25 检索
  ├── [3] 本地向量语义检索 (server/vector/search.js)       -> Q8 本地嵌入余弦相似度检索
  └── [4] 持久化 GraphRAG + CSR PPR (graphIndex.js + graphRag.js) -> 种子实体多跳图扩展
            │
            ▼
      server/evidence/fusion.js (RRF / 加权融合去重)
            │
            ▼
      server/evidence/search.js (searchEvidence: 视角过滤 + 锚点封装)
```

---

## 2. 持久化 GraphRAG 与 CSR 个性化 PageRank

### 2.1 持久化知识图谱增量同步（`server/evidence/graphIndex.js` + 迁移 `045`）

早期每次检索临时扫描全库建图在 30–50 章规模下延迟过高。迁移 `045-persistent-graph-cache.js` 将实体-事件-段落图谱持久化至 `graph_nodes`、`graph_edges` 与 `graph_meta`（带书级版本号 `revision`）：
- **全量水合与按需增量同步**：首次查询触发 `ensureBookGraphHydrated` / `hydrateBookGraph`；之后每当领域层变更数据时，直接调用细粒度增量函数（`syncCharacter`、`syncWorldEntity`、`syncWorldEntityStates`、`syncWorldEntityLink`、`syncWorldRule`、`syncStoryEvent`、`syncCausalEdge`、`syncEventWitness`、`syncRelation`、`syncThread`、`syncChapterPassages`、`syncBranchTombstone`）并递增 `bumpGraphRevision`，保证增量更新 P95 延迟低于 `50ms`（见 `run-eval.js` 门禁 `graphrag_incremental_update_p95_ms`）。

### 2.2 CSR 个性化 PageRank 多跳扩展（`server/evidence/graphRag.js`）

`server/evidence/graphRag.js` 从持久化图谱中抽取种子节点的局部子图，压缩为紧凑邻接结构执行个性化 PageRank（PPR）：

```js
// server/evidence/graphRag.js
const DEFAULT_MAX_NODES = 600;        // 子图最大节点上限
const DEFAULT_SUBGRAPH_CAP = 512;     // PPR 子图采样上限
const DEFAULT_HOP1_DEGREE_CAP = 64;   // 1跳度数上限（防超级节点爆炸）
const DEFAULT_HOP2_DEGREE_CAP = 48;   // 2跳度数上限
const DEFAULT_HOP3_DEGREE_CAP = 16;   // 3跳度数上限
const DEFAULT_ALPHA = 0.85;           // 阻尼系数
const DEFAULT_MAX_ITERATIONS = 15;    // 最大幂迭代次数
const DEFAULT_EPSILON = 1e-4;         // 收敛阈值
const MAX_GRAPH_CACHE_ENTRIES = 16;   // 内存 LRU 缓存容量（按 graph_meta.revision 自动失效）
const SQL_IN_CHUNK_SIZE = 200;        // SQL IN 分块大小
```

- **三级度数封顶（64 / 48 / 16）**：防止主角或核心地点等高连接度超级节点把整本书拉进子图，将冷启动与热缓存 PPR 的 P95 延迟稳定控制在 `< 150ms`。
- **核心入口**：`buildEntityPassageGraph`、`runPersonalizedPageRank`、`expandWithGraphPpr`。

---

## 3. CJK FTS5 与本地 Q8 向量检索

### 3.1 CJK 感知 FTS5 全文索引（`server/evidence/ftsIndex.js` + 迁移 `038`）
- SQLite 原生 FTS5 默认按空格分词，对中文无效。`ftsIndex.js` 通过 `CJK_RUN_RE`（匹配中日韩统一表意文字区段）与 `WORD_RE` 在 `tokenizeText` / `tokenizeForStorage` 中将中文切分为连续字元/二元组词袋，写入 FTS5 虚表，并在查询时由 `buildFtsMatchQuery` 构造安全 MATCH 表达式。
- 自动排除纯认知审计事件（`NON_EPISTEMIC_AUDIT_EVENT_CLAUSE`），并在 SQLite 未编译 FTS5 时自动降级至 `fallbackLexicalSearch`。

### 3.2 本地 Q8 向量检索（`server/vector/` + 迁移 `033`）
- `server/vector/embed.js` 基于 `@huggingface/transformers`（本地离线缓存，由 `NOVEL_EMBED_CACHE_DIR` 控制）运行 Q8 量化嵌入模型，单段截断上限 `EMBED_TEXT_MAX = 480`。
- `server/vector/indexer.js` 与 `server/vector/store.js` 将章节段落与设定摘要的向量持久化在 SQLite 中（不写入 v5 JSON 备份，恢复时按需重建），由 `server/vector/search.js` 执行本地余弦相似度召回，最终交由 `server/evidence/fusion.js#fuse` 与 `search.js#searchEvidence` 融合输出。

---

## 4. 12-Provider 上下文编排器（`server/context/index.js`）

写作对话与 Agent 运行时，系统提示词并非静态模板，而是由 `server/context/index.js` 调度 **12 个上下文 Provider** 动态组装：

```js
// server/context/index.js
const PROVIDERS = [
  identity, writingTarget, style, worldview, scene,
  characters, hub, threads, outline, memory, storyState, retrieval,
];
```

### 4.1 两遍防饥饿预算分配（Two-Pass Starvation-Free Allocation）

为确保在 **8K / 16K / 32K / 64K / 128K** 全档位上下文窗口下，既不会溢出，也不会让某个超长节（例如 16K 的 `identity` 或满载文风包）饿死大纲、状态簿或检索证据，`assemble` / `assembleDetailed` 执行两遍分配算法：

1. **Pass 1 — 保底配额（`PROVIDER_FLOORS`）**：
   - `memory: 800`, `hub: 500`, `characters: 400`, `retrieval: 400`, `outline: 350`, `worldview: 300`, `storyState: 300`, `threads: 300`, `writingTarget: 200`, `scene: 200`。
   - `IDENTITY_SOFT_SHARE = 0.40`：当其他活跃节仍需 token 时，限制 `identity` 占比不超过 40%。
2. **Pass 2 — 加权水漫灌（`PROVIDER_WEIGHTS`）**：
   - 将剩余预算按权重平滑分配给尚未满足完整内容的 Provider：`memory (2.0)` > `identity/style/hub/retrieval (1.5)` > `worldview/characters/outline (1.2)` > `threads/storyState/scene (1.0)` > `writingTarget (0.8)`。
   - 截断采用码点安全截断 `truncateToTokens`（避免截断半个 UTF-16 代理对/汉字）并保留 `BUDGET_TRUNCATE_SUFFIX`。

### 4.2 KV-Cache 前缀稳定性（Prefix Stability）

```js
// server/context/index.js
const STATIC_EMIT_ORDER  = ['identity', 'style', 'outline'];
const DYNAMIC_EMIT_ORDER = ['worldview', 'characters', 'hub', 'threads', 'storyState', 'memory', 'scene', 'writingTarget', 'retrieval'];
```

无论当前轮检索与记忆如何变化，纯静态书级节（`identity` → `style` → `outline`）永远排在动态节之前且顺序确定，从而最大化 LLM 推理服务的 KV-Cache 前缀命中率（对应 `run-eval.js` 门禁 `budget_matrix_prefix_mutation_count == 0`）。

---

## 5. Token 预算工程（Wave 1–3）与推理模型兼容

WorldNovel 的 Token 与成本预算体系跨越三个演进波次（Wave 1–3），配合迁移 `050-token-budget-observability.js` 实现全链路可观测：

| 层次 | 核心模块 | 解决的问题与关键机制 |
|---|---|---|
| **Wave 1：CJK 感知估算与历史窗口** | `server/contextBudget.js`、`server/context/history-budget.js` | `estimateTokens` / `estimateMessagesTokens` / `estimateContextUsage` 提供 CJK 感知的精确 token 估算；`history-budget.js` 与 `server/conversations/` 在对话过长时执行滚动摘要压缩，防止历史消息挤爆窗口 |
| **Wave 2：推演受控运行与先验成本控制** | `server/simulation/budgetedAiRunner.js`、`server/evalCostBudget.js` | `resolveSafeContextWindow` / `resolveInputTokenBudget` 动态计算安全输入上限；`CostBudgetController`（`runWithBudgetContext`）在每次 LLM 调用**之前**估算费用上界（`estimateUpperBoundCostUsd`），超限时立即抛出 `EvalBudgetExceededError` 硬熔断，未知模型在严格模式下抛出 `UnknownModelPricingError` |
| **Wave 3：推理模型线协议与看门狗兼容** | `server/runtime/model-options.js`、`server/runtime/thinking-mode.js`、`server/modelProfiles.js` | 统一输出预算边界（`OUTPUT_TOKEN_FLOOR = 4096`、`OUTPUT_TOKEN_CEIL = 16000`）；声明式区分**严格线协议推理族**（`o1/o3/o4`、`gpt-5`、`deepseek-reasoner/r1`、`qwq`：自动 `omitTemperature: true` + `useMaxCompletionTokens: true`）与**标准线协议推理族**（11 个内置模型：保留 `temperature`/`max_tokens` 并支持思考开关）；为所有推理模型自动授予 `REASONING_WATCHDOG_MS`（540s）看门狗预算，避免长思考期被提前掐断 |

---

## 6. 本章小结与延伸阅读

- **核心收获**：持久化 GraphRAG（CSR PPR）+ CJK FTS5 + 本地向量构成亚百毫秒级多跳混合检索；12-Provider 两遍防饥饿编排与 KV-Cache 静态前缀稳定化解决 8K–128K 窗口适配；先验成本控制器与推理模型能力注册表彻底消除预算失控与推理模型线协议踩坑。
- **下一章**：进入 [第 07 章：自动抽取、提案治理、v5 备份与严格评测验收](./07-extraction-governance-backup-and-eval.md)，完成从章节自动抽取、v5 环状外键备份到 35 项 `run-eval` 门禁与 6 阶段验收的闭环。
