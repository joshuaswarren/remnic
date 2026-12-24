---
"@remnic/core": patch
---

Three background maintenance passes no longer do work that grows with the square of the store. The results are the same as before.

- The governance pass that flags near-duplicate memories compared every active memory with every earlier one, and rebuilt both word lists for each comparison. It now compares a memory only with the earlier memories that share one of its rarest words. On a 10,000-memory test corpus the pass went from about three minutes to under a second.
- The contradiction scan compared the tags of every pair of memories. It now compares only memories that share a tag. On a 10,000-memory test corpus with few shared tags the scan went from about 30 seconds to under a second. A tag floor of 0 still pairs every memory with every other, as it did.
- Writing a batch of contradiction pairs listed the whole review folder once per pair. It now lists it twice per batch.
- Listing the entities whose synthesis is out of date opened every entity file at once and held every parsed entity until it finished. It now reads 200 files at a time, lets other work run between batches, and keeps only the names it needs.

Stability: stable
