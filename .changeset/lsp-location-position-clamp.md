---
"@remnic/coding-graph": patch
---

Stability: stable

LSP location resolution clamps malformed positions instead of returning
undefined or throwing: non-finite/out-of-range lines and characters clamp
into the file's valid range, and wire locations without a string uri or a
range.start object are skipped like unindexed files.
