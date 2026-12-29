---
"@remnic/core": patch
---

`LcmArchive.listSessionsWithUnsummarizedTurns` accepts fractional limits again, as it did before the startup search was changed. The configured batch size is always a whole number, so servers were not affected.

Stability: stable
