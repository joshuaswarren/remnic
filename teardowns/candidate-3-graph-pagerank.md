# Candidate for teardown #3: the graph-recall PageRank kernel

> Selected 2026-12-29. This is a spec, not a published teardown.

| Field | Choice |
| --- | --- |
| Kernel | PageRank refinement in graph recall: `refineIndexedCandidateScores` in [`graph-activation-refinement.ts`](https://github.com/joshuaswarren/remnic/blob/main/packages/remnic-core/src/graph-activation-refinement.ts) |
| Prior work | [#4215](https://github.com/joshuaswarren/remnic/pull/4215), a speedup of this kernel, closed unmerged 2026-12-29 |
| Target hardware | x86-64 Linux CPU, one Node process, no GPU |
| Benchmark harness | [`packages/remnic-core/scripts/bench-graph-activation.ts`](https://github.com/joshuaswarren/remnic/blob/main/packages/remnic-core/scripts/bench-graph-activation.ts) |
| Script for the next publish | [`scripts/repro-teardown-3-graph-pagerank.sh`](https://github.com/joshuaswarren/remnic/blob/main/scripts/repro-teardown-3-graph-pagerank.sh) |

## Question

Does #4215 still have anything to speed up? [#4212](https://github.com/joshuaswarren/remnic/pull/4212)
rewrote the same kernel and merged first. At #4215's current head (`517071165`), `graph.ts`
is identical to main, so its [reported speedup](https://github.com/joshuaswarren/remnic/pull/4215)
belongs to an earlier commit, `849a4b719`.

## The one ablation

Swap the kernel's data structure and hold everything else fixed.

- **Variants:** path-keyed Maps (the code before #4212, kept in the harness as `legacy`)
  and flat typed arrays (main, `fast`).
- **Fixed budget:** 8 PageRank iterations, 3 hops, 8 seeds per query. Each run uses 6 hub
  queries and 24 sparse queries.
- **Scales:** 5,000, 10,000 and 20,000 nodes, on the hub graph and the sparse graph.
- **Counted work:** `Map` get, set and has calls added by the PageRank pass, measured as
  the count at 8 iterations minus the count at 0.
- **Gate:** both variants must return identical results, or the harness exits nonzero.
- **Accuracy:** how many of `legacy`'s results `fast` reproduces exactly, plus a SHA-256
  digest of each variant's ranked paths and scores.
- **Time and memory:** median ms and heap bytes allocated, both per query.

**Decision rule:** if `fast` is 0 at every scale, #4215's optimization has nothing left to
remove from recall, and only its tests and harness options are worth keeping.

## Reproduce

```bash
pnpm install --frozen-lockfile
./teardowns/graph-recall-pagerank/run.sh                      # the ablation, checked against the pinned log
./scripts/repro-teardown-3-graph-pagerank.sh --variant=fast   # ablation off: main's kernel alone
```

[`run.sh`](./graph-recall-pagerank/run.sh) runs `scripts/repro-teardown-3-graph-pagerank.sh`
with both variants and fails unless every result matches the pinned log. Only the commit
and Node version may differ. CI runs it twice on every pull request.

`--variant=legacy` runs the old kernel alone. The budget is the same in every mode.

Counts, accuracy and digests go to stdout and repeat exactly. Timing, memory and the CPU
model go to stderr and vary from run to run.

Both raw logs come from one run on a clean tree at `762ee6a5b`; a second run printed
identical stdout:

- [`receipts.log`](./graph-recall-pagerank/receipts.log): stdout, with the counts in the
  table below. All 34,820 results are identical between variants.
- [`timings.log`](./graph-recall-pagerank/timings.log): stderr, with timing and memory.
  CI does not compare these values, because they depend on the host.

| Graph | Nodes | `legacy` | `fast` |
| --- | ---: | ---: | ---: |
| hub | 5,000 | 662,330 | 0 |
| hub | 10,000 | 1,343,330 | 0 |
| hub | 20,000 | 2,705,330 | 0 |
| sparse | 5,000 | 323,210 | 0 |
| sparse | 10,000 | 329,061 | 0 |
| sparse | 20,000 | 331,999 | 0 |

## Limits to carry into the teardown

- Map calls are a proxy for work. They do not count array reads or arithmetic, and they
  do not predict milliseconds.
- Memory is JavaScript heap allocation only. It leaves out typed-array storage, which
  `fast` uses, and it is not peak memory.
- Both graphs are synthetic, and the harness covers graph expansion, not a whole recall.
- The ablation does not run #4215's own `849a4b719` version.

## Why not the other open work

[#4191](https://github.com/joshuaswarren/remnic/pull/4191) was the runner-up. It caches
database query plans rather than changing a compute kernel, and its author lists the
benchmark as not yet run.
