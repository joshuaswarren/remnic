---
"@remnic/core": patch
---

Stability: stable

Projection rebuild no longer aborts on a memory file whose `confidence` frontmatter is non-finite (for example the literal `NaN`). `confidence` and `confidence_tier` are NOT NULL in `memory_current`, and a non-finite number was bound as NULL, so one malformed file failed the entire rebuild and every convergence refresh after it. Such values now fall back to the parser's default (0.8) and a tier derived from it.
