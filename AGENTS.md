# Agent guide for WorldNovel

WorldNovel (世界小说系统) is a local-first writing environment with an AI agent and story memory. Read the implementation and its nearest tests before changing behavior. Documentation describes capabilities; code and database migrations establish the actual contracts.

## Working rules

- Start work from `dev` and target pull requests at `dev`.
- Promote `main` only after explicit maintainer confirmation of stability and successful CI. Promotion uses fast-forward; passing CI does not automatically promote code.
- Keep the current React, Express and built-in `node:sqlite` architecture. Discuss broad redesigns before implementation.
- Never run tests, migrations or seed scripts against a user's writing database. Set `NOVEL_DB_FILE` to a fresh temporary path; use a separate port for integration checks.
- Never commit manuscripts, derived private story examples, databases, backups, logs, real credentials, provider configurations or private screenshots.
- Use short, independently invented test fixtures. Replacing names in a private story does not make that story a suitable public fixture.
- Report what was actually verified, including failures and skipped checks. Do not copy historical test counts into a new result.

## Code map

| Area | Starting points |
|---|---|
| Application setup | `server/index.js`, `server/app.js`, `server/db.js` |
| React shell and navigation | `frontend/entry.jsx`, `frontend/AppRouter.jsx`, `frontend/pages/` |
| Writing conversations | `server/routes/chat.js`, `server/chat/`, `frontend/lib/chat-transport.js`, `frontend/lib/chat-event-hub.js` |
| Agent tools and permissions | `server/agent/`, `server/tools/registry.js`, `server/tools/profiles/` |
| Context assembly | `server/context/`, `server/context/providers/scene.js`, `server/contextBudget.js` |
| Local retrieval & evidence | `server/vector/`, `server/evidence/`, `server/routes/evidence.js` |
| Conversations and compression | `server/conversations/` |
| Story state, ontology & proposals | `server/domain/`, `server/resources/`, `server/routes/world.js`, `server/routes/ledger.js`, `server/routes/relations.js` |
| Scenes, branches & epistemic isolation | `server/routes/scenes.js`, `server/routes/branches.js`, `server/routes/epistemic.js` |
| Multi-agent simulation & offscreen evolution | `server/simulation/`, `server/routes/simulation.js`, `server/routes/offscreen.js` |
| World Studio frontend panels | `frontend/lib/world-model-api.js`, `frontend/components/DirectorSimulationPanel.jsx`, `frontend/components/SimulationControlPanel.jsx`, `frontend/components/SimulationPreviewDiffPanel.jsx`, `frontend/components/StorylinePlannerSection.jsx`, `frontend/components/ProseFactVerificationSection.jsx`, `frontend/components/OffscreenEvolutionPanel.jsx`, `frontend/components/ProposalReviewWorkspace.jsx`, `frontend/components/CausalTimelinePanel.jsx`, `frontend/components/WorldWorkbenchPanel.jsx`, `frontend/components/WorldOntologyPanel.jsx`, `frontend/components/CustomGuardEditor.jsx`, `frontend/components/ScenesBranchesPanel.jsx`, `frontend/components/EpistemicInspectorPanel.jsx`, `frontend/components/EpistemicPropagationSection.jsx`, `frontend/components/CharacterWorldbuildingSection.jsx`, `frontend/components/ConsistencyVerifierPanel.jsx`, `frontend/components/RelationMap.jsx` |
| Style tooling | `server/style/`, `tools/distill/` |
| Schema changes | `server/migrations/`, `test/db-migrations.test.js` |
| Long-form evaluation harness | `test/eval/` |

## Behavioral constraints

- Keep one active writing chat run per book. Respect `CHAT_BUSY` responses and cancellation; do not bypass the queue.
- Consume writing SSE events through `frontend/lib/chat-event-hub.js`; avoid adding another event parser for a page.
- Agent tool access is profile-controlled. New tools need the appropriate allowlist and tool-registry coverage.
- Story-event changes use proposals and acceptance. Preserve optimistic-locking and audit behavior.
- Keep new frontend code in `frontend/`. The retained files in `public/legacy/` support existing tests.
- Preserve existing LF/CRLF conventions and avoid unrelated formatting changes.
- Build frontend assets with `npm run build`; generated `public/app/` and `public/index.html` are not source files to commit.

## Validation

Use Node.js 24.x and the lockfile. Set a temporary `NOVEL_DB_FILE` before `npm test`. Run `npm run eval -- --fail-on-regression` for the standalone 30–50 chapter synthetic world-model benchmark (it creates and cleans up its own temporary SQLite DB). Frontend validation is `npm run test:fe -- --no-file-parallelism`, `npx biome check frontend`, and `npm run build`. Use focused tests for the changed behavior; perform a browser smoke check for UI behavior changes. Never start services on an existing user's application port.

Read [the architecture](docs/architecture.md), [the technical wiki](docs/wiki/README.md) (offline interactive viewer: [`docs/wiki/index.html`](docs/wiki/index.html)), [project history](docs/project-history.md), [contributing guide](CONTRIBUTING.md), and [security policy](SECURITY.md) for additional context.
