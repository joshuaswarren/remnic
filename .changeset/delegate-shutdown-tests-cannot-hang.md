---
"@remnic/core": patch
"@remnic/plugin-openclaw": patch
---

Five support passport tests no longer depend on a fast host. Three delegate shutdown tests could wait forever for a report that a stalled host had dropped, and two model bridge tests had to answer within a lease of a few milliseconds. Tests only; no runtime behavior changes.

Stability: stable
