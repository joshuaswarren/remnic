---
"@remnic/core": patch
---

Moving, archiving or invalidating a memory no longer freezes the server for 5 s when another process holds the write lock of the memory projection. The update of the projection row now waits at most 20 ms and is tried again in the background for about 5 s. Before, it was lost after the wait without a log line. An update that never gets the lock is now logged and counted.

Stability: stable
