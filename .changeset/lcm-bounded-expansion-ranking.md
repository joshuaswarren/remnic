---
"@remnic/core": patch
---

Reduce CPU time in LCM history search by ranking only the top expansion terms instead of sorting the entire seed vocabulary. The selected FTS5 expansion terms and tie ordering stay unchanged.

Stability: stable
