---
"@remnic/core": patch
---

Rebuilding the harmonic graph no longer blocks the server. Every memory write makes the graph stale, and the rebuild behind the next recall froze all other requests for more than a second on a store with 7,100 nodes and 23,700 anchors. It now runs in short slices, tokenizes only text that changed, reads the projection with one query per 500 memories, and resolves each folder once instead of once per memory. Recall also scores only the nodes and anchors that share a word with the query, and tokenizing text without Chinese, Japanese, Thai or similar scripts is cheaper everywhere. Ranking is unchanged.

Stability: stable
