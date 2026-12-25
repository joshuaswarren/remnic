---
"@remnic/core": patch
---

A QMD hybrid or vector search killed by its deadline now marks the daemon congested, so the next searches use the lexical plan for 60 s. Before, only searches slower than 10 s did. Recall cancels at `recallQmdFetchDeadlineMs` (2 s by default), so on an index where hybrid search takes about 2 s every recall repeated the same query, failed with `qmd:backend_error` and returned nothing.

Stability: stable
