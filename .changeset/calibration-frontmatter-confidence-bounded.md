---
"@remnic/core": patch
---

fix: calibration frontmatter confidence is finite and bounded

The markdown correction loader parsed `confidence:` with bare parseFloat: "high" became NaN, 1.5 and negatives passed unbounded, and the values then flow into the +0.05 reinforcement bookkeeping where NaN persists through Math.min. Frontmatter confidences now route through the same finite+clamp contract as the JSON rules (parseConfidence), falling back to the 0.9 default when the value is not a number. Well-formed values are unchanged.

Stability: stable
