---
"@remnic/core": patch
---

Stability: stable

Sub-second recall caches (issue #15477): the recall hot path stops rescanning the whole corpus on every write.

- The derived rule view (semantic-rule-verifier) is patched in place and re-keyed by the single-file write fast path instead of being evicted on every corpus-version bump, and a cold view is seeded from the new `memory_current(category, status)` composite index (plus the rules-directory scan) instead of `readAllMemories()`.
- Harmonic retrieval is stale-while-revalidate on a stamp change: the cached graph is served immediately and the rebuild runs behind the caller, so a write storm no longer pushes recalls past the graph wait budget.
