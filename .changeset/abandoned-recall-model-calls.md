---
"@remnic/core": patch
---

Stability: stable

A recall no longer waits behind model calls that no recall is waiting for. The local model client runs one recall request at a time. With `rerankProvider: "local"` or the recognition tier, a recall that ran into its deadline, or whose client had gone, left its model call running or in line, and the next recalls waited behind it. The call now ends with its recall. `rerankTimeoutMs` (capped at 2.5 seconds, as before) now covers a local rerank as a whole, with the wait in line and any retry; a rerank over the limit keeps the order it was given, as it did when a single request timed out.
