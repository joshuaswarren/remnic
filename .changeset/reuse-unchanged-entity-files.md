---
"@remnic/core": patch
---

When one entity changes, only that entity file is read again. Before, the next read parsed every entity file of the store. A replaced file is noticed even if its size and modification time are the same.

Stability: stable
