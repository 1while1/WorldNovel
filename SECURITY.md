# Security policy

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/1while1/WorldNovel/security/advisories/new) when available, or email **ther9527@163.com**. Do not post vulnerabilities, API keys, database copies or private manuscripts in public issues.

Include the affected commit, impact and minimal reproduction steps using synthetic data. Please remove personal information and credentials from attachments. Maintainers will coordinate a fix and disclosure; no fixed response time is promised.

## Supported code

WorldNovel initially publishes development source on `dev`; it does not yet have a stable release. Security fixes target the current development code. Record the full commit ID when reporting an issue.

## Local deployment

This is a local-first application, not a hardened public hosting service. Keep the HTTP service behind your trusted local boundary. Keys are stored in the local server database and configuration responses mask them. Remote model calls send selected prompts and story context to the configured provider. Optional search, text detection, and offline distillation have additional outbound behavior; read [docs/privacy.md](docs/privacy.md). Local persistence does not imply that every AI feature runs offline. Back up and protect your database and provider credentials.
