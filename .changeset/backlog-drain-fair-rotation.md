---
"@remnic/core": patch
---

Fix the extraction backlog drain stalling behind sessions it cannot finish. The scheduler went back to the same page of claims whenever the concurrency limit stopped it, so a page of stuck sessions kept every later claim and every unclaimed live session waiting. It now gives each claim a turn, alternates claims with live sessions, and fills a slot as soon as a drain ends. A claim drain also goes on behind a batch that cannot be extracted, and gives up its slot after 10 minutes. A batch it skips stays stored. The backlog poll no longer reads every session body that was saved before the turn-count columns existed.

Stability: stable
