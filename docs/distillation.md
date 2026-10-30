# Optional distillation tooling

`tools/distill.js` and `tools/distill/` provide optional fingerprint, clean, mask, map and revalidate stages for a user-supplied corpus. They are separate from the interactive writing workflow. No corpus or author wordlist ships with this repository. Use only material you are entitled to process, and review [network behavior](privacy.md) before running LLM stages.

Set provider credentials through environment variables (`STEPFUN_API_KEY` or `AGNES_API_KEY`). Do not put real keys in commands that will be shared, source files, tests or reports. Existing local key-file compatibility is retained, but those files must stay private.

## Read-only progress monitor

`node tools/distill-monitor/server.js` starts a loopback-only monitor on port 3199. Without configuration it shows empty totals; no real author's inventory, work list or channel statistics are hard-coded.

To monitor your own artifacts, place a local JSON file under ignored `data/`, for example `data/distill-monitor.local.json`:

```json
{
  "authors": [],
  "lanes": []
}
```

Set `DISTILL_MONITOR_CONFIG` to that file before starting the monitor. Author entries use `name` and a numeric `total`. Lane entries use `id`, `label`, `provider`, `authors` (names), `log`, and optionally `pid` and `recovery`. Logs and PID files are resolved relative to `DISTILL_MONITOR_DATA_ROOT`, which defaults to the repository root. Corpus progress is read from `data/corpus/src-<name>/map/` and related local output directories. Keep this configuration and all generated corpus artifacts private.

The monitor reads local artifacts and does not submit model requests. A loopback binding does not make private log excerpts suitable for screenshots or publication.
