---
"@remnic/core": patch
---

A memory that is moved to another tier, or an entity that is renamed, while the memory projection is being rebuilt keeps its new place and name in the rebuilt projection. Before, the rebuild put the old values back until the next one. A rebuild that started earlier no longer replaces the result of a newer one.

Stability: stable
