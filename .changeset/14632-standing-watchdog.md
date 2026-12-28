---
"@remnic/core": patch
"@joshuaswarren/openclaw-engram": patch
---

Stability: stable

Standing Obligation & Staleness Watchdog: rules registered in `identity/standing-watchdog.md` (a sibling markdown register of `improvement-loops.md`, same section format) declare standing artifacts — a file that must keep moving — as `mtime` (mtime inside a max-age window) or `growth` (row count must grow within the window) rules. Evaluation is a bounded fs pass (one stat per rule, one ≤16 MiB read per growth rule) run on demand: `POST /engram/v1/watchdog` scans, `POST /engram/v1/watchdog/rules` upserts (write-quota accounted), `watchdog_scan` / `watchdog_rule_upsert` boundary operations and agent tools expose the same paths, and `/engram/v1/briefing` appends a `## Watchdog` section plus a `watchdog` JSON field. On `session_start` the plugin runs the scan once and injects overdue findings into the session's first prompt-memory section, ahead of recalled lines. Everything is gated by the existing `identityContinuityEnabled` flag — disabled means a typed refusal and zero watchdog IO — and no code path touches recall retrieval, so the toggle costs no recall latency in either state.
