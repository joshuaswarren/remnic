---
"@remnic/core": patch
---

fix: preference consolidation refuses NaN confidence instead of ranking by recency alone

isPreferenceEvidence gated confidence with (confidence ?? 0) < min - but ?? only traps null/undefined, so a NaN confidence passed the gate, and inside compareConfidenceAndRecency a NaN confDiff is falsy, so the strongest-source ordering silently degraded to recency-only for that entry. The gate now refuses undefined and non-finite confidences explicitly (undefined was already refused via the ?? fallback; null and NaN are newly refused); finite values behave exactly as before.

Stability: stable
