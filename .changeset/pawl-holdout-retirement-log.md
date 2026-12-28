---
"@remnic/core": patch
---

Stability: stable

PAWL holdout gate receipt: every demotion to `stale` now also appends a structured row (timestamp, skill_id, eval_score, threshold, action=retire) to `state/recall_holdout_retirements.jsonl`, so each retirement the holdout gate makes leaves an auditable log line next to the counts in `state/recall_holdout.json`.
