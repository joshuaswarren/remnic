---
"@remnic/core": patch
---

Add a benchmark for cold recall while the store is busy. The existing latency fixtures time one recall at a time on an idle store. `packages/remnic-core/src/testing/recall-stress-fixture.ts` recalls on a schedule while this process writes memories and runs extraction, and a second process holds a write transaction on the memory projection, writes memories and rules, and runs the forked projection rebuild. It reports the response-time tail for each of these against a 200 ms budget, and for every recall over it what the main thread was doing: waiting for a core, stuck in one event-loop turn, or busy. A recall that fails or does not return the memory it asked for is counted, not timed as a fast answer. `npm run bench:recall-concurrency` prints the report and exits non-zero on either; `--profile` names the functions that ran during the slow recalls. No runtime behavior changes.

Stability: stable
