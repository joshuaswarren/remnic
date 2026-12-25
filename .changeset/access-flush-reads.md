---
"@remnic/core": patch
---

Writing access counts no longer reads every counted memory file twice before the write. The second read of all files at once is gone, so a flush of 100 counts no longer puts 100 file reads into the queue at the same moment while recalls are being answered. The written counts are the same.

Stability: stable
