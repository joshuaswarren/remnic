---
"@remnic/core": patch
---

Batched prepared-statement reads in the memory projection and recall navigation. `StorageManager.getMemoriesByIds` resolves many ids against the projection through one connection with one chunked prepared statement (`WHERE memory_id IN (SELECT value FROM json_each(?))`, 500 ids per chunk) and shares the directory walk and corpus scan across misses; `traverse` navigation uses it, so an N-neighbor traversal no longer opens the projection per hop — storages without the method keep the per-id walk. Deferred projection row updates now compile one prepared statement per SQL shape per drain instead of one per queued update, and the legacy browse scan reuses its paged SELECT instead of recompiling it per page. `projectionRowUpdateStats.preparedStatements` counts statement compiles so tests and benches can verify batching. Matched microbenchmark: `scripts/bench-projection-batched-reads.ts`.

Stability: stable
