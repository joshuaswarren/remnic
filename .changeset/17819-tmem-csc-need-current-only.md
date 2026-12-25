---
"@remnic/core": patch
---

WB #377 / T-MEM transfer (issue #17819, PR-B1): two additions. (1) A deterministic, offline Cluster-conditioned Semantic Canonicalization module (`canonicalizeFactsCsc`, `computeCscMutualKnnEdges` in `csc-canonicalization.ts`): an edge joins two candidate facts iff each is in the other's k-nearest neighbors AND their cosine similarity clears `similarityThreshold`; connected components partition the batch, each cluster maintains a canonicalization history Λ=(S,P,O) of normalized surface forms, and facts canonicalize in input order — clusters under `minClusterSize` run history-free and a per-fact failure falls back to raw fields with `canonicalizationApplied: false`. Inputs validate fail-closed (dimension mismatch, non-finite components, out-of-range options throw). (2) A `needCurrentOnly` recall pin on `/engram/v1/recall` (HTTP body + `engram.recall` MCP arg): when `true`, recall surfaces only current-status facts — superseded rows drop even under `temporalSupersessionIncludeInRecall` audit mode, and #1952 state-view admission is suppressed since state views exist to render superseded chains. `asOf` pins stay authoritative: at a pinned instant the `[valid_at, invalid_at)` gate already defines currentness.

Stability: stable
