---
"@remnic/core": patch
Stability: stable
---

Speed up local recall by folding repeated ASCII words once per candidate. Bounded capture batches that already fit the session limit no longer rescan all sessions for each turn. Capture, extraction decisions and durability barriers are unchanged.
