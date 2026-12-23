---
"@remnic/core": patch
---

Recall no longer reads the whole memory store to find procedures. Procedure recall now uses the projection's category index and the `procedures/` directory. Rebuilding the verified-rule view reads each rule and source memory once, up to 32 files at a time, and recalls that miss the view together share one build. Both still fall back to a full read when the projection cannot be read. When two procedures match a prompt equally well, the newest one is now listed first instead of whichever the filesystem returned first.

Stability: stable
