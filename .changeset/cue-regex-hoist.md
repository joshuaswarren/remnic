---
"@remnic/core": patch
---

Hoisted per-message `new RegExp` compiles out of the explicit-cue transcript scan: `parseTrajectoryLabel` built two identical RegExps per transcript message (Action + Observation) inside `parseLabeledTrajectory`, `contentHasReferenceLabel` built one per (message, label, reference number), and `isNamedMeetingFactEvidence` built one per (result, extracted name) — regex compilation dominated the scan on large transcript expansions. The two fixed label patterns are now module constants; the parameter-dependent patterns (reference number, extracted name) live in small bounded caches (512-entry maps, clear-on-full). Patterns, flags, and evaluation order are unchanged — matches are byte-identical. Measured on a 4000-message scan replicating the verbatim call pattern (matched ABBA, `scripts/bench-cue-patterns.ts`, hit-parity gate inside): 89–94ms → 18–23ms per scan (~4–5x). The existing 82-test `explicit-cue-recall.test.ts` suite exercises all three paths end-to-end through `buildTrajectoryAnalysisRecallSection`/`buildExplicitCueRecallSection` and passes unchanged.

Stability: stable
