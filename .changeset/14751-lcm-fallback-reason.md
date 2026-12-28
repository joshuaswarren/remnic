---
"@remnic/core": patch
---

Stability: stable

LCM context summarize (issues #14751/#14754): accept LLM output up to the orchestrator completion budget (2× target tokens), record `fallback_reason` on deterministic escalation, and migrate `lcm_summary_nodes` schema v4.
