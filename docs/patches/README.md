# QMD patches

## Current: v2.9.0

The supported install is tag `v2.9.0` =
`aa247d0ee2e5dc3b83e1270714c0f06ca94e2514` of tobi/qmd plus these patches.
Apply all five, in any order — they touch disjoint regions:

- `qmd-2.9.0-stdio-stdout.patch` — keep JSON-RPC on stdout while llama
  initializes (#971). A chunk that starts with `{"jsonrpc":` stays on the
  real stdout; native progress still goes to stderr.
- `qmd-2.9.0-vram-padding.patch` — `QMD_VRAM_PADDING_MB` reaches
  node-llama-cpp 3.22.3's `getLlama({ vramPadding })`, and `qmd doctor`
  lists the variable. Invalid values warn and fall back to the default.
- `qmd-2.9.0-mcp-cancel.patch` — score rerank documents with `rank()` on a
  shared cursor so an MCP cancel stops between documents instead of waiting
  for a `rankAll()` chunk. Throws `AbortError` without returning a partial
  ranking. Also updates `test/llm.test.ts`: the rerank-dedup and
  fewer-active-contexts tests mocked `rankAll`, so they now mock `rank()`
  and still require each distinct text scored once and both active contexts
  taking work.
- `qmd-2.9.0-search-plan.patch` — a collection-scoped word search looks up its matches
  instead of walking every document in the collection; result metadata is
  looked up by collection and path instead of a joined string; context for a
  `qmd://` path no longer loads every collection; a local-model vector search no
  longer reads every vector row, three times, to rule out remote embeddings when
  the index holds none. Same rows, same order. On a 141,000-document collection
  the median word search went from 479 to 21 ms, and a word + vector search from 1749 to 435 ms.
  Adds `test/search-query-plans.test.ts`.
- `qmd-2.9.0-mmap.patch` — QMD maps the database file into memory, so a vector
  search no longer copies every vector through 4 KB reads. Same rows, same scores.
  On a 141,000-document collection the median lex + vec search went from 360 to
  265 ms. `QMD_SQLITE_MMAP_SIZE=0` turns it off. Adds `test/sqlite-mmap.test.ts`.

Install, backup, and rollback steps are in `docs/qmd-2.9.0.md`.

The same five files are mirrored at `packages/remnic-core/patches/` —
that copy ships inside `@remnic/core` and is what the autopatcher
(`openclaw engram qmd patch`, doctor, setup, postinstall) applies. Keep
the two directories byte-identical when a patch changes.

## Previous: 2.8.3 pin

The 2.8.3-era install was commit
`93d211f9ef4a869a9aed0d075ca767dda552627f` (package version 2.8.3) plus
`qmd-2.8.3-mcp-cancel.patch`, `qmd-2.8.3-stdio-stdout.patch`, and
`qmd-2.8.3-rerank-mocks.patch` (tests only). Those patches do not apply to
v2.9.0 — upstream grew its own abort plumbing and the reranker body changed.
The 2.8.3 install guide remains at `docs/qmd-2.8.3.md` for hosts still on
that pin.

`qmd-2.5.3-mcp-cancel.patch` and `qmd-2.5.3-vec0-repack.patch` apply only to
tag `v2.5.3`. They are the measurement base for the unpartitioned repack
bench. Do not install them. The production repack is upstream's partitioned
`qmd cleanup`.
