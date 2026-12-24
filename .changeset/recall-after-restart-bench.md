---
"@remnic/core": patch
---

Add a benchmark for recall right after a server restart, `npm run bench:recall-after-restart`. It starts the real server on a prepared store, sends a recall as soon as the server accepts connections, and goes on while start-up work and other writers run. A recall that comes back without the memory it asked for counts as a failure. The recall stress fixture now exports its store builder and its second process, so both benchmarks share them. No runtime behavior changes.

Stability: stable
