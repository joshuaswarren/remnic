# Teardown #2: SelfForge-35B Gen-8.1 (MoE) on 42 unseen OptBench-v5h kernels

Entry page only. The full write-up, with its limits and negative results, is
[`teardowns/2026-12-28-selfforge-gen81-unseen-v5h.md`](../../teardowns/2026-12-28-selfforge-gen81-unseen-v5h.md),
which is also what the [public teardown site](https://joshuaswarren.github.io/remnic/teardowns/) serves.

The merged adapter solved 41 of 42 tasks in one run, against 30 of 42 for Gen-6. It was the
best of four merges scored on the same tasks, and the downloadable Q4_K_M file solved 39 of 42.

| What | Where |
| --- | --- |
| Scores and paired tests | [eval_receipt.json](../../teardowns/2026-12-28-selfforge-gen81-unseen-v5h.eval_receipt.json) |
| Merge recipe and weight hash | [soup_receipt.json](../../teardowns/2026-12-28-selfforge-gen81-unseen-v5h.soup_receipt.json) |
| Seven-arm score lines | [campaign.log](../../teardowns/2026-12-28-selfforge-gen81-unseen-v5h.campaign.log) |
| Q4_K_M task results | [q4-tasks.jsonl](../../teardowns/2026-12-28-selfforge-gen81-unseen-v5h.q4-tasks.jsonl) |
| Benchmark harness | [SelfForge-Toolkit at `290fa751dea58133c9970f247ac71e4e9ce58217`](https://github.com/joshuaswarren/SelfForge-Toolkit/tree/290fa751dea58133c9970f247ac71e4e9ce58217) |
| Harness file hashes | [toolkit-scripts.sha256](../../teardowns/2026-12-28-selfforge-gen81-unseen-v5h.toolkit-scripts.sha256) |

Run the checks from the root of a Remnic checkout. No GPU is needed:

```bash
./scripts/repro-teardown-2-selfforge-gen81-unseen-v5h.py
```
