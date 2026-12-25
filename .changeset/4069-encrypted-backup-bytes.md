---
"@joshuaswarren/openclaw-engram": patch
"@remnic/core": patch
"@remnic/plugin-openclaw": patch
---

`backup --encrypt` keeps the exact bytes of the files it includes. It read each
file as loose UTF-8, so a SQLite database or any other file that is not text was
damaged in the archive while the backup reported success (#4069). SQLite
databases are now captured as a consistent snapshot, also while they are in use.
Archives carry a checksum per file, and the new `backup-restore` command checks
them and restores into an empty directory.

A backup still leaves out `.secure-store/` and, without `--include-transcripts`,
the transcripts. Memory files that are encrypted at rest need a separate copy of
`.secure-store/header.json`.

Encrypted backups made before this version still restore. If the command finds
files that are possibly damaged, it lists them and exits with code 1. Make a new
encrypted backup after you upgrade.

Encrypted backups and capsule exports now fail when the secure-store header is
missing or does not match the unlocked key. Before, they reported success but
the passphrase could not open the archive. A refused encrypted export no longer
deletes an earlier unencrypted capsule of the same name.

Stability: stable
