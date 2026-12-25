@remnic/core
---

fix: cli count options refuse malformed input instead of silently rewriting it

The research-status harmonic-search and creation-ledger recall-search --max-results options silently served the default on garbage (Number.isFinite fallback), truncated decimals with trailing text ("3.5x" -> 3), and passed negatives through; utility-learn --window-days/--min-event-count produced NaN that flowed past the ?? default into the learning runner. A shared parseCountOption/parseFiniteNonNegativeOption seam (cli/option-parsing.ts) now refuses all of those with a named usage error before any work runs; valid inputs are unchanged. Colocated tests pin fallback, refusal, truncation, zero/negative, and finite-float cases.
