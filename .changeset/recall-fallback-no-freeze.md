---
"@remnic/core": patch
---

Recall no longer freezes the daemon when QMD is unavailable on a large store. Ranking now uses the memories the fallback already loaded instead of reading every file again, dates are parsed once, and grouping duplicate claims stops once the result slots are filled. The memories returned and their order are unchanged.

Stability: stable
