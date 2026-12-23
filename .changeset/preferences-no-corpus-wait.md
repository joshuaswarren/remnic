---
"@remnic/core": patch
---

Recall no longer re-reads the whole memory store after a memory is replaced, archived or deleted. The consolidated preferences section now checks only the few files behind its preferences. A removed preference is still left out at once; the one that takes its place appears after a rebuild in the background, usually within seconds.

Stability: stable
