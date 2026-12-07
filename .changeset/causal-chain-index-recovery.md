---
"@remnic/core": patch
---
Stability: stable

Causal chain stitching (`cmcEnabled`) no longer loses earlier edges after a
crash or a concurrent stitch. A missing or torn `chain-index.json` used to read
as an empty index, and the next stitch wrote only its new edges back. The index
is now rebuilt from the per-edge files, which are written before the index, and
a directory that cannot be listed fails instead of reading as empty. The index
and edge files are written atomically, and stitches take the shared
cross-process JSON-store lock instead of a per-process queue.
