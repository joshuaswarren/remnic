---
"@remnic/core": patch
---

Stability: stable

Count options refuse malformed input instead of rewriting it: `Number.parseInt` truncated `"3.5x"` to 3 and NaN-on-garbage fell back to defaults, so a typo'd `--count` silently ran a different job. `parseCountOption`/`parseFiniteNonNegativeOption` in `cli/option-parsing.ts` reject non-digit, non-finite, and out-of-range values with a named usage error.
