---
"@remnic/core": patch
---

Stability: stable

Fix extraction: a force-flush caller going away (client abort or deadline) no
longer cancels extractions already queued for its session by other observes,
and force-flush preemption no longer kills a session's extraction more than
once per episode.

Previously the flush registered the caller's abort signal as a cancellation
hook over every queued observe extraction (and over pre-resolution observe
preparations). A client that timed out or disconnected therefore aborted
accepted extraction work before it started (`extraction aborted
(during_storage)`) and discarded in-flight local-LLM output, while repeated
preemption killed each retried generation just before it finished — a livelock
that grew the buffer backlog unboundedly under load. Now a disconnecting
flush stops only its own wait and drain; queued extractions run to completion
and clear their own turns. The queue coordinator latches a session key after
its first preemption: later flushes wait for the retried generation, and
priority returns once a task for the key succeeds.
