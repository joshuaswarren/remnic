---
"@remnic/core": patch
---

Prevent overlapping LCM workers from publishing duplicate roll-ups or summaries for turns that were cleared and replaced. Session and archive clears now remove summary and message data atomically.

Stability: stable
