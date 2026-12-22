---
"@remnic/core": patch
---

Add a recall-latency regression suite and benchmark fixture for the QMD index-health probe and the standing-TOC freeze: `packages/remnic-core/src/testing/recall-latency-fixture.ts` measures the sessionless probe against a real qmd-shaped sqlite index, sessionless and sessioned recall cold and warm, default-namespace and `generalist`-namespace recall, and a standing-block budget-overflow turn; `packages/remnic-core/src/qmd-recall-latency-regression.test.ts` gates every leg on the 1 s recall budget and pins the invariants behind the numbers (a warm turn pays no corpus scan, a namespaced recall skips the standing TOC on both namespace paths); `scripts/bench/recall-latency.ts` prints the same legs and exits non-zero on a breach.

Stability: stable
