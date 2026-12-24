---
"@remnic/core": patch
---

The test for a projection publish that fails at the rename no longer depends on which rename call the publish uses. It makes both `rename` and `renameSync` fail for the projection's path. No runtime behavior changes.

Stability: stable
