---
"@remnic/core": patch
"@remnic/bench": patch
---

Stability: alpha

Recall can abstain on unreliable memories. With `recallConfidenceGateEnabled` on (default off), recall adjusts each memory's stated confidence by its recorded outcomes and drops memories below 0.4 (the `speculative` tier). When every match is dropped, the context says that the answer is unknown. Entity hints follow the same rule. If you already enabled this gate for its search-score threshold, it now applies this check too.

`@remnic/bench` adds `expectedCalibrationError` to score how well confidence matches accuracy.
