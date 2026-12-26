---
"@remnic/core": patch
---

Stability: stable

Speed up graph recall's PageRank refinement by reusing indexed score buffers across iterations. Scores, ordering, and the last completed iteration on timeout are preserved.
