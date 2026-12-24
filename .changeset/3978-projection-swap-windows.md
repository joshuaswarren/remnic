---
"@remnic/core": patch
---

A rebuilt memory projection can now be put in place on Windows. The swap closes its own connection to the live file before the rename there, and waits when another process has the file open.

Stability: stable
