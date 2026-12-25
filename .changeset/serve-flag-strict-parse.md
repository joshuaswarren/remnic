---
"@remnic/core": patch
---

Stability: stable

webdav/http-serve refuse malformed `--port` and numeric flags instead of truncating or defaulting: `parseInt` silently truncated `--port 43x` to 43 and a NaN check fell back to the default, so a mistyped flag rewrote the operator's bind. `parseBindPort`/`parsePositiveIntFlag` reject non-integer and out-of-range values with a named error.
