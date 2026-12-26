---
"@remnic/core": patch
---

Graph-recall pipeline runs leaner per call: `extractGraphEdges` now collects each memory's `[Source: agent=...]` citation agent ids during the entity-claim pre-scan and replays them in the authored-by pass — one `CITATION_REGEX` scan per memory body instead of two, and one `parseCitationFields` per match instead of two (indexed by input position so records sharing an id keep their own citations). `queryGraph` double-buffers the `next` rank map across power iterations instead of allocating a fresh `Map` per round. Both changes are output-identical; the PPR rank-map insertion order is preserved so float accumulation is bit-identical.

Stability: stable
