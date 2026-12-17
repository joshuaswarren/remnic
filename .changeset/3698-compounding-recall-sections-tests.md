---
"@remnic/core": patch
Stability: stable
---

Test coverage only: `buildCompoundingRecallSection` (skip without an engine, with `compoundingInjectEnabled` off or the section turned off, the both-limits-zero skip, default and configured `maxPatterns`/`maxRubrics`, query pass-through, section metrics) and `buildIrcPreferencesRecallSection` (skip with IRC off or the section turned off, query-aware rendering, `ircMinConfidence`/`ircIncludeCorrections` reaching the consolidator, causal behavior preferences only with `cmcBehaviorLearningEnabled`). No runtime behavior change. Closes the last module listed in #3698.
