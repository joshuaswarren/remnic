---
"@remnic/core": patch
---

Recall no longer rebuilds the verified-rule view after every few writes on a busy store. Writes made while the view is being built, or at the same time as another write, are now applied to it. A view older than `hotMemoriesCacheTtlMs` is served while it is refreshed in the background, for up to ten minutes. A write by another process still forces a rebuild.

Stability: stable
