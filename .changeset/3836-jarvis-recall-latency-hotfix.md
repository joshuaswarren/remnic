---
"@remnic/core": patch
---

Stability: stable

Jarvis recall latency hotfix (#3836): cache stable QMD deadline degradations on the HTTP recall fast path, selective invalidation on observe/MCP writes, 15s default fast-path TTL, per-model 404 circuit scope, and x-engram-recall-fast-path hit/miss header.
