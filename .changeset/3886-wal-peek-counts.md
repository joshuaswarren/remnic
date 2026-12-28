---
"@remnic/core": patch
---

Count-only WAL peek for backlog polling: `BufferSessionWal.peekCounts()` answers per-key pending turn counts from `turn_count`/`retained_turn_count` row metadata instead of decrypting every session body on every scheduler tick — fixes the sub-1s blocker where a 972MB store was fully decrypted per poll.

Stability: stable
