---
"@remnic/core": patch
---

Observe-buffer admission idempotency no longer burns main-thread CPU per observe: `ensureAdmissionIdempotencyOrder` / `recordBufferedAdmissionIdempotencyKey` keep a derived membership index (WeakMap, never persisted — on-disk `{keys, order}` format is unchanged) so the per-observe reconcile is O(n) only when the map and order lengths disagree and O(1) otherwise, replacing the O(n²) `order.includes` scan that measured 6.1% self time on a loaded daemon. The `_admission-idempotency.json` rewrite (~1.16 MB) is coalesced to at most once per second on steady-state passes (`allowDeferral`), with the tail write armed via `deferredRetryDelayMs`; durability barriers still write immediately, and the #3368 rule that admission keys never land ahead of deferred session turns is unchanged.

Stability: stable
