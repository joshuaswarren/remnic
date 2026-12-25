---
"@remnic/core": patch
---

A memory projection rebuild now keeps only the five newest copies of the old index in `archive/memory-projection/`. Every rebuild used to add a full copy and never remove one: 82 copies took 25.7 GB on one server in three weeks. The projection can always be rebuilt from the memory files. If you want to keep older copies, move them elsewhere before the first rebuild after this update. Backups of the lifecycle ledger are not touched.

Stability: stable
