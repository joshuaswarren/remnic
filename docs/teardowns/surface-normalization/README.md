# Teardown #7 candidate: does surface normalization earn its work in recall scoring?

> Selected 2026-12-30. This is a scaffold, not a published teardown.
> [Teardown index](../../../teardowns/README.md)

| Field | Choice |
| --- | --- |
| Source PR | [#3910](https://github.com/joshuaswarren/remnic/pull/3910), merged 2026-12-22 as [`23fe122d6`](https://github.com/joshuaswarren/remnic/commit/23fe122d65942336469d8ab5b7a0d63025d9eef1) |
| Kernel | `normalizeRecallSurface` in [`recall-tokenization.ts`](../../../packages/remnic-core/src/recall-tokenization.ts): N1+N2 normalization of every query and candidate in the default local recall search, via `scoreRecallSearchText` in [`recall-interactive.ts`](../../../packages/remnic-core/src/orchestration/recall-interactive.ts) and [`rerank-lexical.ts`](../../../packages/remnic-core/src/rerank-lexical.ts) |
| Paper | Erbacher, Formal, Moura Junior, Rulli and Bruch, [Design Debt in Neural Retrieval: Encoders Should Read Like BM25](https://arxiv.org/abs/2612.31336) (arXiv 2612.31336, December 2026), the N1/N2 levels the kernel cites in source |
| Fast paths | [#4251](https://github.com/joshuaswarren/remnic/pull/4251), merged 2026-12-28: ASCII-only text skips the typography chain, text with no apostrophe skips the contraction passes |
| Baseline | The same scorer with the lexical stages off — contractions kept as written, spelling map unused — reimplemented in the planned bench |
| Target hardware | One CPU process on Node, no GPU |
| Run script | [`run.sh`](./run.sh), which checks its stdout against [`receipts.log`](./receipts.log), an empty stub until the bench lands |

## Question

The kernel rewrites each query and each candidate text with a chain of full-text passes:
NFKC, quote and dash folding, accent stripping through NFD and NFC, lowercasing, twelve
contraction passes, a hyphen split, and a per-word pass that consults a closed
British-to-American spelling map. #3910 asserts the rewritten outputs; it does not report
what the rewriting costs or whether it changes any ranking.

#4251 measured surface normalization at 16.6 of 21.5 milliseconds of a 48-candidate,
4,096-character scoring pass and then added the two skips. Its table reports one noisy
cell (a multilingual run 19.8% slower), and CPU medians cannot say which stage did the
work or whether any candidate scored differently. #4254 profiles the older bridge
tokenizer, `normalizeRecallTokenSet` — a different function.

So the unmeasured questions are: how often each skip fires as text shape changes, how
much work a stage does when it fires, and whether the lexical stages change which
memories recall returns at all.

## The one ablation

Change only the text shape: plain ASCII prose, contractions, British spellings, accented
Latin, Han script, and mixed identifiers, at 256 and 4,096 characters per candidate — the
lengths #4251 measured, British spellings added because only the spelling map rewrites
them. Each row scores 20 queries of 48 candidates, the interactive scorer's batch.

It counts work instead of timing it:

- `typography-skips`: candidates whose ASCII check passed and skipped the typography
  chain.
- `contraction-skips`: candidates with no apostrophe, skipping all twelve contraction
  passes.
- `contraction-passes`: passes that ran where the skip did not fire.
- `words` and `spellings`: words through the per-word normalizer, and how many the
  spelling map rewrote.
- `identical`: calls where a skip's output equals the full-path output byte for byte.
  The skips are output-preserving by construction; the bench checks it.
- `scores-changed` and `head-moves`: candidate scores that differ with the lexical
  stages off, and top-10 positions that move. Above zero, the score check is not vacuous.

## Run it

From the repository root:

```bash
./docs/teardowns/surface-normalization/run.sh
```

Nothing is measured yet, so stdout is the scaffold's two frame lines and repeats exactly;
host details and the verdict go to stderr. [`receipts.log`](./receipts.log) is an empty
stub, and `run.sh` fails when stdout stops matching it, so the pin is exercised from the
first commit. CI runs the script twice on every pull request, through
[`check-teardown-scripts.mjs`](../../../scripts/check-teardown-scripts.mjs).

The teardown pull request writes the counting bench, runs it between the frame lines,
and recaptures the stub:

```bash
./docs/teardowns/surface-normalization/run.sh > docs/teardowns/surface-normalization/receipts.log
```

A change to the kernel's passes, skips or spelling map can change the counts. Recapture
the log in the same pull request.

## Before publishing

- [ ] Write `bench.mts`: run the production scorer over the six shapes and count the
      work the kernel does, with the stage-off variants reimplemented alongside.
- [ ] Extend `run.sh` to run the bench between the frame lines, and recapture
      [`receipts.log`](./receipts.log), replacing the stub.
- [ ] Run real memory snippets from a public dataset. Apostrophe and British-spelling
      frequency in real text is not uniform, and the skip rates follow that frequency.
- [ ] Report each lexical stage separately: contractions only, spelling map only, and
      both off, so the score deltas do not blur together.
- [ ] Time the full path and the stage-off path on an idle machine as a secondary
      check, with the shape as the only variable.
- [ ] Write the page from [`TEMPLATE.md`](../../../teardowns/TEMPLATE.md), including
      `honest_negative_results`, and add it to the index.
