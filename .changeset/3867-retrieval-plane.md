---
"@remnic/core": patch
---

Stability: beta

Retrieval plane (issue #3867): two opt-in accelerations on the recall path.

- `embeddingAnnIndexEnabled` (default `false`): `EmbeddingFallback.search()` can now serve the embedding-fallback vector scan through a lazily built, per-index-generation in-memory HNSW graph (pure TypeScript, M=16/M0=32/efConstruction=200, seeded deterministic builds) instead of the O(N) exact cosine scan. ANN candidates are oversampled (`ef = max(64, limit*8)`), restored to index order, and rescored with the exact cosine function and the existing path-prefix filters, so the `{id, path, score}` ordering contract is unchanged; a query whose post-filter candidate set comes back short falls back to the exact scan. The flag-off path is byte-identical.
- `rerankProvider: "cloud"` is now a real provider: `rerankCloudUrl` points at a Jina/Cohere-compatible `POST /v1/rerank` cross-encoder endpoint (`{model?, query, documents, top_n}` → `{results: [{index, relevance_score}]}`, `relevanceScore` also tolerated; native TEI's `{query, texts}` dialect requires a compatibility adapter), with optional `rerankCloudModel` and `rerankCloudApiKeyEnv` (env var NAME resolved to `Authorization: Bearer` at request time). One request carries the whole candidate batch, the rerank cache/TTL is shared with the local provider, and every failure mode (unset URL, timeout capped at `min(rerankTimeoutMs, 2500)`, non-2xx, malformed payload) is a debug-logged fail-open that keeps the pre-rerank order.
