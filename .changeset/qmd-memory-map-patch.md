---
"@remnic/core": patch
"@remnic/cli": patch
---

The shipped QMD 2.9.0 patch set gains `qmd-2.9.0-mmap.patch`. QMD now maps up to 2 GB of its database file into memory, so a vector search no longer copies the vectors in that part through small reads: on a 141,000-document collection the median lex + vec search went from 360 to 265 ms with identical results. `QMD_SQLITE_MMAP_SIZE=0` turns it off, and it is off by default on Windows. A QMD build with only the four older patches now reads as unpatched, so the autopatcher rebuilds it once.

Stability: stable
