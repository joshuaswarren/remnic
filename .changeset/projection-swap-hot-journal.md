---
"@remnic/core": patch
---
Stability: stable

Memory projection rebuild no longer pairs the rebuilt database with a stale
rollback journal. In-place projection writers that crash mid-commit leave a
hot `memory-projection.sqlite-journal`, and the rebuild renamed its new file
over the database while that journal stayed in place. Readonly readers then
failed with `SQLITE_READONLY_ROLLBACK`, and the next read-write open replayed
the old file's pages into the rebuilt one. The rebuild now rolls the journal
back into the old file before it copies the backup and renames, so the backup
holds the last committed state. A journal left after the database file was
deleted is removed.
