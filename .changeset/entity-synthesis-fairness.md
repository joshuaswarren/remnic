---
"@remnic/core": patch
---

Give waiting entities a turn before retrying failed syntheses. The per-namespace queue keeps its order across restarts without increasing the attempt budget (#4043, item 4).

Stability: stable
