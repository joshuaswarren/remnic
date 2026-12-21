---
"@remnic/core": patch
"@remnic/cli": patch
---

Stability: stable

QMD index-health doctor check (issues #15458, #15509): `qmd_index_health` in `openclaw engram doctor` and a "QMD index" row in `remnic doctor` open the index sqlite read-only — sessionless, no daemon — time a bounded FTS/vector probe (warn ≥750 ms, error ≥1 s against the recall budget), and flag freelist bloat ≥25% and dead-doc ratio ≥30% with `qmd update && qmd cleanup` remediation.
