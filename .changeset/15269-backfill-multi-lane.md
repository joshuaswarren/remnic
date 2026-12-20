---
"@remnic/core": minor
"@remnic/cli": minor
---

Backfill multi-lane concurrency transfer (#15269).

`remnic backfill` runs safely alongside live lanes and other concurrent runs:
a per-memory-dir run lock with verified stale reclaim serializes runs, live
lanes publish a watermark so replay never double-imports what live ingestion
already holds, the replay window bounds which history a run touches, and
`backfill status` reports lock, lane, and progress state. `release()` never
throws on unreadable or foreign locks, and the plan is built only after the
lock is held.

Stability: stable
