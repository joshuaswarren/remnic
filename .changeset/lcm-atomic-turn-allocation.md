---
"@remnic/core": patch
---

Allocate LCM turn indices inside the archive write transaction so concurrent writers to the same session cannot assign the same index.

Stability: stable
