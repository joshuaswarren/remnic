---
"@remnic/core": patch
---

`BufferDrainClaims.claimTotals` is single-flight: a poll that finds an expired cache while a rescan runs serves the last completed totals (cold callers attach to the scan), and the cache is stamped at scan completion so a rescan slower than the TTL still buys a fresh window. Fixes stacked serial claim-directory scans on `/health` under load.

Stability: stable
