---
"@remnic/core": patch
---

After a restart, the cache warm-up no longer reads files again that the corpus scan has just read, so it takes less time away from the first recalls. The rule and procedure views and the corpus-language sample now take an unchanged file from the hot-memories cache. A file still counts as unchanged only when its inode, size, modification time and change time are the same. Looking up memory ids in a large store also no longer holds up other requests while it goes through the file list.

Stability: stable
