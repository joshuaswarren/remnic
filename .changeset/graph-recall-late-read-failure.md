---
"@remnic/core": patch
---

Graph recall keeps the results it already accepted when a memory read fails after the recall's time budget has run out, instead of failing the whole expansion.

Stability: stable
