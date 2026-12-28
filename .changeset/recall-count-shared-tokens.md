---
"@remnic/core": patch
---

Speed up recall by counting shared words during claim lookup instead of comparing the same words again. When several groups match, the first group still wins.

Stability: stable
