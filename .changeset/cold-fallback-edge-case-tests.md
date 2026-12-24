---
"@remnic/core": patch
---

Add tests for the cold fallback of a recall: a cold QMD lookup that outlives the deadline, a degradation observer that throws, a caller that disconnects during the lookup, and a namespace that cannot be opened. Tests only; no runtime behavior changes.

Stability: stable
