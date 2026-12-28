---
"@remnic/core": patch
---

Harden the RustScrapling ledger bridge: resolve symlinks before any ledger read so containment fails closed (logs dir, object files, and the store root itself), derive envelope timestamps from the hash-covered `fetched_at_unix_ms` and reject commits whose `fetched_at_iso` disagrees with it, and compare the verified log head against the `targets.json` manifest so truncated or stale logs are refused instead of ingested.

Stability: stable
