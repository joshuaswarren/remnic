---
"@joshuaswarren/openclaw-engram": patch
"@remnic/core": patch
"@remnic/plugin-openclaw": patch
---

`backup --encrypt` keeps the exact bytes of every file. It read each file as
loose UTF-8, so a SQLite database or any other file that is not text was damaged
in the archive while the backup reported success (#4069). Archives now carry a
checksum per file, and the new `backup-restore` command checks them and restores
into an empty directory. Encrypted backups made before this version still
restore, and the command names the files they damaged. Make a new encrypted
backup after you upgrade.

Stability: stable
