---
"@remnic/core": patch
Stability: stable
---

Recall fast-path follow-ups to #3841: cache key now binds the session-derived principal when no transport principal exists (namespace-gate parity with the cold path), hard invalidation rejects in-flight degraded recalls, payload-bearing degraded responses are no longer treated as mutation-independent, request-local timeouts stay out of degraded caching, and explicit codingContext clears stop context inference. Local-LLM trip classification uses the untruncated reason and model-only circuits no longer reset backend-wide health.
