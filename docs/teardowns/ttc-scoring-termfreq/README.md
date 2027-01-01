# Teardown #13 candidate: why did sharing one `termFreq` pass in TTC deep-recall scoring only buy 1.32×?

> Selected 2027-01-01. Raw counting receipts are pinned and CI-verified; the full write-up is pending.
> [Teardown index](../../../teardowns/README.md)

| Field | Choice |
| --- | --- |
| Source PR | [#4205](https://github.com/joshuaswarren/remnic/pull/4205), merged 2026-12-26 as [`fcaf6a1d5`](https://github.com/joshuaswarren/remnic/commit/fcaf6a1d58277e8b347e16acc79ec630093bd723) |
| Pinned commit | `fcaf6a1d58277e8b347e16acc79ec630093bd723` (`deep-recall-ttc-scoring.ts` is unchanged through `main`) |
| Kernel | `applyTtcScoring`, `rocchioPrfScores`, and `fisherLdaScores` in [`deep-recall-ttc-scoring.ts`](../../../packages/remnic-core/src/deep-recall-ttc-scoring.ts) |
| Papers / DOIs | Fisher (1936), *The Use of Multiple Measurements in Taxonomic Problems*, DOI [`10.1111/j.1469-1809.1936.tb02137.x`](https://doi.org/10.1111/j.1469-1809.1936.tb02137.x); Cormack, Clarke & Buettcher (2009), *Reciprocal Rank Fusion*, DOI [`10.1145/1571941.1572114`](https://doi.org/10.1145/1571941.1572114); Rocchio (1971), *Relevance Feedback in Information Retrieval* |
| PR benchmark | [`packages/remnic-core/scripts/bench-ttc-scoring.ts`](../../../packages/remnic-core/scripts/bench-ttc-scoring.ts) (wall-clock ABBA, 800 entries × 120 words × 400 vocab: `112.71 ms → 85.27 ms`, `1.32×`) |
| Teardown benchmark | [`docs/teardowns/ttc-scoring-termfreq/bench.mts`](./bench.mts) (deterministic counted work, zero wall-clock fields) |
| Pinned receipt | [`docs/teardowns/ttc-scoring-termfreq/receipt.json`](./receipt.json), byte-pinned by [`SHA256SUMS`](./SHA256SUMS) |
| One-command run | `./docs/teardowns/ttc-scoring-termfreq/run.sh` |

## Question

[#4205](https://github.com/joshuaswarren/remnic/pull/4205) made two changes to `applyTtcScoring`:

1. **Share one `termFreq` pass.** Build `docTermFreqs` once per entry (`N` calls) and pass it into both `rocchioPrfScores` and `fisherLdaScores` instead of re-tokenizing documents across every pass (`3N + 7` calls including the query and top-3 expansions).
2. **Hoist `vectorNorm(expanded)`.** Move the expanded-query norm out of Rocchio's per-document cosine loop (`N × |expanded|` ops → `1 × |expanded|`).

If document tokenization dropped 3× and expanded-query norm ops dropped `N×`, why did the PR's own 800-entry benchmark only report `1.32×`, and what happens as corpus vocabulary grows past 400 terms?

## Fixed-budget ablation (pinned counts)

[`bench.mts`](./bench.mts) uses the exact deterministic document generator from `#4205`'s `bench-ttc-scoring.ts` (`120` words/entry, `3` level snapshots, `topRelevant = 3`, `tau = 0.05`, query `"t1 t7 t42 t99 multi-hop recall"`) across `entries ∈ {200, 800, 1600}` and `vocab ∈ {400, 2000}`.

Each row asserts bit-exact `(memoryId, score)` parity between the pre-#4205 baseline and unmodified production `applyTtcScoring`, then counts live `Map.get` lookups inside unmodified production `rocchioPrfScores` and `fisherLdaScores` via `ReadonlyMap` wrappers.

| Entries | Vocab | `direction` terms | `termFreq` before → after | `expandedNorm` ops before → after | Rocchio `doc.get` (untouched) | LDA `doc.get` (untouched) | Ranking parity |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| 200 | 400 | 400 | 607 → 201 | 49,000 → 245 | 71,200 | 80,000 | identical |
| 200 | 2,000 | 2,000 | 607 → 201 | 61,000 → 305 | 85,000 | 400,000 | identical |
| 800 | 400 | 400 | 2,407 → 801 | 196,000 → 245 | 284,800 | 320,000 | identical |
| 800 | 2,000 | 2,000 | 2,407 → 801 | 244,000 → 305 | 340,000 | 1,600,000 | identical |
| 1,600 | 400 | 400 | 4,807 → 1,601 | 392,000 → 245 | 569,600 | 640,000 | identical |
| 1,600 | 2,000 | 2,000 | 4,807 → 1,601 | 488,000 → 305 | 680,000 | 3,200,000 | identical |

> **Honest negative result:** `fisherLdaScores` still calls `dot(direction, tfOf(id))`, iterating the full working-set vocabulary `direction` (`|V|`) for every document (`O(N × |V|)`) instead of iterating the document's own term map (`O(N × |doc|)`). Even on #4205's small `vocab = 400` anchor (`800` entries), untouched Rocchio + LDA map lookups total `604,800` (`320,000` in LDA alone). At `vocab = 2,000`, LDA lookups jump 5× to `1,600,000` (`3,200,000` at `1,600` entries), dwarfing both changes in #4205. Standalone callers of `rocchioPrfScores` or `fisherLdaScores` that omit `docTermFreqs` also keep the old re-tokenization path.

## Receipt schema (v1)

[`receipt.json`](./receipt.json) is canonical two-space JSON with one trailing newline, validated by [`validate-receipt.mjs`](./validate-receipt.mjs) and byte-pinned by [`SHA256SUMS`](./SHA256SUMS):

| Field | Meaning |
| --- | --- |
| `schemaVersion` | `1` |
| `teardown` | `ttc-scoring-termfreq` |
| `status` | `measured` |
| `pinnedCommit` | `fcaf6a1d58277e8b347e16acc79ec630093bd723` |
| `paperDois` | `["10.1111/j.1469-1809.1936.tb02137.x", "10.1145/1571941.1572114"]` |
| `verdict` | `reproduced` when every row has `identicalRanking: true`, `sharedTermFreqCalls < baselineTermFreqCalls`, and `sharedExpandedNormOps < baselineExpandedNormOps`; otherwise `not-reproduced` |
| `dependencies` | exact pins: `node` `22.13.0`, `tsx` `4.23.0` |
| `fixedInputs` | `entryCounts` `[200, 800, 1600]`, `vocabs` `[400, 2000]`, `wordsPerEntry` `120`, `levels` `3`, `topRelevant` `3`, `tau` `0.05`, `query` `"t1 t7 t42 t99 multi-hop recall"` |
| `rows` | one measured row per `(entries, vocab)` pair: `directionTerms`, `baselineTermFreqCalls`, `sharedTermFreqCalls`, `baselineExpandedNormOps`, `sharedExpandedNormOps`, `rocchioDocGetLookups`, `ldaDirectionGetLookups`, `identicalRanking` |

## Run it

From anywhere in the repository (after `pnpm install --frozen-lockfile`):

```bash
./docs/teardowns/ttc-scoring-termfreq/run.sh
```

`run.sh` checks the `node` and `tsx` pins, validates `receipt.json` against schema v1, reruns `bench.mts` live, fails unless the fresh JSON matches `receipt.json` byte for byte, verifies `SHA256SUMS`, and prints `receipt.json` to stdout. All diagnostics go to stderr, so repeated runs produce identical stdout.

Schema validation alone (no dependencies required):

```bash
node docs/teardowns/ttc-scoring-termfreq/validate-receipt.mjs
```

## Before publishing

- [x] Select kernel, pin commit `fcaf6a1d58277e8b347e16acc79ec630093bd723` and paper DOIs, and pin the deterministic counting receipt in `receipt.json` + `SHA256SUMS`.
- [x] Wire the one-command `run.sh` into `.github/workflows/teardown-scripts.yml` (`run-twice` and `ttc-scoring-termfreq-receipt`) and unit-test validator + runner failure paths.
- [ ] Run a follow-up ablation flipping `dot(direction, tfOf(id))` to iterate the smaller map (`tfOf(id)`), verify ranking parity, and record wall-clock timings on an idle machine at `vocab = 400` and `vocab = 2,000`.
- [ ] Write the full teardown page from [`TEMPLATE.md`](../../../teardowns/TEMPLATE.md), including `honest_negative_results`, and move the entry in [`teardowns/README.md`](../../../teardowns/README.md) from candidates to published.
