---
"@remnic/core": patch
---

Recalls that arrive while the consolidated-preferences cache is cold, or has just been invalidated by a deletion, now share one corpus read instead of each re-reading the whole store. A recall that sees a newer memory-status version never joins an older read, and a failed read is not cached.

Stability: stable
