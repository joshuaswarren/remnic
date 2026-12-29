---
"@remnic/core": patch
---

Add fault-injection tests for the two SQLite stores on the write path: the memory projection and the extraction buffer's WAL store. They cover a publish that fails, a writer that dies inside a transaction, a file cut short, a write lock held by another process, and a connection that was opened before a rebuild. No runtime behavior changes.

Stability: stable
