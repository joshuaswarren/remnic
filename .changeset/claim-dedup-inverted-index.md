---
"@remnic/core": patch
---

Speed up `deduplicateRecallCandidatesByClaim` with inverted key/token -> group indexes: the candidate×group pair scan now probes only groups sharing the canonical claim key or at least one token (epoch-stamped hit flags, same insertion-order first-match-wins), since a zero-overlap pair can never reach the >=0.5 clamped similarity threshold — ~2.9x faster on a 2000-candidate realistic-vocabulary pass, with identical results/collapsedCount/groupSizes. Saturated posting lists (degenerate tiny vocabularies where every token appears in most groups) disable the index after 32 straight full-cover candidates and fall back to the plain ordered scan, so worst-case cost stays at the old path plus negligible flag overhead.

Stability: stable
