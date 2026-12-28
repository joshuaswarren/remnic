---
"@remnic/core": patch
---

Opt-in counterfactual attribution for `recallXray` (issue #15827): `attribution: "counterfactual-logprob"` runs a leave-one-out diagnostic after capture that re-scores the recalled context once per removed memory chunk and attaches each result's support-score `scoreDrop` and normalized `share`, plus a snapshot-level run summary. Ships `lexicalLogprobScorer`, a deterministic token-support proxy, behind an injectable `RecallAttributionScorer` seam; `attributionAnswer` optionally grades a candidate answer instead of the query. Diagnostic only — absent the flag the response shape and hot-path cost are unchanged.

Stability: stable
