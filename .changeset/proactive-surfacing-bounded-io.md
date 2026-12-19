---
"@remnic/core": patch
---

Stability: stable

Replace full-corpus `readAllMemories()` scans in `maybeBuildProactiveSignalsSection`, `searchVerifiedSemanticRules` (`instantOnly`), and `promoteInstantBehavioralRule` with bounded, corpus-version-cached category-directory readers (`commitments/` and `rules/`) plus a 150ms fail-open timeout so large stores never stall recall, promotion, or startup warmup.
