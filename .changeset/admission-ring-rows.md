---
"@remnic/core": patch
---

With `bufferSessionWalEnabled`, the observe admission ring is stored as one small sealed row per key instead of a single blob of about 1.16 MB. A keyed observe now writes a few pages instead of the whole ring, which had forced a WAL checkpoint on the server's main thread every few seconds. The old blob is read once and replaced on the next save. After a rollback to an older build the ring starts empty, so a replay of an already captured observe can be stored twice until the ring fills again.

Stability: stable
