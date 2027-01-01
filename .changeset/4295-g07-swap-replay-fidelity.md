---
"@remnic/bench": minor
"@remnic/cli": minor
---

Base-model swap replay recall fidelity gate (G07). `remnic bench replay-fidelity` replays the frozen Remnic memory fixture (`remnic-memory-fixture-v1`, tamper-evident via a pinned canonical SHA-256) for each base-model swap — default both `llama-3-8b` and `qwen-2-7b` — and emits a machine-readable assertion per swap: `{ pass, score }` plus per-query replayed and frozen top-k rankings. The score is the mean per-query Dice overlap of the replayed and frozen rankings; the default threshold is 1 (exact match). Exit codes: 0 all assertions passed, 1 an assertion failed, 2 usage error, 3 fixture integrity failure. The recall ranker over the frozen fixture is deterministic (BM25-lite with fixed weights, stopwords, and id tie-break), so both swap assertions must agree; a change that makes recall swap-dependent or drifts from the frozen fixture fails the gate. `@remnic/bench` exports `runSwapReplayFidelityCli`, the assertion builders, and the fixture loaders.
