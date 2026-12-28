---
"@remnic/core": patch
---

Stability: stable

Pin warm-index interactive recall latency under the sub-1s target with targeted tests and a benchmark: `recall-warm-index-latency.test.ts` asserts a cache-primed (warm) interactive recall serves from the hot QMD rows inside the 1000 ms budget on the default 650 ms ceiling, steady-state warm recalls keep serving, and the interactive ceiling math (`resolveInteractiveBudgetCeilingMs`) keeps the env-resolved QMD + local-read budgets inside the sub-1s envelope. `packages/bench/scripts/bench-warm-index-recall.ts` measures warm recall p50/p95/max against the same target (exit non-zero on FAIL) for the sub-1s recall program's phase-2/3 warm-index gate.
