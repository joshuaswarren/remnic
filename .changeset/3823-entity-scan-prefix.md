---
"@remnic/core": patch
Stability: stable
---

Cold entity walks resolve `root`/`entities` realpaths once per scan instead of an ancestor-lstat walk + 3 realpaths per entity file. The per-scan seed revalidates the dirs' dev/ino before reuse and drops to the full check on any rename, preserving the same containment guarantee. A stored `realEntities` is used for the `assertPathInsideRoot` check so a symlinked memory-dir ancestor (macOS /tmp, /var) no longer refuses reads.
