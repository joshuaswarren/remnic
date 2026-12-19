---
"@remnic/core": minor
---

Stability: alpha

Add opt-in, training-free TTC multi-hop scoring for deep recall (`deepRecall.scoringMode: "ttc"`, tuned by `deepRecall.ttcTau`). Default `baseline` keeps the existing seed-score ranking.

Gated behind the registered `deepRecall` flag (surface default-off; `scoringMode` defaults to `baseline`).
