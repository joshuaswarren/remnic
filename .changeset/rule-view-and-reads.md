---
"@remnic/core": patch
---

Recall no longer waits for all rule files to be read again after writes to the store.

- Writes by the same process are applied to the verified-rule view, also when they overlap or land while the view is being built. Recalls that need a rebuild share one. A view older than `hotMemoriesCacheTtlMs` is served while it is refreshed in the background, for up to ten minutes.
- After a write by another process the view is still rebuilt, but only rule, procedure and rule source files that changed are read. Every file is checked, so an edit by any process or editor is seen at the next rebuild. An unchanged file is read again once per `hotMemoriesCacheTtlMs`.
- The dated rule folders are listed together instead of one after another.

With the hot-memories cache off every file is read as before. With `scopedCacheInvalidationEnabled: false` no parsed files are kept.

Stability: stable
