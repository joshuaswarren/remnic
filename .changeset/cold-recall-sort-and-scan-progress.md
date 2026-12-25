---
"@remnic/core": patch
---

Stability: stable

Cold-recall ordering is stable and a memory file written without an `updated` line keeps its `created` age: equal-score recall results now order by name/docid instead of directory order, and `parseFrontmatter` falls back to `created` rather than the current time for a missing `updated`.
