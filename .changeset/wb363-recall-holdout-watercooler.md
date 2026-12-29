---
"@remnic/core": patch
---

Two per-call opt-ins on `recall` over MCP and HTTP; with neither field set, a recall is unchanged. (1) Counterfactual holdout (Workbook #363): `holdoutRate` (0.10 to 0.15) leaves that share of the session's injectable `fact` memories out of the recalled context and results, and records which memories the session had and which it was denied. The first `memory_outcome` for the session is credited to both sides; a memory with 8 outcomes on each side whose sessions succeed no more often with it than without it is demoted to `lifecycleState: stale`. Protected and user-confirmed memories are never demoted and `memory_promote` restores one. (2) Watercooler (G27): `watercooler: true` adds a `watercooler` field with patterns that recur in other projects, read through the caller's own `memory_search` at `scope: "all"` and under the caller's own token. The recalled context, results and memory ids are the same with and without the flag.

Stability: stable
