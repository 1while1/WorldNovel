# Phased World-Model Architecture & Migration Blueprint

> **Status**: Planned architecture and migration blueprint (not yet implemented).  
> **Scope**: Incremental evolution of WorldNovel on its existing local-first React 19 + Express 5 + SQLite (`sql.js`) stack.  
> **Current baseline**: See [Architecture](architecture.md) and [Project history](project-history.md) for shipped single-agent studio behavior. This document defines future phases and must not be read as already implemented autonomous simulation.

---

## 1. Context, Objectives & Architectural Thesis

### 1.1 Problem Statement

WorldNovel declares an author-directed story world with bounded character autonomy as its longer-term goal ([`README.md`](../README.md), lines 10–15), while the current codebase ships a single-agent writing studio ([`docs/architecture.md`](architecture.md), lines 1–16). A codebase audit against ten core world-model pillars identified roughly 15% coverage in the current baseline:

| Pillar / Subsystem | Current Shipped State | Key Codebase Evidence |
|---|---|---|
| World ontology & rules | Flat `world_entries(id, book_id, title, content)` notes; unvalidated `state_field_definitions.options_json` enums | `server/db.js:L46-L51`, `server/migrations/001-character-hub.js:L324-L330` |
| Event ledger & ordering | Narrative-only ordering `(v.sort_order, c.sort_order, narrative_sequence, id)`; empty-change events rejected; relation proposals broken on `rel_` IDs | `server/domain/storyLedger.js:L188-L190`, `L424-L440`; `server/domain/proposals.js:L74-L81`; `server/domain/chapterSummaryProposals.js:L62-L68`; `server/domain/relations.js:L285-L290` |
| Temporal modeling | No first-class scenes, no separation of `story_time` vs `discourse_time` (`narrative_time`), no branchable what-if snapshots | `server/domain/storyLedger.js:L424-L440`, `server/domain/narrativeScope.js` |
| Epistemic isolation | Omniscient context injection (`hub.js` injects secret relations and global state); no witness tracking or per-character belief memory | `server/context/providers/hub.js:L7-L45` |
| Context budgeting | Greedy cutoff drops lower-priority providers when `style.js` (up to 48,000 chars) consumes budget; `hub.js` capped at 800 chars; `volumes.summary_stale` unsurfaced | `server/context/index.js:L51-L84`, `server/context/providers/style.js:L20-L31`, `server/context/providers/hub.js:L7-L45`, `server/context/providers/memory.js:L26-L36` |
| Retrieval & evidence | Locked-chapter-only embeddings, 1-chunk-per-chapter cap, `world_entries` omitted from structured search, 6 of 7 anchor types return `501 ANCHOR_LOOKUP_PENDING` | `server/vector/indexer.js:L102-L108`, `server/vector/search.js:L30-L39`, `server/evidence/structured.js:L25-L109`, `server/routes/evidence.js:L25-L62` |
| Consistency verification | Projection-integrity audit in `stateAudit.js`, plus a 2,000-character LLM `checkDrift` window | `server/domain/stateAudit.js:L45-L234`, `server/llm.js:L710-L768` |
| Agent & simulation runtime | HTTP SSE-coupled agent loop, single global LLM config, coarse `book:write:<bookId>` lock only, unused `character.js` tool profile | `server/agent/agent.js:L99-L104`, `server/agent/model.js:L11-L20`, `server/runtime/run-service.js:L24-L53`, `server/tools/profiles/character.js` |
| Studio UI & transport | Single-speaker SSE folding in `chat-event-hub.js`, single-flight writing queue in `chat-transport.js`, flat world notes and basic workbench panels | `frontend/lib/chat-event-hub.js:L167-L448`, `frontend/lib/chat-transport.js:L130-L212`, `frontend/components/RelationMap.jsx:L14-L58`, `frontend/components/LedgerWorkbenchPanel.jsx:L666-L728` |

### 1.2 Architectural Thesis

Rather than rewriting WorldNovel around external cloud services or a separate graph database server, this blueprint evolves the existing event-sourced SQLite ledger, proposal pipeline, local retrieval layer, and React studio across **four incremental, backward-compatible phases**:

1. **Phase 1 — Baseline Stabilization, Structured World Ontology & Declarative Rules**: Fix five audited baseline defects, migrate flat `world_entries` to typed `world_entities` + `world_entity_links` + declarative world rules, expand `story_event_changes.change_kind`, and complete anchor resolution.
2. **Phase 2 — Bi-Temporal Scenes, Epistemic Isolation & Branchable Timeline Snapshots**: Introduce first-class `scenes` with bi-temporal validity (`story_time` vs `discourse_time` / `narrative_time`), safe what-if timeline branches, witness tracking (`event_witnesses`), per-character `character_beliefs`, SQL-enforced `viewerCharacterId` filtering, and reserved-floor context budgeting.
3. **Phase 3 — Hybrid Graph RAG, Causal Graph & Tiered Consistency Verifier**: Add scene-level entity-tagged indexing, BM25 + dense cosine fusion + in-process Personalized PageRank (PPR), `event_causal_links` + key-item ownership tracking, Tier 1 deterministic SQLite invariants, Tier 2 evidence-grounded atomic claim verification, and a storage adapter boundary for `sql.js` → `better-sqlite3`.
4. **Phase 4 — Headless Game Master Simulation, Disclosure Gate & Multiplexed World Studio UI**: Extract a transport-agnostic `AgentRuntime` + `AgentSpec` with per-role BYOK routing, wire scoped sandbox locks (`scene:sim:<sceneId>`) and read-only `character.js` tool profiles, run a Concordia Game Master + StoryVerse Abstract Act + Disclosure Gate + Writer pass outputting staged `event_proposals`, and upgrade `chat-event-hub.js` + `WorkbenchPage.jsx` for multiplexed World Studio workflows.

```text
Author
  └─ React 19 World Studio (frontend/pages/WorkbenchPage.jsx + chat-event-hub.js)
       ├─ Writing Chat (single-flight, book:write:<bookId>)
       └─ World Studio (Ontology, Timeline Scrubber, Knowledge Matrix, Simulation Director)
            │
            ▼  HTTP API + Multiplexed SSE Envelope ({ runId, seq, actorId, phase, type, payload })
       Express 5 Local Server (server/)
            ├─ Run & Lock Coordinator (server/runtime/run-service.js)
            │    ├─ book:write:<bookId>   (canonical chapter & ledger writes)
            │    └─ scene:sim:<sceneId>   (sandboxed multi-agent rehearsals)
            ├─ Headless AgentRuntime (server/agent/) + Per-Role BYOK Model Router
            │    ├─ Game Master + StoryVerse Abstract Acts
            │    ├─ Bounded Character Agents (profiles/character.js + character_beliefs)
            │    ├─ Disclosure Gate (epistemic leak blocker)
            │    └─ Writer Pass → staged event_proposals & draft scenes ONLY
            ├─ Budgeted Context Pipeline (server/context/) with Reserved Token Floors
            ├─ Hybrid Graph RAG (server/vector/ + server/evidence/: BM25 + Dense + In-Process PPR)
            ├─ Tiered Consistency Verifier (Tier 1 SQLite Invariants + Tier 2 Atomic Claim Verifier)
            └─ Event-Sourced Domain & Storage Adapter (server/domain/ + server/db.js)
                 └─ Local SQLite (data/novel.db: sql.js → optional better-sqlite3 WAL+FTS5)
```

### 1.3 Success Metrics

- **Phase 1**: All five audited baseline defects in proposals, multi-volume historical queries, volume staleness surfacing, and evidence anchor resolution pass automated regression tests; all existing `world_entries` migrate non-destructively into `world_entities`.
- **Phase 2**: Bi-temporal scene queries return accurate historical world state for flashbacks and multi-POV chapters without overwriting later canon; what-if timeline branches isolate hypothetical changes; epistemic context filtering achieves zero unapproved secret leaks in character-perspective prompts (following SimToM, arXiv:2311.10227, and Structured Knowledge Trees, arXiv:2609.23043).
- **Phase 3**: Hybrid retrieval with in-process PPR resolves 2-hop and 3-hop entity-event-relation queries in under 10 ms on a 1,000-entity synthetic fixture; Tier 1 deterministic invariants catch dead-character actions, duplicate unique items, co-location violations, and invalid enums with zero LLM calls; Tier 2 evidence-grounded audits catch factual, spatial, and temporal contradictions with verified anchor citations before author confirmation (following SCORE, arXiv:2503.23512, and ConStory-Checker, arXiv:2603.05890).
- **Phase 4**: Multi-agent scene rehearsals (2 character agents + Game Master) execute under sandboxed `scene:sim:<sceneId>` locks without blocking `discuss` mode and commit exclusively through author-confirmed `event_proposals` (following Concordia, arXiv:2312.03664, and StoryVerse, arXiv:2405.13042).

---

## 2. Architectural Guardrails & Preserved Contracts

Every phase MUST preserve the behavioral and governance contracts established in [`AGENTS.md`](../AGENTS.md) and [`docs/project-history.md`](project-history.md):

1. **Zero-Auto-Canon Rule**: Automated chapter extraction, consistency-verifier repair suggestions, and multi-agent character simulations MUST NEVER write directly to `story_events`, canonical projections (`character_state_values`, `character_relations`, `world_entity_states`), or locked chapters. All canonical mutations flow through `event_proposals` with explicit author confirmation, optimistic locking (`chapters.revision`, `updated_at`), and SHA-256 `sourceGuard` staleness verification (`server/domain/sourceGuard.js:L24-L167`).
2. **Per-Book Writing Concurrency & Shared Event Hub**: Preserve one active writing chat run per book (`CHAT_BUSY`, `book:write:<bookId>`) and cooperative cancellation (`AbortController`). All frontend SSE consumption MUST continue routing through `frontend/lib/chat-event-hub.js` without adding parallel ad-hoc event parsers. New frontend code lives under `frontend/`.
3. **Structural Epistemic Isolation (SQL Boundary, Never Prompt-Only)**: Character agents MUST receive only facts queryable from `character_beliefs` for `viewerCharacterId` (plus public world rules and witnessed scene state). Relying on prompt instructions telling an LLM to "pretend not to know" secrets already present in context is explicitly prohibited (refuted by SimToM, arXiv:2311.10227, and Rahmati & Zhao, arXiv:2609.23043).
4. **BYOK Token-Cost & Context Discipline**: Never dump raw full-novel prose into prompts (refuted by NoCha, arXiv:2406.16264, and ConStory-Bench, arXiv:2603.05890). Use structured projections, reserved token floors, and targeted hybrid retrieval to bound token consumption and prevent mid-book consistency collapse.
5. **Local-First Persistence & Isolated Testing**: Keep one local SQLite database file (`data/novel.db`) with single-instance locking and automatic backups. Every schema migration MUST be backward-compatible with existing `novel.db` files and tested exclusively against a fresh temporary `NOVEL_DB_FILE` path using short synthetic fixtures.
6. **Explicit Non-Goals**:
   - Cloud multi-tenant hosting or hosted WorldNovel accounts.
   - External graph database servers (e.g., Neo4j) or separate vector daemons.
   - Autonomous publishing or unreviewed canon commits.
   - Replacing the 3D floating-island `StartPage` navigation overview with a heavy WebGL game engine.

---

## 3. Target User Scenarios

### Scenario A — Flashback Chapter Without Corrupting Current Canon (Phase 2)
- **Author intent**: Insert a flashback chapter in Volume 3 set five years before Volume 1, needing accurate character locations, injuries, and item ownership for that earlier era.
- **System flow**:
  1. Author creates a `scene` linked to the new chapter with `story_time_order = -500` and `location_entity_id = 'ent_old_citadel'`.
  2. Context assembly (`server/context/index.js`) resolves `narrativeScope` in **story-time mode** (`asOfStoryTime = -500`) instead of discourse-time order.
  3. `storyLedger.getStatesAsOf(bookId, { mode: 'story_time', storyTimeOrder: -500 })` replays only events with `story_time_order <= -500` and valid bi-temporal intervals.
  4. When the author confirms new flashback `event_proposals`, events are recorded with `story_time_order = -500` and `valid_to_scene_id` boundaries so present-day `character_state_values` remain uncorrupted.

### Scenario B — Bounded Character Rehearsal Under Abstract Act Direction (Phase 4)
- **Author intent**: Rehearse a tense negotiation scene where Character A secretly betrayed Character B, steering toward an author-defined Abstract Act ("B grows suspicious but does not learn the betrayal yet").
- **System flow**:
  1. Author starts a rehearsal in the Simulation Director panel; `run-service.js` acquires `scene:sim:<sceneId>` (leaving `book:write:<bookId>` free for `discuss` mode).
  2. Character B's `AgentSpec` binds `epistemicScope: { viewerCharacterId: B }` and `toolProfile: 'character'` (the 6 read-only tools in `server/tools/profiles/character.js`). SQL queries against `character_beliefs` omit Character A's secret betrayal.
  3. Character A and Character B emit structured intents; the Game Master checks preconditions against SQLite invariants and steers beats toward the Abstract Act.
  4. Before dialogue/prose rendering, the **Disclosure Gate** checks outgoing utterances against `character_beliefs` to block accidental secret leaks.
  5. A Writer pass renders a draft scene transcript and stages `event_proposals` (`origin = 'simulation'`, `source_type = 'simulation'`) for author inspection and selective acceptance.

### Scenario C — Long-Horizon Continuity Audit Before Locking Chapter 35 (Phase 3)
- **Author intent**: Verify before locking Chapter 35 that deceased characters do not act, unique artifacts are not duplicated, spatial travel is plausible, and open plot threads remain coherent.
- **System flow**:
  1. Author triggers **Continuity Audit** (or runs pre-lock check in `chapterLifecycle.js`).
  2. **Tier 1 (Zero-LLM SQLite Invariants)** executes in `stateAudit.js`: checks dead-character participation, unique-item conservation, physical transfer co-location, and `state_field_definitions.options_json` enum compliance.
  3. **Tier 2 (Evidence-Grounded Consistency Verifier)** decomposes Chapter 35 into atomic factual/temporal claims, queries Hybrid Graph RAG (BM25 + dense + PPR) for prior canon, and flags contradictions with verified evidence anchors (`chapter`, `event`, `world`, `char`, `rel`, `thread`).
  4. Each finding offers a one-click resolution path (open source anchor, stage a corrective `supersedes_event_id` proposal, or dismiss with rationale).

---

## 4. Four-Phase Evolutionary Architecture

> Migration numbering continues sequentially from the current latest migration `server/migrations/033-embedding-runtime-q8.js`.

---

### Phase 1: Baseline Stabilization, Structured World Ontology & Declarative Rules

**Objective**: Eliminate five audited baseline defects in the ledger, proposal, and evidence layers, and upgrade flat `world_entries` notes into a typed, queryable world ontology with declarative world rules.

#### 4.1.1 Baseline Defect Fixes

1. **Relation proposal validation (`server/domain/proposals.js:L74-L81`)**:
   - *Current bug*: `normalizeChange` enforces `/^\d+$/` + `characters` lookup for every `subject_ref`, rejecting `rel_<id>` public IDs when `change_kind === 'relation'`.
   - *Fix*: Branch validation on `change_kind`:
     - `character_state`: numeric `characters.id` belonging to `bookId`.
     - `relation`: `rel_` public ID matching `character_relations.public_id` (or validated `{ endpoint_a, endpoint_b, relation_type_id }` creation metadata).
     - `world_entity_state`: `ent_` public ID (or numeric `world_entities.id`) belonging to `bookId`.
     - `belief_update` / `thread_transition`: validated character/thread references.
2. **Extracted relation filtering (`server/domain/chapterSummaryProposals.js:L62-L68`)**:
   - *Current bug*: `changes.filter(...)` casts every `subject_ref` to `Number(...)` and checks `rosterIds.has(ref)`, silently dropping all LLM-extracted `relation` updates.
   - *Fix*: Validate `change_kind === 'character_state'` against `rosterIds`, `change_kind === 'relation'` against known `rel_` IDs or valid endpoint pairs, and `change_kind === 'world_entity_state'` against `worldEntityIds`.
3. **Multi-volume historical filtering (`server/domain/relations.js:L285-L290`)**:
   - *Current bug*: `effectiveRelationEvents(bookId, maxChapterSort)` filters with `c.sort_order <= ?` alone, leaking chapters from later volumes that reuse low `sort_order` values.
   - *Fix*: Replace `maxChapterSort` with a `(maxVolumeSort, maxChapterSort)` tuple comparison: `(COALESCE(v.sort_order, 2147483647) < ? OR (COALESCE(v.sort_order, 2147483647) = ? AND COALESCE(c.sort_order, 2147483647) <= ?))`, matching `storyLedger.effectiveEvents` ordering.
4. **Structured historical state API (`server/domain/storyLedger.js`)**:
   - *Fix*: Export `getStatesAsOf(bookId, scope)` returning structured `{ characters: Map<charId, Record<fieldKey, { value, eventId }>>, worldEntities: Map<entityId, Record<fieldKey, { value, eventId }>>, relations: RelationSnapshot[], watermarkEventId }` so downstream providers, verifiers, and UI components do not parse prose strings.
5. **Volume staleness surfacing (`server/context/providers/memory.js:L26-L36`)**:
   - *Current bug*: Queries `SELECT id, title, sort_order, summary FROM volumes` without `summary_stale` (added in `012-volume-summary-propagation.js`).
   - *Fix*: Include `summary_stale` in the query and append an explicit staleness notice (`（分卷摘要底料已变化，请以正文为准）`) matching the existing `book_summary` convention on line 30.
6. **Full evidence anchor resolution (`server/routes/evidence.js:L25-L62`)**:
   - *Current bug*: Only `chapter` anchors resolve; `char`, `rel`, `event`, `thread`, `world`, and `msg` return HTTP `501 ANCHOR_LOOKUP_PENDING`.
   - *Fix*: Implement resolvers for all 7 anchor types with book-ownership checks, returning `{ anchor, quote, location, stale, metadata }`.
7. **Historical scope propagation in search tools (`server/tools/registry.js:L130-L144`, `server/bookTools.js:L353-L381`)**:
   - *Fix*: Pass `chapterId` and `narrativeScope` through `search_evidence`, `search_story`, and `grep_chapters` so editing an earlier chapter cannot leak future-chapter content into context.

#### 4.1.2 Structured World Ontology & Declarative Rules (SQLite Schema Sketch)

**Migration `034-world-ontology.js`** (non-destructive migration preserving `world_entries`):

```sql
CREATE TABLE IF NOT EXISTS world_entities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  public_id TEXT NOT NULL UNIQUE,               -- e.g. 'ent_<base36>'
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL
    CHECK(entity_type IN ('location','faction','item','rule','concept')),
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  attributes_json TEXT NOT NULL DEFAULT '{}',   -- typed metadata (e.g., unique: true, rule_predicate: {...})
  parent_entity_id INTEGER REFERENCES world_entities(id) ON DELETE SET NULL,
  legacy_entry_id INTEGER REFERENCES world_entries(id) ON DELETE SET NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_world_entities_book_type
  ON world_entities(book_id, entity_type, archived_at);
CREATE INDEX IF NOT EXISTS idx_world_entities_parent
  ON world_entities(book_id, parent_entity_id);

CREATE TABLE IF NOT EXISTS world_entity_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('world_entity','character')),
  source_id INTEGER NOT NULL,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('world_entity','character')),
  target_id INTEGER NOT NULL,
  link_type TEXT NOT NULL,                      -- 'located_in','member_of','owns','governs','restricts','related_to'
  attributes_json TEXT NOT NULL DEFAULT '{}',
  source_event_id INTEGER REFERENCES story_events(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_world_entity_links_src
  ON world_entity_links(book_id, source_kind, source_id, link_type);
CREATE INDEX IF NOT EXISTS idx_world_entity_links_tgt
  ON world_entity_links(book_id, target_kind, target_id, link_type);

-- Materialized projection for mutable world entity state (e.g., item owner, location status)
CREATE TABLE IF NOT EXISTS world_entity_states (
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  entity_id INTEGER NOT NULL REFERENCES world_entities(id) ON DELETE CASCADE,
  field_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  source_event_id INTEGER NOT NULL REFERENCES story_events(id),
  last_event_id INTEGER NOT NULL REFERENCES story_events(id),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (book_id, entity_id, field_key)
);
```

- **Non-destructive backfill**: During `034-world-ontology.js`, every existing `world_entries` row is copied into `world_entities` with `entity_type = 'concept'`, `name = world_entries.title`, `summary = world_entries.content`, and `legacy_entry_id = world_entries.id`. Existing `world_entries` rows remain readable for legacy compatibility until UI migration completes.
- **Declarative world rules**: Entries with `entity_type = 'rule'` carry structured `attributes_json` descriptors:
  ```json
  {
    "severity": "hard",
    "scope": "global",
    "predicate": {
      "kind": "unique_owner | enum_constraint | forbidden_state | custom_check",
      "target_type": "item | character | location",
      "params": {}
    }
  }
  ```
  Tier 1 invariants in Phase 3 evaluate `hard` declarative rules deterministically in SQLite; `soft` rules feed Tier 2 critic prompts.

**Migration `035-event-change-kinds.js`**:
- Rebuild `story_event_changes` (via SQLite table-rebuild pattern in a transaction) to expand the `CHECK` constraint:
  ```sql
  change_kind TEXT NOT NULL CHECK(change_kind IN (
    'character_state',
    'relation',
    'world_entity_state',
    'belief_update',
    'thread_transition',
    'plot_event'
  ))
  ```
- Relax the non-empty `changes` check in `server/domain/storyLedger.js:L188-L190` when `event_kind === 'plot_event'` (allowing zero-mutation plot beats to anchor witnesses and causal links without dummy state diffs).
- Index `world_entities` (and `world_entity_links`) in `server/evidence/structured.js` with `world:<id>` anchors so locations, factions, items, and declarative rules appear in `searchEvidence`.

#### 4.1.3 Phase 1 API & Contract Changes

- `GET/POST/PATCH /api/books/:bookId/world-entities` and `/api/books/:bookId/world-entities/:id/links`
- `GET /api/books/:bookId/ledger/states-as-of?chapterId=...` → backed by `storyLedger.getStatesAsOf(bookId, scope)`
- `GET /api/books/:bookId/evidence/anchors/:anchor` → resolves `chapter`, `char`, `rel`, `event`, `thread`, `world`, `msg` (zero `501` responses)
- New read tools in `server/tools/registry.js`: `list_world_entities`, `get_world_entity` (registered in `agent`, `agent-discuss`, `writing`, and `character` profiles where appropriate)

#### 4.1.4 Phase 1 Acceptance Criteria
- `proposals.js` and `chapterSummaryProposals.js` accept and extract `change_kind = 'relation'` proposals with `rel_` IDs.
- `relations.js` `rowsAsOf` / `effectiveRelationEvents` passes multi-volume tests with zero cross-volume leakage.
- `storyLedger.getStatesAsOf` returns structured historical snapshots.
- `memory.js` surfaces `volumes.summary_stale` warnings.
- `world_entities` migration preserves 100% of existing `world_entries` rows, exposes them in `searchEvidence`, and all 7 evidence anchor types resolve without `501`.
- `search_evidence`, `search_story`, and `grep_chapters` respect `narrativeScope` during historical edits.

---

### Phase 2: Bi-Temporal Scenes, Epistemic Isolation & Branchable Timeline Snapshots

**Objective**: Separate chronological story time (`story_time`) from reader disclosure order (`discourse_time` / `narrative_time`), introduce first-class scenes and branchable what-if snapshots, enforce SQL-boundary epistemic isolation (`character_beliefs`), and fix context-budget starvation.

#### 4.2.1 Bi-Temporal Scenes & Non-Destructive Retcons (SQLite Schema Sketch)

**Migration `036-bitemporal-scenes.js`** (following Zep Graphiti, arXiv:2501.13956):

```sql
CREATE TABLE IF NOT EXISTS scenes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  scene_order INTEGER NOT NULL DEFAULT 0,       -- discourse order within chapter
  title TEXT NOT NULL DEFAULT '',
  location_entity_id INTEGER REFERENCES world_entities(id) ON DELETE SET NULL,
  pov_character_id INTEGER REFERENCES characters(id) ON DELETE SET NULL,
  story_time_order INTEGER NOT NULL DEFAULT 0,  -- chronological world-time axis (supports negative/flashback values)
  story_time_label TEXT NOT NULL DEFAULT '',    -- human-readable label, e.g. '五年前·秋'
  abstract_act_json TEXT NOT NULL DEFAULT '{}', -- author-directed beat specification (used in Phase 4)
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(chapter_id, scene_order)
);
CREATE INDEX IF NOT EXISTS idx_scenes_story_time
  ON scenes(book_id, story_time_order, id);

CREATE TABLE IF NOT EXISTS scene_participants (
  scene_id INTEGER NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
  character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'present'
    CHECK(role IN ('pov','present','mentioned','eavesdropping')),
  PRIMARY KEY (scene_id, character_id)
);

-- Bi-temporal columns on story_events (additive ALTER TABLE)
ALTER TABLE story_events ADD COLUMN scene_id INTEGER REFERENCES scenes(id) ON DELETE SET NULL;
ALTER TABLE story_events ADD COLUMN story_time_order INTEGER;
ALTER TABLE story_events ADD COLUMN valid_from_scene_id INTEGER REFERENCES scenes(id) ON DELETE SET NULL;
ALTER TABLE story_events ADD COLUMN valid_to_scene_id INTEGER REFERENCES scenes(id) ON DELETE SET NULL;
```

- **Two explicit time axes**:
  - `discourse_time` (`narrative_time`): `(v.sort_order, c.sort_order, s.scene_order, e.narrative_sequence, e.id)` — order in which the *reader* encounters events.
  - `story_time`: `(COALESCE(e.story_time_order, s.story_time_order, derived_ordinal), e.id)` — chronological order in the *story world*.
- **Non-destructive retcons**: When an author retcons a fact, the prior event is never overwritten in place; instead, the new event sets `supersedes_event_id` and closes the prior edge's validity interval via `valid_to_scene_id`. Historical queries replay events whose `[valid_from_scene_id, valid_to_scene_id)` interval covers the requested `story_time_order`.

#### 4.2.2 Branchable Timeline Snapshots (What-If Exploration)

**Migration `038-timeline-branches.js`**:

```sql
CREATE TABLE IF NOT EXISTS timeline_branches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  public_id TEXT NOT NULL UNIQUE,               -- 'br_<base36>'
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  parent_branch_id INTEGER REFERENCES timeline_branches(id) ON DELETE SET NULL,
  fork_event_id INTEGER REFERENCES story_events(id) ON DELETE SET NULL,
  fork_scene_id INTEGER REFERENCES scenes(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','merged','archived')),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS branch_event_overlays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  branch_id INTEGER NOT NULL REFERENCES timeline_branches(id) ON DELETE CASCADE,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  overlay_kind TEXT NOT NULL CHECK(overlay_kind IN ('add_event','suppress_event')),
  target_event_id INTEGER REFERENCES story_events(id) ON DELETE CASCADE,
  payload_json TEXT NOT NULL DEFAULT '{}',      -- proposed event payload when overlay_kind='add_event'
  story_time_order INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_branch_overlays_branch
  ON branch_event_overlays(branch_id, story_time_order, id);
```

- **Safety contract**: Canonical projections (`character_state_values`, `character_relations`, `world_entity_states`) always reflect the `main` canon timeline. Querying `getStatesAsOf(bookId, { branchId })` computes an in-memory overlay replay starting from `fork_event_id`. Merging a branch into canon converts its `branch_event_overlays` into standard `event_proposals` requiring author confirmation.

#### 4.2.3 Epistemic Isolation & Per-Character Belief Memory

**Migration `037-epistemic-beliefs.js`** (following SimToM, arXiv:2311.10227):

```sql
CREATE TABLE IF NOT EXISTS event_witnesses (
  event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
  character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'witness'
    CHECK(role IN ('actor','witness','told','inferred','eavesdropper')),
  PRIMARY KEY (event_id, character_id)
);
CREATE INDEX IF NOT EXISTS idx_event_witnesses_char
  ON event_witnesses(character_id, event_id);

CREATE TABLE IF NOT EXISTS character_beliefs (
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  fact_ref TEXT NOT NULL,                       -- e.g. 'event:42', 'rel:rel_abc', 'char:7:injury', 'entity:12:owner'
  stance TEXT NOT NULL CHECK(stance IN ('known','suspected','false_belief','unknown')),
  believed_value_json TEXT NOT NULL DEFAULT 'null', -- supports false beliefs differing from canon
  source_event_id INTEGER NOT NULL REFERENCES story_events(id),
  last_event_id INTEGER NOT NULL REFERENCES story_events(id),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (book_id, character_id, fact_ref)
);
CREATE INDEX IF NOT EXISTS idx_character_beliefs_char_stance
  ON character_beliefs(book_id, character_id, stance);
```

- **SQL-level perspective filtering (`server/domain/narrativeScope.js`)**:
  - Extend `narrativeScope` with optional `viewerCharacterId` and `timeAxis: 'discourse' | 'story'`.
  - When `viewerCharacterId` is set:
    - Character state and relation queries join against `character_beliefs` (`stance IN ('known', 'suspected', 'false_belief')`) and return `believed_value_json` rather than raw canonical values.
    - Relations with `secrecy = 'secret'` are excluded unless `viewerCharacterId` is an endpoint or holds a `known`/`suspected` belief row for `rel:<public_id>`.
    - Unwitnessed `story_events` (no matching `event_witnesses` row and no `character_beliefs` entry) are excluded at the SQL `WHERE` clause before context serialization.

#### 4.2.4 Context Pipeline Budget Overhaul (`server/context/`)

- **Problem**: `server/context/index.js:L69-L78` uses a greedy priority cutoff; when `providers/style.js` injects up to 48,000 chars (`~33,600` tokens), lower-priority providers (`hub`, `memory`, `retrieval`) can be completely dropped. Meanwhile `providers/hub.js` is hard-capped at 800 chars and sorts by `updated_at DESC`.
- **Target design**:
  1. Register two new providers in `server/context/index.js:L18`:
     - `sceneContext` (`server/context/providers/scene.js`, priority `18`): active scene location, `story_time_label`, POV character, participants, and active local `world_entities`.
     - `storyThreads` (`server/context/providers/threads.js`, priority `36`): open plot threads relevant to the active chapter/scene.
  2. Replace the greedy loop in `assembleDetailed(ctx)` with a **two-pass reserved-floor allocator**:
     - Pass 1: Each provider declares `{ minTokens, maxChars, weight }`. Reserve `minTokens` floors for critical providers (`identity`, `writingTarget`, `sceneContext`, `hub`, `memory`, `retrieval`) before allocating remaining budget to high-ceiling providers (`style`, `worldview`, `outline`).
     - Pass 2: Distribute remaining token budget proportionally up to each provider's cap, invoking `stylePacks.compileCardsText(..., { maxChars })` graceful degradation when `style` exceeds remaining headroom.
  3. Raise `providers/hub.js` budget from `800` chars to `2400` chars (configurable), rank injected characters and relations by **active scene participants** first (falling back to recent chapter co-occurrence, then `updated_at DESC`), and apply `viewerCharacterId` epistemic filtering when assembling character-perspective prompts.

#### 4.2.5 Phase 2 Acceptance Criteria
- Flashback scenes write events with `story_time_order` without corrupting current-day projections in `character_state_values`.
- Non-destructive retcons close prior intervals via `valid_to_scene_id` + `supersedes_event_id` while preserving full audit history.
- Timeline branches compute isolated what-if snapshots and merge only via author-confirmed `event_proposals`.
- Context assembly with `viewerCharacterId` excludes unwitnessed secrets and `secrecy = 'secret'` relations from character prompts (verified by automated leak tests).
- `server/context/index.js` enforces reserved token floors so a full 48,000-character style pack never drops `hub`, `memory`, `sceneContext`, or `retrieval`.

---

### Phase 3: Hybrid Graph RAG, Causal Graph & Tiered Consistency Verifier

**Objective**: Upgrade local retrieval from 1-chunk-per-chapter dense search into a multi-hop Hybrid Graph RAG engine, add causal and key-item tracking, and deploy a two-tier consistency verifier that replaces the 2,000-character `checkDrift` window.

#### 4.3.1 Scene-Level Indexing, BM25 + Dense Fusion & In-Process PPR

- **Indexer & Vector Search (`server/vector/indexer.js`, `server/vector/search.js`)**:
  - Tag prose chunks with `scene_id` and extracted `entity_refs_json` (character IDs, `world_entities` IDs, `story_events` IDs).
  - Index `world_entities` summaries and `story_events` summaries alongside prose chunks in `embeddings` (with a `source_kind` discriminator: `'chapter_chunk' | 'world_entity' | 'story_event'`).
  - Relax the 1-chunk-per-chapter cap (`server/vector/search.js:L30-L39`) to scene-level diversity (e.g., max 1 chunk per scene, up to 3 per chapter), preserving same-book isolation and `narrativeScope` filtering.
- **Hybrid Fusion (`server/evidence/fusion.js`)**:
  - Add CJK-aware lexical tokenization + BM25 scoring alongside dense cosine similarity (`Xenova/bge-small-zh-v1.5`, `server/vector/embed.js`) and exact structured matches via Reciprocal Rank Fusion (RRF).
- **In-Process Personalized PageRank (`server/evidence/ppr.js`)** (following HippoRAG 2, arXiv:2502.14802):
  - Build a lightweight, book-scoped adjacency graph in memory (cached and invalidated on projection watermark bump) containing nodes for `characters`, `world_entities`, `story_events`, `character_relations`, and tagged passage chunks.
  - Seed teleportation weights from top BM25 + dense hits and run power iteration (damping `α = 0.85`, 10–15 iterations, sparse CSR/adjacency lists).
  - Target latency: **< 10 ms** on a 1,000-entity synthetic fixture in Node.js 24, with zero external graph database processes.

#### 4.3.2 Causal Graph & Key-Item Ownership Tracking (SQLite Schema Sketch)

**Migration `039-causal-graph-and-hybrid-rag.js`** (following SCORE, arXiv:2503.23512):

```sql
CREATE TABLE IF NOT EXISTS event_causal_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
  caused_by_event_id INTEGER NOT NULL REFERENCES story_events(id) ON DELETE CASCADE,
  link_type TEXT NOT NULL DEFAULT 'causes'
    CHECK(link_type IN ('causes','enables','motivates','contradicts','resolves')),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  CHECK(event_id != caused_by_event_id),
  UNIQUE(event_id, caused_by_event_id, link_type)
);
CREATE INDEX IF NOT EXISTS idx_causal_links_book_event
  ON event_causal_links(book_id, event_id);
CREATE INDEX IF NOT EXISTS idx_causal_links_book_cause
  ON event_causal_links(book_id, caused_by_event_id);

-- Extend embeddings for entity-tagged scene chunks & non-chapter nodes
ALTER TABLE embeddings ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'chapter_chunk';
ALTER TABLE embeddings ADD COLUMN source_ref TEXT NOT NULL DEFAULT '';
ALTER TABLE embeddings ADD COLUMN scene_id INTEGER REFERENCES scenes(id) ON DELETE SET NULL;
ALTER TABLE embeddings ADD COLUMN entity_refs_json TEXT NOT NULL DEFAULT '[]';
```

- **Key-item ownership tracking**: Items with `entity_type = 'item'` and `attributes_json.unique === true` track `owner_character_id` and `location_entity_id` via `world_entity_states` updated through `world_entity_state` event changes.

#### 4.3.3 Tiered Consistency Verifier

1. **Tier 1 — Deterministic SQLite Invariants (`server/domain/stateAudit.js`)** (following ByteSized32, arXiv:2305.14879):
   - Zero LLM calls, executes synchronously inside `stateAudit.runAudit(bookId, options)` and as a pre-acceptance validator in `proposals.js`:
     - **Vitality invariant**: Reject/flag `scene_participants` (`role IN ('pov','present')`) or `event_witnesses` (`role = 'actor'`) referencing characters whose `alive` / `status` state at `story_time_order` is `dead`.
     - **Unique-item conservation**: Flag any `world_entities` row with `attributes_json.unique = true` held simultaneously by two distinct owners at the same `story_time_order`.
     - **Physical co-location**: Validate that physical item transfers or direct physical interactions occur between characters/items sharing the same `location_entity_id` (or linked sub-location) at that scene.
     - **Enum & rule compliance**: Enforce `state_field_definitions.options_json` allowed values (`server/migrations/001-character-hub.js:L324-L330`) and `world_entities` (`entity_type = 'rule'`, `severity = 'hard'`) predicates.
2. **Tier 2 — Evidence-Grounded Consistency Verifier (`server/domain/consistencyVerifier.js`)** (following ConStory-Checker, arXiv:2603.05890, and FABLES, arXiv:2404.01261):
   - Replaces the 2,000-character `checkDrift` window (`server/llm.js:L710-L768`) with a three-stage pipeline:
     1. **Atomic Claim Decomposition**: Segment the drafted chapter/scene into atomic factual, spatial, relational, and temporal claims with paragraph indices.
     2. **Canon Retrieval**: Query Tier 1 projections (`getStatesAsOf`) + Hybrid Graph RAG (BM25 + dense + PPR) scoped to `narrativeScope` (`story_time` / `discourse_time`).
     3. **Evidence-Grounded Verdict**: Classify each claim as `supported | contradicted | ungrounded`, attaching verified evidence anchors (`chapter`, `event`, `world`, `char`, `rel`, `thread`) and optional staged corrective `event_proposals` (never auto-committed).

#### 4.3.4 Storage Adapter Boundary (`server/db.js`)

- `sql.js` serializes the entire database buffer on flush (`server/migrations/023-corpus-tables.js:L10-L15`). As entity-tagged embeddings, scenes, and belief tables grow, export latency can exceed interactive thresholds.
- **Adapter contract**: Isolate `server/db.js` behind a thin synchronous adapter interface (`get`, `all`, `run`, `exec`, `transaction`, `metrics()`).
- **Trigger**: Instrument `exportLatencyMs` in `server/db.js`. Retain `sql.js` as the default zero-native-build driver; adopt native `better-sqlite3` (with `PRAGMA journal_mode = WAL` and `FTS5` virtual tables for BM25) only when median export latency exceeds **50 ms** on realistic multi-volume workloads.

#### 4.3.5 Phase 3 Acceptance Criteria
- Hybrid retrieval with in-process PPR resolves 2-hop and 3-hop entity-event-relation queries in under 10 ms on a 1,000-entity fixture.
- Tier 1 deterministic checks reject dead-character actions, duplicate unique items, co-location violations, and invalid `options_json` enum values with zero LLM calls.
- Tier 2 Consistency Verifier flags seeded factual and temporal contradictions across a full chapter with verified anchor citations and replaces the 2,000-char `checkDrift` ceiling.
- `server/db.js` exposes export latency telemetry and passes all migration/domain tests behind the storage adapter boundary.

---

### Phase 4: Headless Game Master Simulation, Disclosure Gate & Multiplexed World Studio UI

**Objective**: Decouple agent execution from HTTP SSE responses so bounded character agents and a Game Master can rehearse scenes under author-directed Abstract Acts, while preserving single-flight writing chat and surfacing World Studio tools in React.

#### 4.4.1 Headless `AgentRuntime`, `AgentSpec` & Scoped Sandbox Locks

- **Runtime extraction (`server/agent/runtime.js`)**:
  - Extract the tool-calling loop and watchdog from `server/agent/agent.js:L99-L104` and `server/routes/chat.js` into a transport-agnostic `AgentRuntime` emitting structured events to an `EventEmitter` / async iterator sink (HTTP SSE routes become thin adapters).
  - Parameterize every run by an `AgentSpec`:
    ```ts
    interface AgentSpec {
      agentId: string;                  // e.g. 'writer', 'gm', 'char:12'
      role: 'writer' | 'advisor' | 'gm' | 'character' | 'verifier';
      persona: string;
      modelConfig: { profileId?: string; provider?: string; model?: string; temperature?: number };
      toolProfile: 'writing' | 'agent' | 'agent-discuss' | 'character' | 'gm';
      epistemicScope: { viewerCharacterId: number | null; timeAxis: 'discourse' | 'story'; branchId?: number | null };
      autonomyMode: 'propose_only' | 'sandbox_rehearsal';
    }
    ```
- **Per-role BYOK model routing (`server/agent/model.js:L11-L20`)**:
  - Extend `getModel(roleOrProfileId)` so authors can assign different OpenAI-compatible profiles by role (e.g., strong reasoning model for Game Master / Writer, fast economical model for Character Agents and Tier 2 Claim Decomposition), falling back to the global default config.
- **Character profile & scoped locks (`server/tools/profiles/character.js`, `server/runtime/run-service.js:L24-L53`)**:
  - Wire the existing 6 read-only tools in `server/tools/profiles/character.js` (`search_evidence`, `get_character_context`, `get_character_relations`, `get_character_timeline`, `get_story_event`, `get_story_threads`) into character `AgentSpec`s, wrapped with `viewerCharacterId` epistemic enforcement.
  - Add `sceneSimScope(sceneId) = 'scene:sim:' + Number(sceneId)` in `server/runtime/run-service.js` alongside `bookWriteScope(bookId)` and `sessionScope(sessionKey)`. Rehearsals acquire `scene:sim:<sceneId>` only, so `discuss` mode and non-conflicting book operations are never blocked, while canonical writes remain strictly guarded by `book:write:<bookId>`.

#### 4.4.2 Concordia GM + StoryVerse Abstract Act + Disclosure Gate Loop

**Migration `040-simulation-runtime.js`**:

```sql
CREATE TABLE IF NOT EXISTS simulation_runs (
  id TEXT PRIMARY KEY,                          -- matches agent_runs.id
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  scene_id INTEGER NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
  branch_id INTEGER REFERENCES timeline_branches(id) ON DELETE SET NULL,
  abstract_act_json TEXT NOT NULL DEFAULT '{}',
  participant_specs_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'running'
    CHECK(status IN ('running','paused','finished','cancelled','failed')),
  staged_proposal_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS simulation_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  simulation_run_id TEXT NOT NULL REFERENCES simulation_runs(id) ON DELETE CASCADE,
  turn_index INTEGER NOT NULL,
  actor_id TEXT NOT NULL,                       -- 'gm' | 'char:<id>' | 'disclosure_gate' | 'writer'
  phase TEXT NOT NULL CHECK(phase IN ('intent','adjudicate','disclosure_check','utterance','prose_draft')),
  payload_json TEXT NOT NULL DEFAULT '{}',
  blocked_leaks_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_sim_turns_run
  ON simulation_turns(simulation_run_id, turn_index, id);
```

- **Four-step turn cycle**:
  1. **Character Intent (SimToM-isolated)**: Each participating character agent queries only `character_beliefs` + read-only `character.js` tools and proposes a structured intent (`{ action, speech_intent, target_refs }`).
  2. **Game Master Adjudication (Concordia + StoryVerse)**: The GM validates physical/world preconditions against Tier 1 SQLite invariants, resolves action outcomes, and nudges pacing toward the author's `abstract_act_json` beat milestones without forcing unnatural out-of-character behavior.
  3. **Disclosure Gate (Rahmati & Zhao, arXiv:2609.23043)**: Deterministic + lightweight semantic check verifying that no character utterance or narrated internal thought reveals a `fact_ref` absent from that speaker's `character_beliefs`. Violations trigger a bounded regeneration or GM redaction logged in `blocked_leaks_json`.
  4. **Writer Pass & Proposal Staging (HoLLMwood, arXiv:2406.11683)**: Once the author approves the rehearsal beats, a Writer pass renders prose into a draft scene buffer and emits staged `event_proposals` (`source_type = 'simulation'`, `origin = 'proposal'`). No canonical table is mutated until author confirmation.

#### 4.4.3 Multiplexed SSE Envelope & World Studio UI (`frontend/`)

- **Versioned Multiplexed Event Envelope (`frontend/lib/chat-event-hub.js:L167-L448`)**:
  - Upgrade `chat-event-hub.js` to accept a versioned envelope while remaining 100% backward-compatible with existing single-speaker writing SSE payloads:
    ```json
    {
      "v": 2,
      "runId": "run_...",
      "seq": 14,
      "actorId": "char:7 | gm | writer | verifier",
      "phase": "intent | adjudicate | disclosure_check | utterance | prose_draft | done",
      "type": "delta | tool_started | tool_result | leak_blocked | proposal_staged | run_finished | error",
      "payload": {}
    }
    ```
  - Preserve single-flight writing chat semantics (`CHAT_BUSY`, cancellation, `AbortController`) in `frontend/lib/chat-transport.js:L130-L212` for writing runs.
- **World Studio Views (`frontend/pages/WorkbenchPage.jsx` and `frontend/components/`)**:
  - **Ontology Editor (`WorldWorkbenchPanel.jsx`)**: Extend from flat `world_entries` notes to typed tabs (`Locations`, `Factions`, `Items`, `Declarative Rules`, `Concepts`) with hierarchy (`parent_entity_id`) and entity-link editing.
  - **Timeline Scrubber (`TimelineScrubberPanel.jsx`)**: Dual-axis (`discourse_time` vs `story_time`) scrubber showing bi-temporal world state snapshots and branch overlays at any scene.
  - **Knowledge Matrix (`KnowledgeMatrixPanel.jsx`)**: `Characters × Secrets/Facts` grid inspecting `character_beliefs` (`known`, `suspected`, `false_belief`, `unknown`) with witness drill-down.
  - **Simulation Director (`SimulationDirectorPanel.jsx`)**: Author Abstract Act editor, participant roster, live multiplexed rehearsal stream (via `chat-event-hub.js`), disclosure-gate alerts, and one-click staging to proposals.
  - **Multi-Hop Relation & Impact Views**: Upgrade `RelationMap.jsx` for multi-hop entity-relation traversal, and add side-by-side proposal impact diffing (showing affected `character_state_values`, `world_entity_states`, `character_beliefs`, and Tier 1 invariant status) in `LedgerWorkbenchPanel.jsx`.

#### 4.4.4 Phase 4 Acceptance Criteria
- Headless `AgentRuntime` executes a 3-agent (2 character agents + Game Master) scene rehearsal under a `scene:sim:<sceneId>` lock without blocking `discuss` mode and outputs staged `event_proposals`.
- Disclosure Gate blocks seeded secret leaks from character agents with zero unapproved leaks reaching the rendered transcript.
- World Studio UI renders the ontology editor, bi-temporal Timeline Scrubber, Knowledge Matrix, and Simulation Director panel, passing `npm test`, `npm run test:fe -- --no-file-parallelism`, `npx biome check frontend`, and `npm run build`.

---

## 5. Module-to-Phase Dependency Matrix & Milestones

### 5.1 Dependency Graph

```text
Phase 1: Baseline Fixes + World Ontology + Declarative Rules (034, 035)
   │
   ├──► Phase 2: Bi-Temporal Scenes + Epistemic Beliefs + Timeline Branches + Context Floors (036, 037, 038)
   │       │
   │       ├──► Phase 3: Hybrid Graph RAG (BM25+Dense+PPR) + Causal Graph + Tier 1/2 Verifier (039)
   │       │       │
   │       │       └───────────────────────────┐
   │       │                                   ▼
   │       └──────────────────────────► Phase 4: Headless AgentRuntime + GM/Abstract Acts + Disclosure Gate + World Studio UI (040)
   │
   └──► (Independent Parallel Track) Storage Adapter Boundary in server/db.js (triggered when export > 50 ms)
```

### 5.2 Module Mapping Across Existing Codebase

| Module Area | Phase 1 | Phase 2 | Phase 3 | Phase 4 |
|---|---|---|---|---|
| `server/db.js` & `server/migrations/` | `034-world-ontology.js`, `035-event-change-kinds.js` | `036-bitemporal-scenes.js`, `037-epistemic-beliefs.js`, `038-timeline-branches.js` | `039-causal-graph-and-hybrid-rag.js`, storage adapter & export telemetry | `040-simulation-runtime.js` |
| `server/domain/` | Fix `proposals.js`, `chapterSummaryProposals.js`, `relations.js`; add `getStatesAsOf` in `storyLedger.js`; add `worldEntities.js` | Add `scenes.js`, `beliefs.js`, `timelineBranches.js`; upgrade `narrativeScope.js` (`viewerCharacterId`, `story_time`) | Upgrade `stateAudit.js` (Tier 1 invariants); add `consistencyVerifier.js` (Tier 2), `causalLinks.js` | Add `simulation.js` (GM + Abstract Act + Disclosure Gate staging to `proposals.js`) |
| `server/context/` | Surface `volumes.summary_stale` in `providers/memory.js` | Reserved token floors in `index.js`; add `providers/scene.js` & `providers/threads.js`; upgrade `providers/hub.js` (2400 chars, participant ranking, epistemic filter) | Consume Hybrid Graph RAG results in `providers/retrieval.js` | Character-scoped context assembly for `AgentSpec.epistemicScope` |
| `server/evidence/` & `server/vector/` | Index `world_entities` in `structured.js`; resolve all 7 anchors in `routes/evidence.js`; scope `search_evidence`/`search_story`/`grep_chapters` | Scene-aware & `viewerCharacterId`-filtered evidence queries | Entity-tagged scene chunks in `vector/indexer.js`; scene diversity in `vector/search.js`; BM25 in `evidence/fusion.js`; add `evidence/ppr.js` | Evidence-backed GM adjudication & verifier citations |
| `server/agent/` & `server/runtime/` | Register `list_world_entities` / `get_world_entity` tools | Pass `narrativeScope` & `sceneId` into tool context | Verifier LLM role & structured claim schemas | Extract headless `AgentRuntime` + `AgentSpec`; per-role `model.js`; wire `profiles/character.js`; add `scene:sim:<sceneId>` in `run-service.js` |
| `frontend/` | Ontology API client & anchor preview support | Scene/time-axis metadata in workbench APIs | Audit & claim-citation UI hooks | Multiplexed envelope in `chat-event-hub.js`; `WorldWorkbenchPanel`, Timeline Scrubber, Knowledge Matrix, Simulation Director, `RelationMap`, `LedgerWorkbenchPanel` impact diff |

---

## 6. Migration, Compatibility & Rollback Strategy

### 6.1 Forward-Only Additive Migrations

1. **Sequential numbering**: Register migrations `034` through `040` in `server/migrations/index.js` and cover every migration in `test/db-migrations.test.js` (including upgrade-from-legacy-schema tests on an isolated `NOVEL_DB_FILE`).
2. **Non-destructive data preservation**:
   - `034-world-ontology.js` preserves `world_entries` intact and backfills `world_entities` with `legacy_entry_id` links.
   - `035-event-change-kinds.js` copies all existing `story_event_changes` rows inside an atomic transaction before swapping the table with the expanded `CHECK` constraint.
   - `036-bitemporal-scenes.js` uses nullable additive columns on `story_events`; legacy events without `scene_id` or `story_time_order` automatically fall back to chapter/volume discourse ordering so existing books require zero manual backfill.
3. **Deterministic projection rebuilds**: Every new materialized projection (`world_entity_states`, `character_beliefs`) records a `projection_watermarks` row (`server/domain/relations.js:L272-L283` pattern) and exposes an idempotent `rebuild*Projection(bookId)` helper for repair and audit verification.

### 6.2 Feature Flags & Incremental Rollout

Each phase ships behind explicit, local `settings` table flags so authors can adopt capabilities incrementally without disrupting active manuscripts:
- `world_model.ontology_ui_enabled` (Phase 1)
- `world_model.bitemporal_scenes_enabled` (Phase 2)
- `world_model.hybrid_ppr_enabled` & `world_model.tier2_verifier_enabled` (Phase 3)
- `world_model.simulation_director_enabled` (Phase 4)
- `storage.driver` (`sqljs` default | `better-sqlite3` opt-in when export latency > 50 ms)

### 6.3 Rollback Procedure

Aligned with [`docs/project-history.md`](project-history.md) ("Code rollback and database restoration are separate operations"):
- **Pre-upgrade backup**: Automatic local SQLite backup is written before running any new migration batch (`034+`).
- **Code rollback**: Revert the phase's PR on `dev` (or check out the prior reviewed commit). Because Phase 1–4 schema additions are additive and preserve legacy columns/tables (`world_entries`, `story_events`, `character_state_values`, `character_relations`), rolling back application code within a minor phase does not corrupt legacy tables; full database downgrade uses the pre-migration backup on an isolated `NOVEL_DB_FILE`.
- **Verification gate before every phase merge**:
  - `NOVEL_DB_FILE="$(mktemp -d)/qa.db" npm test`
  - `npm run test:db`
  - `npm run test:fe -- --no-file-parallelism`
  - `npx biome check frontend`
  - `npm run build`

---

## 7. Research Foundations & Codebase Evidence Index

### 7.1 Codebase Evidence

- `README.md:L10-L15` — Declares author-directed story world with bounded character autonomy as WorldNovel's long-term goal.
- `docs/architecture.md:L1-L16` — Confirms current React, Express, single-agent, and SQLite studio has no autonomous world simulation.
- `docs/project-history.md:L1-L20` — Mandates preserving proposal, confirmation, and concurrency boundaries during future evolution.
- `AGENTS.md:L9-L42` — Establishes React/Express/`sql.js` architecture, `CHAT_BUSY`, `chat-event-hub.js`, tool profiles, and validation contracts.
- `server/db.js:L46-L51`, `server/migrations/023-corpus-tables.js:L10-L15` — Flat `world_entries` table and `sql.js` full-export latency ceiling.
- `server/migrations/001-character-hub.js:L92-L159`, `L324-L330` — Current event ledger, relation projection, and unvalidated `options_json` enum fields.
- `server/domain/proposals.js:L74-L81`, `server/domain/chapterSummaryProposals.js:L62-L68`, `server/domain/relations.js:L285-L290` — Verified relation-proposal and multi-volume `rowsAsOf` / `effectiveRelationEvents` defects.
- `server/domain/storyLedger.js:L188-L190`, `L424-L440` — Empty-change rejection and narrative-only event ordering.
- `server/domain/stateAudit.js:L45-L234`, `server/domain/sourceGuard.js:L24-L167` — Deterministic state audit checks and SHA-256 staleness CAS.
- `server/runtime/run-service.js:L24-L53`, `server/agent/agent.js:L99-L104`, `server/agent/model.js:L11-L20` — Coarse `book:write:<bookId>` lock, HTTP SSE loop coupling, and single global LLM config.
- `server/context/index.js:L51-L84`, `server/context/providers/style.js:L20-L31`, `server/context/providers/hub.js:L7-L45`, `server/context/providers/memory.js:L26-L36` — Greedy context cutoff, 48,000-char style dominance, 800-char `hub` bottleneck, and missing `volumes.summary_stale` surfacing.
- `server/vector/indexer.js:L102-L108`, `server/vector/search.js:L30-L39`, `server/evidence/structured.js:L25-L109`, `server/routes/evidence.js:L25-L62` — Locked-chapter-only indexing, 1-chunk-per-chapter cap, missing `world_entries` retrieval, and `501 ANCHOR_LOOKUP_PENDING`.
- `frontend/lib/chat-event-hub.js:L167-L448`, `frontend/lib/chat-transport.js:L130-L212`, `frontend/components/RelationMap.jsx:L14-L58`, `frontend/components/LedgerWorkbenchPanel.jsx:L666-L728` — Single-speaker SSE folding, single-flight queue, and current workbench UI limits.

### 7.2 Academic Literature

- **Concordia** (Vezhnevets et al., 2023, [arXiv:2312.03664](https://arxiv.org/abs/2312.03664)) — Game Master plus bounded entity-agent simulation architecture.
- **StoryVerse** (Wang et al., 2024, [arXiv:2405.13042](https://arxiv.org/abs/2405.13042)) — Reconciling authorial Abstract Acts with emergent character simulation.
- **Zep / Graphiti** (Rasmussen et al., 2025, [arXiv:2501.13956](https://arxiv.org/abs/2501.13956)) — Bi-temporal knowledge graph with non-destructive interval invalidation.
- **HippoRAG 2** (Gutiérrez et al., 2025, [arXiv:2502.14802](https://arxiv.org/abs/2502.14802)) — Entity-plus-passage Personalized PageRank for multi-hop associative retrieval.
- **SimToM** (Wilf et al., 2023, [arXiv:2311.10227](https://arxiv.org/abs/2311.10227)) & **Structured Knowledge Trees** (Rahmati & Zhao, 2026, [arXiv:2609.23043](https://arxiv.org/abs/2609.23043)) — Structural perspective filtering and disclosure gating to prevent omniscient character leaks.
- **SCORE** (Yi et al., 2025, [arXiv:2503.23512](https://arxiv.org/abs/2503.23512)), **ByteSized32** (Wang et al., 2023, [arXiv:2305.14879](https://arxiv.org/abs/2305.14879)), **FABLES** (Kim et al., 2024, [arXiv:2404.01261](https://arxiv.org/abs/2404.01261)), **ConStory-Bench & ConStory-Checker** (Li et al., 2026, [arXiv:2603.05890](https://arxiv.org/abs/2603.05890)), **NoCha** (Karpinska et al., 2024, [arXiv:2406.16264](https://arxiv.org/abs/2406.16264)), and **HoLLMwood** (Chen et al., 2024, [arXiv:2406.11683](https://arxiv.org/abs/2406.11683)) — Key-item state tracking, symbolic precondition checks, atomic claim verification, long-context failure bounds, and role-separated prose rendering.
