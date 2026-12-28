---
"@remnic/core": patch
---

Stability: stable

`meetings list --date ""` no longer silently widens to all days: the wrapper dropped an explicit-but-empty date before the runner saw it, so the same option that `meetings build` refuses loudly was rewritten into the no-date listing mode. The date is now forwarded whenever it was given, and the runner's `--date must be a real YYYY-MM-DD` validator owns the decision for both subcommands.
