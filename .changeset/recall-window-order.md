---
"@remnic/core": patch
---

The first recall after a write no longer sorts every memory path in the store. Reading the newest memories now selects only the paths it needs, and returns the same files. The check for which script most memories are written in takes a new sample at most every five minutes, instead of after every write.

Stability: stable
