---
"@remnic/core": patch
---
Stability: stable

Add cooperative `yieldToEventLoop` points to the convergence projection
rebuild. `refreshConvergedNamespaces` yields before each namespace rebuild,
the snapshot loader yields once between the timeline load and the
currentRows map, and entityMentionRows materializes in chunks of 1000 rows
with a yield between chunks. The row map itself and the SQLite snapshot
write still run in single synchronous turns; this is an initial scheduling
mitigation for the multi-second /health + recall stalls seen during
converge watch, not a full fix.
