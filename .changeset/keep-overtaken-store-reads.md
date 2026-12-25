---
"@remnic/core": patch
---

On a large store that is written to regularly, reading all memories no longer starts from nothing each time. A read that a write overtakes is kept, and so are the memories already read when one changes status. The next read checks every file and parses only the changed ones. A kept read is never served as current without that check, and a changed encryption key or a purge still removes the memory text from the process.

Stability: stable
