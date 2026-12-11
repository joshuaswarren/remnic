---
"@remnic/core": patch
---

Cap the `qmd mcp` session stdout buffer at 8 MB and parse complete lines through a scan cursor, so an unterminated line from the daemon child can no longer pin the event loop on quadratic string growth. On overflow the session resets, in-flight calls reject, and searches return degraded empty results without running the subprocess path.

Stability: stable
