/**
 * Retrieval-plane config surface (issue #3867): two opt-in accelerations on
 * the recall path — an in-memory HNSW index for the embedding-fallback
 * vector scan, and a `/v1/rerank`-compatible cloud cross-encoder client.
 *
 * Kept in a sibling module because `types.ts` is at its ratchet ceiling.
 */
export interface RetrievalPlaneConfig {
  /**
   * In-memory HNSW index for the embedding-fallback vector scan. Default
   * off: `search()` keeps the exact O(N) cosine scan. When enabled a
   * per-index-generation ANN graph supplies candidates that are rescored
   * with the exact cosine function; the emitted `{id, path, score}`
   * ordering contract is unchanged.
   */
  embeddingAnnIndexEnabled: boolean;
  /**
   * URL of a TEI/Jina/Cohere-compatible `/v1/rerank` endpoint used when
   * `rerankProvider` is `"cloud"`. Unset → cloud rerank is a debug-logged
   * no-op and recall keeps its pre-rerank order.
   */
  rerankCloudUrl?: string;
  /** Optional model name sent as `model` in the `/v1/rerank` request body. */
  rerankCloudModel?: string;
  /**
   * Name of the environment variable holding the bearer token for the cloud
   * rerank endpoint — the env var NAME, never the token itself. Resolved
   * via `readEnvVar` at request time; sent as `Authorization: Bearer <v>`.
   */
  rerankCloudApiKeyEnv?: string;
}
