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

Keep examples and validation data synthetic. Production manuscripts, private style corpora and model credentials belong outside the public source distribution.
