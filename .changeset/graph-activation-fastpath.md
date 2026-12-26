---
"@remnic/core": patch
---

Speed up `GraphIndex.spreadingActivation`, `applyPageRankRefinement`, and `applyLateralInhibition` with a lazy flat-buffer integer-indexed adjacency projection, generation-stamped scratch buffers, CSR double-buffered Float64Array PageRank refinement, and bounded top-M competitor selection (bit-identical output; ~13x–28x faster warm graph recall and ~8x faster first-visit recall in matched ABBA benchmarks).

Stability: stable
