---
"@remnic/core": patch
---

Stability: stable

Speed up recall diversification by extracting Unicode words directly and skipping per-word script checks when a snippet needs no character segmentation. Rankings and diversity scores are unchanged.
