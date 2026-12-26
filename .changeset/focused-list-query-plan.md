---
"@remnic/core": patch
---

Speed up focused-list recall evidence filtering and scoring by computing the query-side `is*Query` predicates and query term extractions once per call instead of once per evidence item. The new `focused-list-query-plan.ts` module builds a `FocusedListQueryPlan` (8 intent predicates, normalized query, focused/person/relation term sets) that is threaded through `isFocusedListEvidence` and `scoreFocusedListEvidence`; verdicts and scores are identical. ~2.5x faster on a 400-item evidence pool (matched ABBA, per-item parity-gated).

Stability: stable
