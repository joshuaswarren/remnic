---
"@remnic/core": patch
---
Stability: stable

Keep a staged SQLite projection and its journal, WAL, and shared-memory files together during stale-file cleanup. A recent write to any member keeps the set; wholly stale staging sets and orphaned staging sidecars are still removed.
