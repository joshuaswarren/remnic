---
"@remnic/core": patch
---

Stability: stable

Speed up concurrent fact captures on `POST /engram/v1/memories` by reusing unchanged deduplication index rows under the existing write lock. Captures still wait for persistence and return the same memory IDs and statuses. No configuration or migration is required.
