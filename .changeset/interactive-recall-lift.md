---
"@remnic/core": patch
"@remnic/bench": patch
---

HTTP recall can use local memories when QMD stalls. Each result identifies its source and scope. From a repository checkout with dependencies installed, run `npm run bench:memory-lift -- --negative-control` to compare answer accuracy with plain search and verify that identical answers fail the lift gate.

Stability: stable
