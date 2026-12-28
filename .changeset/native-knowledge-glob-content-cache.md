---
"@remnic/core": patch
---

Reuse compiled native-knowledge glob lists across repeated workspace and vault scans. The bounded cache keys on pattern contents so replacing or editing a configuration list uses the current patterns without changing which files match.

Stability: stable
