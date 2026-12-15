---
"@remnic/core": patch
---
Stability: stable

Cooperative-yield the convergence projection rebuild so it never holds the
event loop for a whole corpus in one turn. `refreshConvergedNamespaces` now
yields before each namespace rebuild, and the snapshot's row materialization
(deduped timeline -> currentRows map -> entityMentionRows) yields at the
seams and chunks entityMentionRows every 1000 rows. A converge watch that
previously stalled /health + /engram/v1/recall ~5s now interleaves them
between rebuild steps; latency-sensitive requests stay sub-second.
