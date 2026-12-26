---
"@remnic/core": patch
---

Reuse query and index-vector norms during embedding fallback scoring so warm recall scans spend less CPU on exact cosine similarity. Scores and mixed-dimension comparisons are unchanged.

Stability: stable
