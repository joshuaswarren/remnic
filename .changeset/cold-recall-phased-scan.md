---
"@remnic/core": minor
Stability: stable
---

perf(recall): phase the cold corpus scan's stat/read/stat batches (1.1-1.3x cold readAllMemories)

Snapshot-bearing corpus reads interleaved stat → read → stat per file at batch
size 50; every fs call is a libuv threadpool job, so the per-file interleaving
serialized on await hand-offs. Snapshot scans now phase each batch into
stat-all → read-all → stat-all at batch size 1000, keeping the straddle
detection semantics (the before/after stat pair still brackets the read;
`readWithStableStat` is preserved verbatim for non-snapshot scans and as the
retry loop's contract). Matched ABBA on a 6440-memory store with the
hot-memories cache disabled: median 1.10–1.30x, best-of 1.12–1.16x; parity
asserted every round (`scripts/bench-cold-recall-phased.ts`).
