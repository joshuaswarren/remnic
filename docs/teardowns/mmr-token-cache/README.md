# Teardown #9: at default settings, half of packed MMR's speedup came from caching

> 2026-12-30 · [Teardown index](../../../teardowns/README.md) · Kernel added in [#4223](https://github.com/joshuaswarren/remnic/pull/4223)

## Claim

#4223 made Remnic's MMR pass 1.64x to 1.80x faster on real chat snippets, at the 20 results
recall asks search for by default. It made two changes, and each did about half of that:

- **Caching each snippet's tokens for the whole pass:** 1.30x to 1.34x.
- **Comparing packed token masks instead of token sets:** a further 1.25x to 1.33x.

With only two results, the masks made the pass 7% to 14% slower than caching alone.

## Scope

Maximal marginal relevance (MMR,
[Carbonell and Goldstein, 1998](https://doi.org/10.1145/290941.291025)) reorders recall
results so near-duplicates do not fill the top. To do that, it compares the words of every
pair of snippets. It is on by default.

#4223 is titled "speed up MMR with packed token sets" and reports 1.87x to 2.00x on
synthetic snippets. Its diff does two things that matter here:

1. It numbers the words in a pass and stores each snippet as 32-bit masks, so one step can
   compare up to 32 words.
2. It shares one token cache between the reordering and the diversity report that follows.
   Before, the report tokenized the top results a second time.

It also stops comparing once enough results are picked. Recall keeps every result it
reorders, so nothing is left to skip: removing that line changes none of the counts below.

[Teardown #6](../mmr-packed-tokens/README.md) compares the masks with the sets they replaced,
on 40 candidates. This one measures the two changes separately, on 2 to 40 results. It does
not change the kernel.

## Audit log (primary sources)

| Source | What to inspect |
| --- | --- |
| [`959b983`](https://github.com/joshuaswarren/remnic/blob/959b9839f719ed8f7884da891f2e447c4311206d/packages/remnic-core/src/recall-mmr.ts) | The kernel before #4223 |
| [`2e7b874`](https://github.com/joshuaswarren/remnic/blob/2e7b874877965c761f0f0eb9007d38388ebc6ee7/packages/remnic-core/src/recall-mmr.ts) | The kernel after #4223 |
| [`recall-internal.ts`](../../../packages/remnic-core/src/orchestration/recall-internal.ts) | `computedFetchLimit`, which adds 12 to the 8 results recall keeps |
| [`run.sh`](run.sh) | Loads both kernels by commit, checks their hashes and compares the counts |
| [`bench.mts`](bench.mts) | The benchmark |
| [`receipts.log`](receipts.log) | Pinned counts, checked in CI |
| [`timings.log`](timings.log) | CPU times from six processes on the original text and three on the numbered words, not checked in CI |

## Method

1. Take every fifth question of
   [LongMemEval-S](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) (MIT
   license), 100 in all. Rank the turns of its chat history with BM25 and keep the best 40.
   Cut each turn to 400 characters, as Remnic's fallback searches do.
2. Load the kernel from both pinned commits and build two more versions from their source:

   | Version | Token cache | Comparison |
   | --- | --- | --- |
   | `before` | Rebuilt for the report | Sets |
   | `no-masks` | Shared | Sets: #4223 with the two old comparison functions put back |
   | `one-word-masks` | Shared | Masks that hold one word each |
   | `after` | Shared | Masks that hold up to 32 words |

3. Run each version on the best 2, 3, 5, 10, 20 and 40 results. Check that the order and
   the diversity report match `before`.
4. Count the work: every `Map` and `Set` lookup or insert in the pass, plus every step
   through the packed arrays.
5. In separate processes, time the versions in alternating order for 40 rounds. Each
   speedup is the median of the per-round ratios.
6. Repeat the counts on random snippets that draw from 100 to 25,600 distinct words, with
   five seeds per row. #4223 did not report how much vocabulary its snippets shared.

[`snippets.txt`](snippets.txt) holds the real snippets with each word replaced by a number.
The counts are the same as on the original text.

## Receipts

### CPU time

Speedup over `before`, as the range of the six original-text processes in
[`timings.log`](timings.log). They ran in two sessions of three:

| Results | Caching alone (`no-masks`) | Caching and masks (`after`) | Added by the masks |
| ---: | ---: | ---: | ---: |
| 2 | 1.82x–1.91x | 1.56x–1.77x | 0.86x–0.93x |
| 3 | 1.78x–1.90x | 1.70x–1.80x | 0.91x–0.98x |
| 5 | 1.69x–1.81x | 1.67x–1.99x | 0.99x–1.08x |
| 10 | 1.56x–1.63x | 1.93x–2.18x | 1.23x–1.37x |
| **20 (default)** | **1.30x–1.34x** | **1.64x–1.80x** | **1.25x–1.33x** |
| 40 | 1.14x–1.15x | 1.57x–1.74x | 1.35x–1.52x |

"Added by the masks" compares `after` with `no-masks` directly. Below 1x, the masks cost
time.

### Fixed-budget ablation

The same 100 questions in every column. Each cell is the work a version did, relative to
`no-masks`:

| Version | 2 results | 3 | 5 | 10 | 20 (default) | 40 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `before` | 1.44 | 1.29 | 1.17 | 1.09 | 1.05 | 1.02 |
| `no-masks` | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 |
| `one-word-masks` | 2.66 | 2.08 | 1.68 | 1.44 | 1.47 | 1.45 |
| `after` | **1.84** | **1.21** | 0.76 | 0.45 | 0.46 | 0.42 |

> **Honest negative result:** with two or three results, the masks did more work than the
> sets on all 100 questions. Building them costs several lookups per word, and there are too
> few comparisons to earn that back.

Every version gave the same order and the same diversity report as `before` on every
question.

### Vocabulary ablation

Work done by `after` relative to `no-masks`, on 40 random snippets:

| Words per snippet | 100 distinct words | 400 | 1,600 | 6,400 | 25,600 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 50 | 0.31 | 0.40 | **0.50** | 0.42 | 0.34 |
| 140 | 0.27 | 0.29 | 0.42 | **0.47** | 0.36 |

The masks save least in the middle, where snippets draw on a common vocabulary but share
few words. Even there, they cut the counted work by about half.

## honest_negative_results

- **The masks are mostly empty.** At 20 results, a mask held 6.3 words on average, out of a
  possible 32. At 40 results it held 4.7.
- **Numbering the words was not enough.** At 20 results, `one-word-masks` ran at 0.93x to
  1.00x the speed of `no-masks`. The gain comes from packing several words into a mask.
- **The published speedup did not carry over.** For 40 results, #4223 reported 1.87x and
  2.00x on synthetic snippets. Real ones gave 1.57x to 1.74x.
- **The saving is small in absolute terms.** At 20 results, the pass went from 1.0–1.3 ms
  of CPU time to 0.6–0.8 ms. The rest of recall was not measured.
- **The counts overstate the saving.** At 20 results, the masks did 54% less counted work
  but took only 20% to 25% less time. The counts leave out splitting text into words and
  sorting the masks.
- **The timings are noisy.** The machine was busy with other work, so the log reports CPU
  time and the middle half of the ratios. In that range, the masks' slowdown disappears in
  two of the six processes for two results, and in five of them for three results.
- **The numbered words flatter the masks.** They match the original text in counts but not
  in time. At 20 results they gave 1.91x to 1.96x overall, with 1.55x to 1.61x from the
  masks. The tables above use the original text.
- **How often recall sees two or three results is unknown.** It depends on the size of the
  store and on the filters before MMR.
- **These are chat turns, not Remnic memories.** BM25 picked them, not Remnic's own search.
- **The current kernel was not timed.** [#4252](https://github.com/joshuaswarren/remnic/pull/4252)
  later made tokenizing faster and left the masks alone. That should shrink the share that
  comes from caching.

## Reproduce

From the repository root, with Node.js 22.13 or later:

```bash
pnpm install --frozen-lockfile
./docs/teardowns/mmr-token-cache/run.sh
```

The script reads both kernels from git history and compares the counts with
[`receipts.log`](receipts.log). In a shallow clone, it downloads them from GitHub. It exits
nonzero if a kernel does not match its pinned hash, or if any count changes, and prints the
differing lines. Later changes to the kernel on `main` do not affect it.

CI runs it twice in a shallow clone, and once with the full history and no network.

To measure CPU time, which takes about four minutes:

```bash
./docs/teardowns/mmr-token-cache/run.sh --time
```

That times the numbered words, so expect the larger speedups listed under
[honest_negative_results](#honest_negative_results), not the ones in the CPU time table. To
time the original text, as the table does, download
[`longmemeval_s_cleaned.json`](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json)
(277 MB, SHA-256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`), then:

```bash
pack() { node --import tsx docs/teardowns/mmr-token-cache/pack-snippets.mts longmemeval_s_cleaned.json "$@"; }
pack > snippets.txt
pack --text > snippets.raw.txt
./docs/teardowns/mmr-token-cache/run.sh --time "$PWD/snippets.raw.txt"
```

`snippets.txt` should have the SHA-256
`1e4a6ff67d2c9047fd5288b8e44816d1540bb13c3c327059334140cd2aecc3bb`.
