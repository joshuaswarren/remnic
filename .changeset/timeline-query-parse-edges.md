---
"@remnic/core": patch
---

Add unit tests for the timeline-query parse layer: parseTimelineRows keeps only rows whose required columns are strings, decodes the related-ids/before/after JSON columns with non-array, non-string-entry and malformed fallbacks, and preserves the order the query gave; formatProjectionAge names minutes under two hours, hours from two, the raw value it could not parse, and never-rebuilt; readProjectionRebuiltAt answers null for a memory dir with no projection. Tests only; no runtime behavior changes.

Stability: stable
