---
"@remnic/core": patch
---

Interactive recall reads local memory again when QMD answers with no usable results and the parallel local read ran out of time. Before, it did so only when QMD failed. The lexical QMD plan needs every query word in one memory, so a healthy QMD could answer with nothing and recall returned nothing, although local search, which also accepts partial matches, had results.

Stability: stable
