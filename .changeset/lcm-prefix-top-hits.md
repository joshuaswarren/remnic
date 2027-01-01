---
"@remnic/core": patch
---

Speed up LCM session-prefix searches by scoring only matching sessions instead of sorting all archive hits. Snippets and content searches keep the same global BM25 scores and tie ordering.

Stability: stable
