---
"@remnic/core": patch
---

The memory projection now runs in SQLite's WAL mode, so recall and other reads no longer wait while another process writes to it. Before, one locked write could freeze the daemon for as long as it ran.

A rebuild now copies the new projection into the existing file in one transaction instead of replacing the file. A connection that is open during a rebuild can no longer write to the old file or damage the new one. A rebuild that finds the projection locked for 30 seconds fails, keeps the old projection, and is tried again later.

An existing projection changes to WAL mode at its first rebuild. Restart every Remnic process after this update: an older process that rebuilds the projection still replaces the file, which is not safe while newer processes have it open.

Stability: stable
