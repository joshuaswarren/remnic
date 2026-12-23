---
"@remnic/core": patch
---

A projection rebuild no longer fails for good once the list of projected paths has been read. That list kept a read-only connection open to notice commits, and the rebuild waits until no other connection is open. The list now closes its connection after each read and checks for commits through the projection's files.

Stability: stable
