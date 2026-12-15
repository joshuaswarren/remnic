---
"@remnic/core": patch
---

Bound the cold entity-scan read batch at 200 (a wider batch can exceed a low process fd limit and drop entries mid-scan), and abort `readAllEntityFiles` on EMFILE/ENFILE so a dropped entity is never cached as a complete scan. Adds read-path containment tests for `readStoreFileBuffer` (outside-entities passthrough, replaced entities dir, symlinked dir and planted symlink targets refused). The per-memoryDir realpath caching originally in this change already shipped via the scan-seeded root cache on main.

Stability: stable
