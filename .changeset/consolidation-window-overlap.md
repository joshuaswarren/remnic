---
"@remnic/core": patch
---

The consolidation pass no longer lists the twenty newest memories in both prompt windows. `recent` stays the newest 20; `existing` is now every other memory oldest-first, so a new memory cannot be its own consolidation candidate and draw a self-MERGE. Self-merges that still arrive (`mergeWith === existingId`) are refused instead of updating-then-invalidating one record.

Stability: stable
