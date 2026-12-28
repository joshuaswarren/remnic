---
"@remnic/core": patch
---

Reading the newest memories no longer lists every memory file. The scan worker opens directories newest first, stops when it has enough, and sends back only those paths. The memories picked and their order are unchanged. On a large store, a recall with no match in the search index could run out of time during that listing and return nothing.

Stability: stable
