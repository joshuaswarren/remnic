---
"@remnic/bench": patch
---

The scaffolding ablation now reports recall@1, @2 and @4 for Remnic recall, p99 next to p50 and p95 for every tool and every arm, and where each component adds text without being the only source of an answer. These work in a dry run, without a model. With a model, `--auto-prune` removes one component at a time and checks each removal on new calls against the full stack. It puts a component back when accuracy could suffer. It changes only the benchmark's own stack, never your Remnic configuration.

Stability: stable
