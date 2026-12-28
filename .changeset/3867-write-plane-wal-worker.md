---
"@remnic/core": patch
"@remnic/cli": patch
"@remnic/server": patch
---

Write-plane split + append-only session buffer (issue #3867):

- New opt-in `bufferSessionWalEnabled` config (default `false`): per-session buffer state persists in an append-only SQLite WAL store (`state/buffer/sessions.sqlite`) instead of rewriting one whole JSON file per session on every observe-path save — at tens of MB per hot session, the whole-file rewrite was the dominant per-turn write cost. Rows carry the same secure-store seal as file writes with a per-row virtual-path AAD; leftover `buffer.json`/`s-*.json` files fold into rows on first load (rows win) and are retired; drain-claim state stays in `state/buffer/drain/` files so the cross-process drain protocol is unchanged — claims stage their content from the row with the body durable before the row retires. Falls back to the file backend when better-sqlite3 is unavailable.
- `IntentSnapshot`, `GraphSnapshot` and the `no_recall`-path intent snapshot writes are now fire-and-forget (tracked on the recall background-write drain that `destroy()` awaits) — they can no longer hold the HTTP response on snapshot I/O.
- `recallMaxConcurrentPerPrincipal` default raised 4 -> 24: the old cap serialized concurrent recalls for principals running parallel agents. `0` stays unlimited, `1` restores exact serialization.
- New `remnic-worker` bin in `@remnic/server`: runs the orchestrator + backlog-drain scheduler with no HTTP listener, splitting the write/background plane (extraction, compounding, governance) off the serving process. `server.backlogDrainEnabled` (default `true`) lets the HTTP server disable its in-process scheduler when a worker owns the drain.

Stability: alpha
