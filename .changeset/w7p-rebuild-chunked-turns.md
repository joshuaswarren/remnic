---
"@remnic/core": patch
---
Stability: stable

Chunk the remaining synchronous stretches of the projection rebuild into
cooperative turns: the currentRows map materializes in batches of 1000 with
a yield between batches, and the SQLite snapshot write runs as per-1000
transactions instead of one corpus-wide transaction. Consistency is
unchanged - the staged file still only becomes live at the atomic install,
so inter-transaction gaps in the temp db are never visible. Includes an
event-loop lag regression test (p99 < 500ms while rebuilding 4k rows).
