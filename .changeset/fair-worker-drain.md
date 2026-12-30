---
"@remnic/core": patch
"@remnic/server": patch
---

Stability: stable

Let standalone workers use all configured extraction slots. Under session pressure alternate quick completions with FIFO, continue paging old claims while busy, and retry brief commit-lock contention without repeating generation. At admission capacity, verify worker ownership before freeing a stale in-memory session copy.
