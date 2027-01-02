---
"@remnic/core": patch
---

Speed up embedding fallback searches by skipping out-of-scope vectors and ranking exact cosine matches in batches. Scores and tie order stay the same.

Stability: stable
