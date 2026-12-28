---
"@remnic/core": patch
---

Stop the recall hot path from re-scanning the memory projection and re-walking the corpus on every memory write. `readProjectedMemoryPaths` now memoizes its path-only census per projection database stat signature, so a harmonic graph build reuses the census instead of re-opening SQLite and scanning every `memory_current` row synchronously on the main thread; the harmonic source path cache now keys on a new corpus-membership version (`getCorpusMembershipVersion()`, bumped only when a memory file is created, removed or moved) instead of the content version that bumps on every write, so cached misses survive steady observe traffic and are revalidated only when the corpus file set can actually change.

Stability: stable
