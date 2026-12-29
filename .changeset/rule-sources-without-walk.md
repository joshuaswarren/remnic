---
"@remnic/core": patch
---

Recall no longer lists the whole memory store each time it rebuilds the verified-rule view. That happened whenever a rule's source memory was newer than the projection, or had been deleted. The source is now looked up at the place where its id belongs. The store is listed only for ids that are not there, and the answer is remembered. A source that was not found is looked for again in the background after 10 minutes.

Stability: stable
