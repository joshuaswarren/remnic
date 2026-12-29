---
"@remnic/core": patch
---

Add a search-path recall-latency regression suite and benchmark fixture covering the local FTS5 projection, QMD, and the hybrid top-up. The existing latency fixture stubs `recallInternal`, so no leg in it runs a search; `packages/remnic-core/src/testing/recall-search-latency-fixture.ts` drives each path end to end through `EngramAccessService.recall` against a deterministic seeded corpus, with no network, no LLM and no `qmd` binary. `packages/remnic-core/src/recall-search-latency-regression.test.ts` gates every leg on the 1 s recall budget and refuses a leg that stopped exercising the path it claims to measure: the FTS5 legs must report `local_fts5`, the QMD legs must report `hot_qmd` with no top-up, and the hybrid leg must run one top-up per cold sample. `node --conditions=remnic-source --import tsx scripts/bench/recall-search-latency.ts` prints the same legs and exits non-zero on a breach.

Stability: stable
