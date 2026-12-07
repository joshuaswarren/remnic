---
"@remnic/core": patch
Stability: stable
---

Two cross-coordinator gaps in the bounded local-LLM parse-rejection retry are closed. A persisted dead letter now keeps its terminal class when another coordinator's in-memory mirror holds the same fingerprint at an equal or higher attempt count under a non-terminal class, so a restart can no longer resume a window the dead letter already stopped. And a coordinator whose retry mirror predates a fingerprint another coordinator recorded now continues from the stronger of the two counts when it records its own failure, so the recorded count reflects the attempts of every coordinator and the attempt budget still holds across coordinators.
