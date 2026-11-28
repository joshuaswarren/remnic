---
"@remnic/core": patch
---

Stability: stable

Test-isolation fix carried from #3686 (by @amodig): the QMD "status error" health fixture now sets a valid zero backlog so the asserted `unknown` collection state exercises the backend-error branch on its own, instead of also being reachable through the null-backlog signal that the separate "unknown backlog" case covers. Test-only; no runtime behavior change. Closes #3686.
