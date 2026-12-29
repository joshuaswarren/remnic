---
"@remnic/core": patch
---

Speed up interactive recall by reusing parsed local files for scoring when their file versions are unchanged. Admission and the final safety check still read candidates from disk.

Stability: stable
