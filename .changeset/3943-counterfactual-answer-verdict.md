---
"@remnic/core": minor
---

Recall X-ray accepts `attribution: "counterfactual-answer"` (issue #3943). It asks the fast model again without each memory an answer leans on, names the memory the answer hangs on, and flags it only when a newer recalled memory contradicts it. Opt-in per request, never on the recall hot path. `counterfactual-logprob` is unchanged.

Stability: stable
