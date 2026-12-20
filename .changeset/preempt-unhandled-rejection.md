---
"@remnic/core": patch
---

Stability: stable

Force-flush extraction preemption no longer leaves an unhandled rejection: `raceAbort`/`raceRecallAbort` attach a rejection handler to an already-started operation before rejecting on an already-aborted signal, `runDeadlineAware` reports the combined signal that aborted, and the extraction retry gate rethrows AbortError instead of proceeding fail-open into the extract call.
