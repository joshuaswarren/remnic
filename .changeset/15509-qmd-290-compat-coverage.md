---
"@remnic/core": patch
---

Add subprocess-level compatibility coverage for the QMD v2.9.0 pin (#15509): a crashed embed child releases the in-process lock and the retry recovers a stale on-disk lock, a lock-contended embed retries inside `runQmd` instead of parking in backoff, and a post-idle-unload reload inside the embed budget still succeeds. Tests only; no runtime behavior changes.

Stability: stable
