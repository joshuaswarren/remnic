---
"@remnic/core": patch
---

Speed up interactive recall from the local SQLite index by reusing directory lookups within each query. Candidate order and path checks are unchanged.

Stability: stable
