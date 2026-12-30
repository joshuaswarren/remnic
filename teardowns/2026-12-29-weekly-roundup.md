# Weekly teardown roundup: 2026-12-29

Two sets of raw receipts this week. One optimization turned out to have nothing left to
speed up. One benchmark beat its speed target and still failed, because the output changed.

| Breakdown | Status | Raw receipts |
| --- | --- | --- |
| Graph-recall PageRank | Ablation complete, full teardown not published yet | [graph-recall-pagerank/](https://github.com/joshuaswarren/remnic/tree/main/teardowns/graph-recall-pagerank) |
| Sparse KV + DFlash2 | **FAIL** on both model families that finished | [sparse-kv-dflash2/](https://github.com/joshuaswarren/remnic/tree/main/teardowns/sparse-kv-dflash2) |

## Graph-recall PageRank

The question was whether [#4215](https://github.com/joshuaswarren/remnic/pull/4215) still had
anything to speed up after [#4212](https://github.com/joshuaswarren/remnic/pull/4212) rewrote
the same kernel.

**Fixed-budget ablation:** 8 iterations, 3 hops and 8 seeds per query. Only the data structure
changes. The old kernel uses Maps keyed by path, and the current one uses flat typed arrays.
The table shows the 20,000-node graphs.

| Metric | Graph | Old kernel | Current kernel |
| --- | --- | ---: | ---: |
| Map operations | hub | 2,705,330 | 0 |
| Map operations | sparse | 331,999 | 0 |
| Median ms per query | hub | 74.747 | 2.771 |
| Median ms per query | sparse | 2.128 | 0.160 |

All 34,820 results across the three graph sizes are identical between the two kernels. The
times come from one AMD FX-8370 machine and will vary on yours. The counts repeat exactly.

**Negative finding:** the current kernel already does zero Map operations at every size, so
#4215 had none left to remove. It was closed unmerged. The ablation did not run #4215's own
earlier version, so it does not confirm or refute the speedup that PR reported.

Both graphs are synthetic, and this measures graph expansion, not a whole recall. The
[spec page](./candidate-3-graph-pagerank.md) has every size and the rest of the limits. To rerun
it, use `scripts/repro-teardown-3-graph-pagerank.sh`.

## Sparse KV + DFlash2

This one asks whether NeuralSplice can reuse a cached prompt prefix and draft with DFlash2 in
the same request, at 2x a stock server or better, with exactly the same tokens.

**Fixed budget:** four prompts per model, each a 4,096-token shared prefix plus a 256-token
suffix, with 64 generated tokens. Each arm runs every prompt four times, which makes 16 pairs.
It all ran on a hosted CPU.

| Metric | Gemma 4 E2B | LFM3 1.7B | Needed to pass |
| --- | ---: | ---: | ---: |
| Speedup, prompt tokens included | 2.89x | 7.28x | 2x |
| Pairs with identical output | 12 of 16 | 0 of 16 | 16 of 16 |
| Drafts accepted | 3 of 54 | 41 of 60 | at least 1 |
| Decode-only speed against stock | 0.94x | 0.95x | reported only |

**Negative findings:**

- The output changed. One of Gemma's four prompts gave a different answer every time, and all
  four of LFM3's did. Both runs fail whatever their speed.
- Decoding was slightly slower than stock on both models, even with 41 of 60 drafts accepted on
  LFM3. The gain came from skipping the shared prefix.
- The speedup depends on the setup. An earlier Gemma run with 128-token answers measured 2.21x,
  and it failed too.
- The runs used `sparsity` 0.0. They reused the whole prefix and never tested sparse KV.
- This is not an ablation. No arm runs the same path without DFlash2.
- The Qwen3 job was cancelled before it wrote a report, and nothing ran on a GPU.

The [receipts page](./sparse-kv-dflash2/README.md) has the raw reports and CI runs. The
benchmark is still open in
[neuralsplice #625](https://github.com/joshuaswarren/neuralsplice/pull/625).
