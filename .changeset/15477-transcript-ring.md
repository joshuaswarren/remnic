---
"@remnic/core": patch
---

Stability: stable

Transcript recall ring buffer (#15477): hydrates a global and per-session recent-turn ring on boot, updates it incrementally after durable appends, and serves `readRecent` from memory with exact-output fail-closed disk fallback, avoiding the full `transcripts/` directory walk on unkeyed recalls.
