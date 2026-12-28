---
"@remnic/core": patch
---

Stability: stable

Sessioned-recall latency fix (issue #14050 shape): the proactive-signals
section's questions read in `recall-internal.ts` was the last unbounded
`readQuestions` caller — a cold `questions/` scan on a large store could
tail multi-second inside the phase-2 await. It now shares the same
bounded/SWR path as the curiosity footer (`deadlineMs: 250`): a deadline
miss skips question candidates this recall while the single-flight scan
keeps filling the cache, so subsequent recalls serve warm with zero
quality loss.
