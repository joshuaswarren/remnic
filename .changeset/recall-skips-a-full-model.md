---
"@remnic/core": patch
---

Stability: stable

A recall no longer waits for a model server that is full, and no longer comes back empty because of one. With the recognition tier on, a recognizer without an answer counted as "no memory matches": the recall found nothing for that namespace and did not try vector search. It uses vector search now. The recognizer and the local rerank also waited for the server's backoff and sent their request again; now the recall goes on without the model at once. The recognizer is told to answer `[]` when no memory matches, so that this is not mistaken for a missing answer. Background work waits and retries as before.
