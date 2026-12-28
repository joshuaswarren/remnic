---
"@remnic/core": patch
"@remnic/server": patch
---

Stability: stable

Bound the cold-window transcript fallback and gate duplicate serving-plane work in remnic-worker (Sub-1s Blocker #4): (1) `readRecent` ring misses now use a date-partitioned, budget-capped tail read (`readBoundedRecentEntries`) instead of walking every transcript file, so unseen sessions stay sub-200ms; (2) `startWorker` forces `qmdDaemonEnabled` and wearables `autoSyncEnabled` off unless the config explicitly opts in, so a split serve/worker deployment never spawns duplicate QMD daemons or wearables syncs.
