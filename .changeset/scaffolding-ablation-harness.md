---
"@remnic/bench": patch
---

Measure whether Remnic memory and each codegraph tool earn their place in an agent's prompt. `npm run bench:scaffolding-ablation` runs paired tasks with no scaffolding, with everything, and with one component removed at a time. It reports accuracy, latency and token overhead, then recommends which components to keep, gate to certain tasks, or prune. Add `-- --dry-run` to exercise the real recall and codegraph tools without calling a model. Run it from a full Remnic repository checkout, not from a published `@remnic/bench` install.

Stability: stable
