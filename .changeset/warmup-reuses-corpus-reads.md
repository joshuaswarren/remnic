---
"@remnic/core": patch
---

After a restart, the server no longer reads and parses the same memory files twice. It reads the whole store once, and the start-up warm-up then read every rule, every source of a rule and the 500 newest memories again, next to the first recall. Those files are now only checked, and read again only if they changed. The check is as strict as before: an edit is seen even when it keeps the size and the modification time of the file.

Stability: stable
