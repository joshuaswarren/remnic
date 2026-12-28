---
"@remnic/core": patch
---

LCM archive read paths reuse prepared statements per archive instead of compiling on every call: both FTS search passes, the seed-body lookup, structured-part matching, and all session bookkeeping queries (max turn, leaf-summary end, unsummarized reads, message counts) now compile once via a SQL-text-keyed cache — the same pattern the insert path already used. The search front end also tokenizes each query once for both the MATCH expression and the expansion-term vocabulary.

Stability: stable
