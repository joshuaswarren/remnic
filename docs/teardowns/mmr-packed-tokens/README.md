# Teardown #6 candidate: do packed token masks always save work in recall MMR?

> Selected 2026-12-30. This is a scaffold, not a published teardown.
> [Teardown index](../../../teardowns/README.md)

| Field | Choice |
| --- | --- |
| Source PR | [#4223](https://github.com/joshuaswarren/remnic/pull/4223), merged 2026-12-27 as [`2e7b87487`](https://github.com/joshuaswarren/remnic/commit/2e7b874877965c761f0f0eb9007d38388ebc6ee7) |
| Kernel | `reorderRecallResultsWithMmr` in [`recall-mmr.ts`](../../../packages/remnic-core/src/recall-mmr.ts), on by default in recall |
| Paper | Carbonell and Goldstein, [The use of MMR, diversity-based reranking for reordering documents and producing summaries](https://doi.org/10.1145/290941.291025) (SIGIR 1998) |
| Baseline | The token sets #4223 replaced, reimplemented in [`bench.mts`](./bench.mts) |
| Target hardware | One CPU process on Node, no GPU |
| Run script | [`run.sh`](./run.sh), which checks its output against [`receipts.log`](./receipts.log) |

## Question

Maximal marginal relevance (MMR) reorders recall results so near-duplicates do not fill
the top. To do that it compares the words of every pair of snippets.

Before #4223, each comparison looked up every word of one snippet in the other's set. Now
each pass numbers its words and stores each snippet as 32-bit masks, so one step can
compare up to 32 words. #4223 reports a 1.87x to 2.00x speedup on synthetic snippets, with
unchanged rankings.

A mask saves work only when a snippet's words have nearby numbers. When they are
scattered, a mask may hold a single word. #4223 varies the number of candidates and the
snippet length, but does not report how much vocabulary its snippets share. How much of
the saving survives when that changes?

## The one ablation

Change only the vocabulary: how many distinct words the snippets draw from. The scaffold
compares 100, 400, 1,600, 6,400 and 25,600, at the two snippet lengths #4223 measured. Each
row covers 20 queries of 40 candidates, the default MMR window.

It counts work instead of timing it:

- `set-probes`: word lookups made by the baseline.
- `merge-steps`: steps through the packed arrays, counted while the production code runs.
- `mask-ands`: steps where both snippets had a mask to compare.
- `identical`: queries where both versions gave the same order and similarity report.
- `head-moves`: top-10 positions MMR changed. Above zero, the ranking check is not vacuous.

## Run it

From the repository root, after `pnpm install`:

```bash
./docs/teardowns/mmr-packed-tokens/run.sh
```

Counts go to stdout and repeat exactly. Timings go to stderr. The script fails when the
benchmark fails or when stdout differs from [`receipts.log`](./receipts.log). CI runs it
twice on every pull request, through
[`check-teardown-scripts.mjs`](../../../scripts/check-teardown-scripts.mjs).

A change to `bench.mts` or to how the kernel compares snippets changes the counts.
Recapture the log in the same pull request:

```bash
./docs/teardowns/mmr-packed-tokens/run.sh > docs/teardowns/mmr-packed-tokens/receipts.log
```

## Pinned output

Merge steps per set probe, from [`receipts.log`](./receipts.log). Lower is better for #4223.

| Words per snippet | 100 | 400 | 1,600 | 6,400 | 25,600 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 50 | 0.09 | 0.18 | **0.28** | 0.18 | 0.09 |
| 140 | 0.05 | 0.10 | 0.21 | **0.26** | 0.14 |

Packed masks took fewer steps in all ten rows, and all 200 queries matched the baseline.
The saving is smallest in the middle, where snippets share a vocabulary but few words. At
the extremes, words are either shared by most snippets or mostly new, and new words get
neighbouring numbers.

A merge step and a set probe do not cost the same, so these ratios are not speedups. They
also leave out the cost of building the masks. The words are random, from one seed per row,
and real snippets are not.

The baseline was checked once against the module from #4223's parent commit, counting its
`Set.has` calls on the same inputs. The probe counts were equal in all ten rows. CI does not
repeat that check, because its checkout has no history.

## Before publishing

- [ ] Run real memory snippets from a public dataset. Word frequency in real text is skewed.
- [ ] Count the work of building the masks, which the set version does not do.
- [ ] Time both versions on an idle machine, with the vocabulary as the only variable.
- [ ] Run several seeds per row.
- [ ] Write the page from [`TEMPLATE.md`](../../../teardowns/TEMPLATE.md), including
      `honest_negative_results`, and add it to the index.
