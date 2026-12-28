---
"@remnic/core": patch
---

Recall no longer waits for the verified-rule view to be rebuilt on a store with steady writes.

- Writes by the same process are applied to the view, also when they overlap or land while it is being built. Recalls that need a rebuild share one. A view older than `hotMemoriesCacheTtlMs` is served while it is refreshed in the background, for up to ten minutes past that limit. A write by another process still forces a rebuild.
- A rebuild lists the dated rule folders together instead of one after another, and checks each unchanged file with one call instead of three. If `hotMemoriesCacheTtlMs` is above zero, an unchanged file is still read again once per that time, for file systems without reliable times.

Stability: stable
