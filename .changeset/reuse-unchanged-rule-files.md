---
"@remnic/core": patch
---

Recall no longer reads every rule, procedure and rule source file again after each write by another process. It checks each file and reads only those that changed. An edit by any process or editor is still seen at once. With the hot-memories cache off, or `scopedCacheInvalidationEnabled: false`, every file is read as before.

Stability: stable
