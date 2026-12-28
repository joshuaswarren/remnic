---
"@remnic/plugin-pi": patch
---

Summarize stale observe replays once per shared outbox per 30 minutes. Queue turns during daemon cooldown, let waiting sessions progress past repeatedly failing heads, and resume large captures after acknowledged chunks without changing replay keys or removing pending messages.

Stability: stable
