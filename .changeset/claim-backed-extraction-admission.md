---
"@remnic/core": patch
---

Stability: stable

Let claim-backed extraction enter a saturated live queue through one bounded recovery slot, without evicting pending work. A single worker alternates between runnable live work and claims so neither lane can starve the other.
