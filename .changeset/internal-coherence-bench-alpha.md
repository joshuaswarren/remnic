---
"@remnic/bench": minor
---

Stability: alpha

New `remnic/internal-coherence` benchmark family (WB #377 T-MEM transfer): 16 deterministic probes across five coherence kinds (direct, paraphrase, component, negation-check, cross-session) and four boundary kinds (wrong-entity, wrong-time, unheard-topic, contradiction-arc). Scores per task under the canonical `internal_coherence` / `boundary_awareness` metric names via the house `aggregateTaskScores` path, charging only the metric each probe is applicable to. Ships a retrieval-stub default candidate with a documented operating point (coherence 1.0 on answerable rows, boundary 3/6) — the boundary dimension is meaningful for real candidates passed through the `candidateAnswer` override (the in-process `extra` argument, or `benchmarkOptions.candidateAnswer` through the public `runBenchmark` dispatcher). No LLM, no clock, no RNG, no IO: 20 colocated tests run in milliseconds.

Gated behind the new default-off `internalCoherenceBenchEnabled` config flag (registered in scripts/flag-graduation.json): the execution dispatcher refuses the family unless the flag resolves true, and the CLI's `--all` expansion skips it, so default behavior is unchanged.
