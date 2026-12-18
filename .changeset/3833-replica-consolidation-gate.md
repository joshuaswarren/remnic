---
"@remnic/core": patch
"@remnic/plugin-openclaw": patch
"@joshuaswarren/openclaw-engram": patch
---

Add `consolidationEnabled` (default `true`). Set it to `false` on a failover replica: that daemon stops scheduling the post-extraction consolidation pass and the pass stops running its retention deletes (`cleanExpiredTTL`, `cleanExpiredCommitments`), so an expired fact is removed only by the primary and converge carries the deletion over. Nothing changes for a daemon that leaves the flag unset.

Stability: stable
