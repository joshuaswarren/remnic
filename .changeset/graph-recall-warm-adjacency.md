---
"@remnic/core": patch
---

Graph recall no longer rebuilds its graph on every recall. The spreading-activation index is kept with the loaded edges and extended when a memory is written, and a build that runs out of time continues on the next recall instead of starting over, so large graphs return graph results under a short deadline. Unchanged graph files are re-read every thirty minutes instead of every five, expanded memories are read up to eight at a time, and MMR tokenizes each candidate once per pass. Ranking is unchanged.

Stability: stable
