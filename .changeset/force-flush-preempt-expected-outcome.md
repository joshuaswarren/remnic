---
"@remnic/core": patch
Stability: stable
---

A background extraction preempted by a force-flush is now the expected outcome, not a failure: the pending-observe extraction tracker and the buffered capture-scope queueing no longer log the `extraction preempted for force-flush` abort at `error`. The extraction queue's existing single debug log (issue #549 classification) remains the one record of the preemption; the force-flush still proceeds and drains the turns the preempted run left buffered. Note: the production exit-1 under investigation is NOT explained or fixed by this change. Covered by a regression test that preempts a running extraction with a force-flush and asserts the flush result, exactly one debug/info log, and no unhandled rejection.
