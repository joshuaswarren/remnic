---
"@remnic/core": patch
Stability: stable
---

Automatic extraction enqueues now coalesce per scope: when an unstarted task for the same extraction scope (buffer key + namespace/principal/scope-profile class + execution signature) is already pending, the new call's turns fold into that task's window instead of adding another overlapping FIFO entry. Folded turns are unioned by consumer-equivalence (moved, never dropped), scope classes can never mix, and every caller's settlement still resolves — a folded enqueue forwards to the pending task's settlement, while its own abort/queue-deadline still settles early. Claim-backed drain contexts, replay/import, and fail-closed force-flush work are never coalesced. Under sustained input with one worker, pending same-scope depth is bounded by one task per scope+signature instead of one per turn. Refs #3701.
