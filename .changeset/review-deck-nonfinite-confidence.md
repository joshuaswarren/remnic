---
"@remnic/core": patch
---

Stability: stable

Review deck confidence coercion: a stored confidence that is missing,
non-numeric, NaN, or infinite now falls back to the 0.5 sort default
instead of leaking into the review-deck sort key and row comparison.
