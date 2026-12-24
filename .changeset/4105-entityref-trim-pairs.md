---
"@remnic/core": patch
---

The contradiction scan now groups entity refs by their trimmed value, matching `shareEntityRef()`: a padded ref (`"Alice  "`) pairs with the same ref written clean, and a whitespace-only ref is no ref at all. Previously a padded ref formed its own entity group, so an entity pair could be walked twice (once by entity, once by topic) or skipped pairing entirely.

Stability: stable
