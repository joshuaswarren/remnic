---
"@remnic/core": patch
---

Pin the query plans of the LCM reads behind recall and extraction, so a dropped index or a rewritten statement that scans a whole table fails CI. Tests only; no runtime behavior changes.

Stability: stable
