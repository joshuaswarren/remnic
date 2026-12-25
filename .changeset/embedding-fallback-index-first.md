---
"@remnic/core": patch
---

A recall no longer waits for the embedding server when the embedding index on disk was built with another model. Such an index can never give a result, so searches and writes now skip the server call. At startup, a warning names both models.

Stability: stable
