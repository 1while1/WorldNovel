# 08. 评测、严格验收与 CI/CD

> 上一篇：[07. 章节自动抽取与备份恢复](./07-extraction-and-backup.md) · 返回主目录：[WorldNovel 技术 Wiki](./README.md)

## 模块概述

WorldNovel 建立了四层递进的质量保障与回归门禁体系：

1. **长程合成基准评测（`test/eval/`）**：在完全隔离的临时 SQLite 库上构建 30–50 章合成语料，量化评估一致性、认知隔离、自动抽取、GraphRAG 延迟、推演质量、散文支撑度、反事实敏感度与多档位（8K–128K）Token 预算遥测。
2. **零剧透连续多章沙盒（`test/eval/eval-continuous-sandbox.js`）**：仅注入初始条件（零预置未来章节），将第 $k$ 章经确认的产出真实链式写入台账并自然继承至第 $k+1$ 章，全程审计未来章节金丝雀（canary）与私密真相零泄露。
3. **端到端 6 阶段严格验收（`tools/run-world-model-acceptance.js`）**：完整串联世界初始化、30 天推演与离屏演化、独立分支对比、中断-v5 备份-删书-恢复-续跑等价校验、故事线-双视角渲染-双向验证-显式导出，以及 20–50 章稳定性回归。
4. **契约测试与 GitHub Actions CI 门禁（`.github/workflows/ci.yml`）**：在 Node 24 环境下强制执行安全审计、Biome 检查、Vite 构建、后端全量测试、Wave 3 预算与故障注入专项、离线评测防回归、前端 Vitest 单测及原生/离线本地 Embedding 校验。

---

## 质量保障与 CI/CD 门禁全景

```text
  PR -> dev (.github/workflows/ci.yml + auto-merge.yml)
        │
        ├─ [Gate 1] npm ci --no-audit --no-fund + npm audit (all & --omit=dev)
        ├─ [Gate 2] npx biome check frontend + npm run build (Vite 8)
        ├─ [Gate 3] npm test (node --test --test-concurrency=1 test/*.test.js test/api/*.test.js)
        │             • 含 db-migrations.test.js / world-model-docs-contract.test.js /
        │               round3-strict-acceptance.test.js / round4-strict-acceptance.test.js /
        │               round5-continuous-eval.test.js / wave1..wave3 测试套件
        ├─ [Gate 4] Wave 3 Token-Budget Matrix + Fault Injection + Capability Parity + Eval Gates
        │             • node test/eval/run-eval.js --fail-on-regression --tiers=8192,16384,32768,65536,131072
        ├─ [Gate 5] npm run test:fe -- --no-file-parallelism (Vitest + jsdom)
        └─ [Gate 6] node tools/verify-embedding-runtime.js (Online + --offline 缓存双验)
```

---

## 核心评测与验收工具详解

### 1. 长程基准评测套件（`test/eval/`）
入口脚本 `test/eval/run-eval.js`（`npm run eval`）默认在临时 SQLite 库中运行，结束后自动清理，支持 `--mode=mock|live`、`--chapters=36`、`--continuous-chapters=N`、`--allow-paid-long-run`、`--tiers=8192,16384,32768,65536,131072`、`--max-cost-usd`、`--pricing-file`、`--fail-on-regression` 与 `--out-dir` 参数：

| 文件路径 | 评测维度 |
| --- | --- |
| `test/eval/run-eval.js` | 主调度器、CLI 参数解析、成本预算控制器集成、回归比对与结构化报告输出 |
| `test/eval/corpus.js` | 合成多章语料生成器与 `seedInitialConditionsCorpus`（纯初始条件种子） |
| `test/eval/eval-consistency.js` | Tier 1 不变量与 Tier 2 原子主张一致性检出率评测 |
| `test/eval/eval-epistemic.js` | 一阶/二阶认知隔离与 `disclosureGate` 拦截率评测 |
| `test/eval/eval-extraction.js` | 章节自动抽取精确率、召回率与段落锚点吸附准确率评测 |
| `test/eval/eval-graphrag-latency.js` | 持久化图缓存 + CSR PPR 召回质量与 P50/P95 延迟（`percentile`）评测 |
| `test/eval/eval-simulation.js` | 多智能体 BDI 推演合规性与因果连贯性评测 |
| `test/eval/eval-prose-support.js` | 渲染散文双向事实验证支撑率评测 |
| `test/eval/eval-sensitivity.js` | 反事实输入扰动敏感度评测 |
| `test/eval/eval-budget-telemetry.js` | `8K / 16K / 32K / 64K / 128K` 五档窗口预算分配、截断率与防饿死遥测 |
| `test/eval/pov-audit.js` | `createPovAuditAccumulator`、`auditPromptPayload`、`auditRenderedProseOutput` 视角泄露审计器 |

### 2. 连续多章零剧透沙盒（`test/eval/eval-continuous-sandbox.js`）
针对传统静态基准“全书章节预先入库可能发生未来信息泄露”的风险，连续沙盒仅播种初始条件（`seedInitialConditionsCorpus`），逐章运行多智能体推演并将第 $k$ 章被采纳的结果真实写入 `storyLedger`、`character_commitments`、`character_beliefs`、`story_threads`、实体资源与 `offscreenEngine`，使第 $k+1$ 章自然继承。同时埋设三枚未来章节金丝雀（`FUTURE_CH_CANARY_ALPHA_991` / `BETA_992` / `GAMMA_993`）与私密真相令牌，支持确定性故障注入（`injectFutureCanary`、`leakMisbelief`）反向验证审计器灵敏度，并在章节边界校验断点恢复幂等性。

### 3. 端到端 6 阶段严格验收（`tools/run-world-model-acceptance.js`）
通过 `npm run test:acceptance` 运行（支持 `--mode=mock|live`、`--chapters`、`--turns`、`--proactive/--no-proactive`、`--max-cost-usd`、`--pricing-file`、`--skip-stability`、`--out-dir`），严格校验 6 个完整阶段：
1. **Stage 1（世界初始化）**：建立 2 势力、3 冲突角色、1 份私密情报、受限资源与 1 项限时承诺。
2. **Stage 2（30 天多回合推演）**：执行多回合世界时钟推进、离屏角色离场与回归、可追踪跨角色因果链及主动模式控制。
3. **Stage 3（独立分支对比）**：基于修改后的初始条件创建独立分支，验证结果分叉且零污染主线。
4. **Stage 4（灾备恢复等价性）**：推演中途暂停 → 导出 **v5 备份** → 删除原书 → 恢复备份 → 续跑，校验全部 6 类推演表、世界时钟与 `offscreen_enabled` 状态幂等等价。
5. **Stage 5（成稿与双向核验）**：故事线规划 → 双 POV 散文渲染 → 双向事实验证（含 POV 泄露审计）→ 显式导出。
6. **Stage 6（归档与稳定性）**：结构化 JSON 归档（输入、轨迹、成本遥测、裁决结论）及 20–50 章长程稳定性回归。

### 4. 关键契约与专项测试
- **文档契约（`test/world-model-docs-contract.test.js`）**：强制核心架构文档引用内置 `node:sqlite`、禁止陈旧标记、校验 `docs/world-model-blueprint.md` 引用最新迁移（`052-simulation-world-state-persistence.js`）与 `npm run eval`，并验证 `AGENTS.md` Code map 中每个路径真实存在于磁盘。
- **迁移不变量（`test/db-migrations.test.js`）**：验证 `MIGRATION_FILES` 与 `MIGRATIONS` 严格顺序对齐、幂等重放、外键完整与索引自愈。
- **严格验收与预算测试**：`test/wave1-token-budget-gateway-context.test.js`、`test/wave2a-interactive-budget-and-compaction.test.js`、`test/wave2b-bitemporal-retcon-budget.test.js`、`test/wave2b-simulation-fail-closed-budget.test.js`、`test/wave2c-extraction-render-verify-budget.test.js`、`test/wave3-multi-tier-budget-matrix.test.js`、`test/wave3-starvation-fault-injection.test.js`、`test/wave3-model-capability-parity.test.js`、`test/wave3-eval-gates.test.js`、`test/round3-strict-acceptance.test.js`、`test/round4-strict-acceptance.test.js`、`test/round5-continuous-eval.test.js`、`test/e2e-world-model-acceptance.test.js`。

### 5. GitHub Actions CI/CD 流程
- **`.github/workflows/ci.yml`**：在 `push`（`dev`/`main`，忽略纯 `*.md`/`LICENSE`）与 `pull_request` 时触发，使用隔离的 `$RUNNER_TEMP/plotforge-ci.db` 与 `$RUNNER_TEMP/plotforge-model-cache`，在 Node 24 上执行全部 6 道门禁。
- **`.github/workflows/auto-merge.yml`**：面向 `dev` 分支的非草稿同仓 PR，在所需 CI 检查全部通过后自动启用 squash merge（且该特权作业从不 checkout 或运行 PR 代码）。

---

## 核心文件映射表

| 文件路径 | 职责说明 |
| --- | --- |
| `test/eval/run-eval.js` | 30–50 章世界模型离线/在线基准评测主入口 |
| `test/eval/eval-continuous-sandbox.js` | 零剧透连续多章链式推演沙盒与金丝雀审计 |
| `test/eval/pov-audit.js` | 提示词与成稿 POV 泄露审计累加器 |
| `tools/run-world-model-acceptance.js` | 6 阶段端到端世界模型严格验收执行器 |
| `tools/verify-embedding-runtime.js` | Linux 原生与离线缓存本地 Embedding 运行时校验脚本 |
| `test/world-model-docs-contract.test.js` | 架构文档、迁移版本号与 `AGENTS.md` 路径真实性契约测试 |
| `test/db-migrations.test.js` | SQLite 51 个迁移脚本顺序、校验和与外键完整性测试 |
| `.github/workflows/ci.yml` | Node 24 全量构建、安全审计、Wave 3 预算矩阵、单测与 Embedding 门禁 |
| `.github/workflows/auto-merge.yml` | `dev` 分支 PR 自动 Squash Merge 工作流 |

---

## 相关页面

- [返回主目录](./README.md)
- [01. 全局架构与核心数据流](./01-architecture-and-dataflow.md)
- [05. 多智能体推演与成稿管线](./05-multi-agent-simulation.md)
- [06. 检索与上下文工程](./06-retrieval-and-context.md)
