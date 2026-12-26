# Phased World-Model Architecture & Migration Blueprint

> **Status**: Shipped (Phases 1–8 implemented on `dev`, migrations `034-entity-event-ontology.js` through `052-simulation-world-state-persistence.js`).  
> **Scope**: Author-directed story world model and bounded multi-agent simulation built on WorldNovel's local-first React 19 + Express 5 + built-in `node:sqlite` (`DatabaseSync` with `PRAGMA journal_mode = WAL`) stack.  
> **Current baseline**: See [Architecture](architecture.md), [Technical Wiki](wiki/README.md) (offline interactive viewer: [`docs/wiki/index.html`](wiki/index.html)), and [Project history](project-history.md) for system overview and governance boundaries. All canonical story mutations continue to flow exclusively through author-confirmed `event_proposals`.

---

## 1. Context, Objectives & Architectural Thesis

### 1.1 Evolution Summary

WorldNovel declares an author-directed story world with bounded character autonomy as its core goal ([`README.md`](../README.md), lines 10–15). Across Phases 1–4 (migrations `034` through `040`), WorldNovel evolved from a single-agent writing studio into a full local-first world-model and rehearsal studio:

| Pillar / Subsystem | Shipped State on `dev` | Key Codebase Modules |
|---|---|---|
| Storage & persistence | Node.js built-in `node:sqlite` (`DatabaseSync` + WAL) with 51 versioned migrations (`001`–`052`, skipping `022`) and automatic pre-migration backups | `server/db.js`, `server/migrations/index.js`, `server/migrations/034-entity-event-ontology.js`–`052-simulation-world-state-persistence.js` |
| World ontology & rules | Typed `world_entities` (`location`, `faction`, `item`, `rule`, `lore`), `entity_field_definitions`, `entity_state_values`, and declarative `world_rules` (`enum_membership`, `unique_item_owner`, `entity_ref_exists`, `life_status_guard`, `custom_guard`) | `server/domain/worldEntities.js`, `server/domain/worldRules.js`, `server/routes/world.js` |
| Event ledger & ordering | Expanded `story_event_changes` / `event_proposal_changes` (`character_state`, `relation`, `world_entity_state`, `thread_transition`, `plot_event`), multi-volume historical filtering, bi-temporal replay (`getAsOfState`), and `event_causal_edges` DAG | `server/domain/storyLedger.js`, `server/domain/temporalState.js`, `server/domain/causalGraph.js`, `server/domain/proposals.js`, `server/routes/ledger.js` |
| Temporal modeling & branches | First-class `scenes` (`story_time_order` vs discourse order), `timeline_branches`, `branch_event_tombstones`, isolated branch replay/diff, and proposal-only branch promotion | `server/domain/scenes.js`, `server/domain/branches.js`, `server/routes/scenes.js`, `server/routes/branches.js` |
| Epistemic isolation | `event_witnesses`, temporally versioned `character_beliefs` (`effective_chapter_id`, `story_time_order`, `version`), SQL/scope-enforced `viewerCharacterId` POV filtering, and post-turn `disclosureGate` leak blocking | `server/domain/epistemic.js`, `server/domain/disclosureGate.js`, `server/domain/narrativeScope.js`, `server/routes/epistemic.js` |
| Context budgeting | Two-pass reserved-floor token allocator (`PROVIDER_FLOORS`) with `scene` (`providers/scene.js`) and `threads` (`providers/threads.js`) providers, POV-filtered `hub.js`, and `volumes.summary_stale` surfacing | `server/context/index.js`, `server/context/providers/scene.js`, `server/context/providers/threads.js`, `server/context/providers/hub.js`, `server/context/providers/memory.js` |
| Hybrid retrieval & evidence | Local SQLite FTS5 (`evidence_fts`, with in-memory BM25 fallback), dense embeddings, structured search, in-process entity-passage PPR (`graphRag.js`), and full 12-prefix anchor resolution with POV scope authorization | `server/evidence/ftsIndex.js`, `server/evidence/graphRag.js`, `server/evidence/fusion.js`, `server/evidence/anchors.js`, `server/evidence/search.js`, `server/routes/evidence.js` |
| Consistency verification | Tier 1 zero-LLM deterministic SQLite invariants (`consistencyInvariants.js` + `stateAudit.js`) and Tier 2 evidence-grounded atomic claim verifier (`consistencyVerifier.js`, no 2,000-char cap) | `server/domain/consistencyInvariants.js`, `server/domain/consistencyVerifier.js`, `server/domain/stateAudit.js`, `server/routes/chapters.js` |
| Agent & simulation runtime | Headless multi-agent simulation orchestrator (`server/simulation/orchestrator.js`, `scratchpad.js`), persistent `simulation_sessions` / `simulation_turns`, `sim:session:<simId>` + `branch:write:<bookId>:<branchId>` locks, per-role BYOK model overrides, and read-only `character.js` tool profile | `server/simulation/orchestrator.js`, `server/simulation/scratchpad.js`, `server/routes/simulation.js`, `server/runtime/run-service.js`, `server/tools/profiles/character.js` |
| World Studio UI & transport | Unified World Studio API client (`world-model-api.js`), shared multiplexed SSE hub (`chat-event-hub.js`), and shipped studio panels wired into `WorkbenchPage.jsx`, `WorldWorkbenchPanel.jsx`, `LedgerWorkbenchPanel.jsx`, `CharacterWorkbenchPanel.jsx`, and `SettingsPage.jsx` | `frontend/lib/world-model-api.js`, `frontend/lib/chat-event-hub.js`, `frontend/components/DirectorSimulationPanel.jsx`, `frontend/components/WorldOntologyPanel.jsx`, `frontend/components/ScenesBranchesPanel.jsx`, `frontend/components/EpistemicInspectorPanel.jsx`, `frontend/components/CausalTimelinePanel.jsx`, `frontend/components/ConsistencyVerifierPanel.jsx`, `frontend/components/RelationMap.jsx`, `frontend/components/ModelProfilesPanel.jsx` |

### 1.2 Architectural Thesis

Rather than rewriting WorldNovel around external cloud services or a separate graph database server, WorldNovel evolved its local-first event-sourced SQLite ledger, proposal pipeline, local retrieval layer, and React studio across **four incremental, backward-compatible phases**:

1. **Phase 1 — Baseline Stabilization, Structured World Ontology & Declarative Rules**: Fixed baseline proposal, multi-volume query, staleness, and evidence-anchor defects; added typed `world_entities`, `entity_field_definitions`, `entity_state_values`, and `world_rules` (`034-entity-event-ontology.js`, `035-core-fk-indexes.js`); expanded `story_event_changes.change_kind` and `event_proposal_changes.change_kind`.
2. **Phase 2 — Bi-Temporal Scenes, Epistemic Isolation & Branchable Timeline Snapshots**: Added first-class `scenes`, `timeline_branches`, `branch_event_tombstones`, and `event_causal_edges` (`036-bitemporal-scenes-branches.js`); added `event_witnesses` and temporally versioned `character_beliefs` (`037-epistemic-beliefs.js`, `040-temporal-belief-versioning.js`); enforced `viewerCharacterId` POV isolation across `narrativeScope`, context providers, retrieval, and anchor resolution; introduced reserved-floor context budgeting (`server/context/index.js`).
3. **Phase 3 — Hybrid Graph RAG, Causal Graph & Tiered Consistency Verifier**: Added `evidence_fts` FTS5 indexing (`038-hybrid-rag-fts5.js`, `server/evidence/ftsIndex.js`), in-process entity-passage Personalized PageRank (`server/evidence/graphRag.js`), causal DAG impact analysis (`server/domain/causalGraph.js`), Tier 1 deterministic SQLite invariants (`server/domain/consistencyInvariants.js`), and Tier 2 evidence-grounded atomic claim verification (`server/domain/consistencyVerifier.js`).
4. **Phase 4 — Headless Game Master Simulation, Disclosure Gate & World Studio UI**: Added persistent `simulation_sessions` and `simulation_turns` (`039-simulation-sessions.js`), headless Game Master + bounded character rehearsal orchestration (`server/simulation/orchestrator.js`, `server/simulation/scratchpad.js`) with `sim:session:<simId>` locks, read-only `character.js` tool profiles, and post-turn `disclosureGate.js` leak blocking; unified simulation SSE in `frontend/lib/chat-event-hub.js` + `frontend/lib/world-model-api.js` and wired all World Studio React panels.

```text
Author
  └─ React 19 Workspace & World Studio (WorkbenchPage, WorldWorkbenchPanel, LedgerWorkbenchPanel, CharacterWorkbenchPanel)
       ├─ Writing Chat (single-flight, book:write:<bookId>, chat-transport.js)
       └─ World Studio (WorldOntologyPanel, ScenesBranchesPanel, EpistemicInspectorPanel,
                        CausalTimelinePanel, ConsistencyVerifierPanel, DirectorSimulationPanel, RelationMap)
            │
            ▼  HTTP API (world-model-api.js) + Shared SSE Hub (frontend/lib/chat-event-hub.js)
       Express 5 Local Server (server/app.js, server/routes/)
            ├─ Run & Lock Coordinator (server/runtime/run-service.js)
            │    ├─ book:write:<bookId>              (canonical chapter & ledger writes)
            │    ├─ sim:session:<simId>              (sandboxed multi-agent rehearsals)
            │    └─ branch:write:<bookId>:<branchId> (isolated what-if branch writes)
            ├─ Headless Simulation Orchestrator (server/simulation/orchestrator.js + scratchpad.js)
            │    ├─ Game Master + optional Critic (per-role BYOK model overrides)
            │    ├─ Bounded Character Agents (profiles/character.js + viewerCharacterId)
            │    ├─ Disclosure Gate (server/domain/disclosureGate.js)
            │    └─ Proposal Promotion → staged event_proposals ONLY (never direct canon writes)
            ├─ Budgeted Context Pipeline (server/context/index.js) with Reserved Token Floors
            ├─ Hybrid Graph RAG (server/vector/ + server/evidence/: FTS5/BM25 + Dense + In-Process PPR + 12-prefix Anchors)
            ├─ Tiered Consistency Verifier (consistencyInvariants.js + consistencyVerifier.js)
            └─ Event-Sourced Domain & Persistence (server/domain/ + server/db.js)
                 └─ Local SQLite (data/novel.db: built-in node:sqlite DatabaseSync + WAL + FTS5)
```

### 1.3 Verified Design Goals

- **Phase 1**: Baseline defects in relation proposals, multi-volume historical queries, volume staleness surfacing, and evidence anchor resolution are resolved; existing `world_entries` backfill non-destructively into `world_entities` (`legacy_world_entry_id`).
- **Phase 2**: Bi-temporal scene queries (`getAsOfState`) replay historical world state for flashbacks and multi-POV chapters without overwriting later canon; what-if timeline branches isolate hypothetical changes via `timeline_branches` and `branch_event_tombstones`; epistemic filtering enforces POV isolation across retrieval, providers, and anchor endpoints (following SimToM, arXiv:2311.10227, and Structured Knowledge Trees, arXiv:2609.23043).
- **Phase 3**: Hybrid retrieval combines FTS5/BM25 lexical scoring, dense cosine similarity, structured search, and bounded in-process PPR (`graphRag.js`) with write-epoch cache invalidation; Tier 1 deterministic invariants catch dead-character actions, unique-item conflicts, co-location conflicts, and enum/rule violations with zero LLM calls; Tier 2 evidence-grounded verification audits full chapters with balanced ledger/retrieved evidence and verified anchor citations (following SCORE, arXiv:2503.23512, and ConStory-Checker, arXiv:2603.05890).
- **Phase 4**: Multi-agent scene rehearsals execute under `sim:session:<simId>` locks without blocking writing chat or `discuss` mode, persist state in `simulation_sessions`/`simulation_turns`, enforce post-turn `disclosureGate` checks, and promote outcomes exclusively as staged `event_proposals` (following Concordia, arXiv:2312.03664, and StoryVerse, arXiv:2405.13042).

---

## 2. Architectural Guardrails & Preserved Contracts

Every subsystem preserves the behavioral and governance contracts established in [`AGENTS.md`](../AGENTS.md) and [`docs/project-history.md`](project-history.md):

1. **Zero-Auto-Canon Rule**: Automated chapter extraction, consistency-verifier findings, timeline branch promotions, and multi-agent character simulations NEVER write directly to `story_events`, canonical projections (`character_state_values`, `character_relations`, `entity_state_values`), or locked chapters. All canonical mutations flow through `event_proposals` with explicit author confirmation, optimistic locking (`chapters.revision`, `updated_at`), and SHA-256 `sourceGuard` staleness verification (`server/domain/sourceGuard.js`).
2. **Per-Book Writing Concurrency & Shared Event Hub**: Preserve one active writing chat run per book (`CHAT_BUSY`, `book:write:<bookId>`) and cooperative cancellation (`AbortController`). Both writing chat and simulation SSE consumption route through `frontend/lib/chat-event-hub.js` without parallel ad-hoc SSE parsers. New frontend code lives under `frontend/`.
3. **Structural Epistemic Isolation (Data/SQL Boundary, Never Prompt-Only)**: Character agents receive only facts permitted by `narrativeScope` (`epistemicMode: 'pov'`, `viewerCharacterId`), `event_witnesses`, and temporally versioned `character_beliefs`, backed by `disclosureGate.js` post-turn leak detection. Relying on prompt instructions telling an LLM to "pretend not to know" secrets already injected in context is prohibited.
4. **BYOK Token-Cost & Context Discipline**: Never dump raw full-novel prose into prompts. Use structured projections, reserved token floors (`PROVIDER_FLOORS` in `server/context/index.js`), and targeted Hybrid Graph RAG retrieval to bound token consumption.
5. **Local-First Persistence & Isolated Testing**: Keep one local SQLite database file (`data/novel.db`) via built-in `node:sqlite` (`DatabaseSync` with WAL), single-instance locking, and automatic pre-migration backups. Every schema migration is backward-compatible with existing `novel.db` files and tested against a fresh temporary `NOVEL_DB_FILE` path using short synthetic fixtures.
6. **Explicit Non-Goals**:
   - Cloud multi-tenant hosting or hosted WorldNovel accounts.
   - External graph database servers (e.g., Neo4j) or separate vector daemons.
   - Autonomous publishing or unreviewed canon commits.
   - Replacing the 3D floating-island `StartPage` navigation overview with a heavy WebGL game engine.

---

## 3. Target User Scenarios

### Scenario A — Flashback Chapter Without Corrupting Current Canon (Phase 2)
- **Author intent**: Insert a flashback chapter set earlier in story time, needing accurate historical character locations, states, and item ownership for that era.
- **System flow**:
  1. Author creates a `scene` linked to the chapter (`POST /api/books/:bookId/scenes`) with `story_time_order` and `location_entity_id`.
  2. `server/context/providers/scene.js` injects active scene metadata (title, POV character, location entity, `story_time_label`, `abstract_act`) into context.
  3. `GET /api/books/:bookId/ledger/as-of` (backed by `server/domain/temporalState.js` `getAsOfState`) replays events in discourse or story-time order (and optionally on a `branch_id`) without mutating canonical projections.
  4. Confirmed flashback `event_proposals` record `scene_id`, `story_time_order`, and `story_time_label` while preserving present-day projections.

### Scenario B — Bounded Character Rehearsal Under Director Control (Phase 4)
- **Author intent**: Rehearse a tense negotiation scene where Character A holds a secret unknown to Character B, without blocking writing chat or mutating canon.
- **System flow**:
  1. Author starts a rehearsal in `DirectorSimulationPanel.jsx` (`POST /api/books/:bookId/simulations`), streaming events via `frontend/lib/world-model-api.js` + `frontend/lib/chat-event-hub.js` (`GET /api/books/:bookId/simulations/:simId/stream`).
  2. `server/simulation/orchestrator.js` acquires `sim:session:<simId>` (and optional `branch:write:<bookId>:<branchId>`) in `server/runtime/run-service.js`, leaving `book:write:<bookId>` free.
  3. Each participating character runs with `viewerCharacterId` POV isolation and the 6 read-only tools in `server/tools/profiles/character.js` (`search_evidence`, `get_character_context`, `get_character_relations`, `get_character_timeline`, `get_story_event`, `get_story_threads`).
  4. After each character turn, `server/domain/disclosureGate.js` checks outgoing output against gated secrets and `character_beliefs`, pausing or redacting leaks before GM adjudication.
  5. Sandbox outcomes accumulate in `server/simulation/scratchpad.js` and persist in `simulation_sessions` / `simulation_turns`; author promotion (`POST /api/books/:bookId/simulations/:simId/promote`) stages standard `event_proposals` for review.

### Scenario C — Long-Horizon Continuity Audit Before Locking a Chapter (Phase 3)
- **Author intent**: Verify before locking a chapter that deceased characters do not act, unique artifacts are not duplicated, co-location is respected, and drafted prose does not contradict prior canon.
- **System flow**:
  1. Author triggers verification in `ConsistencyVerifierPanel.jsx` (`POST /api/books/:bookId/chapters/:id/verify-consistency` or `POST /api/books/:bookId/verify-consistency`).
  2. **Tier 1 (`server/domain/consistencyInvariants.js` + `stateAudit.js`)** runs deterministic zero-LLM checks: dead-character active action guard, co-location conflicts, unique-item ownership/usage (`world_entities.is_unique = 1`), and high-severity projection integrity.
  3. **Tier 2 (`server/domain/consistencyVerifier.js`)** decomposes the full chapter (chunked at 24,000 chars with overlap instead of a 2,000-char cutoff) into atomic claims, gathers balanced ledger + Hybrid Graph RAG evidence (`searchEvidence`), and outputs structured conflicts with verified evidence anchors resolvable via `GET /api/books/:bookId/evidence/anchors/:anchor`.

---

## 4. Shipped Four-Phase Architecture

> Shipped migrations on `dev` HEAD: `034-entity-event-ontology.js`, `035-core-fk-indexes.js`, `036-bitemporal-scenes-branches.js`, `037-epistemic-beliefs.js`, `038-hybrid-rag-fts5.js`, `039-simulation-sessions.js`, and `040-temporal-belief-versioning.js` (registered in `server/migrations/index.js`).

---

### Phase 1: Baseline Stabilization, Structured World Ontology & Declarative Rules

**Shipped in**: `034-entity-event-ontology.js`, `035-core-fk-indexes.js`, `server/domain/worldEntities.js`, `server/domain/worldRules.js`, `server/routes/world.js`, `server/evidence/anchors.js`, `server/routes/evidence.js`.

#### 4.1.1 Baseline Stabilization
- **Proposal & extraction validation**: `server/domain/proposals.js` and `server/domain/chapterSummaryProposals.js` support `character_state`, `relation` (`rel_` public IDs), `world_entity_state`, `thread_transition`, and `plot_event` change kinds.
- **Multi-volume historical filtering**: `server/domain/relations.js` and `server/domain/temporalState.js` compare `(volume.sort_order, chapter.sort_order)` tuples to prevent cross-volume leakage.
- **Volume staleness surfacing**: `server/context/providers/memory.js` queries and surfaces `volumes.summary_stale`.
- **Full evidence anchor resolution**: `server/evidence/anchors.js` and `GET /api/books/:bookId/evidence/anchors/:anchor` resolve all 12 anchor prefixes (`char:`, `rel:`, `relation:`, `event:`, `thread:`, `ch:`, `world:`, `msg:`, `belief:`, `character_state:`, `world_entity:`, `ledger_audit:`) with book-ownership checks and POV `narrativeScope` authorization.
- **Scope propagation in search tools**: `search_evidence`, `search_story`, and `grep_chapters` propagate `chapterId` and `narrativeScope`.

#### 4.1.2 Structured World Ontology & Declarative Rules (Shipped Schema)

**Migration `034-entity-event-ontology.js`** (non-destructive backfill from `world_entries`):
- `world_entities(id, book_id, entity_type IN ('location','faction','item','rule','lore'), name, summary, parent_entity_id, is_unique, legacy_world_entry_id, archived_at, created_at, updated_at)`
- `entity_field_definitions(id, book_id, entity_type, field_key, label, value_type IN ('text','enum','list','level','entity_ref'), options_json, ref_target_type, enabled, sort_order, created_at, updated_at)`
- `entity_state_values(book_id, entity_id, field_key, value_json, source_event_id, last_event_id, updated_at)`
- `world_rules(id, book_id, rule_key, name, description, rule_type IN ('enum_membership','unique_item_owner','entity_ref_exists','life_status_guard','custom_guard'), config_json, enforcement IN ('block','warn'), severity IN ('high','medium','low'), enabled, created_at, updated_at)`
- Rebuilds `story_event_changes` and `event_proposal_changes` with `change_kind IN ('character_state','relation','world_entity_state','thread_transition','plot_event')`, adds `world_entities` and `story_threads` to `projection_watermarks`, and adds `entity_ref` + `ref_target_type` to `state_field_definitions`.
- Backfills existing `world_entries` rows into `world_entities` (`entity_type = 'lore'`, `legacy_world_entry_id = world_entries.id`) while keeping `world_entries` readable for legacy compatibility.

**Migration `035-core-fk-indexes.js`**:
- Adds secondary foreign-key and sort-order indexes on `chapters`, `volumes`, `characters`, `world_entries`, `story_event_changes`, and `event_proposal_changes` (also healed on startup via `CRITICAL_INDEXES` in `server/migrations/index.js`).

#### 4.1.3 Shipped Phase 1 Routes
- `GET/POST /api/books/:bookId/world/entities`, `GET/PATCH/DELETE /api/books/:bookId/world/entities/:entityId`, `GET /api/books/:bookId/world/entities/:entityId/states`
- `GET/POST /api/books/:bookId/world/entity-fields`
- `GET/POST /api/books/:bookId/world/rules`, `PATCH/DELETE /api/books/:bookId/world/rules/:ruleId`
- `GET /api/books/:bookId/relations` and `GET /api/books/:bookId/characters/:characterId/relations`
- `GET /api/books/:bookId/evidence/anchors/:anchor` and `POST /api/books/:bookId/evidence/search`

---

### Phase 2: Bi-Temporal Scenes, Epistemic Isolation & Branchable Timeline Snapshots

**Shipped in**: `036-bitemporal-scenes-branches.js`, `037-epistemic-beliefs.js`, `040-temporal-belief-versioning.js`, `server/domain/scenes.js`, `server/domain/branches.js`, `server/domain/temporalState.js`, `server/domain/epistemic.js`, `server/domain/narrativeScope.js`, `server/context/index.js`, `server/context/providers/scene.js`, `server/context/providers/threads.js`.

#### 4.2.1 Bi-Temporal Scenes, Branches & Causal Edges (Shipped Schema)

**Migration `036-bitemporal-scenes-branches.js`**:
- `scenes(id, book_id, chapter_id, scene_order, title, pov_character_id, location_entity_id, location_label, abstract_act, story_time_order, story_time_label, created_at, updated_at)`
- `timeline_branches(id, book_id, name, description, status IN ('active','archived','promoted'), fork_chapter_id, fork_scene_id, fork_story_time_order, fork_event_id, created_by, created_at, updated_at)`
- `branch_event_tombstones(id, book_id, branch_id, canonical_event_id, reason, created_at)` — suppresses inherited canonical events inside a branch without mutating `main` canon.
- `event_causal_edges(id, book_id, source_event_id, target_event_id, edge_type IN ('caused_by','enables','prevents','resolves'), branch_id, note, created_at)` — branch-aware causal DAG with `trg_story_events_causal_delete` trigger flagging downstream `causal_review_needed = 1`.
- Additive columns on `story_events` (`scene_id`, `story_time_order`, `story_time_label`, `branch_id`, `replaces_canonical_event_id`, `causal_review_needed`, `causal_review_reason`) and `event_proposals` (`scene_id`, `story_time_order`, `story_time_label`, `source_branch_id`, `source_branch_event_id`).

#### 4.2.2 Epistemic Isolation & Temporal Belief Versioning (Shipped Schema)

**Migration `037-epistemic-beliefs.js`** & **Migration `040-temporal-belief-versioning.js`**:
- `event_witnesses(id, book_id, event_id, character_id, witness_role IN ('direct','overheard','reported','inferred'), chapter_id, note, created_at, updated_at)`
- `character_beliefs(id, book_id, character_id, subject_kind IN ('event','relation','character_state','fact'), subject_ref, fact_key, status IN ('known','suspected','false_belief','unknown'), belief_claim, secret_keywords_json, source_event_id, updated_chapter_id, effective_chapter_id, story_time_order, version, confidence, note, created_at, updated_at)`
  - `040-temporal-belief-versioning.js` drops the legacy single-row `UNIQUE(book_id, character_id, fact_key)` constraint and adds `effective_chapter_id`, `story_time_order`, and `version` with index `idx_character_beliefs_temporal`, enabling point-in-time belief queries as characters learn or revise facts across chapters.
  - `040-temporal-belief-versioning.js` also adds `witnesses_json` to `event_proposals` so witness assignments flow through proposal review.
- `server/domain/narrativeScope.js` and `server/domain/epistemic.js` enforce POV isolation (`epistemicMode: 'pov'`, `viewerCharacterId`) across context providers, FTS5/GraphRAG retrieval, and `GET /api/books/:bookId/evidence/anchors/:anchor`.

#### 4.2.3 Context Pipeline Budget Allocation (`server/context/`)
- `server/context/index.js` registers `scene` (`server/context/providers/scene.js`, priority `12`) and `threads` (`server/context/providers/threads.js`) alongside `identity`, `writingTarget`, `style`, `worldview`, `characters`, `hub`, `outline`, `memory`, `storyState`, and `retrieval`.
- Uses a two-pass reserved-floor allocator (`PROVIDER_FLOORS` for `writingTarget`, `scene`, `worldview`, `characters`, `hub`, `threads`, `memory`, `retrieval`) with codepoint-safe XML-section token truncation (`truncateToXmlSectionTokens`) so large style packs cannot starve core canon or retrieval context.

#### 4.2.4 Shipped Phase 2 Routes
- `GET/POST /api/books/:bookId/scenes`, `GET/PATCH/DELETE /api/books/:bookId/scenes/:sceneId`, `GET/POST /api/books/:bookId/chapters/:chapterId/scenes`
- `GET/POST /api/books/:bookId/branches`, `GET/PATCH /api/books/:bookId/branches/:branchId`, `POST .../archive`, `GET/POST .../events`, `POST .../tombstones`, `GET .../state`, `GET .../diff`, `POST .../promote`
- `GET /api/books/:bookId/ledger/as-of`
- `GET /api/books/:bookId/epistemic/matrix`, `GET/POST/DELETE /api/books/:bookId/epistemic/witnesses`, `GET/POST/PUT/DELETE /api/books/:bookId/epistemic/beliefs`, `POST /api/books/:bookId/epistemic/reveal`, `POST /api/books/:bookId/epistemic/disclosure-check`

---

### Phase 3: Hybrid Graph RAG, Causal Graph & Tiered Consistency Verifier

**Shipped in**: `038-hybrid-rag-fts5.js`, `server/evidence/ftsIndex.js`, `server/evidence/graphRag.js`, `server/evidence/fusion.js`, `server/evidence/search.js`, `server/domain/causalGraph.js`, `server/domain/consistencyInvariants.js`, `server/domain/consistencyVerifier.js`, `server/db.js`.

#### 4.3.1 Local FTS5 Lexical Index & In-Process GraphRAG PPR
- **Migration `038-hybrid-rag-fts5.js`**:
  - Extends `embeddings` with `source_type` (default `'chapter_final'`) and `source_id` (`idx_embeddings_book_source`).
  - Creates virtual table `evidence_fts USING fts5(book_id UNINDEXED, source_type UNINDEXED, source_id UNINDEXED, chapter_id UNINDEXED, anchor UNINDEXED, title, body, tokens, tokenize = 'unicode61')`, with automatic fallback to in-memory BM25 lexical search if a host SQLite build omits FTS5.
- **`server/evidence/ftsIndex.js`**: CJK 2-gram + word tokenizer with incremental write-epoch synchronization covering locked chapters, active drafts, characters, relations, branch-isolated story events, threads, `world_entries`, `world_entities`, and `world_rules`.
- **`server/evidence/graphRag.js`**: In-process entity-passage knowledge graph (`DEFAULT_MAX_NODES = 600`) with bounded Personalized PageRank (`α = 0.85`, max 15 iterations), write-epoch backbone caching, bi-temporal validity filtering, and POV epistemic filtering.
- **`server/evidence/fusion.js` & `server/evidence/search.js`**: Combines dense vector search, FTS5/BM25 lexical search, structured search, and GraphRAG PPR hits under `narrativeScope`.

#### 4.3.2 Causal Graph & Key-Item Ownership Tracking
- **`server/domain/causalGraph.js`** & **`server/routes/ledger.js`**:
  - `GET/POST /api/books/:bookId/ledger/causal-edges`, `DELETE /api/books/:bookId/ledger/causal-edges/:edgeId`
  - `GET /api/books/:bookId/ledger/events/:eventId/impact` and `POST /api/books/:bookId/ledger/events/:eventId/clear-causal-review`
  - Operates on `event_causal_edges` with branch isolation and cycle/impact traversal.
- **Unique items**: `world_entities.is_unique = 1` items track `holder`, `location`, and `status` in `entity_state_values` and are enforced by `world_rules` (`unique_item_owner`) and `consistencyInvariants.js`.

#### 4.3.3 Tiered Consistency Verifier
1. **Tier 1 — Deterministic SQLite Invariants (`server/domain/consistencyInvariants.js` + `server/domain/stateAudit.js`)**:
   - Zero LLM calls; checks dead-character active speech/action (excluding flashback/memory/dream context), co-location conflicts between co-acting characters, unique-item ownership/usage conflicts (`is_unique = 1`), and high-severity projection integrity audits.
2. **Tier 2 — Evidence-Grounded Atomic Claim Verifier (`server/domain/consistencyVerifier.js`)**:
   - Exposed via `POST /api/books/:bookId/chapters/:id/verify-consistency` and `POST /api/books/:bookId/verify-consistency`.
   - Processes full chapters (24,000-char overlapping chunks, removing the old 2,000-char `checkDrift` ceiling), gathers balanced canonical ledger snapshots + `searchEvidence` hits (`EVIDENCE_TOTAL_CAP = 80`, `EVIDENCE_LEDGER_QUOTA = 50`, `EVIDENCE_RETRIEVED_QUOTA = 30`), and reports structured conflicts with verified `source_anchor` and `conflicting_quote`.

#### 4.3.4 Built-In `node:sqlite` Persistence (`server/db.js`)
- `server/db.js` uses Node.js 24 built-in `node:sqlite` (`DatabaseSync`) with `PRAGMA journal_mode = WAL`, eliminating native compilation and full-buffer export bottlenecks while keeping synchronous transactions, versioned migrations, and a single local `data/novel.db` file.

---

### Phase 4: Headless Game Master Simulation, Disclosure Gate & World Studio UI

**Shipped in**: `039-simulation-sessions.js`, `server/simulation/orchestrator.js`, `server/simulation/scratchpad.js`, `server/domain/disclosureGate.js`, `server/routes/simulation.js`, `server/runtime/run-service.js`, `frontend/lib/world-model-api.js`, `frontend/lib/chat-event-hub.js`, and World Studio React components.

#### 4.4.1 Persistent Simulation Sessions & Headless Orchestration

**Migration `039-simulation-sessions.js`**:
- `simulation_sessions(id, book_id, book_title, premise, characters_json, turns, current_turn, chapter_id, branch_id, model_overrides_json, budgets_json, include_critic, status IN ('running','paused','finished','cancelled','failed'), reason, error, critic_notes, scratchpad_json, events_json, created_at, updated_at, finished_at)`
- `simulation_turns(id, sim_id, turn, observation, actions_json, resolution, gm_model_name, gm_tool_events_json, outcome_json, created_at)`

**Runtime & Governance**:
- **`server/simulation/orchestrator.js`**: Runs headless multi-agent rehearsals via `runAgentHeadless` (`server/agent/agent.js`), separating the Game Master, participating character agents (using `server/tools/profiles/character.js` + `viewerCharacterId` POV scope), and optional Critic, with per-role `model_overrides_json` BYOK routing.
- **Scoped locks (`server/runtime/run-service.js`)**: Simulations acquire `sim:session:<simId>` (and optional `branch:write:<bookId>:<branchId>`) — never `book:write:<bookId>` — so writing chat and chapter editing proceed without contention.
- **Disclosure Gate (`server/domain/disclosureGate.js`)**: Validates character utterances against gated secrets and `character_beliefs` (`POST /api/books/:bookId/epistemic/disclosure-check` and in-loop checks), pausing for author decision or redacting leaks.
- **Sandbox scratchpad (`server/simulation/scratchpad.js`)**: Captures proposed state/relation changes during rehearsal and promotes them exclusively to staged `event_proposals` via `POST /api/books/:bookId/simulations/:simId/promote`.

#### 4.4.2 Shipped Phase 4 Routes
- `POST /api/books/:bookId/simulations` — start a headless simulation session
- `GET /api/books/:bookId/simulations` — list persisted simulation sessions
- `GET /api/books/:bookId/simulations/:simId` — inspect session state, turns, and buffered events (`afterSeq`)
- `GET /api/books/:bookId/simulations/:simId/stream` — SSE stream of multiplexed simulation events
- `POST /api/books/:bookId/simulations/:simId/cancel` — cancel an active rehearsal
- `POST /api/books/:bookId/simulations/:simId/promote` — stage scratchpad outcomes as `event_proposals`

#### 4.4.3 Shipped World Studio UI & Unified SSE Transport (`frontend/`)
- **Unified API & SSE Transport**:
  - `frontend/lib/world-model-api.js` provides typed client wrappers for all five World-Model API groups (simulations + `streamSimulation` SSE, world ontology & rules, scenes/branches/bi-temporal ledger, epistemic matrix/beliefs/disclosure-check, and consistency verification + anchor lookup).
  - `frontend/lib/chat-event-hub.js` consumes both writing chat SSE and simulation SSE events (`simulation_started`, `simulation_paused`, `simulation_finished`, `simulation_cancelled`, `simulation_error`, turn/actor updates) through a single shared parser (`readSSE` / `createAbort`).
  - `frontend/lib/chat-transport.js` preserves single-flight writing chat semantics (`CHAT_BUSY`, cancellation).
- **Shipped World Studio Components**:
  - **`WorldWorkbenchPanel.jsx` + `WorldOntologyPanel.jsx`**: Typed entity management (`location`, `faction`, `item`, `rule`, `lore`), hierarchy, `is_unique` flags, and declarative `world_rules` editor alongside legacy `world_entries` notes.
  - **`LedgerWorkbenchPanel.jsx`**: Houses the World Studio tabs:
    - `CausalTimelinePanel.jsx` — causal DAG (`event_causal_edges`), impact analysis, and causal review clearing (also mounted in `CharacterWorkbenchPanel.jsx`).
    - `ScenesBranchesPanel.jsx` — bi-temporal scene metadata, timeline branch creation/diff/tombstones/promotion, and `as-of` state inspection.
    - `EpistemicInspectorPanel.jsx` — character × fact knowledge matrix, witness management, belief versioning, reveal actions, and disclosure-gate testing.
    - `ConsistencyVerifierPanel.jsx` — Tier 1 + Tier 2 consistency audits with clickable evidence anchor inspection.
    - `DirectorSimulationPanel.jsx` — live headless multi-agent simulation director wired to `/api/books/:bookId/simulations/*` and SSE streaming, supporting `disclosure_gate` decisions, `simulation_paused` continuation, and proposal promotion.
  - **`CharacterWorkbenchPanel.jsx` + `RelationMap.jsx`**: Interactive relation graph and character causal timeline.
  - **`SettingsPage.jsx` + `ModelProfilesPanel.jsx`**: Server-stored BYOK provider and model profile management.

---

### Phase 5–7 演进路线图（Post-Phase 4 Roadmap）

> 基于 `dev@e7c5f64` 的全仓代码审计，Phase 1–4 已夯实世界模型的底层存储、领域服务与工作室面板，但主写作链路融合、全本体自动抽取、图谱与规则表达力、二阶心智溯源、导演化推演成稿以及长篇规模化评测仍存在 7 项已核验缺口。完整的现状证据、影响分析、目标架构、验收标准与串行迭代清单（Step 0–6）详见 **[`docs/world-model-gaps.md`](world-model-gaps.md)**。

1. **Phase 5 — 主写作链路融合与全本体自动抽取**：
   - **主写作链路端到端透传（缺口 1）**：在 `server/routes/chat.js`、`server/routes/agent.js`、`server/llm.js`、`server/context/index.js`、`server/context/providers/scene.js`、`server/domain/narrativeScope.js` 及前端写作/Agent UI 中打通 `sceneId`、`povCharacterId`/`viewerCharacterId`、`epistemicMode` 与 `branchId`，让场景、限知 POV 隔离与时间线分支在日常写作中原生生效。
   - **全本体自动抽取（缺口 2）**：升级 `server/domain/chapterSummaryProposals.js`，补齐 `world_entity_state`、`thread_transition`、`plot_event` 以及 `scenes`、`event_witnesses`（`witnesses_json`）、`character_beliefs`、`event_causal_edges` 的候选提案抽取，全链路维持「零自动写正典」与正文指纹防漂移机制。
2. **Phase 6 — 关系图谱、规则求值、事件溯源二阶心智与 BDI 导演/散文模拟管线**：
   - **多对多实体关系图与声明式规则求值（缺口 3）**：新增 `world_entity_links` M2M 关系表/API/UI 并接入 GraphRAG，同时在 `server/domain/worldRules.js` 实现安全的声明式 `custom_guard` 运行时求值器。
   - **事件溯源化认知与二阶心智理论（缺口 4）**：将 `character_beliefs` 纳入 `story_event_changes` / `proposals.js` 投影重建与分支隔离闭环，并引入二阶心智（Second-Order ToM，建模「A 认为 B 知道/误以为 X」）。
   - **BDI 心智、节拍导演控制与散文渲染器（缺口 5）**：在 `server/simulation/orchestrator.js` 中增加持久化 BDI 状态与私密内心通道、支持 Beat Sheet 与运行中导演干预（`/director-note`、`/resume`），并新增文风对齐的散文渲染器（`/render-prose`）打通从沙盒推演到章节草稿的最后一公里。
3. **Phase 7 — GraphRAG 持久化增量扩展与长篇黄金评测基准（已交付）**：
   - **GraphRAG 持久化增量图谱（缺口 6，已交付）**：通过 `server/migrations/045-persistent-graph-cache.js`、`server/evidence/graphIndex.js` 与 `server/evidence/graphRag.js` 突破 `DEFAULT_MAX_NODES = 600` 进程内窗口限制，在本地 `node:sqlite` 中落地持久化增量图谱缓存与动态子图扩展，支撑 1,000+ 实体与 50+ 章规模的低延迟多跳召回。
   - **长篇黄金评测集（缺口 6，已交付）**：建立 `test/eval/` 30–50 章独立合成长篇基准套件与 `npm run eval` 入口，持续量化回归 Extraction F1、Consistency Recall/Precision、0% POV Leakage 与 1,000+ 实体检索延迟。

---

## 5. Module-to-Phase Mapping

### 5.1 Dependency Graph

```text
Phase 1: Baseline Fixes + World Ontology + Declarative Rules + Core FK Indexes (034, 035)
   │
   ├──► Phase 2: Bi-Temporal Scenes + Branches + Causal Edges + Epistemic Beliefs + Context Floors (036, 037, 040)
   │       │
   │       ├──► Phase 3: Hybrid Graph RAG (FTS5 + Dense + In-Process PPR) + Causal DAG + Tier 1/2 Verifier (038)
   │       │       │
   │       │       └───────────────────────────┐
   │       │                                   ▼
   │       └──────────────────────────► Phase 4: Persistent Headless Simulation + Disclosure Gate + World Studio UI (039)
   │
   └──► Built-In Storage Foundation: Node.js node:sqlite (DatabaseSync + WAL + FTS5) in server/db.js
```

### 5.2 Module Mapping Across Shipped Codebase

| Module Area | Phase 1 | Phase 2 | Phase 3 | Phase 4 |
|---|---|---|---|---|
| `server/db.js` & `server/migrations/` | `034-entity-event-ontology.js`, `035-core-fk-indexes.js` | `036-bitemporal-scenes-branches.js`, `037-epistemic-beliefs.js`, `040-temporal-belief-versioning.js`, `041-proposal-ontology-staging.js`, `042-world-entity-links.js`, `043-epistemic-ledger-and-tom.js` | `038-hybrid-rag-fts5.js`, `045-persistent-graph-cache.js`; built-in `node:sqlite` (`DatabaseSync` + WAL) | `039-simulation-sessions.js`, `044-simulation-bdi-beats-renders.js` |
| `server/domain/` | `worldEntities.js`, `worldRules.js`, `proposals.js`, `chapterSummaryProposals.js`, `relations.js` | `scenes.js`, `branches.js`, `temporalState.js`, `epistemic.js`, `narrativeScope.js` | `causalGraph.js`, `consistencyInvariants.js`, `consistencyVerifier.js`, `stateAudit.js` | `disclosureGate.js` |
| `server/routes/` | `world.js`, `relations.js`, `evidence.js` | `scenes.js`, `branches.js`, `epistemic.js`, `ledger.js` (`/ledger/as-of`) | `ledger.js` (`/ledger/causal-edges`), `chapters.js` (`/verify-consistency`) | `simulation.js` |
| `server/context/` | `providers/memory.js` (`volumes.summary_stale`) | `index.js` (`PROVIDER_FLOORS`), `providers/scene.js`, `providers/threads.js`, `providers/hub.js` (POV filter) | `providers/retrieval.js` (Hybrid Graph RAG) | POV-scoped context assembly for character agents |
| `server/evidence/` & `server/vector/` | `anchors.js` (12 prefixes), `structured.js` | POV-filtered evidence queries & anchor authorization | `ftsIndex.js`, `graphIndex.js`, `graphRag.js`, `fusion.js`, `search.js` | Evidence-backed verification citations; Phase 7 persistent graph index & `test/eval/` benchmark |
| `server/simulation/`, `server/agent/` & `server/runtime/` | Tool registry scope propagation | `narrativeScope` in tool execution | Verifier LLM calls | `simulation/orchestrator.js`, `simulation/scratchpad.js`, `agent/agent.js` (`runAgentHeadless`), `tools/profiles/character.js`, `runtime/run-service.js` (`sim:session:<simId>`, `branch:write:<bookId>:<branchId>`) |
| `frontend/` | `WorldOntologyPanel.jsx` inside `WorldWorkbenchPanel.jsx` | `ScenesBranchesPanel.jsx`, `EpistemicInspectorPanel.jsx` | `CausalTimelinePanel.jsx`, `ConsistencyVerifierPanel.jsx`, `RelationMap.jsx` | `world-model-api.js`, `chat-event-hub.js`, `DirectorSimulationPanel.jsx`, `ModelProfilesPanel.jsx` |

---

## 6. Migration, Compatibility & Rollback Strategy

### 6.1 Forward-Only Additive Migrations

1. **Sequential numbering**: Migrations `034-entity-event-ontology.js` through `052-simulation-world-state-persistence.js` are registered in `MIGRATION_FILES` and `MIGRATIONS` in `server/migrations/index.js` and covered by `test/db-migrations.test.js` on isolated `NOVEL_DB_FILE` paths.
2. **Non-destructive data preservation**:
   - `034-entity-event-ontology.js` preserves `world_entries` intact and backfills `world_entities` via `legacy_world_entry_id`.
   - `036-bitemporal-scenes-branches.js` adds nullable bi-temporal and branch columns to `story_events` and `event_proposals` so legacy rows fall back to discourse ordering without manual backfill.
   - `038-hybrid-rag-fts5.js` degrades gracefully if a host SQLite build omits FTS5.
   - `040-temporal-belief-versioning.js` migrates existing `character_beliefs` rows in place to versioned temporal rows (`effective_chapter_id`, `story_time_order`, `version`).
3. **Deterministic projection rebuilds**: Materialized projections (`character_state`, `relations`, `world_entities`, `story_threads`) track watermarks in `projection_watermarks` and can be rebuilt via `POST /api/books/:bookId/ledger/rebuild-projections`.

### 6.2 Rollback & Verification Procedure

Aligned with [`docs/project-history.md`](project-history.md) ("Code rollback and database restoration are separate operations"):
- **Pre-upgrade backup**: `server/migrations/index.js` runs `PRAGMA wal_checkpoint(TRUNCATE)` and writes an automatic local SQLite backup under `data/backups/` before applying any pending migration batch.
- **Code rollback**: Revert the PR on `dev` (or check out a prior reviewed commit). Because schema additions are additive and preserve legacy tables, code rollback does not corrupt legacy tables; full database downgrade restores from the pre-migration backup on an isolated `NOVEL_DB_FILE`.
- **Verification gates**:
  - `NOVEL_DB_FILE="$(mktemp -d)/qa.db" npm test`
  - `npm run eval -- --fail-on-regression`
  - `npm run test:db`
  - `npm run test:fe -- --no-file-parallelism`
  - `npx biome check frontend`
  - `npm run build`

---

## 7. Research Foundations & Codebase Evidence Index

### 7.1 Codebase Evidence

- `server/db.js` — Built-in `node:sqlite` (`DatabaseSync` + WAL), synchronous transactions, and persistence health telemetry.
- `server/migrations/index.js`, `034-entity-event-ontology.js` through `052-simulation-world-state-persistence.js` — Shipped ontology, FK indexes, bi-temporal scenes/branches/causal edges, epistemic beliefs, FTS5 hybrid RAG, simulation sessions, temporal belief versioning, proposal ontology staging, M2M entity links, epistemic ledger & 2nd-order ToM, BDI/beats/prose renderer, persistent SQLite graph cache, character worldbuilding setup & cross-session mental state ledger, world clock & causal propagation, offscreen evolution & long-run checkpoints, simulation storylines & prose fact verification, token budget observability, `offscreen_enabled`, and simulation world-state persistence schemas.
- `server/domain/worldEntities.js`, `server/domain/worldRules.js`, `server/domain/temporalState.js`, `server/domain/scenes.js`, `server/domain/branches.js`, `server/domain/causalGraph.js`, `server/domain/epistemic.js`, `server/domain/disclosureGate.js`, `server/domain/consistencyInvariants.js`, `server/domain/consistencyVerifier.js` — Shipped world-model domain services.
- `server/evidence/ftsIndex.js`, `server/evidence/graphIndex.js`, `server/evidence/graphRag.js`, `server/evidence/anchors.js`, `server/routes/evidence.js` — Shipped FTS5 lexical index, persistent incremental SQLite graph index & PPR GraphRAG, and 12-prefix POV-scoped anchor resolvers.
- `test/eval/`, `package.json` (`npm run eval`), `docs/world-model-gaps.md` — Shipped 30–50 chapter synthetic golden evaluation harness (Extraction F1, Tier 1/2 Consistency, 0% POV Leakage, 1,000+ entity GraphRAG latency) and Phase 5–7 gap closure ledger.
- `server/context/index.js`, `server/context/providers/scene.js`, `server/context/providers/threads.js`, `server/context/providers/hub.js`, `server/context/providers/memory.js` — Reserved-floor context allocator and scene/thread/epistemic providers.
- `server/simulation/orchestrator.js`, `server/simulation/scratchpad.js`, `server/routes/simulation.js`, `server/runtime/run-service.js`, `server/tools/profiles/character.js` — Headless simulation runtime, isolated session/branch locks, and read-only character tool profile.
- `frontend/lib/world-model-api.js`, `frontend/lib/chat-event-hub.js`, `frontend/components/DirectorSimulationPanel.jsx`, `frontend/components/WorldOntologyPanel.jsx`, `frontend/components/ScenesBranchesPanel.jsx`, `frontend/components/EpistemicInspectorPanel.jsx`, `frontend/components/CausalTimelinePanel.jsx`, `frontend/components/ConsistencyVerifierPanel.jsx`, `frontend/components/RelationMap.jsx`, `frontend/components/ModelProfilesPanel.jsx` — Shipped World Studio frontend integration.

### 7.2 Academic Literature

- **Concordia** (Vezhnevets et al., 2023, [arXiv:2312.03664](https://arxiv.org/abs/2312.03664)) — Game Master plus bounded entity-agent simulation architecture.
- **StoryVerse** (Wang et al., 2024, [arXiv:2405.13042](https://arxiv.org/abs/2405.13042)) — Reconciling authorial Abstract Acts with emergent character simulation.
- **Zep / Graphiti** (Rasmussen et al., 2025, [arXiv:2501.13956](https://arxiv.org/abs/2501.13956)) — Bi-temporal knowledge graph with non-destructive interval invalidation.
- **HippoRAG 2** (Gutiérrez et al., 2025, [arXiv:2502.14802](https://arxiv.org/abs/2502.14802)) — Entity-plus-passage Personalized PageRank for multi-hop associative retrieval.
- **SimToM** (Wilf et al., 2023, [arXiv:2311.10227](https://arxiv.org/abs/2311.10227)) & **Structured Knowledge Trees** (Rahmati & Zhao, 2026, [arXiv:2609.23043](https://arxiv.org/abs/2609.23043)) — Structural perspective filtering and disclosure gating to prevent omniscient character leaks.
- **SCORE** (Yi et al., 2025, [arXiv:2503.23512](https://arxiv.org/abs/2503.23512)), **ByteSized32** (Wang et al., 2023, [arXiv:2305.14879](https://arxiv.org/abs/2305.14879)), **FABLES** (Kim et al., 2024, [arXiv:2404.01261](https://arxiv.org/abs/2404.01261)), **ConStory-Bench & ConStory-Checker** (Li et al., 2026, [arXiv:2603.05890](https://arxiv.org/abs/2603.05890)), **NoCha** (Karpinska et al., 2024, [arXiv:2406.16264](https://arxiv.org/abs/2406.16264)), and **HoLLMwood** (Chen et al., 2024, [arXiv:2406.11683](https://arxiv.org/abs/2406.11683)) — Key-item state tracking, symbolic precondition checks, atomic claim verification, long-context failure bounds, and role-separated prose rendering.
