---
"@remnic/core": patch
---

5-field grounded write contract + cross-judge Pareto eval (issue #4096, WB #357 MemoraX W1). The contract pins one format for the small writer — `{"memories": [GroundedWrite, ...]}` or `{"memories": []}` — with a strict five-field schema, a verbatim-quote grounding check that now requires real evidence (>= 3 non-space chars including a letter or digit), and first-class abstention. The eval harness scores candidates on conformance, groundedness, abstention calibration, cross-family judged quality and latency, and reports the Pareto frontier; judge errors and out-of-range scores fail that judgment instead of the run, and the family compare is case-insensitive. NOTE: not yet wired to a write path — nothing imports the modules yet.

Stability: stable
