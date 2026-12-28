---
"@remnic/core": patch
---

Stability: stable

Replace full-corpus `readAllMemories()` scans on large stores with bounded, corpus-version-cached category-directory reads across `maybeBuildProactiveSignalsSection` (`<memoryDir>/commitments/`), `searchVerifiedSemanticRules({ instantOnly: true })` (`<memoryDir>/rules/`), and `promoteInstantBehavioralRule` (exhaustive within `<memoryDir>/rules/`). Proactive surfacing additionally enforces a 150ms fail-open wait timeout, and instant-only rules route to the `"instant-rules"` recall bucket when `semanticRuleVerificationEnabled` is off.
