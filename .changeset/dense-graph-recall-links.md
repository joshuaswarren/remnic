---
"@remnic/core": patch
---

Speed up cold graph recall and incremental updates when both ends of a link have many neighbors. Dense entity and time links now use indexed lookups while preserving traversal order and PageRank scores.

Stability: stable
