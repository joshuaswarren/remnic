---
"@remnic/core": patch
---

When the compressed session history does not fit its recall budget, it now keeps the newest summaries. Before, it kept the oldest ones and could leave out the recent turns completely.

Stability: stable
