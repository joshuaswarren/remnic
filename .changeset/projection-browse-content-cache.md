---
"@remnic/core": patch
---

LRU content cache for the projection-browse query fallback: `readProjectedMemoryBrowse`'s query branch `readFileSync`s every `memory_current` row whose projected fields miss the term — and paid a full disk read plus `toLowerCase` per candidate per QUERY, so a page-turn or a refined/repeated query re-read the whole corpus. New `memory-projection-content-cache.ts` serves the lowercased body from an mtime+size-verified LRU map (byte-budgeted, stat on every hit so edits and rewrites are never served stale); misses cost the same one read plus one stat as before. Measured on a 500-file corpus with 400-word bodies (matched ABBA, `scripts/bench-projection-browse-content.ts`): 28.9ms → 20.8ms per query (~1.4x), i.e. a 5-page turn drops from ~144ms to ~112ms; results are byte-identical (parity gate inside the bench, plus cold↔warm and rewrite-invalidation tests).

Stability: stable
