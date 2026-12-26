# WorldNovel · 世界小说系统

**[English](README.md)** · [简体中文](README.zh-CN.md)

[![CI](https://github.com/1while1/WorldNovel/actions/workflows/ci.yml/badge.svg)](https://github.com/1while1/WorldNovel/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**A local-first AI writing studio for long-form creators.**

## Why WorldNovel?

Long stories outgrow a chat window. Earlier events fall out of context, character details drift, and world rules become difficult to track. WorldNovel brings an editor, a tool-using AI assistant, and local story memory into the same workspace so the author can keep control of the story.

The goal is an author-directed story world with bounded character autonomy. On `dev`, the application combines writing, planning, and hybrid story memory with a shipped world-model engine: author-directed multi-agent BDI simulation, POV epistemic isolation, a world clock, and offscreen character evolution, all staged through explicit proposal review before touching canon.

## Features

- **AI agent workflows:** separate discussion and execution modes, tiered task-specific tools, and proposals for reviewing story changes.
- **Local story memory & hybrid retrieval:** chapter chunking, local embedding inference, SQLite FTS5 lexical search, structured queries, persistent CSR GraphRAG PPR, and a water-filling budgeted context pipeline.
- **Story knowledge & world model:** manage books, volumes, chapters, characters, structured world ontology and declarative rules, bi-temporal scenes, timeline branches, outlines, and an auditable story-event ledger.
- **Multi-agent simulation & epistemic isolation:** author-directed BDI character rehearsals with POV epistemic isolation, Second-Order Theory of Mind (ToM) tracking, disclosure gating, world clock adjudication, offscreen evolution, and prose rendering with fact verification—all proposal-gated.
- **Bring your own key:** configure OpenAI-compatible providers and switch models without a hosted WorldNovel account.
- **Writing workbench:** chapter editing, streaming conversations, cancellation and interrupted-run recovery, focus mode and keyboard shortcuts.
- **Story-world overview:** a floating-island visualization of your books and their structure, with a list fallback. The start page is a navigation view; multi-agent simulation runs inside the World Studio workbench.
- **Local persistence:** one SQLite database file (`node:sqlite` `DatabaseSync` with WAL + FTS5), a single-instance lock, and automatic backups.

## Architecture

```text
Author
  └─ React writing studio & World Studio
       └─ Node.js / Express API
            ├─ Agent + context pipeline → OpenAI-compatible LLM provider
            ├─ World model + multi-agent simulation → proposal-gated story ledger
            └─ Story knowledge + hybrid RAG → SQLite (node:sqlite WAL + FTS5) + local embeddings
```

React 19 and Vite provide the frontend; Express 5 and Node.js built-in `node:sqlite` (`DatabaseSync` with WAL) provide the backend and persistence. Local hybrid retrieval combines Hugging Face Transformers.js dense vectors, SQLite FTS5 lexical search, structured search, and persistent GraphRAG PPR.

## Why local-first?

Your database and embedding computation stay on your machine. Local editing and storage work without a cloud account. The embedding model needs an initial download; cached embedding inference can then run offline. When you use a remote LLM provider, selected prompts and story context are sent to that provider. Local-first does not make remote model calls private or offline. Optional web search sends queries to a search provider; the text detector and offline distillation tools can also send selected text to external services. See [data and network behavior](docs/privacy.md) before enabling these features.

## Quick start

Node.js 24.x is recommended. Use a separate directory for your own writing data.

```bash
git clone --branch dev --single-branch https://github.com/1while1/WorldNovel.git
cd WorldNovel
npm ci
npm run build
npm start
```

Open http://localhost:3000. In **Settings → Model API** (设置 → 模型接口), configure an OpenAI-compatible provider, key and model, then create a book. The application interface is currently Chinese; the links above switch the documentation language.

The application creates its own local `data/novel.db` on first use. **This repository ships no database, manuscripts or demo-story dataset.** Tests use small synthetic fixtures. There is no hosted demo or published WorldNovel release yet.

To use a different backend port in PowerShell:

```powershell
$env:PORT = '3110'
npm start
```

For frontend development, run `npm run dev` in another terminal. Vite proxies to `http://127.0.0.1:3110` by default; `MOZHEN_DEV_ORIGIN` changes that address.

## Development and tests

Run tests with an isolated database, never your writing database:

```powershell
$env:NOVEL_DB_FILE = Join-Path ([IO.Path]::GetTempPath()) ('worldnovel-qa-' + [guid]::NewGuid() + '.db')
npm test
npm run test:fe -- --no-file-parallelism
npx biome check frontend
npm run build
Remove-Item Env:NOVEL_DB_FILE
```

On bash/zsh, use `NOVEL_DB_FILE="$(mktemp -d)/qa.db" npm test` for the backend tests.

## Roadmap

- Improve first-run guidance for model configuration and memory indexing.
- Provide English application UI alongside Chinese.
- Strengthen long-context retrieval and consistency evaluation.
- Refine author-directed multi-agent simulation workflows, world-studio ergonomics, and long-horizon evaluation coverage.

Roadmap entries describe planned work, not current capabilities.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [SECURITY.md](SECURITY.md). Use the [issue templates](https://github.com/1while1/WorldNovel/issues/new/choose) for bugs and feature requests. Never upload manuscripts, databases, backups or real API keys.

`dev` is the default branch for reviewed changes and pull requests. `main` retains the sanitized earlier stable baseline; it has not been promoted to the current `dev`. Future promotion requires explicit maintainer confirmation and successful CI, using fast-forward updates. Package version 1.2.0 is inherited metadata, not a new WorldNovel release.

## Project origin and license

WorldNovel continues the Plotforge writing tools with 13 sanitized earlier commits retained for code review and rollback. Commit IDs changed during sanitization; the private development repository and its records were not imported. Existing application architecture and internal names are retained. Start with [AGENTS.md](AGENTS.md), [architecture](docs/architecture.md), the [Technical Wiki](docs/wiki/README.md) (or open the offline interactive viewer [`docs/wiki/index.html`](docs/wiki/index.html)), [project history](docs/project-history.md), and [CHANGELOG.md](CHANGELOG.md).

[MIT](LICENSE). Existing copyright notices are preserved.
