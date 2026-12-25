---
"@remnic/core": patch
---

Recall without QMD no longer misses a stored memory because another process was writing to the memory projection at that moment. It used to answer from the 48 newest memories as soon as one read found the projection locked. It now looks again up to four times within about 30 ms, without holding up other requests, and falls back only if the lock stays.

Stability: stable
