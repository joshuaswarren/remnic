---
"@joshuaswarren/openclaw-engram": patch
"@remnic/core": patch
"@remnic/plugin-agy": patch
"@remnic/plugin-claude-code": patch
"@remnic/plugin-codex": patch
"@remnic/plugin-devin": patch
"@remnic/plugin-openclaw": patch
---

Stability: stable

perf(lcm): stop the restart scan and the roll-up from freezing the event loop on large archives

LCM runs synchronous SQLite on the main thread. On a 24 GB archive (9.6M messages, 1.5M summary nodes) the
restart-resume scan joined every message row to a materialized subquery through an automatic index (88 s with a
warm cache, minutes cold) and the roll-up's orphan lookup read the full row of every node at a depth. A frozen
loop cannot accept connections, run deadline timers or answer SIGTERM, so a health watchdog restarted the server
into the same scan, repeatedly.

- `listSessionsWithUnsummarizedTurns`: one covering-index pass per session plus one index seek for the last leaf
  end; the result set is identical (pinned against the old statement).
- `getOrphanNodesAtDepth`: reads a partial index over parentless nodes only.
- LCM schema v3 adds `idx_lcm_summary_leaf_end` and `idx_lcm_summary_orphans`. They are created on first open
  after the upgrade; on a very large archive create them once while the service is stopped.
