---
"@remnic/core": patch
"@remnic/cli": patch
Stability: stable
---

Fixes the observe outage introduced by inbox compaction (#3792): folding a giant drain-claim inbox (production: 755 MB) serialized the whole claim body as one JSON string, which throws past V8's max string length, so every save — and with it every observe — for that session failed and retried forever. Claim bodies are now written chunk-wise (envelope + one JSON string per turn) through an optional `BufferFileIo.writeChunks` (secure-store seals accumulated bytes; plain stores stream to a temp file, fsync, rename — same atomic contract), so no writer ever builds a body-sized string. A fold whose result would exceed the readable body bound (256 MB, an estimate of body + inbox bytes; the exact serializer also refuses mid-stream) is skipped with one warning instead of failing: the content stays in its append-only inbox, which reads stream and the drainer shrinks by draining, and the triggering hand-in still succeeds. The bound applies to the drainer's progress write, ack and `--fold-inboxes` too, so no claim body can be written that `parseBody` readers (or rollback builds) could not read back whole.

Extracted-turn tombstones in claim files are now compact digest markers; this build still reads the old turn-shaped tombstones. Rolling back to an older build re-extracts already-drained turns once for every claim file still present (see docs/ops/buffer-drain.md).
