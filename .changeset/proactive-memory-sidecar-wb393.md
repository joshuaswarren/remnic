---
"@remnic/core": minor
---

Add the WB #393 mid-turn proactive memory sidecar (`ProactiveMemorySidecar`) with a structured three-part working bank (`privateStatus` never emitted to prompts, `knowledge`, `procedural`), namespace/project isolation, silence-calibrated `<context_for_action>` / `<no_intervention/>` emission (`>50%` suppression tracking), and 4-way agent verdict feedback (`used` | `already_knew` | `all_clear` | `outdated`) mapped to `memory_feedback` payloads and consolidation rewrite signals.

Stability: stable
