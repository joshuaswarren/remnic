---
"@remnic/core": patch
---

Stability: stable

Direct-answer scoring: per-candidate searchable text is normalized once and shared across recalls by content (bounded LRU), the min-token-length-1 pass runs only when a mixed-script gate token needs it, and the query-only required-token gates are computed once per recall instead of once per candidate. Matched ABBA on 500 candidates: 5.9x on a repeated corpus, 4.6x on distinct corpora (scripts/bench-direct-answer-tokens.ts).
