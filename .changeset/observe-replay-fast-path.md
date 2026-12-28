---
"@remnic/core": patch
Stability: stable
---

Performance hardening: repeated observe idempotency replays are now served from a bounded in-memory fast path (no per-replay idempotency-state reload or deep response clone), so a runaway client looping one idempotency key can no longer balloon the daemon heap. Replays log once per key, then go silent with a single warn naming the key. Behavior unchanged: replays still return the original response with idempotencyReplay set.
