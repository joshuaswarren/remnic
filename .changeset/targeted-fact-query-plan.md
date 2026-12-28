---
"@remnic/core": patch
---

Speed up targeted-fact recall evidence filtering and scoring by computing the ~25 query-side `is*Query`/regex predicates once per call instead of once per evidence item. The new `targeted-fact-query-plan.ts` module builds a `TargetedFactQueryPlan` (all classification booleans plus precompiled per-number `\\b<num>\\b` patterns) that is threaded through `isTargetedFactEvidence` and `scoreTargetedFactEvidence`; verdicts and scores are identical. ~2x faster on a 400-item evidence pool (matched ABBA, per-item parity-gated).

Stability: stable
