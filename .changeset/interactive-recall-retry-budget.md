---
"@remnic/core": patch
---

Keep the second local read and stale-cache admission in interactive recall within the remaining retrieval budget. Skip both when that budget has expired instead of starting a new wait.

Stability: stable
