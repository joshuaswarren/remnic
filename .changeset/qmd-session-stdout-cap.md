---
"@remnic/core": patch
---

Cap the `qmd mcp` session stdout buffer at 8 MB and parse complete lines through a scan cursor, so an unterminated line from the daemon child can no longer pin the event loop on quadratic string growth. On overflow the session resets and callers degrade to the subprocess path, matching the subprocess `STDOUT_CAP` bound.

Stability: stable
