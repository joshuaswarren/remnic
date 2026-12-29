---
"@remnic/core": patch
---

Replacing, linking or invalidating one memory, and adding new memories to the time and tag indexes, no longer reads the whole memory store. A memory written since the last projection rebuild is now found by its usual file name without listing every folder.

Stability: stable
