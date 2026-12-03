---
"@remnic/core": patch
Stability: stable
---

Five hot-path fixes for large, busy memory stores (COS-825). Recall and observe
no longer re-read the whole corpus on every write burst.

- The shared harmonic graph cache time-to-live is configurable via
  `harmonicGraphCacheTtlMs` (integer ms, [1000, 3600000], default 300000, was a
  hard-coded 30000). Memory, node, and anchor writes still invalidate the cache
  immediately through the version stamp, so this only extends how often the
  wall-clock re-check runs, not the staleness after a write.
- `readAllEntityFiles` validates its parsed cache against an entities-directory
  listing snapshot (name, mtime, size) instead of the memory-status version,
  which churns with unrelated memory lifecycle writes. Any entity-file change,
  including one made without a version bump, still forces a rebuild.
- `readAllMemories` validates a version-mismatched hot cache entry against a
  per-file stat snapshot and promotes it in place instead of re-reading the
  corpus. The write path already patched the entry; any out-of-band file
  change (edit, delete, add) fails validation and forces the full scan, and a
  failed stat never passes validation.
- The observe durable-buffer flush is now a subset barrier: it forces only the
  sessions the observe admitted (their turns stay durable before the 202) and
  lets other dirty sessions keep their rate-limited rewrite cadence, so a
  large deferred session is no longer force-rewritten by every observe.
- Snippet compaction normalizes a bounded prefix (4096 code units) before
  truncation instead of running whitespace normalization over full memory
  contents; ordinary content produces byte-identical output.
