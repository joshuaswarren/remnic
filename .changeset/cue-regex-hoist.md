---
"@remnic/core": patch
---

Removed per-message `new RegExp` compilation from the explicit-cue transcript scan: `parseTrajectoryLabel` and `contentHasReferenceLabel` now use linear prefix scanners (`parseTrajectoryLabelPrefix` and `hasReferenceLabelPrefix` in `explicit-cue-patterns.ts`) that preserve unrestricted JS whitespace and case-insensitive label parity without ReDoS risk, and `isNamedMeetingFactEvidence` uses a fast `"met"` pre-check plus a bounded 512-entry pattern cache (`metNamePattern` / `matchesAnyMetName`). Verified with unit parity tests (including all UTF-16 whitespace code units and 9+/100-space boundary cases), the `explicit-cue-recall.test.ts` suite, and the matched ABBA benchmark (`packages/remnic-core/scripts/bench-cue-patterns.ts`).

Stability: stable
