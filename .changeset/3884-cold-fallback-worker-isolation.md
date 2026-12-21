---
"@remnic/core": patch
"@remnic/server": patch
---

Stability: stable

Bound the `readRecent` cold-window fallback and isolate remnic-worker's background jobs (issue #3884). `TranscriptManager` now keeps a briefly cached whole-store file index (shared by concurrent cold reads, patched by `append`, invalidated by session resets) so a lookback that precedes ring coverage no longer re-enumerates every transcript file per read, and session-scoped reads pre-filter read-back dirs by date before resolving paths — unseen sessions stay fast even on a crowded `other/default`. `startWorker()` now defaults `qmdDaemonEnabled` and `wearables.autoSyncEnabled` off unless the config explicitly opts in, so a worker co-hosted with `remnic-server` never starts a duplicate QMD daemon or wearables sync loop.
