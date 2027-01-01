---
"@remnic/bench": minor
"@remnic/cli": minor
---

Base-model swap replay recall fidelity gate (G07). `remnic bench replay-fidelity` replays the frozen Remnic memory fixture (`remnic-memory-fixture-v1`, tamper-evident via a pinned canonical SHA-256) for each base-model swap — default both `llama-3-8b` and `qwen-2-7b` — and emits a machine-readable assertion per swap: `{ pass, score }` plus per-query replayed and frozen top-k rankings. The score is the mean per-query Dice overlap of the replayed and frozen rankings as id SETS; rank order is not checked, so a score of 1 means matching id sets, not matching rank order. The default threshold is 1. Exit codes: 0 all assertions passed, 1 an assertion failed, 2 usage error, 3 fixture integrity failure. The deterministic BM25-lite ranker over the frozen fixture never consults the base model id — the swap id is provenance on the assertion — so both swap assertions must agree, and any drift of the replayed rankings from the frozen fixture fails the gate. The gate detects drift in the standalone fixture replay only; because the harness does not exercise production recall, it cannot detect swap-dependence in model-specific or production recall behavior. `@remnic/bench` exports `runSwapReplayFidelityCli`, the assertion builders, and the fixture loaders.

Stability: stable
