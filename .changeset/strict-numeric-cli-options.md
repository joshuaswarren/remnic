---
"@remnic/core": patch
---

Stability: stable

CLI numeric option parsing refuses trailing garbage and silent defaults: `creation-ledger` and `research-status` commands now parse integer options through `strict-numeric-option.ts`, which rejects non-numeric suffixes (e.g. `--limit 10x`), empty values, and non-finite input instead of silently truncating via `parseInt` or falling back to a default. Invalid input exits with a named error naming the flag and the offending value.
