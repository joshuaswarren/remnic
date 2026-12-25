---
"@remnic/core": patch
---

Recall no longer serves old text when a file is replaced with one of the same size and its old modification time while a full store read is running. A change that does not name its file now also stops the running read from being kept for reuse.

Stability: stable
