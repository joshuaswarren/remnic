---
"@remnic/core": patch
---

Stability: stable

Entity alias scoring: the phrase-hit bonus now requires distinctive evidence, the same rule the token-overlap path already enforced (#682 R-2). An alias made only of generic affix tokens ("person", "team") used to phrase-match nearly every query about that kind of entity and score 9 while the same evidence scored at most 1 through tokens; it now falls through to the honest token score. The rule applies only when the alias has tokens to judge — a one-character name keeps the phrase path it had, and the bonus word count stays the normalized alias's own count.
