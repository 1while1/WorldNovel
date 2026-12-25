# 07. 章节自动抽取与备份恢复

> 上一篇：[06. 检索与上下文工程](./06-retrieval-and-context.md) · 返回主目录：[WorldNovel 技术 Wiki](./README.md) · 下一篇：[08. 评测、严格验收与 CI/CD](./08-eval-acceptance-and-ci.md)

## 模块概述

本章覆盖 WorldNovel 中保障**故事知识沉淀**与**百万字资产安全**的两大关键基础设施：

1. **章节自动抽取与提案治理（`chapterSummaryProposals.js` + `backfill.js` + `proposals.js`）**：将作者写完或定稿的章节自动拆解为带原文段落锚点的结构化事件提案（含角色状态、关系、实体状态、见证与信念变化），经由提案审阅工作台确认后进入正典台账。
2. **整册备份与 v1–v5 兼容恢复（`bookBackup.js`）**：在删书前自动将全书 60+ 张关联表与作家卡引用快照导出至 `backups/` 目录（默认保留 30 天），支持安全预览、按原 ID 整册回插、跨表环状外键两遍回填，以及对 v1–v4 历史备份的完全向后兼容。

---

## 一、章节自动抽取与回填管线

```text
  Chapter Locked / 手动触发 (POST /:bookId/chapters/:id/extract-proposals 或 backfill)
                                          │
                                          ▼
                   server/domain/chapterSummaryProposals.js
                   ├─ loadBookExtractionContext (人物/实体/状态字段/关系类型上下文)
                   ├─ formatNumberedChapterContent + chunkNumberedChapterContent
                   ├─ [Stage 1] 核心事实提案抽取
                   │    • 初始预算 STAGE1_INITIAL_MAX_TOKENS = 8000
                   │    • 截断/空输出重试 STAGE1_RETRY_MAX_TOKENS = 16000
                   │    • 仍失败则触发 buildCompactStage1Messages 精简 JSON 兜底 (16000)
                   ├─ [Stage 2] 细节丰富化 (parseStage2 -> enrichments: 因果/见证/本体/信念)
                   └─ snapQuoteToParagraph (确定性原文段落吸附: 精确 -> 归一化 -> 二元词)
                                          │
                                          ▼
                   server/domain/proposals.js (event_proposals + event_proposal_changes)
                   • 提案暂存 (迁移 041 本体暂存列) + proposal_revisions 修订历史
                   • evaluatePreCommitWarnings (规则/不变量预检告警)
                   • 单条/批量审阅: accept -> storyLedger.commitEvent | reject -> proposal_discards
```

### 核心工程细节
- **推理模型长章适配**：由于推理模型的 `reasoning_tokens` 计入 `max_tokens`，`chapterSummaryProposals.js` 将 Stage 1 初始输出预算设为 `8000`，遇到 `LLM_EMPTY_OUTPUT`、`LLM_TRUNCATED_OUTPUT` 或 `SyntaxError`（`isEmptyOrTruncatedJsonError`）时提升至 `16000` 重试，必要时退化为 `buildCompactStage1Messages` 精简模式输出 1–6 条核心提案，彻底消除长章抽取静默失败。
- **确定性原文吸附（`snapQuoteToParagraph`）**：不盲信模型给出的段落号，而是使用 `draftLexical.paragraphs(content)` 对 `source_quote` 执行精确子串 → 去标点归一化子串 → 字符 bigram 相似度吸附，再经 `chapterAnchor` 生成精确可溯源锚点。
- **断点续跑回填（`server/domain/backfill.js`，迁移 `013`）**：批量抽取多章时持久化至 `backfill_jobs` 与 `chapter_extraction_runs`。服务重启后由 `server/index.js` 自动调用 `backfill.resumeInterrupted()` 续跑未完成任务，幂等跳过已成功抽取章节（`hasSuccessfulRun`），并用 `resume_count` 防止崩溃死循环。
- **派生源新鲜度守卫（`server/domain/sourceGuard.js` & `chapterLifecycle.js`）**：章节解锁修改或卷/书结构变更时，自动标记 `volumes.summary_stale`、`story_state.stale` 及相关待审提案为 `stale`（`proposals.markStale`），防止过期提案覆盖最新剧情。

---

## 二、整册备份与 v1–v5 兼容恢复（`server/bookBackup.js`）

```text
  DELETE /api/books/:id (或显式导出)
        │
        ▼
  exportBookBackup(bookId)  ──>  <dbDir>/backups/book-<id>-<sanitizedTitle>-YYYYMMDD-HHMMSS.json
        │                        • BACKUP_VERSION = 5, RETENTION_DAYS = 30
        │                        • 按父子依赖序导出 TABLES (65+ 张表, 跳过可重建的向量 BLOB)
        │                        • 附带 style 节 (bindings + 引用作家卡 manifest 快照)
        ▼
  previewBookBackup(file)   ──>  安全文件名校验 (safeBackupPath 防路径穿越) + 依赖缺失预检
        │
        ▼
  restoreBookBackup(file)   ──>  单事务整册回插:
                                 [Pass 1] 按 TABLES 顺序插入, DEFERRED_FK_COLUMNS 先置 NULL
                                 [Pass 2] 同事务内 UPDATE 回填跨表环与自引用外键
                                 [Compat] v1–v4 缺省表/列平滑兼容 (如 v1/v2 补建 legacy 会话)
                                 [Post]   异步触发 vector/indexer.indexBookMissing 补建向量索引
```

### 备份版本演进与向后兼容矩阵（`BACKUP_VERSION = 5`）

| 备份版本 | 引入内容 | 恢复兼容策略 |
| --- | --- | --- |
| **v1** | 基础全书数据（卷章、人物、台账、提案、消息等，无 `style` 节） | 正文与台账正常恢复；预览与结果显式声明“作家卡绑定不可恢复”，绝不静默丢弃 |
| **v2** | 新增 `style` 节（`book_style_packs` 绑定行 + 引用作家卡 manifest 快照，不含向量 BLOB） | 作家卡为全局共享资产：存在则仅恢复绑定行（绝不改写卡内容）；若引用卡已删，默认拒绝整单，作者在预览中显式确认后可部分恢复并逐项报告缺失 |
| **v3** | 新增 `conversations` 与 `conversation_summaries`（仅书内会话，不含 global 会话），`messages` 含 `conversation_id` 与 `tool_facts_json` | 恢复 v1/v2 旧备份时，自动为缺失 `conversation_id` 的历史消息补建书内 legacy 会话，不留孤儿消息 |
| **v4** | 新增 `planning_notes`、`handoffs`（`origin_conversation_id` 原样保留为审计痕迹）以及 `world_entities`、`entity_field_definitions`、`entity_state_values`、`world_rules` | 缺失表按空集平滑跳过 |
| **v5** | 新增 `simulation_storylines` 与 `simulation_render_verifications`（并完整覆盖 `simulation_sessions`、`simulation_turns`、`simulation_character_states`、`simulation_renders`、`simulation_checkpoints`、`simulation_action_ledger`、`simulation_llm_cassettes`、`offscreen_*`、`world_clocks` 等全部世界模型表） | 完全向后兼容 v1–v4；支持端到端验收 Stage 4“中断 → v5 备份 → 删书 → 恢复 → 续跑”零丢失等价验证 |

### 环状与自引用外键两遍回填（`DEFERRED_FK_COLUMNS`）
为避免开启 `PRAGMA foreign_keys = ON` 时因跨表循环依赖（如 `timeline_branches.fork_event_id ↔ story_events.branch_id`）或同表自引用导致插入失败，`restoreBookBackup` 对以下 6 张表的特定列执行“先置 `NULL` 插入 → 同事务二遍 `UPDATE` 回填”：
- `world_entity_links`: `valid_from_event_id`, `valid_to_event_id`, `branch_id`
- `timeline_branches`: `fork_event_id`
- `story_events`: `supersedes_event_id`, `replaces_canonical_event_id`
- `character_beliefs`: `supersedes_belief_id`, `superseded_by`, `transmission_id`
- `epistemic_transmissions`: `source_transmission_id`
- `scheduled_events`: `parent_scheduled_event_id`

---

## 核心文件映射表

| 文件路径 | 核心导出符号 | 职责说明 |
| --- | --- | --- |
| `server/domain/chapterSummaryProposals.js` | `extractChapterProposals`, `scheduleChapterExtraction`, `snapQuoteToParagraph`, `loadBookExtractionContext` | 两阶段章节事实抽取、预算阶梯重试与段落锚点吸附 |
| `server/domain/backfill.js` | `startBackfill`, `getStatus`, `cancelBackfill`, `resumeInterrupted`, `hasSuccessfulRun` | 批量历史章节回填任务持久化与重启断点续跑 |
| `server/domain/proposals.js` | `createProposal`, `acceptProposal`, `rejectProposal`, `mergeProposal`, `batchReview`, `evaluatePreCommitWarnings` | 提案生命周期治理、乐观锁、修订追踪与批量审阅 |
| `server/domain/chapterRecycle.js` | `deleteChapterWithRecycle`, `restoreRecycledChapter`, `listRecycledChapters` | 章节级回收站与恢复（迁移 `025`） |
| `server/bookBackup.js` | `exportBookBackup`, `previewBookBackup`, `restoreBookBackup`, `listBackups`, `deleteBackup`, `purgeOldBackups` | 整书 v1–v5 JSON 备份、安全路径校验、环状外键两遍恢复与 30 天保留清理 |
| `server/routes/books.js` | `/recycle-bin`, `/recycle-bin/preview`, `/recycle-bin/restore`, `/:id/delete-preview` | 书库回收站与删书前预览接口 |
| `server/routes/chapters.js` | `/:bookId/chapters/:id/extract-proposals`, `/:bookId/chapter-recycle` | 单章抽取触发与章节回收站接口 |
| `server/routes/ledger.js` | `/:bookId/ledger/proposals/*`, `/:bookId/ledger/backfill/*`, `/:bookId/ledger/extraction-runs` | 提案审阅、回填管理与抽取运行记录接口 |

---

## 相关页面

- [01. 全局架构与核心数据流](./01-architecture-and-dataflow.md)
- [03. 世界模型核心引擎](./03-world-model-engine.md)
- [05. 多智能体推演与成稿管线](./05-multi-agent-simulation.md)
- [08. 评测、严格验收与 CI/CD](./08-eval-acceptance-and-ci.md)
