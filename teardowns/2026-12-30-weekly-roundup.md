# Weekly teardown roundup: 2026-12-30

Here are two raw-receipt teardowns from December 30. One covered a rewrite that trimmed the
work and left every result unchanged. The other found that a prompt cache made Gemma 4 quicker,
while stacking the drafting model on top dragged decoding below stock.

## A rewrite cuts the work and keeps every ranking

[Graph-recall PageRank: fewer Map calls, identical rankings](./2026-12-30-graph-recall-pagerank.md)
poses one narrow question. Once [#4212](https://github.com/joshuaswarren/remnic/pull/4212)
rewrote the PageRank step, did anything remain for [#4215](https://github.com/joshuaswarren/remnic/pull/4215)
to strip out of the Map path?

On these inputs, nothing remained. The test ran six queries against a hub graph with 20,000
nodes. Eight PageRank iterations cost 2,705,330 Map calls under the old code and zero under
the new one. On a shared server, the median time to expand the graph dropped from 69.115 ms
to 2.575 ms per query.

The rankings did not change, though. Across two graphs at three sizes each, all 34,820
results matched the old code exactly. Those graphs are synthetic and carry no relevance
labels, so an exact match proves nothing about whether either version surfaced the right
memories. The timings cover graph expansion alone, not a full recall run.

You can reproduce it with `./teardowns/graph-recall-pagerank/run.sh`. That script runs
`scripts/repro-teardown-3-graph-pagerank.sh` and checks the output against the pinned
receipts.

## The cache, not the drafts, earned the speedup

[Sparse KV reuse and DFlash2 on Gemma 4](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/sparse-kv-dflash2/README.md)
puts NeuralSplice next to stock llama.cpp. NeuralSplice reuses a cached prompt prefix and
then drafts tokens with DFlash2.

| Setup | Prefix tokens reused | Speed against stock | Matching outputs |
| --- | ---: | ---: | ---: |
| Newest CI run, cache and DFlash2 | 4,096 of 4,096 | 2.886x | 16 of 16 |
| Newest CI run, cache only | 4,096 of 4,096 | 2.981x | 16 of 16 |
| Small local run, cache and DFlash2 | 256 of 512 | 0.484x | 4 of 4 |

So the cache produced the gain. In that newest run, DFlash2 had 71 of 138 drafts accepted, and
decoding still sat at 0.934x stock. The two CI rows used different prompts, so the small gap
between them does not measure what DFlash2 costs.

Of the five CI runs with DFlash2, three failed. Two produced different output. The third
matched, yet it fell short of the 2x target and accepted no drafts.

The local run evicted half of a 512-token prefix and ran roughly twice as slow as stock. It
used two prompts on one machine, with different hardware from the CI runs, so the distance
from 2.886x down to 0.484x does not measure what eviction costs. All runs were CPU only.

To check the saved receipts, run `./docs/teardowns/sparse-kv-dflash2/run.py`. It does not run
the model. For a fresh local run, follow the `--live` steps in
[the teardown](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/sparse-kv-dflash2/README.md#reproduce).

Has a drafting model ever paid for itself for you on a CPU? Send me the receipts.
