---
"@remnic/core": patch
---

A contradiction scan in which no model classified a pair no longer overwrites a verdict that waits in the review queue.

- This is about queue entries written before the queue stored content hashes. Such an entry is judged once more so that the new verdict carries hashes. When that run got no verdict for the pair (no model replied, the reply did not parse, or the reply left the pair out), the judge's stand-in took the entry's place: the user read `needs-user`, confidence 0 and "LLM call failed; requires manual review" where the model's verdict and its reasons had been.
- The stand-in no longer replaces the entry. The pair is still judged again on the next run, and a verdict a model reaches then takes its place, as before.

Entries that already hold a stand-in are not changed by this.

Stability: stable
