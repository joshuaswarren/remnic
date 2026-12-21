---
"@remnic/core": patch
---

Stability: stable

Buffer WAL append-only turns (sub-1s observe blocker): `BufferSessionWal` no longer seals and `INSERT OR REPLACE`s the whole session body on every observe-path save. Sessions now carry an append-only `session_turns` tail plus a small `session_state` bookkeeping row; a save that only grew the turn list writes one sealed row per new turn and updates bookkeeping only — the multi-MB body row is write-once/delete-only. Append eligibility is proven by an in-memory write-mark (object-identity prefix) or the stored turn/retained digest chains after restart; divergent saves still rewrite wholesale with transactional compaction, and pre-append rows read and drain unchanged until their next save migrates them.
