# Teardown #6: packed MMR token masks walk 4.4–4.9× fewer compare steps than the token sets they replaced

> 2026-12-30 · [Teardown index](../../../teardowns/README.md) · Kernel packed in
> [#4223](https://github.com/joshuaswarren/remnic/pull/4223), merged as
> [`2e7b87487`](https://github.com/joshuaswarren/remnic/commit/2e7b874877965c761f0f0eb9007d38388ebc6ee7)

## Claim

Recall's MMR pass once compared every pair of snippets by probing one token set
per word; #4223 stores each snippet as 32-bit masks instead. On real book text,
the packed kernel walks 4.4–4.9× fewer comparison steps than the replaced code
(1,535,924 merge steps against 7,231,865 set probes) and produces the exact same
order and diversity report on all 1,320 measured queries. The saving is stable
across the vocabulary sweep — the work ratio never exceeds 0.28 anywhere — and
the deep dip in the sweep (0.28 at a 1,600-word vocabulary) disappears once
words carry real text frequencies (0.21 and 0.17 at the 1,600-word rows, 0.22
and 0.20 at the 6,400-word rows; 0.20–0.23 including the 16,000-word rows and
real-text windows).

**Result: positive.** On real book text, the MMR pass at
[`becbc8a78`](https://github.com/joshuaswarren/remnic/commit/becbc8a78031eaafe24e42f930db6df6cdd8c4b8)
runs 2.36×–2.54× faster in CPU time than the kernel #4223 replaced. #4223 alone
accounts for 1.67×–1.87×; the rest came with the faster tokenizer in
[#4252](https://github.com/joshuaswarren/remnic/pull/4252).

## Scope

Audited `reorderRecallResultsWithMmr` in
[`recall-mmr.ts`](../../../packages/remnic-core/src/recall-mmr.ts), the
production MMR pass that
[`recall-rerank-coordinator.ts`](../../../packages/remnic-core/src/orchestration/recall-rerank-coordinator.ts)
runs on every recall section, against the token-set comparison it replaced in
#4223. The deliverables are this page, the benchmark
([`bench.mts`](bench.mts) with inputs in [`bench-inputs.mts`](bench-inputs.mts)),
the pinned receipts ([`receipts.log`](receipts.log)), the repro script
([`run.sh`](run.sh)), the CPU timing ([`time.mts`](time.mts)) and its log
([`timings.log`](timings.log)), the real-text corpus
([`corpus-words.txt`](corpus-words.txt) with [`build-corpus.mjs`](build-corpus.mjs)),
and the one-off baseline check ([`check-baseline.mts`](check-baseline.mts)).
The kernel, its configuration, and recall's behavior are unchanged.

Not covered: the whole recall pipeline (rerankers, embeddings, storage), timing
on idle hardware, and memory-store snippets — see
[`honest_negative_results`](#honest_negative_results).

## Audit log (primary sources)

| Source | What to inspect |
| --- | --- |
| [`recall-mmr.ts`](../../../packages/remnic-core/src/recall-mmr.ts) | `reorderRecallResultsWithMmr`, `createSimilarity`, `jaccardSimilarity` — the packed kernel under test |
| [`recall-mmr.ts` at `c1f668919`](https://github.com/joshuaswarren/remnic/blob/c1f6689190672dbca9a41e43b5ea24be0146aee5/packages/remnic-core/src/recall-mmr.ts) | The kernel #4223 replaced; `jaccardSimilarity` walks a `Set` and probes once per token |
| [#4223](https://github.com/joshuaswarren/remnic/pull/4223) | The claim under audit: 1.87×–2.00× on synthetic 40-candidate snippets, unchanged rankings |
| [`bench.mts`](bench.mts) + [`bench-inputs.mts`](bench-inputs.mts) | The benchmark: three snippet sources, the set baseline, the packed-work counter |
| [`receipts.log`](receipts.log) | Pinned counts for all 22 rows, checked in CI |
| [`time.mts`](time.mts) + [`timings.log`](timings.log) | CPU time of both historical kernels and the tested one, from three processes; not checked in CI |
| [`corpus-words.txt`](corpus-words.txt) + [`build-corpus.mjs`](build-corpus.mjs) | The real-text corpus and how it is rebuilt; its SHA-256 is pinned by the first receipt |
| [`check-baseline.mts`](check-baseline.mts) | One-off probe-for-probe check against the pre-#4223 kernel |
| [`run.sh`](run.sh) | Repro entry point; fails unless stdout matches the pin |
| [`teardown-mmr-packed-tokens.test.mjs`](../../../tests/teardown-mmr-packed-tokens.test.mjs) | The drift test: a changed count fails with the differing line |

## Method

1. Build the corpus from a public-domain book: *Moby Dick* (Project Gutenberg
   `pg2701.txt`, SHA-256
   `b5e88b71a1cda068e9ab1d94344c9d932338ba6da1a66def97a1aecd9cfcc87d`),
   stripped to the book body, lowercased, and cut into letter/number runs exactly
   like the kernel's `normalizeTokens`, one word per line:
   219,410 words, 17,144 distinct.
2. Cut snippets three ways, each at the two snippet lengths #4223 measured
   (50 and 140 words):
   - **uniform** — even draws from 100/400/1,600/6,400/25,600 distinct names.
     Vocabulary size is the only variable.
   - **zipf** — draws weighted by the corpus's real word frequencies, restricted
     to its 100/400/1,600/6,400/16,000 most frequent words. Same knob, real skew.
   - **windows** — actual consecutive windows of the book, 17,144-word
     vocabulary, real collocations and repeats.
3. For each of the 22 rows, run 3 seeds × 20 queries of 40 candidates (the
   default MMR window) through two implementations: the packed production
   kernel, and `setBaseline` — the pre-#4223 comparison reimplemented in
   [`bench-inputs.mts`](bench-inputs.mts), counting one probe per token per pair.
4. Count the packed kernel's work by instrumenting `Uint32Array`: each snippet's
   masks are one array of (word index, mask) pairs, so construction counts
   storage (`mask-slots`, two elements per packed word) and element reads count
   merge steps and mask ANDs.
5. Compare the two implementations per query with exact deep equality on the
   full order and the head-10 diversity report.
6. Verify the baseline against the real thing once:
   [`check-baseline.mts`](check-baseline.mts) loads `recall-mmr.ts` at
   `c1f668919` out of git history, instruments its own probe loop, and counts
   the same inputs. See Receipts. Not run in CI — a CI checkout has no history.
7. Pin the counts: `run.sh` reruns the benchmark and fails unless stdout equals
   [`receipts.log`](receipts.log), ignoring only the commit and verdict lines.
   `scripts/check-teardown-scripts.mjs` runs it twice on every pull request.
8. Time the two windows rows with `run.sh --time`, which never counts. It loads
   the kernels at `c1f668919` and `2e7b87487` from git history, checks that
   every version gives the same order and diversity report, then runs 40 rounds
   in rotating order. A speedup is the median of the within-round CPU-time
   ratios. The result is positive if the lower quartile of the tested kernel's
   speedup over the replaced one is above 1 in both rows, negative if the upper
   quartile is below 1 in both, and inconclusive otherwise. That rule was
   written before the first run.

## Receipts

The counts below are verbatim from [`receipts.log`](receipts.log), the pinned
output of `run.sh`. `set-probes` counts the baseline's `Set.has` calls;
`merge-steps` and `mask-ands` count the packed kernel's element reads;
`mask-slots` counts packed storage (two elements per packed word).

### CPU time

Tested commit: `becbc8a78031eaafe24e42f930db6df6cdd8c4b8`. Each cell is the range
of the medians from the three processes in [`timings.log`](timings.log), on the
real-text windows rows with 40 candidates:

| Speedup | 50 words | 140 words |
| --- | ---: | ---: |
| #4223 as merged, over the kernel it replaced | 1.67×–1.76× | 1.75×–1.87× |
| **Tested commit, over the kernel #4223 replaced** | **2.36×–2.37×** | **2.40×–2.54×** |
| Tested commit, over `setBaseline` (same tokenizer) | 2.09×–2.22× | 2.14×–2.31× |

The lowest lower quartile in the bold row is 2.14×, so all three processes print
`verdict: positive`. The tested kernel took 0.66–0.86 ms per query at 50 words
and 1.55–2.16 ms at 140; the replaced one took 1.55–2.04 ms and 4.06–5.17 ms.

### Real book text (windows rows)

| Words per snippet | Set probes | Merge steps | Ratio | Mask ANDs | Packed slots | Identical | Head moved |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 50 | 2,147,935 | 488,888 | 0.23 | 298,484 | 48,216 | 60/60 | 482/600 |
| 140 | 5,083,930 | 1,047,036 | 0.21 | 671,681 | 104,426 | 60/60 | 472/600 |

Arithmetic behind the 140-word row: MMR over 40 candidates compares 780 pairs
per query, the diversity report 90 more, so 52,200 pairs per row — about 97
probes per pair (5,083,930 ÷ 52,200) against about 20 merge steps
(1,047,036 ÷ 52,200). The packed side holds about 21.8 mask words per snippet
(104,426 slots ÷ 2 ÷ 2,400 snippets). That is not 140 tokens packed 32 to a
word: the kernel numbers tokens across the whole pass, so each snippet stores
one entry for every 32-token bucket its roughly 97 distinct words touch, and
first-encounter numbering scatters them over about 22 buckets.

### Fixed-budget ablation

Same seeds, same scales, same two snippet lengths; work counted, not timed. One
row per snippet source.

Uniform — even draws, the controlled sweep:

| Words per snippet | 100 | 400 | 1,600 | 6,400 | 25,600 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 50 | 0.09 | 0.19 | **0.28** | 0.18 | 0.09 |
| 140 | 0.05 | 0.10 | 0.21 | **0.26** | 0.14 |

Zipf — the corpus's real frequencies, top-V words:

| Words per snippet | 100 | 400 | 1,600 | 6,400 | 16,000 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 50 | 0.09 | 0.16 | 0.21 | 0.22 | 0.23 |
| 140 | 0.06 | 0.11 | 0.17 | 0.20 | 0.20 |

Windows — real text, whole-book vocabulary: **0.23** (50 words) and **0.21**
(140 words), from the table above.

> **Honest negative result:** the sweep's worst case is manufactured by uniform
> sampling. With even word draws the ratio peaks at 0.28 (50-word snippets,
> 1,600-word vocabulary) and 0.26 (140-word snippets, 6,400-word vocabulary);
> with real word frequencies those two rows sit at 0.21 and 0.20, and real text
> sits at 0.21–0.23. A benchmark whose snippets share a mid-size vocabulary
> evenly overstates how bad the packed kernel's worst case can get on text.

### Baseline fidelity and parity

`check-baseline.mts` against the pre-#4223 kernel, same 1,320 queries:

- `mmr baseline-check queries=1320 old-probes=84079769 baseline-probes=84079769 mismatches=0`
- Per row, the old kernel's probe counts equal `setBaseline`'s to the digit —
  e.g. the real-text 140-word row: `old-probes=5083930 baseline-probes=5083930
  mismatches=0/60`. This check compares the old kernel with `setBaseline` only;
  the packed kernel's parity with `setBaseline` is the `identical=60/60` line
  on every one of the 22 rows in [`receipts.log`](receipts.log).

The packed kernel also kept the ranking honest: `head-moves` spans 332–511 per
600 head positions across the 22 rows, so MMR reorders a third to most head
slots, and the packed and set implementations still agree exactly about which
ones.

## honest_negative_results

1. **4.4–4.9× fewer steps is not a 4.4–4.9× speedup.** A merge step does more
   work than a hash probe (index compare, popcount, two reads), and every
   version pays tokenization while the packed ones also pay mask building. The
   measured speedup is about half the counted saving.
   - **This page first reported 1.19×–1.69×, and that was wrong.** `bench.mts`
     timed the packed kernel after counting its work through `Uint32Array`
     proxies in the same process, which slowed it for the rest of the run.
     Against `setBaseline`, a process that never used the proxies measured
     2.14×–2.33×; running 60 proxied queries first cut that to 1.20×–1.54×
     (the proxy check in [`timings.log`](timings.log)).
     `bench.mts` no longer times anything.
   - **#4223's synthetic speedups mostly did not carry over to book text.** It
     reported 2.00× at 50 words, and no process here exceeded 1.76×. It reported
     1.87× at 140 words, which one process of three matched.
   - **The `setBaseline` row is not a clean measure of the masks alone.**
     `setBaseline` is a reimplementation that also counts its probes while it is
     timed. The verdict does not use it.
   - **The machine was busy.** It has two cores and its load average was about
     70–90, so the log reports CPU time and quartiles, not wall-clock time.
2. **Real memory snippets were not run.** The corpus is one public-domain
   novel; real recall snippets mix languages, code, titles, and near-duplicate
   documents from many sources. The windows rows model one source's text
   reasonably well; they do not model a memory store.
3. **The synthetic dip does not bound anything on real text.** The uniform
   sweep's 0.28/0.26 peaks sit at vocabularies where even draws make snippets
   share a few words by accident. Zipf draws share frequent words instead, and
   the measured ratio never got worse than 0.23 under skew — but only the
   16,000-word rows exist, because the book has no meaningful 25,600-word
   frequency head. The sweep's top end is synthetic-only.
4. **Mask building is counted as storage, not as operations.** `mask-slots`
   counts what the arrays hold; the Map writes and sort inside the kernel's
   packing are untimed as individual operations (both timings include their own
   build cost, but nothing itemizes it).
5. **The baseline check is a one-off, and CI cannot rerun it.**
   `check-baseline.mts` needs git history; CI checks out one commit. CI does
   rerun the parity check (packed vs `setBaseline`) on every pull request, so a
   baseline that drifts from `c1f668919`'s behavior would need the one-off
   rerun to notice.
6. **Only default settings were measured.** λ 0.7, 40 candidates, head-10
   report. #4223 also checked two alternate settings; nothing here does.
7. **Three seeds per row, aggregated.** The receipts show per-row totals, so
   per-seed spread is invisible; a row with an outlier seed would still print
   one line. The drift test pins the aggregate, not the spread.
8. **CI pins stdout, not time.** `scripts/check-teardown-scripts.mjs` compares
   the two runs' stdout on shared runners. A timing regression in the kernel
   would pass CI; only a count change fails.

## Reproduce

From the repository root, with Node.js 22.13 or later:

```bash
pnpm install --frozen-lockfile
./docs/teardowns/mmr-packed-tokens/run.sh
```

The script reruns all 22 rows and fails unless stdout matches
[`receipts.log`](receipts.log), printing the differing lines. It needs no
network: the corpus is committed, and the first receipt line pins its SHA-256,
so a corrupted `corpus-words.txt` fails the diff too. Only the `git HEAD` and
verdict lines may differ. CI runs it twice on every pull request through
`scripts/check-teardown-scripts.mjs`.

A change to the kernel, the benchmark, or the corpus changes the counts.
Recapture the log in the same pull request:

```bash
./docs/teardowns/mmr-packed-tokens/run.sh > docs/teardowns/mmr-packed-tokens/receipts.log
```

With full history, measure CPU time, which takes about a minute per process:

```bash
./docs/teardowns/mmr-packed-tokens/run.sh --time
```

Or verify the baseline against the kernel #4223 replaced:

```bash
node --import tsx docs/teardowns/mmr-packed-tokens/check-baseline.mts
```

It prints one line per row and exits nonzero on any probe, order, or diversity
mismatch. On a shallow checkout it skips loudly instead of failing.

To rebuild [`corpus-words.txt`](corpus-words.txt), download
[`pg2701.txt`](https://www.gutenberg.org/cache/epub/2701/pg2701.txt) (SHA-256
`b5e88b71a1cda068e9ab1d94344c9d932338ba6da1a66def97a1aecd9cfcc87d`), then:

```bash
node docs/teardowns/mmr-packed-tokens/build-corpus.mjs < pg2701.txt > docs/teardowns/mmr-packed-tokens/corpus-words.txt
```

The corpus receipt line must still match [`receipts.log`](receipts.log).
