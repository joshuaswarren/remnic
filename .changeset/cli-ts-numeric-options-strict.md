---
"@remnic/core": patch
---

fix: cli.ts numeric options refuse malformed input instead of silently rewriting it

cli.ts inline handlers carried the same silent-rewrite seams the cli/ command groups already shed: --hours truncated "4x" to 4 and served 24 on garbage, verified-recall and semantic-rule-verify --max-results silently served 3 on garbage and passed negatives and zero through, and the migrate/audit --limit handlers truncated "5x" to 5 or wrote NaN past the ?? default into their runners. The handlers now route through cli/strict-numeric-option.ts (the same finite+clamp contract the cli/ groups use), refusing malformed values with a named usage error before any work runs. One deliberate behavior change: --hours, the verified-recall and semantic-rule-verify --max-results options, and the migrate/audit --limit handlers now reject 0 where the base code ran with it or clamped it, except where zero has a real contract (tier-migrate and action-audit --limit keep 0 via { min: 0 }).

Stability: stable
