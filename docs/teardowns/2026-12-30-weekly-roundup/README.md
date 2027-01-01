# Weekly teardown roundup: 2026-12-30

Entry page only. The full roundup, with its limits and negative results, is
[`teardowns/2026-12-30-weekly-roundup.md`](../../../teardowns/2026-12-30-weekly-roundup.md),
which is also what the [public teardown site](https://joshuaswarren.github.io/remnic/teardowns/) serves.

- Graph-recall PageRank: the rewrite took Map calls from 2,705,330 to zero on a hub graph with
  20,000 nodes. Across two graphs at three sizes each, all 34,820 results matched the old code.
  The graphs are synthetic, so this says nothing about whether recall found the right memories.
- Sparse KV + DFlash2: the prompt cache produced the speedup, and decoding with DFlash2 ran
  at 0.934x stock in the newest CI run. Three of the five CI runs with DFlash2 failed.

## Pinned receipts

Every link below names a fixed commit, so later edits to either teardown do not change what this
roundup cites. All but one use [`3adae940d`](https://github.com/joshuaswarren/remnic/commit/3adae940d327941baadbca85f46676ab45be68f4).
The original PageRank timing log is no longer on `main`, so its link uses the commit that added it.

| What | Where |
| --- | --- |
| Roundup text | [2026-12-30-weekly-roundup.md](https://github.com/joshuaswarren/remnic/blob/3adae940d327941baadbca85f46676ab45be68f4/teardowns/2026-12-30-weekly-roundup.md) |
| PageRank Map calls and matching results | [receipts.log](https://github.com/joshuaswarren/remnic/blob/3adae940d327941baadbca85f46676ab45be68f4/teardowns/graph-recall-pagerank/receipts.log) |
| PageRank timings cited in the roundup, 69.115 ms to 2.575 ms | [original timing log](https://github.com/joshuaswarren/remnic/blob/762ee6a5b615c00852e2cf93cf661c38d321ebf3/teardowns/candidate-3-graph-pagerank.timings.log) |
| PageRank timings from a later rerun, 74.747 ms to 2.771 ms | [timings.log](https://github.com/joshuaswarren/remnic/blob/3adae940d327941baadbca85f46676ab45be68f4/teardowns/graph-recall-pagerank/timings.log) |
| Newest CI run, cache and DFlash2, 2.886x | [52682493668-combined.json](https://github.com/joshuaswarren/remnic/blob/3adae940d327941baadbca85f46676ab45be68f4/docs/teardowns/sparse-kv-dflash2/upstream/52682493668-combined.json) |
| Newest CI run, cache only, 2.981x | [52682493668-lease-only.json](https://github.com/joshuaswarren/remnic/blob/3adae940d327941baadbca85f46676ab45be68f4/docs/teardowns/sparse-kv-dflash2/upstream/52682493668-lease-only.json) |
| Small local run, 0.484x | [receipt.json](https://github.com/joshuaswarren/remnic/blob/3adae940d327941baadbca85f46676ab45be68f4/docs/teardowns/sparse-kv-dflash2/receipt.json) |
| All five DFlash2 CI runs, including the three failures | [receipts.log](https://github.com/joshuaswarren/remnic/blob/3adae940d327941baadbca85f46676ab45be68f4/docs/teardowns/sparse-kv-dflash2/receipts.log) |

[SHA256SUMS](./SHA256SUMS) holds the hash of each file above that is still on `main`. It also
covers both teardown pages, the other saved CI reports, the CI worker log excerpts and the
sparse KV teardown's own hash list.

## Check the receipts

Run these from the root of a Remnic checkout, after `pnpm install`. The last command needs
Python 3.11 or newer as `python3`. No GPU or model is needed:

```bash
sha256sum -c docs/teardowns/2026-12-30-weekly-roundup/SHA256SUMS
./teardowns/graph-recall-pagerank/run.sh
./docs/teardowns/sparse-kv-dflash2/run.py
```

A hash mismatch on a later checkout means the file changed after this roundup. The links above
still show the version it cites.
