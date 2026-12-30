# Teardown #6 candidate: does recall deduplication hide a changed fact?

> Selected 2026-12-30. This is a scaffold, not a published teardown.
> [Teardown index](../../../teardowns/README.md)

| Field | Choice |
| --- | --- |
| Kernel | `deduplicateRecallCandidatesByClaim` in [`recall-claim-dedup.ts`](../../../packages/remnic-core/src/recall-claim-dedup.ts), added in [#3850](https://github.com/joshuaswarren/remnic/pull/3850) and rewritten in [#4248](https://github.com/joshuaswarren/remnic/pull/4248) (merged 2026-12-28) |
| Paper | Broder, [On the resemblance and containment of documents](https://doi.org/10.1109/SEQUEN.1997.666900), the two set measures the kernel combines |
| Baseline | Labels in [`pairs.json`](./pairs.json) |
| Target hardware | One CPU process on Node, no GPU |
| Run script | [`run.sh`](./run.sh), which runs [`bench.mts`](./bench.mts) and checks its results against [`receipts.log`](./receipts.log) |

## Question

Recall merges candidates that make the same claim, so copies of one memory do not fill
every slot. The kernel compares the words two memories share. How often does it merge two
memories that share most words but state different facts, such as port 8080 and port 9090?

When two active memories merge, only the higher-scoring one stays in the results. This
step runs by default: it is on whenever `recallMmrEnabled` is, and
[recall](../../../packages/remnic-core/src/orchestration/recall-rerank-coordinator.ts)
always uses the default threshold, 0.72.

[#4248](https://github.com/joshuaswarren/remnic/pull/4248) showed that the faster lookup
returns the same groups as the full scan. It did not ask whether those groups are right.

## The one ablation

Change only `similarityThreshold`: 0.5, 0.6, 0.72, 0.8, 0.9 and 1. The pairs and scores
stay fixed. It counts three things:

- `changed-merged`: pairs with one fact changed that were merged. Lower is better.
- `restated-merged`: pairs with the same fact reworded that were merged. Higher is better.
- `unrelated-merged`: claims on different topics that were merged. This is the control, and
  it should be zero.

## Run it

From the repository root, after `pnpm install`:

```bash
./docs/teardowns/claim-dedup/run.sh
```

The script fails when the benchmark fails, and when its results differ from the pinned
[`receipts.log`](./receipts.log). CI runs it twice on every pull request. A change to the
pairs, the tokenizer or the kernel can change the results. Recapture the log in the same
pull request.

## Pinned output

[`receipts.log`](./receipts.log) is the script's stdout, captured twice with identical
output. Its `git HEAD` line names the commit that produced the results. `run.sh` leaves that
line out of the comparison, so the pin holds on any commit.

| Threshold | `changed-merged` | `restated-merged` | `unrelated-merged` |
| ---: | ---: | ---: | ---: |
| 0.50 | 20/20 | 20/20 | 0/190 |
| 0.60 | 20/20 | 18/20 | 0/190 |
| 0.72 (production) | 20/20 | 12/20 | 0/190 |
| 0.80 | 6/20 | 3/20 | 0/190 |
| 0.90 | 5/20 | 2/20 | 0/190 |
| 1.00 | 4/20 | 0/20 | 0/190 |

At the production threshold, all 20 changed facts were merged with the original. No
threshold here merged more restated pairs than changed ones.

Four changed pairs merge at every threshold because the kernel sees the same words in both
texts. It drops tokens under three characters, so "30 days" and "90 days" look alike, and it
ignores word order, so "from the CRM to the warehouse" matches its reverse. The log marks
these pairs `changed-has-same-tokens`.

The 20 claims are short and synthetic. An AI agent wrote and labelled them for this
scaffold before the first run. Changing one fact in a short claim is a hard case for a
word-overlap measure. The counts show that the failure exists. They do not show how often it
happens in a real memory store.

## Before publishing

- [ ] Replace the synthetic pairs with a public paraphrase dataset that has labelled
      near-miss negatives, such as [PAWS](https://arxiv.org/abs/1904.01130).
- [ ] Run whole recall on a store holding both versions of a fact. Extraction, supersession
      or contradiction handling may retire the old one before this step sees it.
- [ ] Add longer claims. One changed word matters less as a claim grows.
- [ ] Write the page from [`TEMPLATE.md`](../../../teardowns/TEMPLATE.md), including
      `honest_negative_results`, and add it to the index.

## Why not the other recent work

[#4251](https://github.com/joshuaswarren/remnic/pull/4251),
[#4252](https://github.com/joshuaswarren/remnic/pull/4252) and
[#4254](https://github.com/joshuaswarren/remnic/pull/4254) make recall scoring faster with
unchanged results. Each would repeat teardown #3's question, fewer operations for the same
ranking. This one asks whether the unchanged result is correct.
