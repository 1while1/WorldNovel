# 世界小说系统 · WorldNovel

[English](README.md) · **[简体中文](README.zh-CN.md)**

[![CI](https://github.com/1while1/WorldNovel/actions/workflows/ci.yml/badge.svg)](https://github.com/1while1/WorldNovel/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**面向长文本创作者的本地优先 AI 写作工作室。**

## 为什么做世界小说系统？

长篇故事很容易超出聊天窗口的上下文：早期情节被遗忘、人物设定漂移、世界规则前后矛盾。WorldNovel 将编辑器、能够使用工具的 AI 助手和本地故事记忆放进同一个工作空间，让作者掌握创作方向。

目标是打造“作者主导、角色具有有限自主能力的故事世界”。在 `dev` 分支上，应用已将写作、规划、混合故事记忆与世界模型引擎结合：支持作者导演的多智能体 BDI 推演、POV 认知隔离、世界时钟与离屏角色演化，所有正典变更均须经过提案显式审阅后才写入台账。

## 当前能力

- **AI Agent 工作流**：区分讨论与执行模式，按窗口分层装配任务工具，重要故事变更通过提案审阅。
- **本地故事记忆与混合检索**：章节分块、本地向量计算、SQLite FTS5 词法检索、结构化检索、持久化 CSR GraphRAG PPR 与水漫灌预算上下文管道。
- **故事知识与世界模型**：作品、卷、章节、人物、结构化世界本体与声明式规则、双时态场景、时间线分支、大纲和带审计的故事事件账本。
- **多智能体推演与认知隔离**：作者主导的 BDI 角色排演、POV 认知隔离与二阶心智理论（ToM）、认知泄露门控、世界时钟动作裁决、离屏演化，以及带双向事实验证的散文渲染——全流程坚持提案准入。
- **多模型与 BYOK**：自行配置兼容 OpenAI 协议的服务商、密钥和模型，无需托管账户。
- **写作工作台**：章节编辑、流式对话、取消与中断恢复、专注模式和快捷键。
- **故事世界概览**：启动页用浮空岛展示作品结构并提供列表回退（导航视图）；多智能体推演在 World Studio 工作台内运行。
- **本地持久化**：单个 SQLite 数据库文件（Node.js 内置 `node:sqlite` `DatabaseSync` + WAL + FTS5）、单实例锁和自动备份。

## 架构

```text
作者
  └─ React 写作界面与 World Studio
       └─ Node.js / Express API
            ├─ Agent 与上下文管道 → 兼容 OpenAI 协议的模型服务
            ├─ 世界模型与多智能体推演 → 提案准入的故事事件台账
            └─ 故事知识与混合 RAG → SQLite (node:sqlite WAL + FTS5) 与本地向量模型
```

前端使用 React 19、Vite；后端使用 Express 5 与 Node.js 内置 `node:sqlite`（`DatabaseSync` + WAL）；本地混合检索结合 Hugging Face Transformers.js 稠密向量、SQLite FTS5 词法检索、结构化检索与持久化 GraphRAG PPR。

## 为什么本地优先？

数据库与向量计算保留在本机。编辑和存储不依赖云端账号；向量模型首次下载后可使用缓存离线运行。调用远程大模型时，选中的提示词和故事上下文会发送给对应服务商，本地优先不等于远程调用也完全离线或不外发。启用联网搜索会向搜索服务发送查询；主动使用文本检测、离线蒸馏的模型阶段也可能外发所选文本。使用前请阅读[数据与网络说明](docs/privacy.md)。

## 快速开始

推荐 Node.js 24.x。建议为自己的创作数据使用独立目录。

```bash
git clone --branch dev --single-branch https://github.com/1while1/WorldNovel.git
cd WorldNovel
npm ci
npm run build
npm start
```

打开 http://localhost:3000，在“设置 → 模型接口”配置服务商、密钥和模型，然后自行创建作品。应用界面目前为中文；顶部语言选项用于切换项目文档。

首次运行会在本机创建 `data/novel.db`。**仓库不附带数据库、真实小说或演示故事数据集。** 测试仅使用小型合成夹具。目前没有托管演示或 WorldNovel 正式 Release。

需要更换后端端口时，在 PowerShell 中运行：

```powershell
$env:PORT = '3110'
npm start
```

开发前端时，在另一个终端运行 `npm run dev`。Vite 默认代理到 `http://127.0.0.1:3110`，可用 `MOZHEN_DEV_ORIGIN` 修改。

## 开发与验证

测试必须使用临时数据库，不能指向自己的创作库：

```powershell
$env:NOVEL_DB_FILE = Join-Path ([IO.Path]::GetTempPath()) ('worldnovel-qa-' + [guid]::NewGuid() + '.db')
npm test
npm run test:fe -- --no-file-parallelism
npx biome check frontend
npm run build
Remove-Item Env:NOVEL_DB_FILE
```

bash/zsh 下后端测试可用 `NOVEL_DB_FILE="$(mktemp -d)/qa.db" npm test`。

## 路线图

- 改善模型配置和记忆索引的首次使用引导。
- 增加英文应用界面。
- 加强长上下文检索与一致性评估。
- 持续打磨作者主导的多智能体推演流程、World Studio 交互体验与长篇基准评测覆盖。

以上为规划，不代表已经实现。

## 参与贡献

请先阅读 [贡献指南](CONTRIBUTING.md)、[社区规范](CODE_OF_CONDUCT.md) 和 [安全政策](SECURITY.md)。问题与建议可通过 [Issue 模板](https://github.com/1while1/WorldNovel/issues/new/choose) 提交。禁止上传真实作品、数据库、备份与实际密钥。

`dev` 是默认开发分支和 PR 目标。`main` 保留清洗后的旧稳定基线，没有自动更新到当前 `dev`。以后只有维护者明确确认稳定、并通过 CI 后才快进晋级。package.json 中的 1.2.0 是继承的版本元数据，不代表已发布 WorldNovel 正式版本。

## 来源与许可

WorldNovel 延续 Plotforge 的写作工具，保留经过脱敏的 13 个历史提交，方便审查和回退。清洗改变了提交 SHA，未导入私有开发仓库及其记录；应用架构和内部名称保持不变。新 Agent 与开发者请先读 [AGENTS.md](AGENTS.md)、[架构说明](docs/architecture.md)、[技术 Wiki](docs/wiki/README.md)（或直接用浏览器打开离线交互版 [`docs/wiki/index.html`](docs/wiki/index.html)）、[项目沿革](docs/project-history.md) 与 [变更记录](CHANGELOG.md)。

遵循 [MIT](LICENSE)，保留原有版权声明。
