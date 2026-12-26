---
"@remnic/core": patch
---

access: harden the MCP stdio frame reader's blank-byte drain

nextHeader already runs only when a non-blank byte exists in the buffer; make the all-blank release explicit (an empty buffer, not a subarray(-1) that would keep one byte) so the drain does not depend on Buffer.subarray's negative-index semantics. No behavior change: a blank run still drains and a following frame parses from clean state.
Stability: stable
