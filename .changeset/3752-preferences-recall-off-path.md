---
"@remnic/core": patch
Stability: stable
---

The preferences recall section no longer reads the whole memory corpus on every recall. It keeps the consolidated preferences per store and secure-store key identity: the first read of a store waits for them, later recalls use the last result at once, and a result older than 5 minutes starts one background rebuild. On a 132,542-file store the per-recall corpus read took 22-60 s and pushed recalls past a 25 s client deadline. A new preference memory reaches this section within about 5 minutes; normal retrieval finds it at once. Refs #3752.
