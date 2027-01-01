---
"@remnic/core": patch
---

Stability: stable

Reuse query embeddings and FTS candidate IDs within the authorized recall scope. Recheck current visibility on FTS hits and invalidate cached recalls when storage changes outside the HTTP server.
