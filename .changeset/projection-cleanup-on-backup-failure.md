---
"@remnic/core": patch
---
Stability: stable

Remove staged SQLite files when a projection rebuild fails before publishing, including when it cannot inspect the live database for backup. The live database is left in place and the original error is preserved.
