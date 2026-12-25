---
"@remnic/core": patch
---

fix: preference consolidation refuses NaN confidence instead of ranking by recency alone

isPreferenceEvidence gated confidence with (confidence ?? 0) < min - but ?? only traps null/undefined, so a NaN confidence passed the gate, and inside compareConfidenceAndRecency a NaN confDiff is falsy, so the strongest-source ordering silently degraded to recency-only for that entry. The gate now treats an undefined or non-finite confidence as the 0.8 storage default instead of comparing it raw: storage.ts derives the field as parseFloat(fm.confidence ?? "0.8"), so a stored `confidence: high` arrives as NaN and a missing line as 0.8 - the same derivation rule #4150 applies to the calibration loader. With the operator's ircMinConfidence at 0, a memory with no confidence is now admitted where the raw comparison refused it, and a NaN-confidence memory is no longer dropped from recall. Finite values behave exactly as before.

Stability: stable
