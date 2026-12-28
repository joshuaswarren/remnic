---
"@remnic/core": patch
---

Skip unrelated directories during initial OpenClaw workspace indexing and background refreshes when the configured file paths and globs rule them out. Patterns that can match anywhere still search the whole non-excluded workspace.

Stability: stable
