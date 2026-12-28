---
"@remnic/core": patch
"@remnic/bench": patch
---

HTTP recall can use local memories when QMD stalls. Each result identifies its source and scope. Run `npm run bench:memory-lift -- --negative-control` from a full Remnic repository checkout (workspace root only — not from a published `@remnic/bench` package install) with dependencies installed, to compare answer accuracy with plain search and verify that identical answers fail the lift gate.

Stability: stable
