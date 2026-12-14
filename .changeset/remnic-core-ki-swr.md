---
"@remnic/core": patch
---

Stale-while-revalidate for the knowledge-index scored cache: a stale cache
now serves immediately while one background rebuild refreshes it (published
under the same revision + secure-store key guard as an inline build, one
rebuild at a time, `whenKnowledgeIndexFresh()` exposes the in-flight
promise), and `readAllEntityFiles` yields the event loop between 100-file
batches so a large corpus scan no longer pins the loop for the whole read.
Recall-latency impact: the ki stage no longer blocks a recall on a 15-20 s
full-corpus rebuild after every entity mutation.

Stability: stable

