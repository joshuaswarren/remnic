---
"@remnic/core": minor
"@remnic/cli": minor
---

Backfill multi-lane concurrency transfer (#15269).

`remnic backfill` runs safely alongside live lanes and other concurrent runs:
a per-memory-dir run lock with verified stale reclaim serializes runs, the
replay window bounds which history a run touches, and `backfill status`
reports import totals and remaining work. The first successful import records
a watermark and later sessions are skipped based on their start time — an
assumption that live ingestion covered them, not live-lane coverage itself;
pass `--include-live-sessions` to replay those sessions anyway. `release()`
never throws on unreadable or foreign locks, and the plan is built only after
the lock is held.

Stability: stable
