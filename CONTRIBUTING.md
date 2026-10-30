# Contributing to WorldNovel

Use `dev` as the base and target branch for contributions. Please discuss substantial behavior changes in an issue before implementation.

## Local setup

Use Node.js 24.x. Clone this repository, run `npm ci` and `npm run build`. Use an isolated database and an unused backend port:

```powershell
$env:NOVEL_DB_FILE = Join-Path ([IO.Path]::GetTempPath()) ('worldnovel-dev-' + [guid]::NewGuid() + '.db')
$env:PORT = '3110'
npm start
```

Run `npm run dev` in another terminal for the frontend. Vite defaults to a backend at `http://127.0.0.1:3110`; use `MOZHEN_DEV_ORIGIN` for a different address.

## Validation

Set `NOVEL_DB_FILE` to a fresh temporary database before backend tests. Do not point tests at a writing database.

```bash
npm test
npm run test:fe -- --no-file-parallelism
npx biome check frontend
npm run build
```

Use focused tests appropriate to the change and state exactly what passed or failed. Changes to UI behavior should also receive a browser smoke check. New database migrations must update migration tests; new agent tools must update their profile allowlists and tool-registry tests.

## Pull requests

1. Create a branch from `dev` and keep the change focused.
2. Explain the problem, resulting behavior, and actual validation.
3. Open the PR against `dev` and let CI complete.

Preserve file encodings and existing line endings. Do not reformat unrelated code. Keep existing copyright notices. The project uses React for current UI work; `public/legacy/` contains retained test fixtures.

## Data and privacy

Never commit personal manuscripts, databases, backups, credentials, local logs or private screenshots. This distribution deliberately includes no demo-story dataset. Tests may use only the smallest synthetic text needed to prove behavior. Do not paste private story text into issues, pull requests or CI logs.

Report vulnerabilities using [SECURITY.md](SECURITY.md). Follow [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Stable releases

The default branch is `dev`. `main` preserves the sanitized earlier stable baseline. Updates to `main` require explicit maintainer confirmation and successful CI, and use fast-forward promotion from a selected `dev` commit. CI never promotes automatically. See [project history](docs/project-history.md) for rollback and handoff context.
