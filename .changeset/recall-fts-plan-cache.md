---
"@remnic/core": patch
---

Interactive recall's FTS5 candidate pre-filter now reuses query plans instead of opening the projection per recall per namespace. `searchRecallFtsPaths` keeps a small LRU of open projection connections with the compiled `MATCH` statement (8 entries; one per namespace projection). Each checkout re-snapshots with `BEGIN`/`COMMIT` so reads see the newest publish — and a publish lands in the same file, so a held plan stays usable; the build id is re-read per recall and the `recall_fts` schema probe re-runs only when it changes. A replaced or deleted projection file drops its plan. Candidate path validation resolves the root and each folder once per recall instead of once per candidate. Locked projections still report "locked" so the existing wait-and-fallback loop is unchanged. Matched microbenchmark: `scripts/bench-recall-fts-plan.ts` (cached vs open-per-recall arms over K namespace stores).

Stability: stable
