---
"@remnic/core": patch
---

Stability: stable

Freeze the standing memory block per session for at most 24h (Workbook #238): the rendered TOC stays byte-identical across turns so dynamic per-turn recall appends only to the volatile prompt tail and the warm KV prefix survives mid-session memory writes. A frozen hit also skips the per-turn corpus scan. Applies only when `recallStandingBlock` is enabled.
