# Teardown #3 — Graph-recall PageRank: fewer Map calls, identical rankings

> Published 2026-12-30 as a [raw-receipt teardown](./README.md).
> [Raw counts and digests](https://raw.githubusercontent.com/joshuaswarren/remnic/762ee6a5b615c00852e2cf93cf661c38d321ebf3/teardowns/candidate-3-graph-pagerank.receipts.log) ·
> [Timing and heap allocation](https://raw.githubusercontent.com/joshuaswarren/remnic/762ee6a5b615c00852e2cf93cf661c38d321ebf3/teardowns/candidate-3-graph-pagerank.timings.log) ·
> [Reproduce](#reproduce)

## Claim

On six queries over a 20,000-node hub graph, eight PageRank iterations added
**2,705,330 Map calls** with the old implementation and **zero** with the indexed one.
The rewrite showed **no accuracy gain**: across two synthetic graphs at three sizes,
all **34,820 ranked results** matched the old implementation exactly.

## Scope

Graph recall starts with seed nodes, follows links to find candidates, then uses
PageRank to refine their scores. [PR #4212](https://github.com/joshuaswarren/remnic/pull/4212)
replaced path-keyed lookups in that last step with integer indices into flat arrays.
Did another proposed optimization, [#4215](https://github.com/joshuaswarren/remnic/pull/4215),
still have Map lookups to remove from the warm refinement pass?

This audit covers graph expansion in memory, not a full recall request. Both
implementations run PageRank. The ablation changes **how** they compute it, not
whether they use it.

## Audit log (primary sources)

| Source | What to inspect |
| --- | --- |
| [Indexed refinement](https://github.com/joshuaswarren/remnic/blob/762ee6a5b615c00852e2cf93cf661c38d321ebf3/packages/remnic-core/src/graph-activation-refinement.ts#L75) | `refineIndexedCandidateScores` builds a row of outgoing weights for each candidate and reuses it across iterations. |
| [Benchmark harness](https://github.com/joshuaswarren/remnic/blob/762ee6a5b615c00852e2cf93cf661c38d321ebf3/packages/remnic-core/scripts/bench-graph-activation.ts#L567-L652) | The `legacy` baseline, `fast` implementation, query batches and measurement code. |
| [PR #4274](https://github.com/joshuaswarren/remnic/pull/4274) | Added the `--variant` switch and reported exact matches, result digests and heap measurements. The two raw links above pin its merge commit, `762ee6a5b`. |
| [PR #4273](https://github.com/joshuaswarren/remnic/pull/4273) | Re-ran the benchmark at `762ee6a5b` and added the [one-command check](./graph-recall-pagerank/run.sh). |

## Method

1. Build a hub graph with shared entity nodes and a sparse graph with time links and
   regularly spaced entity links. At each of 5,000, 10,000 and 20,000 nodes, run the same
   six hub queries and 24 sparse queries through both implementations. Each query starts
   with eight seeds and traverses up to three hops.
2. Warm the graph, then count `Map.get`, `Map.set` and `Map.has` calls for each batch.
   Subtract the count at **zero** PageRank iterations from the count at **eight**. This
   isolates the extra calls associated with refinement.
3. Compare the results at eight iterations, position by position. The `accuracy` line
   counts exact matches. Each `results-sha256` line also gives a digest of the ordered
   path and score pairs for each implementation.
4. Measure warm expansion separately. The timing receipt is the median of three batch
   times divided by queries per batch. The heap receipt estimates allocation in a
   separate batch, adding back bytes freed by garbage collection.

## Receipts

### Fixed-budget ablation

[Additional Map calls per batch](https://raw.githubusercontent.com/joshuaswarren/remnic/762ee6a5b615c00852e2cf93cf661c38d321ebf3/teardowns/candidate-3-graph-pagerank.receipts.log),
not per query. Compare variants within a graph: the sparse batch has four times as many
queries as the hub batch.

| Variant | Graph | 5,000 nodes | 10,000 nodes | 20,000 nodes | 20k / 5k |
| --- | --- | ---: | ---: | ---: | ---: |
| `legacy` | hub | 662,330 | 1,343,330 | 2,705,330 | 4.08× |
| `fast` | hub | 0 | 0 | 0 | undefined (0/0) |
| `legacy` | sparse | 323,210 | 329,061 | 331,999 | 1.03× |
| `fast` | sparse | 0 | 0 | 0 | undefined (0/0) |

> **Honest negative result:** The indexed implementation changed no rankings or scores.
> On these inputs, it also left no extra Map calls for #4215 to eliminate.

### What the harness calls accuracy

[Exact matches against `legacy`](./graph-recall-pagerank/receipts.log) out of all results
returned, not questions answered correctly:

| Graph | 5,000 nodes | 10,000 nodes | 20,000 nodes |
| --- | ---: | ---: | ---: |
| hub | 3,084 / 3,084 | 6,084 / 6,084 | 12,084 / 12,084 |
| sparse | 4,461 / 4,461 | 4,535 / 4,535 | 4,572 / 4,572 |

All six pairs of digests match. For example, the largest hub batch reports:

```text
[receipt] accuracy corpus=hub nodes=20000 queries=6 results=12084 identical=12084
```

### Time and heap on the 20,000-node hub graph

The [original #4274 timing log](https://raw.githubusercontent.com/joshuaswarren/remnic/762ee6a5b615c00852e2cf93cf661c38d321ebf3/teardowns/candidate-3-graph-pagerank.timings.log)
records this run on a shared AMD EPYC 7443P:

| Per query | `legacy` | `fast` |
| --- | ---: | ---: |
| Median warm expansion (ms) | 69.115 | 2.575 |
| JavaScript heap allocated (bytes) | 57,950,960 | 954,428 |

The stdout log in #4274 identifies the original capture as `64ca90104`.
The [rerun at the merge commit](./graph-recall-pagerank/timings.log) reproduced the
counts and digests, not the wall times or heap figures.

## honest_negative_results

1. **No accuracy gain or regression observed.** The 34,820 results are from 90 synthetic
   queries. Agreement with the baseline cannot tell us whether either implementation
   retrieved relevant memories. There are no relevance labels here, and the
   zero-iteration control measures work only.
2. **Zero extra Map calls does not mean zero work.** Array reads and arithmetic are
   outside the counter. #4215 closed unmerged; the benchmark does not run its earlier
   patch or measure an incremental speedup from it.
3. **No end-to-end speed or total-memory claim.** The times cover warm expansion, not
   just PageRank. The heap estimate excludes typed-array backing storage used by `fast`
   and is not peak memory.

## Reproduce

From the root of a Remnic checkout with Bash, Git, Node.js 22.13+ and dependencies
installed (`pnpm install --frozen-lockfile`), run:

```bash
./teardowns/graph-recall-pagerank/run.sh
```

The wrapper runs both implementations and checks stdout against
[the pinned receipts](./graph-recall-pagerank/receipts.log), ignoring only the Git and
Node version lines. It exits nonzero on a mismatch or a skipped ablation (for example,
missing `tsx`). Timing and memory go to stderr and can vary.

At the [#4274 revision](https://github.com/joshuaswarren/remnic/blob/762ee6a5b615c00852e2cf93cf661c38d321ebf3/scripts/repro-teardown-3-graph-pagerank.sh),
before the wrapper existed, the equivalent benchmark command is
`./scripts/repro-teardown-3-graph-pagerank.sh --variant=both`. To inspect one
implementation, use `--variant=legacy` or `--variant=fast` instead. Neither
single-variant run makes an accuracy comparison.
