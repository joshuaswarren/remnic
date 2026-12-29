---
"@remnic/core": patch
"@remnic/cli": patch
---

The shipped QMD 2.9.0 patch set gains `qmd-2.9.0-search-plan.patch`. A collection-scoped word search now costs what its matches cost, not what the collection costs: on a 141,000-document collection the median went from 479 to 21 ms with identical results, and a word + vector search from 1749 to 435 ms. A QMD build with only the three older patches now reads as unpatched, so the autopatcher rebuilds it once.

Stability: stable
