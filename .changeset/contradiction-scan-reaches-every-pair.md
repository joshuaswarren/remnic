---
"@remnic/core": patch
---

The nightly contradiction scan reaches every pair, and no longer sends one very large request to the model.

- The scan judged a pair again on every run while its verdict waited in the review queue, and again after a `keep-a`, `keep-b` or `merge` answer once the cooldown was over. Those pairs come first in the scan's order, so they took the same places under `maxPairsPerRun` each night. With 4 memories about one entity and a cap of 2, three runs judged the same 2 pairs three times and never reached the other 4. The scan now leaves such a pair alone until one of its two memories changes, and moves on to pairs it has not judged.
- The judge put every pair of a run in one request. At the default cap of 500 pairs with memories of 1,200 characters, that was one prompt of 1.2 million characters, and the 4,096-token reply could not hold 500 verdicts. The judge now sends at most 20 pairs and 16,000 characters of memory text per request, one request at a time. A request that gets no reply ends the run's requests; the pairs left are queued as `needs-user`, as before.
- The scan walked the pairs it passes without a pause. Passing 7,000 pairs in cooldown took about 0.3 seconds, and 50,000 took about 1.9 seconds, in which the process answered nothing else. The walk now pauses every few milliseconds.

A pair the judge could not reach is still queued as `needs-user` with no confidence and is still judged again on the next run. Pairs judged `independent` or resolved `both-valid` are still judged again after the cooldown.

Stability: stable
