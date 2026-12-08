---
"@remnic/core": patch
---

Cut hot-memories cache re-scan cost: a full re-scan now reuses unchanged records from the previous stamped cache entry (path + mtime/size proof, same fail-closed discipline as COS-825 validation) instead of re-parsing the whole corpus into a second resident copy, and `updateCacheOnWrite` unvouches only the written path's stamp so untouchable stamps survive for reuse. Enum-like frontmatter values (category/type/source/status/tier keys) are interned at parse time so every record shares one string instance per value.

Stability: stable
