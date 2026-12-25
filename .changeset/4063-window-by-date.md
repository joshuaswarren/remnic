---
"@remnic/core": patch
---

Recall without the memory projection, and every other read of only the newest memories, now goes by the date of a memory. Before, it went by the path, and the folder of the category decided: in a store with 48 rules or more, recall looked at rules only and never at a fact.

Stability: stable
