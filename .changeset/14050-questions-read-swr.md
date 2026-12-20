---
"@remnic/core": patch
---

Stability: stable

Phase-2 recall stall fix (issue #14050): `readQuestions` no longer serially re-scans the `questions/` directory inside a recall await. Cache misses now serve stale-while-revalidate with a single-flight batched scan, and callers can pass `deadlineMs` to bound the cold path while the scan keeps filling the cache. A deployment with tens of thousands of question files saw ~14 s between the QMD phase and the questions phase; warm and stale serves are now sub-50 ms.
