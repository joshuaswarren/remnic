---
"@remnic/coding-graph": patch
---

`GraphStore.traversePaths()` rejects `minHops > maxHops` as `invalid_query` instead of answering ok with no hits. A range that cannot match any path is contradictory input, and the Cypher parser already refuses the same `*4..3` at parse time; direct callers of the store now get the same refusal. Equal bounds keep working as the exact `*N` form.

Stability: stable
