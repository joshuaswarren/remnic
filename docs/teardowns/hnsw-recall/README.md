# Teardown #5: Remnic's HNSW index lost 4 of 4,800 top-8 results

> 2026-12-30 · [Teardown index](../../../teardowns/README.md) · Kernel added in [#3873](https://github.com/joshuaswarren/remnic/pull/3873)

## Claim

By default, Remnic's recall fetches 20 results and keeps 8. With 20,000 OpenAI embeddings
indexed and `embeddingAnnIndexEnabled` on, 600 queries got back 4,796 of their 4,800 true
top-8 results. Across all 20 fetched, they got 11,967 of 12,000, and 30 queries lost at
least one.

In exchange, each search computed 2,756 distances instead of 20,000.

## Scope

The setting is off by default. It replaces the exact scan in Remnic's embedding fallback
with an in-memory HNSW graph
([Malkov and Yashunin](https://arxiv.org/abs/1603.09320)). HNSW proposes candidates, then
Remnic rescores them with the exact cosine.

Remnic's docs said this left the ordering "unchanged". Rescoring does put the candidates
in the right order. It cannot bring back a memory that HNSW never proposed. The
[search code](../../../packages/remnic-core/src/embedding-fallback.ts) falls back to the
exact scan when too few candidates survive the filters, not when a better one was missed.

This teardown measures that loss and corrects both docs pages. It does not change the
index or the setting.

## Audit log (primary sources)

| Source | What to inspect |
| --- | --- |
| [`hnsw-index.ts`](../../../packages/remnic-core/src/hnsw-index.ts) | `HnswIndex.search`, the kernel under test |
| [`embedding-fallback.ts`](../../../packages/remnic-core/src/embedding-fallback.ts) | `searchAnnIndex`, which calls it and rescores |
| [`recall-internal.ts`](../../../packages/remnic-core/src/orchestration/recall-internal.ts) | `computedFetchLimit`, which adds 12 to the 8 results recall keeps |
| [`hnsw-index.test.ts`](../../../packages/remnic-core/src/hnsw-index.test.ts) | The existing recall test: 500 vectors, 32 dimensions |
| [`bench.mts`](bench.mts) | The benchmark |
| [`receipts.log`](receipts.log) | Pinned counts for the uniform and GloVe vectors, checked in CI |
| [`dbpedia-1536d.receipts.log`](dbpedia-1536d.receipts.log) | Counts for the OpenAI vectors, not checked in CI |

## Method

1. Take three sets of vectors:
   - **OpenAI**: the first 20,200 rows of
     [DBpedia entities](https://huggingface.co/datasets/Qdrant/dbpedia-entities-openai3-text-embedding-3-small-1536-100K)
     embedded with `text-embedding-3-small`, Remnic's default OpenAI model, at 1,536
     dimensions.
   - **GloVe**: the first 20,200 words of
     [glove-wiki-gigaword-50](https://github.com/piskvorky/gensim-data), at 50
     dimensions. This set is public domain and small enough to commit, as
     [`glove-50d.i8`](glove-50d.i8).
   - **Uniform**: random 64-dimensional vectors with no structure.
2. For each of three seeds, shuffle the vectors, index the first 1,000, 4,000 or 20,000,
   and use the next 200 as queries. No query is in its own index.
3. Find the true top 20 for each query by scanning every vector with
   [Remnic's own scorer](../../../packages/remnic-core/src/embedding-cosine.ts).
4. Search the HNSW graph the way `searchAnnIndex` does, and count how many of the true
   top 20, and of the true top 8, come back.
5. Repeat step 4 with a different `ef`, the number of candidates HNSW keeps while it
   searches. Nothing else changes. Remnic uses `max(64, limit * 8)`, which is 160 when
   recall fetches 20.

The committed and downloaded vectors are rounded to 8-bit integers. Both the exact scan
and HNSW use the rounded values.

## Receipts

### At the default setting

`ef=160`, 600 queries per row:

| Vectors | Indexed | Lost from the top 8 (of 4,800) | Lost from the top 20 (of 12,000) | Queries that lost any | Distances per query |
| --- | ---: | ---: | ---: | ---: | ---: |
| OpenAI | 1,000 | 0 | 0 | 0 | 948 |
| OpenAI | 4,000 | 0 | 6 | 6 | 1,992 |
| OpenAI | 20,000 | 4 | 33 | 30 | 2,756 |
| GloVe | 1,000 | 0 | 0 | 0 | 834 |
| GloVe | 4,000 | 0 | 1 | 1 | 1,426 |
| GloVe | 20,000 | 1 | 6 | 5 | 1,774 |
| Uniform | 1,000 | 0 | 2 | 2 | 992 |
| Uniform | 4,000 | 5 | 26 | 26 | 2,538 |

"Queries that lost any" counts the top 20. An exact scan computes one distance per indexed
vector. In every set, more vectors meant more losses.

### Fixed-budget ablation

20,000 vectors, same graphs and queries in every row. Only `ef` changes:

| `ef` | OpenAI: lost from top 8 | OpenAI: lost from top 20 | OpenAI: distances | GloVe: lost from top 8 | GloVe: lost from top 20 | GloVe: distances |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 20 | 381 | 1,520 | 571 | 132 | 639 | 402 |
| 40 | 116 | 573 | 941 | 35 | 177 | 638 |
| 80 | 33 | 169 | 1,607 | 11 | 42 | 1,056 |
| 160 (default) | 4 | 33 | 2,756 | 1 | 6 | 1,774 |
| 320 | 3 | 8 | 4,639 | 1 | 2 | 2,972 |
| 640 | 1 | 1 | 7,472 | 0 | 0 | 4,882 |

> **Honest negative result:** a wider search barely helped the results recall keeps.
> Doubling the default to 320 did 68% more work on both sets. It recovered one of the four
> lost OpenAI results and did not recover the lost GloVe one.

## honest_negative_results

- **This does not show that recall answers got worse.** The queries are held-out entries
  from the same datasets, not questions people asked, and no memory store was tested.
- **HNSW saves nothing on a small index.** With 1,000 OpenAI vectors, it computed 948
  distances per query. An exact scan needs 1,000 and misses nothing.
- **The numbers stop at 20,000 vectors.** The kernel was written for indexes of about
  295,000. Losses grew with size here, but nothing measures how far that goes.
- **Only the default limit was tested.** Changing `qmdMaxResults` changes both the number
  fetched and `ef`. Semantic dedup asks for 5 results by default, which gives `ef=64`.
- **Recall can reorder what it fetches.** It boosts and filters the 20 before it keeps 8,
  so a loss from places 9 to 20 can still matter.
- **The seeds are not independent at 20,000.** Each index holds 20,000 of the same 20,200
  vectors in a different order. Mostly the queries change.
- **CI does not check the headline row.** The packed OpenAI vectors are 31 MB and the
  dataset page names no license, so they are not in this repository. CI pins the GloVe
  and uniform counts, and the commands below rebuild the OpenAI ones.
- **There is no speed claim.** The table counts distances. It leaves out the cost of
  building the graph, which the script prints to stderr.
- **Random vectors were a poor stand-in.** At 4,000 vectors, the uniform set lost 26
  results from the top 20 and the OpenAI set lost 6.

## Reproduce

From the repository root, with Node.js 22.13 or later:

```bash
pnpm install --frozen-lockfile
./docs/teardowns/hnsw-recall/run.sh
```

The script reruns the GloVe and uniform counts and compares them with
[`receipts.log`](receipts.log). It exits nonzero and prints the differing lines if any
count changes, or if `glove-50d.i8` is not the pinned file. Only the `git HEAD` line may
differ. It needs no network after the install, and CI runs it with the network cut off.

A change to the kernel can change the counts. Recapture the log in the same pull request.

To rebuild `glove-50d.i8`, download
[the GloVe archive](https://github.com/piskvorky/gensim-data/releases/tag/glove-wiki-gigaword-50)
(MD5 `c289bc5d7f2f02c6dc9f2f9b67641813`), then:

```bash
gunzip -k glove-wiki-gigaword-50.gz
node docs/teardowns/hnsw-recall/pack-vectors.mjs 20200 < glove-wiki-gigaword-50 > glove-50d.i8
```

To rebuild the OpenAI counts, download
[`train-00000-of-00004.parquet`](https://huggingface.co/datasets/Qdrant/dbpedia-entities-openai3-text-embedding-3-small-1536-100K/resolve/0d5fd00fbc5a9c0c836d70cd409f7e461255e572/data/train-00000-of-00004.parquet)
(413 MB, SHA-256 `30d3ef775f4a68c1ce3c9214ced4245a24b66b107eec82e3ad427fdda2d91cc8`).
Save this as `to_text.py`:

```python
import itertools
import pyarrow.parquet as pq

column = "text-embedding-3-small-1536-embedding"
batches = pq.ParquetFile("train-00000-of-00004.parquet").iter_batches(1000, columns=[column])
rows = (row for batch in batches for row in batch.column(0).to_pylist())
for row in itertools.islice(rows, 20200):
    print("row", *row)
```

Then run:

```bash
uv run --no-project --with pyarrow==22.0.0 python to_text.py > dbpedia.txt
node docs/teardowns/hnsw-recall/pack-vectors.mjs 20200 < dbpedia.txt > dbpedia-1536d.i8
node --import tsx docs/teardowns/hnsw-recall/bench.mts dbpedia-1536d.i8 --dim 1536 1000 4000 20000
```

The first line of output is the SHA-256 of the packed file. It must match
[`dbpedia-1536d.receipts.log`](dbpedia-1536d.receipts.log).
