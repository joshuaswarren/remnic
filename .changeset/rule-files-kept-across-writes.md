---
"@remnic/core": patch
---

Recall no longer reads every rule file again after each write to the store. The rule and procedure directory scan keeps each parsed file with its size, modification time, change time and inode, and the next scan reads only the files whose stamp changed. The dated folders are now listed together instead of one after another. On a live store with 1,069 rule files, the read after a write went from a median of 815 ms to 80 ms in a separate process. Adds `packages/bench/scripts/bench-recall-under-writes.ts`.

Stability: stable
