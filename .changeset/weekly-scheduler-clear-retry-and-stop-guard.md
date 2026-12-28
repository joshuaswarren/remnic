---
"@remnic/core": patch
---

Stability: stable

Clear `retryWeekId` after a weekly compounding retry succeeds, and stop `doTick` from starting a second week's synthesis once `stop()` has been requested.
