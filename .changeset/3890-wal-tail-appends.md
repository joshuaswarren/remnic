---
"@remnic/core": patch
---

Stability: stable

Append-only turn persistence in `BufferSessionWal`: a save that only extends a session's tail now writes the new turns to a `session_turns` append log and refreshes metadata columns instead of re-sealing and re-writing the whole-session BLOB, removing the 67 MB per-turn rewrite behind multi-second observe stalls. Reads transparently merge embedded turns with appended tail rows for both `sessions` rows written before and after this change; `remove`, claim retirement, and `reconcile` clear tail rows with their session.
