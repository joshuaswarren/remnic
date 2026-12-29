---
"@remnic/core": patch
---

Speed up LCM archive writes by using one transaction per batch instead of a SQLite savepoint per message.
A failed append still rolls back the messages, search index entries, and message parts together.

Stability: stable
