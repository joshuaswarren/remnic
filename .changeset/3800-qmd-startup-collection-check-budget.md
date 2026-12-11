---
"@remnic/core": patch
Stability: stable
---

QMD startup collection checks no longer leave a cold/empty recall window after a restart on a loaded store. The default per-collection check budget doubles to 30 seconds (env-tunable via `REMNIC_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS` / `ENGRAM_QMD_STARTUP_COLLECTION_CHECK_TIMEOUT_MS` as before), and namespaces whose check still resolves `unknown` after the batch are re-ensured in a background post-gate re-warm pass (sequential, each bounded by the same budget, failures stay fail-open) so recall warms without blocking the init gate. Closes #3800.
