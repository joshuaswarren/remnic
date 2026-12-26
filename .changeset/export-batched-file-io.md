---
"@remnic/core": patch
---

Batched per-file I/O in the memory exporters: `exportJsonBundle`, `exportMarkdownBundle`, and `exportSqlite` each awaited every file's read one at a time — N serialized I/O round-trips for an N-file corpus (and the Markdown path read every file twice: once for the copy and once inside `sha256File`). All three now resolve eligibility up front and run the per-file work through the existing order-preserving `mapInBatches` helper (50-wide batches); the Markdown path hashes the buffer it already read instead of re-reading. Output is byte-identical: `mapInBatches` preserves order so records, manifest entries, and sqlite rows land exactly where the serialized loops put them. Measured on a 2000-file corpus (matched ABBA, `scripts/bench-export-batched.ts`, byte-parity gates inside): JSON bundle 1072ms → 208ms (5.17x); Markdown bundle 2108ms → 260ms (8.11x). Parity tests in `transfer/export-parallel.test.ts` embed the verbatim old loops and assert deep-equal records/manifest/copies for all three exporters.

Stability: stable
