---
"@remnic/core": patch
---

Stability: stable

Proactive-signals recall section is now stale-while-revalidate: warm recalls serve the last settled section from a bounded per-key cache instead of waiting on the questions/commitments/contradictions collectors, and stale entries refresh in the background under the existing deadline. Removes the remaining synchronous wait in the proactive-questions path (part of #3867 sub-second recall). `swrTtlMs <= 0` on `maybeBuildProactiveSignalsSection` restores compute-every-call behavior.
