---
"@remnic/core": patch
---

Run `memory-projection.sqlite` in WAL mode so synchronous recall reads no longer wait behind a writer in another process (rollback-journal locking could freeze the daemon's main thread for the full write duration). Rebuilds publish a checkpointed, self-contained db and the swap removes stale `-wal`/`-shm` sidecars; existing rollback-journal stores are promoted on the next write. The projected-path census keeps its memo under WAL through `PRAGMA data_version` on a persistent read-only connection, so harmonic graph rebuilds do not re-scan the corpus after every memory write.

Stability: stable
