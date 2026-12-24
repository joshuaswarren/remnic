---
"@remnic/core": patch
---

Stability: stable

A local model server that is short of memory no longer makes Remnic give up on an extraction window. oMLX's memory guard answers a prompt that does not fit in the memory free at that moment with a 400. Remnic took that as a verdict on the prompt and dead-lettered the window after a few tries, and five such answers in a row stopped every local LLM call for a while. The refusal is now handled like a 429: Remnic backs off, sends the prompt again, and keeps the window if it still does not fit. A prompt that needs more than the server's whole limit is still a permanent refusal, and other 400s behave as before.
