---
"@remnic/core": patch
Stability: stable
---

Lifecycle ledger auto-compaction no longer rewrites and re-archives a valid ledger that it cannot shrink. When no row passes the read/decrypt cap and the compacted ledger would still be at or above `memoryLifecycleLedgerCompactBytes`, the pass skips the serialize, the backup and the rewrite, and it still arms the throttle. A ledger that sheds junk or duplicate rows below the trigger is still rewritten. On a 147 MB ledger each skipped pass avoids a 280.8 MiB string, a full rewrite and a 147 MB archive copy; one store held 36 such copies (5.0 GB). Refs #3752.
