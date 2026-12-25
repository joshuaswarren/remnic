---
"@remnic/core": patch
---

fix(lifecycle): seed graduation refuses a one-sided session anchor instead of falling back to provenance identity — when only one row carries an anchor, the unanchored row may be that very session, so independence is unprovable and the pair is refused.

Stability: stable
