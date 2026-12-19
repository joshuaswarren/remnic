---
"@remnic/core": patch
---

Stability: stable

Replace full-corpus `readAllMemories()` scan in `maybeBuildProactiveSignalsSection` with a bounded, 60s-cached `commitments/` directory reader and a 150ms fail-open timeout so large stores never stall recall or startup warmup.
