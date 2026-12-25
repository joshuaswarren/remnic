---
"@remnic/core": patch
---

Stability: stable

Wearables MCP handlers refuse malformed `days`/`limit` values instead of defaulting: non-integer, non-finite, and out-of-range inputs now surface a named `EngramAccessInputError` rather than silently running at defaults, matching the strict numeric-option contract used elsewhere.
