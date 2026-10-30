# Project history and maintenance context

WorldNovel (世界小说系统) continues the local-first writing tools developed under the Plotforge name. The repository transition preserves the current application architecture. The longer-term direction is an author-directed story world with bounded character autonomy; that direction should not be presented as an already implemented simulator.

## What earlier work established

- A React writing studio with book, volume and chapter organization, an editor, outlines, character and worldbuilding workbenches.
- Streaming writing conversations with per-book concurrency control, cancellation and recovery.
- An agent workspace with task-specific tool permissions and distinct discussion and execution behavior.
- Local story knowledge, chapter retrieval, context budgets, conversation compression and source-state tracking.
- A proposal-and-acceptance boundary for story facts, including an auditable event ledger.
- Multiple configurable OpenAI-compatible model providers and local SQLite persistence.
- A story-world overview that visualizes book structure as floating islands. It is a navigation surface, not autonomous character simulation.

## Why these choices matter

Local persistence and local embeddings reduce infrastructure requirements and keep those operations on the author's machine. Shared writing transport, cancellation and tool-governance boundaries protect the consistency of a long-running authoring session. Proposals let the author review story changes before accepting them as facts.

Preserve those boundaries when extending the project. Do not infer that a newer UI or a world-oriented project name authorizes replacing the current architecture.

## Reading earlier changes

The migration retains 13 sanitized commits from the earlier public dev/main history, followed by WorldNovel maintenance commits. It does not import the private development repository, old tags, releases, pull-request refs or unmerged branches. Use `git log --all --oneline --graph` and nearby tests to inspect earlier work. Sanitization changed commit IDs; the old-to-new correspondence is kept privately by the maintainer.

The default branch is dev. The main branch stays at the sanitized earlier stable ancestor; migration does not promote the latest dev. Roll back code with a reviewed revert or a separate checkout of a sanitized commit. Never fetch or merge the old private repository into this one to recover history.

Code rollback and database restoration are separate operations. Before testing older code against user data, use a compatible isolated database backup and review the relevant migrations.

## Future work

Current priorities include improving first-run model setup, English UI support, retrieval and consistency evaluation, and exploring bounded character autonomy. External project integration and autonomous world simulation remain future work.

For new changes, record the concrete problem, resulting behavior and actual validation in the commit and changelog. Keep architectural decisions in public documentation only after removing private story and operational details.
