---
"@remnic/core": patch
---

A QMD search deadline now opens the 60 s lexical-only window only when it shows that the models are slow. It no longer does so when the deadline had expired before the search was sent, or when the search was lexical-only. The window applies to the daemon session that ran the search, not to one that replaced it.

Stability: stable
