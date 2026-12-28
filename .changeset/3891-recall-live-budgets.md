---
"@remnic/core": patch
---

Stability: stable

Interactive recall ceiling tracks live budgets (issue #3843 hotfix): the `/engram/v1/recall` interactive deadline cap is now computed from the env-resolved `REMNIC_RECALL_QMD_MS` + `REMNIC_RECALL_LOCAL_READ_MS` budgets (floored at the interactive reserve) instead of the static defaults, so a deploy that raises either budget keeps the entry deadline above the search it is funding — and legacy projection databases without the `recall_fts` table fall through to the lexical window instead of failing recall.
