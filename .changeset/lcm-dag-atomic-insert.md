---
"@remnic/core": patch
---
Stability: stable

LCM summarization (`lcmEnabled`) no longer leaves a summary node without its
full-text search row, or a rolled-up parent without its children, when a write
fails or the process dies mid-step. `LcmDag.insertNode` now writes the node,
its search row and, during rollup, the child links in one transaction. A failed
rollup leaves its children orphaned for the next pass, instead of leaving a
parent that the next pass duplicates.
