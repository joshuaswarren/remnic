---
"@remnic/core": patch
---

Cache the parsed harmonic abstraction-node and cue-anchor stores across memory writes: a live CPU profile showed every `searchHarmonicRetrieval` graph rebuild re-reading and re-parsing every node file (~tens of thousands, ~120 MB on a busy store) because the projected-graph cache stamp moves on each memory write. The parsed stores are now keyed on the node-store sentinel — bumped only by node/anchor writers — plus a per-file `{path,size,mtimeMs}` signature, so out-of-band adds, removes, renames and in-place edits still invalidate; cached arrays are deep-frozen. `upsertAbstractionNodes` also no longer re-reads the entire node store under the mutation lock per batch — only the `${nodeId}.json` files for incoming ids, which are the only records it ever queries. Fixes #3860.

Stability: stable
