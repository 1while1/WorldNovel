# Architecture

WorldNovel keeps authoring data in a local application while allowing the author to choose a model provider. The existing implementation combines a React client, an Express API, a tool-using agent, and a local SQLite database. It does not currently implement autonomous world simulation.

## Request and data flow

```text
Author → React workspace → Express routes
                              ├─ Domain services → SQLite
                              ├─ Context providers → local retrieval / story knowledge
                              └─ Agent / LLM gateway → configured model provider
```

React pages and components live in `frontend/`. Vite builds the production UI into `public/`; Express serves it. `frontend/AppRouter.jsx` owns application routing. The writing transport and shared event hub coordinate streaming updates and cancellation.

`server/routes/` exposes the HTTP API. Domain services under `server/domain/` manage chapter lifecycle, story events, proposals and related state. `server/db.js` initializes sql.js and migrations; persistence uses a local database file and a single-instance lock. This design avoids requiring a separate database service, while making the application a single local server rather than a distributed service.

## Agent and author control

Agent execution lives in `server/agent/`. Tools are registered centrally and selected through profiles in `server/tools/`. Discussion and execution have different permissions. Story-event changes are proposed and accepted before becoming recorded story facts; maintain the existing confirmation and audit boundaries when adding behavior.

Writing chat has a per-book concurrency guard and propagates cancellation. The frontend transport and event hub are part of that contract. A new entry point should use those shared mechanisms rather than starting a parallel writing run.

## Memory and context

`server/context/` assembles selected story knowledge within a context budget. Conversation services persist history and support compression; derived summaries and proposals track source state so stale material can be detected.

`server/vector/` computes embeddings locally with Hugging Face Transformers.js, stores vectors in SQLite, and performs similarity retrieval. The evidence layer combines retrieval with story references. Local embeddings need an initial model download, then can use the local cache.

RAG supports retrieval and context selection; it does not guarantee that a model will preserve every story constraint. Remote model calls send selected prompts and context to the configured provider. Local storage and local embedding inference do not make those remote calls offline.

## Extension points

- Add frontend behavior through React pages, components and shared libraries.
- Add domain operations through the relevant service and route contracts.
- Add agent capabilities through the registry and the appropriate permission profiles.
- Add context sources through the context-provider pipeline and its budget rules.
- Add schema changes through versioned migrations and migration tests.

## Planned evolution: World-Model Blueprint

For the longer-term roadmap evolving WorldNovel from a single-agent writing studio into an author-directed world-model system on its existing React, Express, and SQLite stack, see the [Phased World-Model Architecture & Migration Blueprint](world-model-blueprint.md). It specifies four incremental phases while preserving optimistic locking, proposal governance, and local-first operation:

1. **Phase 1 — Baseline Stabilization, Structured World Ontology & Declarative Rules**: Fix audited proposal, multi-volume query, staleness, and evidence-anchor defects; evolve `world_entries` into typed `world_entities` and `world_entity_links`.
2. **Phase 2 — Bi-Temporal Scenes, Epistemic Isolation & Branchable Timeline Snapshots**: Separate `story_time` from `discourse_time`, add first-class `scenes`, what-if timeline branches, `event_witnesses`, `character_beliefs`, and reserved-floor context budgeting.
3. **Phase 3 — Hybrid Graph RAG, Causal Graph & Tiered Consistency Verifier**: Add scene-level entity-tagged retrieval with BM25 + dense + in-process PPR, `event_causal_links`, Tier 1 deterministic SQLite invariants, and Tier 2 evidence-grounded claim verification.
4. **Phase 4 — Headless Game Master Simulation, Disclosure Gate & Multiplexed World Studio UI**: Extract a headless `AgentRuntime` with scoped `scene:sim:<sceneId>` locks, run author-directed character rehearsals staged strictly as `event_proposals`, and extend `chat-event-hub.js` and `WorkbenchPage.jsx`.

Keep examples and validation data synthetic. Production manuscripts, private style corpora and model credentials belong outside the public source distribution.
