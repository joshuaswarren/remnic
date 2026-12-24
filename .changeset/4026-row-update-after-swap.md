---
"@remnic/core": patch
---

When a rebuild replaces the memory projection at the same moment as a memory is moved, archived or invalidated, the change is now written to the new file. Before, it was lost without a log line, and the projection kept the old path until the next rebuild.

Stability: stable
