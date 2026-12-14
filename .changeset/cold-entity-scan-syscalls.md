---
"@remnic/core": patch
---

Cut cold-start entity corpus scan syscalls: `readStoreFileBuffer` no longer recomputes `realpath(root)`/`realpath(entities)` per file (they are constant per store; now cached per memoryDir and revalidated by a cheap lstat dev/ino check, so a replaced entities dir still invalidates), and the `readAllEntityFiles` read batch is 100 → 1000 to keep the disk queue full (fleet fd soft limit is 524288). strace on a cold 2k-file corpus: readlink calls 108079 → 28127 (−74%), wall under strace 4.48 s → 2.55 s; output digest unchanged at 20k entities. Per-file containment checks (O_NOFOLLOW open, parent-walk, identity stat, per-target realpath) are unchanged.

Stability: stable
