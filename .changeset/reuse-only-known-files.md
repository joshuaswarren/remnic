---
"@remnic/core": patch
---

Recall no longer risks serving old text when a file is replaced with one of the same size and its old modification time, as offline sync can do. Memories that were already read are kept only when a change names the one file it touched.

Stability: stable
