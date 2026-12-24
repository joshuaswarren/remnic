---
"@remnic/core": patch
---

A full recall no longer works out again and again which result paths are excluded from recall. It asked the same question about the same paths at every filter step, which took about a tenth of the recall's CPU. The answers are now remembered, within a fixed bound, and are the same as before.

Stability: stable
