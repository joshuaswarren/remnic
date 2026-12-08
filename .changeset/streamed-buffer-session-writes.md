---
"@remnic/core": patch
Stability: stable
---

Buffer session files stream to disk chunk by chunk instead of building one string of the whole session. A session entry that reached 139k buffered turns serialized into a single 67.4 MB string on every durability barrier (wFN 2026-12-08 heap snapshot: `save`'s one `JSON.stringify({ key, ...entry })`, and the same giant string again on the drain-tombstone rewrite), so every forced flush of that session allocated tens of MB even when the rewrite itself was rate-limited. `BufferSessionFiles.save` now serializes one turn at a time through #3795's optional `BufferFileIo.writeChunks` seam (chunks coalesced at or under 1 MiB by `serializeSessionEntryChunks`); the production io streams through the same atomic `writeMaybeEncryptedFileChunks` implementation claim bodies already use, io doubles without the seam keep the whole-string path, and the written bytes are identical to the previous serialization. Measured on a 139k-turn (~68 MB) session: largest single string 68.0 MB → 1.0 MiB, save wall time unchanged within the same order (68 MB write ~0.6 s → ~0.8 s).
