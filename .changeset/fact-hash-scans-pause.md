---
"@remnic/core": patch
---

Recalls no longer wait behind the fact-hash index while it hashes the whole store. The rebuild of the index, the removal of a fact's hash and the check of one hash against the store each ran as one uninterrupted step, about 500 ms per 20,000 memories. They now pause between memories, so the longest step is under 20 ms. A change made to the index in such a pause is kept, as it was before. While a recall is being answered the work stands still, for at most 10 seconds in total, so the first recall after a restart no longer runs into its time limit.

Stability: stable
