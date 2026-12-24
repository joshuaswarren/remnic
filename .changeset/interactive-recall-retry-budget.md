---
"@remnic/core": patch
---

Limit the second local read in interactive recall to the remaining retrieval budget. When that budget has expired, skip the retry rather than starting another full local read.

Stability: stable
