---
"@remnic/core": patch
---

fix: preference consolidation stops a NaN confidence from degrading ordering to recency alone

isPreferenceEvidence gated confidence with (confidence ?? 0) < min - but ?? only traps null/undefined, so a NaN confidence passed the gate, and inside compareConfidenceAndRecency a NaN confDiff is falsy, so the strongest-source ordering silently degraded to recency-only for that entry. The gate now treats an undefined or non-finite confidence as the 0.8 storage default instead of comparing it raw: storage.ts derives the field as parseFloat(fm.confidence ?? "0.8"), so a stored `confidence: high` arrives as NaN and a missing line as 0.8 - the same derivation rule #4150 applies to the calibration loader. In other words consolidation now admits such memories at the default confidence rather than dropping or mis-ranking them. One correction to this changeset's earlier text: with the operator's ircMinConfidence at 0, a memory with no confidence was already admitted on main - the gate on main was (confidence ?? 0) < 0, which is false for the 0 default - and that behavior is unchanged. The consolidation write site normalizes the same way, so a NaN-confidence memory renders its 0.7 default percent instead of a NaN percent. Finite values behave exactly as before.

Stability: stable
