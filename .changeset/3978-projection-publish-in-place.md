---
"@remnic/core": patch
---

The memory projection now runs in SQLite's WAL mode, so recall and other reads no longer wait while another process writes to it. Before, one locked write could freeze the daemon for as long as it ran.

A rebuild now copies the new projection into the existing file in one transaction instead of replacing the file. A connection that is open during a rebuild can no longer write to the old file or damage the new one. A rebuild that finds the projection locked for 30 seconds fails, keeps the old projection, and is tried again later.

**When you update, stop all Remnic processes before you start the first one with the new version.** Restarting them one after the other is not enough: an older process that rebuilds the projection still replaces the file, and that can damage it while a newer process has it open.

An existing projection normally changes to WAL mode at its first rebuild. It takes one more rebuild when its page size was changed, and it stays in the older mode on a file system without shared memory. In the older mode a write can still hold up reads.

Stability: stable
