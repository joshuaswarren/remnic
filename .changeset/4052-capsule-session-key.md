---
"@remnic/core": patch
---

`capsule_export` and `capsule_import` now accept a client-injected `sessionKey` the way `capsule_list` has since #1516: the key is advertised on the tool schema, allowed through request validation, and not forwarded to the service — a session-mapped key cannot resolve a write principal. An MCP client that attaches `sessionKey` to every `tools/call` can now reach all three capsule tools (rest of #1513).

Stability: stable
