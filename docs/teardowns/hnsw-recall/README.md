# Teardown #5 candidate: does Remnic's HNSW index miss true top-10 memories?

> Selected 2026-12-30. This is a scaffold, not a published teardown.
> [Teardown index](../../../teardowns/README.md)

| Field | Choice |
| --- | --- |
| Kernel | `HnswIndex.search` in [`hnsw-index.ts`](../../../packages/remnic-core/src/hnsw-index.ts), added in [#3873](https://github.com/joshuaswarren/remnic/pull/3873) |
| Paper | Malkov and Yashunin, [Efficient and robust approximate nearest neighbor search using Hierarchical Navigable Small World graphs](https://arxiv.org/abs/1603.09320) |
| Baseline | Exact scan with the production scorer, [`embedding-cosine.ts`](../../../packages/remnic-core/src/embedding-cosine.ts) |
| Target hardware | One CPU process on Node, no GPU |
| Run script | [`run.sh`](./run.sh), which runs [`bench.mts`](./bench.mts) and checks its counts against [`receipts.log`](./receipts.log) |

## Question

With `embeddingAnnIndexEnabled` on, how many of the exact top 10 results does recall
lose, and how does that change as the index grows? The setting is off by default.

The [config reference](../../config-reference.md) says "candidates are rescored exactly so
ordering is unchanged". Rescoring orders the candidates HNSW returned. It cannot restore a
memory HNSW never returned. The
[search code](../../../packages/remnic-core/src/embedding-fallback.ts) falls back to the
exact scan when too few candidates survive, not when a better one was missed.

The [existing recall test](../../../packages/remnic-core/src/hnsw-index.test.ts) covers 500
vectors with 32 dimensions.

## The one ablation

Change only `ef`, the number of candidates kept during the search. Production uses
`max(64, limit * 8)`, which is 80 for a top 10. The scaffold compares 10, 20, 40, 80 and
160 with the same graph, vectors and queries.

It counts results instead of timing them:

- `found`: exact top-10 results that HNSW also returned, out of 500.
- `complete-queries`: queries that lost nothing, out of 50.

## Run it

From the repository root, after `pnpm install`:

```bash
./docs/teardowns/hnsw-recall/run.sh
```

Counts go to stdout and repeat exactly. Timings go to stderr. The script fails when the
benchmark fails, and when its counts differ from [`receipts.log`](./receipts.log), the
pinned log. CI runs it twice on every pull request. To try other sizes, call
[`bench.mts`](./bench.mts) directly:
`node --import tsx docs/teardowns/hnsw-recall/bench.mts 20000`.

A change to `bench.mts` or to the kernel changes the counts. Recapture the log in the same
pull request.

## Pinned output

[`receipts.log`](./receipts.log) is the script's stdout, captured twice with identical
output. Its `git HEAD` line names the commit whose `bench.mts` produced the counts, and
`run.sh` leaves that line out of the comparison, so the pin holds on any commit. At the
production width, `ef=80`, it shows:

| Vectors | Count | `found` | `complete-queries` |
| --- | ---: | ---: | ---: |
| uniform | 1,000 | 499/500 | 49/50 |
| uniform | 4,000 | 491/500 | 41/50 |
| clustered | 1,000 | 500/500 | 50/50 |
| clustered | 4,000 | 500/500 | 50/50 |

These are synthetic 64-dimensional vectors from one seed per size. They show that the
script can detect a loss. They do not show how often real recall loses a memory.

## Before publishing

- [ ] Run real embeddings from a public dataset at their native dimension.
- [ ] Run at least 20,000 vectors, and several seeds per size.
- [ ] Count distance calculations per query, so each `ef` has a cost beside its recall.
- [ ] Write the page from [`TEMPLATE.md`](../../../teardowns/TEMPLATE.md), including
      `honest_negative_results`, and add it to the index.

## Why not the other open work

[#4278](https://github.com/joshuaswarren/remnic/pull/4278) speeds up the exact scan used as
the baseline here. It is still open, so its code can change before it merges.
