---
"@remnic/core": patch
---

The user profile keeps new bullets written in Russian, Japanese, Arabic and other non-Latin scripts. Before, the duplicate check ignored those letters, so after the first such bullet every later one was dropped without a message. Procedure library maintenance had the same fault and could merge unrelated procedures.

Bullets that were dropped are not restored.

Stability: stable
