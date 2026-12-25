---
"@remnic/core": patch
---

Recall no longer re-reads the whole memory store after an entity write. An entity write now evicts only the entity cache and the cached search rows, and consolidated preferences are rebuilt only when a memory was deleted or changed status. Writing back access counts keeps the cached search rows and updates the rule and episode views in place. Setting `scopedCacheInvalidationEnabled` to `false` still evicts every layer on these writes.

Stability: stable
