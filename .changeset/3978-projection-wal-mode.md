---
"@remnic/core": patch
---

Run `memory-projection.sqlite` in WAL mode so synchronous recall reads no longer wait behind a writer in another process (rollback-journal locking could freeze the daemon's main thread for the full write duration). Rebuilds publish a checkpointed, self-contained db and the swap removes stale `-wal`/`-shm` sidecars; existing rollback-journal stores are promoted on the next write. The list of projected paths is still kept in memory between harmonic graph rebuilds. It now also notices commits that are only in the `-wal` file, and it keeps no connection open. Stop older Remnic processes that use the same memory folder before you upgrade: an older rebuild does not know about the `-wal` file.

Stability: stable
