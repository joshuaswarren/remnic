---
"@remnic/core": patch
---

Add unit tests for the recall side of the contradiction scan (listReliablePairs): an empty queue is a settled read with no error, an already-aborted caller leaves pairs empty with an error set and nothing thrown, and the memory reliability read never runs when the queue is empty. Tests only; no runtime behavior changes.

Stability: stable
