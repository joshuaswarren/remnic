---
"@remnic/core": patch
---

Add unit tests for the retrieval tier ladder and the recall-timings attempt contract (retrieval-tiers.ts issue #518, recall-timings.ts): the six-tier precedence ladder and its type guard; queue-wait folding (finite non-negative waits fold, undefined/NaN/negative keep the map byte-identical; note: a measured zero folds as 0ms while the docstring claims 0 omits — flagged for upstream); the sanitizer boundary (duration-string parsing, allowlisted phases only, ran-vs-omitted phases, non-string dimensions and request ids drop, outcomes gate to ok/error/aborted, negative totals floor to zero, phase-2 statuses gated to the enum); the fifty-entry newest-first per-config history with defensive copies; and the operator-principal resolution (config over transport, both must match exactly). Tests only; no runtime behavior changes.

Stability: stable
