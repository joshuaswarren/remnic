---
"@remnic/core": patch
---

A default `capsule export` of a live memory directory now produces an archive that imports. Before, a file that was not UTF-8 text — most often a SQLite database under `state/` — was decoded loosely into its record while its checksum covered the original bytes, so every later `capsule import`, `merge` or `fork` of that archive failed with a checksum mismatch. The export now leaves out the per-node runtime state that offline sync already keeps local (`state/*.sqlite` and its `-wal`/`-shm` files, locks, staging directories), and refuses any other file that is not UTF-8 text by name instead of writing an archive nothing can read. Each file is also read once for both its record and its checksum, so a file that changes during the export can no longer produce a mismatched pair.

Stability: stable
