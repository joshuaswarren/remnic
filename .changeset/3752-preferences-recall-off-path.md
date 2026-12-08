---
"@remnic/core": patch
Stability: stable
---

The preferences recall section no longer reads the whole memory corpus on every recall. It keeps the consolidated preferences per store and secure-store key identity. The first read of a store waits for them, and a deletion or status change makes the next recall rebuild before it answers. Other recalls use the last result at once. When that result is older than 5 minutes, the recall that finds it stale still gets it and starts one background rebuild; a later recall uses the rebuilt result. Five minutes is the refresh interval, not a delivery bound: a new preference memory reaches this section after the next stale recall and that rebuild finish. Normal retrieval finds it at once. On a 132,542-file store the per-recall corpus read took 22-60 s and pushed recalls past a 25 s client deadline. Refs #3752.
