---
"@remnic/core": patch
---

Stability: stable

Hot-path question index: `readQuestions` now serves a warm in-memory
open-questions index after a single directory `stat()` instead of
re-walking `questions/` on recall. The index is warmed from each
single-flight scan and updated write-through on `writeQuestion`,
`resolveQuestion`, and archive retirements; a directory-mtime fence
catches external writes and refreshes in the background while the last
index serves. Archived files (`questions/archive/`) never reach the
index. This closes the residual 4s `afterQuestions` stall on stores
with tens of thousands of archived question files.
