---
"@remnic/core": patch
---

Stability: stable

Recall fast path (issue #14083): identical resolved `/engram/v1/recall` envelopes are cached per authenticated principal and connector, cleared on durable writes, with event-loop lag monitoring for sub-150 ms voice-turn debugging.
