---
"@remnic/coding-graph": patch
---

`GraphStore.traverse()` now compiles the per-node lookup once per call instead of once per node found. On a wide trace SQLite previously re-prepared the same node+file JOIN for every frontier hit; the statement is hoisted beside the edge statements and shared by the start row and all hits. Returned nodes and their order are unchanged. Fixes #4046.

Stability: stable
