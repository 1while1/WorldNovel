# Architecture

WorldNovel keeps authoring data in a local application while allowing the author to choose a model provider. The implementation combines a React 19 client, an Express 5 API, a tool-using agent runtime, a local SQLite database (`node:sqlite`), and author-directed world-model and multi-agent simulation subsystems whose outputs are staged as proposals before canon acceptance.

## Request and data flow

```text
Author → React workspace & World Studio → Express routes
                                            ├─ Domain services → SQLite (node:sqlite, WAL + FTS5)
                                            ├─ Context providers → hybrid retrieval / story knowledge
                                            ├─ Simulation orchestrator → sandboxed GM + character agents
                                            └─ Agent / LLM gateway → configured model provider
```

React pages and components live in `frontend/`. Vite builds the production UI into `public/`; Express serves it. `frontend/AppRouter.jsx` owns application routing. The writing transport (`frontend/lib/chat-transport.js`), World Studio API client (`frontend/lib/world-model-api.js`), and shared event hub (`frontend/lib/chat-event-hub.js`) coordinate streaming updates and cancellation across both writing chat and director simulations.

`server/routes/` exposes the HTTP API, including world-model routes for ontology and rules (`world.js`), bi-temporal ledger and causal edges (`ledger.js`), scenes (`scenes.js`), timeline branches (`branches.js`), epistemic state (`epistemic.js`), evidence search and anchor resolution (`evidence.js`), and headless simulations (`simulation.js`). Domain services under `server/domain/` manage chapter lifecycle, story events, proposals, world entities/rules, scenes, branches, causal graphs, epistemic beliefs, disclosure gating, and two-tier consistency verification. `server/db.js` initializes Node.js built-in `node:sqlite` (`DatabaseSync` with `PRAGMA journal_mode = WAL`) and versioned migrations (`001` through `040-temporal-belief-versioning.js`); persistence uses a local database file and a single-instance lock. This design avoids requiring a separate database service, while making the application a single local server rather than a distributed service.

## Agent and author control

Agent execution lives in `server/agent/`. Tools are registered centrally in `server/tools/registry.js` and selected through profiles in `server/tools/profiles/` (`writing`, `agent`, `agent-discuss`, `character`). Discussion and execution have different permissions. Story-event changes—including those promoted from timeline branches or multi-agent simulations—are staged as `event_proposals` and explicitly accepted before becoming recorded story facts; maintain the existing confirmation, optimistic-locking, and audit boundaries when adding behavior.

Writing chat has a per-book concurrency guard (`book:write:<bookId>`) managed by `server/runtime/run-service.js` and propagates cancellation. Headless multi-agent simulations (`server/simulation/orchestrator.js`) acquire isolated `sim:session:<simId>` (and optional `branch:write:<bookId>:<branchId>`) locks rather than `book:write:<bookId>`, so writing and discussion remain unblocked. The frontend transport and shared event hub (`frontend/lib/chat-event-hub.js`) are part of that contract. A new entry point should use those shared mechanisms rather than starting a parallel writing run.

## Memory and context

`server/context/` assembles selected story knowledge within a reserved-floor token budget (`server/context/index.js`), including active scene metadata (`providers/scene.js`), open plot threads (`providers/threads.js`), character hub projections (`providers/hub.js`), and memory/retrieval providers. Conversation services persist history and support compression; derived summaries and proposals track source state so stale material can be detected.

`server/vector/` computes embeddings locally with Hugging Face Transformers.js, stores vectors in SQLite, and performs similarity retrieval. `server/evidence/` combines dense vector search, local SQLite FTS5 lexical indexing (`ftsIndex.js`, with in-memory BM25 fallback), structured search (`structured.js`), and in-process entity-passage Personalized PageRank (`graphRag.js`) with full evidence anchor resolution (`anchors.js`) under `narrativeScope` and POV epistemic filtering. Local embeddings need an initial model download, then can use the local cache.

RAG supports retrieval and context selection; it does not guarantee that a model will preserve every story constraint. Remote model calls send selected prompts and context to the configured provider. Local storage and local embedding inference do not make those remote calls offline.

## Extension points

- Add frontend behavior through React pages, components and shared libraries.
- Add domain operations through the relevant service and route contracts.
- Add agent capabilities through the registry and the appropriate permission profiles.
- Add context sources through the context-provider pipeline and its budget rules.
- Add schema changes through versioned migrations and migration tests.

## Shipped World-Model & Simulation Subsystems (Phases 1–4)

WorldNovel has shipped all four phases of the [World-Model Architecture & Migration Blueprint](world-model-blueprint.md) (migrations `034-entity-event-ontology.js` through `040-temporal-belief-versioning.js`) on its existing React, Express, and `node:sqlite` stack while preserving optimistic locking, proposal governance, and local-first operation:

1. **Phase 1 — Baseline Stabilization, Structured World Ontology & Declarative Rules**: Shipped typed `world_entities`, `entity_field_definitions`, `entity_state_values`, and `world_rules` (`034-entity-event-ontology.js`, `035-core-fk-indexes.js`) with `/api/books/:bookId/world/entities` and `/api/books/:bookId/world/rules`, plus full evidence anchor resolution (`server/evidence/anchors.js`, `GET /api/books/:bookId/evidence/anchors/:anchor`).
2. **Phase 2 — Bi-Temporal Scenes, Epistemic Isolation & Branchable Timeline Snapshots**: Shipped first-class `scenes`, `timeline_branches`, `branch_event_tombstones`, and `event_causal_edges` (`036-bitemporal-scenes-branches.js`), `event_witnesses` and temporal-versioned `character_beliefs` (`037-epistemic-beliefs.js`, `040-temporal-belief-versioning.js`), POV-scoped `narrativeScope` filtering, and reserved-floor context budgeting (`server/context/index.js`, `providers/scene.js`, `providers/threads.js`).
3. **Phase 3 — Hybrid Graph RAG, Causal Graph & Tiered Consistency Verifier**: Shipped `evidence_fts` FTS5 indexing (`038-hybrid-rag-fts5.js`, `server/evidence/ftsIndex.js`), in-process entity-passage PPR (`server/evidence/graphRag.js`), causal DAG impact analysis (`server/domain/causalGraph.js`), Tier 1 deterministic SQLite invariants (`server/domain/consistencyInvariants.js`), and Tier 2 evidence-grounded atomic claim verification (`server/domain/consistencyVerifier.js`, `POST /api/books/:bookId/chapters/:id/verify-consistency`).
4. **Phase 4 — Headless Game Master Simulation, Disclosure Gate & World Studio UI**: Shipped persistent `simulation_sessions` and `simulation_turns` (`039-simulation-sessions.js`), headless Game Master + character rehearsal orchestration (`server/simulation/orchestrator.js`, `server/simulation/scratchpad.js`) with `sim:session:<simId>` locks and post-turn epistemic leak gating (`server/domain/disclosureGate.js`), unified simulation SSE in `frontend/lib/chat-event-hub.js` and `frontend/lib/world-model-api.js`, and World Studio panels (`WorldOntologyPanel.jsx`, `ScenesBranchesPanel.jsx`, `EpistemicInspectorPanel.jsx`, `CausalTimelinePanel.jsx`, `ConsistencyVerifierPanel.jsx`, `DirectorSimulationPanel.jsx`, `RelationMap.jsx`, and `ModelProfilesPanel.jsx`).

Keep examples and validation data synthetic. Production manuscripts, private style corpora and model credentials belong outside the public source distribution.
