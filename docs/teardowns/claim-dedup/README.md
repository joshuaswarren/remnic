# Teardown #8: Remnic's recall dedup merged 91% of edits that changed a fact

> 2026-12-30 · [Teardown index](../../../teardowns/README.md) · Kernel added in [#3850](https://github.com/joshuaswarren/remnic/pull/3850), rewritten in [#4248](https://github.com/joshuaswarren/remnic/pull/4248)

## Claim

Recall merges memories that make the same claim, so copies of one memory do not fill every
slot. At its default threshold, that step also merged 4,515 of 4,955 pairs of Wikipedia
passages where an edit had changed a fact.

In whole recall, a store held an old and a new version of 20 facts. When the question quoted
the old version, recall returned only the old one for 19 of the 20.

## Scope

The step is `deduplicateRecallCandidatesByClaim`. It compares the words two memories share
and keeps the higher-scoring memory of each group. It runs by default, always at a threshold
of 0.72. The only setting that turns it off is `recallMmrEnabled`, which also turns off
reordering by maximal marginal relevance (MMR).

[#4248](https://github.com/joshuaswarren/remnic/pull/4248) showed that a faster lookup
returns the same groups as the full scan. This teardown asks whether those groups are right.
It does not change the kernel.

## Audit log (primary sources)

| Source | What to inspect |
| --- | --- |
| [`recall-claim-dedup.ts`](../../../packages/remnic-core/src/recall-claim-dedup.ts) | The kernel under test |
| [`recall-rerank-coordinator.ts`](../../../packages/remnic-core/src/orchestration/recall-rerank-coordinator.ts) | `diversifyRecallResultsWithHeadroom`, which calls it before MMR |
| [`recall-contradiction-alerts.ts`](../../../packages/remnic-core/src/recall-contradiction-alerts.ts) | The alerts, which are built from the results that are left |
| [Broder 1997](https://doi.org/10.1109/SEQUEN.1997.666900) | Resemblance and containment, the two measures the kernel combines |
| [`bench.mts`](bench.mts), [`recall.mts`](recall.mts) | The two benchmarks |
| [`receipts.log`](receipts.log) | Pinned output for everything except VitaminC, checked in CI |
| [`vitaminc.receipts.log`](vitaminc.receipts.log) | Output for VitaminC, not checked in CI |

## Method

1. Take three sets of text pairs:
   - **VitaminC**: the test split of [VitaminC](https://arxiv.org/abs/2103.08541), which holds
     Wikipedia passages before and after a real edit. Keep the 4,955 edits that turned at
     least one labelled claim from supported to refuted, or the reverse.
   - **PAWS**: all 8,000 pairs in the [PAWS-Wiki](https://arxiv.org/abs/1904.01130) test
     split. People labelled 3,536 as the same meaning and 4,464 as different.
   - **Short claims**: 20 made-up memories in [`pairs.json`](pairs.json), each with one
     version that changes a fact and one that rewords it.
2. Give the production function each pair as two active memories, and count the merges.
3. Repeat step 2 at five other thresholds. Nothing else changes.
4. Write both versions of the 20 short claims to one store. Date the first version 60 days
   ago and the changed one yesterday.
5. Run whole recall on that store with Remnic's Orama keyword search. Ask "Is this still
   true?" followed by one version, then the other, and record which versions come back.
6. Repeat step 5 with `recallMmrLambda` at 1, and with `recallMmrEnabled` off. At 1, MMR
   sorts by relevance alone, so a difference between those two runs comes from dedup.
7. Run whole recall once on a store holding an "Always" rule and the matching "Never" rule.

## Receipts

### What reaches the answer

20 facts, both versions stored:

| Settings | Question quotes | Only the old version | Only the new version | Both |
| --- | --- | ---: | ---: | ---: |
| Default | old | 19 | 1 | 0 |
| Default | new | 0 | 20 | 0 |
| `recallMmrLambda: 1` | old | 19 | 1 | 0 |
| `recallMmrLambda: 1` | new | 0 | 20 | 0 |
| `recallMmrEnabled: false` | old | 0 | 0 | 20 |
| `recallMmrEnabled: false` | new | 0 | 0 | 20 |

Search ranks the version the question quotes first, and dedup then drops the other. The old
version won even though it was 59 days older. The exception is the `direction` pair, whose two
versions use the same words in a different order.

Recall normally adds a "Contradiction Alerts" section when it finds opposing rules. With
"Always run the nightly import job with retries enabled" and the matching "Never" rule in the
store, it returned only the "Never" rule and no alert. With `recallMmrEnabled` off, it
returned both rules and the alert.

### Fixed-budget ablation

The same pairs in every row. Only the threshold changes:

| Threshold | VitaminC: changed fact, merged | PAWS: different meaning, merged | PAWS: same meaning, merged |
| ---: | ---: | ---: | ---: |
| 0.50 | 4,858 of 4,955 (98%) | 4,458 of 4,464 (99.9%) | 3,533 of 3,536 (99.9%) |
| 0.60 | 4,804 (97%) | 4,458 (99.9%) | 3,533 (99.9%) |
| 0.72 (default) | 4,515 (91%) | 4,440 (99.5%) | 3,531 (99.9%) |
| 0.80 | 3,804 (77%) | 4,191 (94%) | 3,376 (95%) |
| 0.90 | 2,063 (42%) | 2,483 (56%) | 1,909 (54%) |
| 1.00 | 1,229 (25%) | 1,542 (35%) | 1,095 (31%) |

> **Honest negative result:** no threshold fixes this. At 0.90 and above, dedup merged a
> larger share of the PAWS pairs that differ than of the pairs that match.

At 1.00, the pairs that still merge look identical to the kernel. It ignores word order and
drops English words and numbers shorter than three characters, so "30 days" and "90 days"
match.

The short claims show the same pattern. At the default, all 20 changed facts merged, and 12
of the 20 reworded ones did. None of the 190 pairs of unrelated claims merged at any
threshold.

## honest_negative_results

- **This does not show how often it happens in a real store.** Every test starts with both
  versions already in the results. No real memory store was measured.
- **Remnic can retire the old version first.** When a new fact has the same entity and a
  conflicting structured attribute, supersession marks the old one when the new one is
  written. The test memories had neither, so that path was not tested.
- **Merging is sometimes the better outcome.** When the newer version scores higher, dropping
  the outdated one helps. The kernel does not compare dates, so it cannot tell which case it
  is in.
- **PAWS is built to be hard for this kernel.** Its pairs share most of their words on
  purpose. VitaminC pairs are two versions of one passage, so they also overlap heavily.
- **VitaminC leans on numbers.** Many edits update a review score, a box-office total or a
  case count. The share could differ for other kinds of facts.
- **The whole-recall test is small.** It has 20 facts and one question form, and an AI agent
  wrote them. The missing alert is a single example.
- **Only keyword search was tested.** Vector or hybrid search could rank the two versions
  differently.
- **One fact was not fully hidden.** For the `editor` pair, the "User Preferences" section
  still listed both versions in other words. The table counts only the exact text.
- **CI does not check the headline row.** VitaminC is licensed CC BY-SA 3.0, so its text is
  not in this repository. The commands below rebuild those counts.
- **There is no fix here.** Comparing numbers and names before merging is an obvious next
  step, but it was not tried.

## Reproduce

From the repository root, with Node.js 22.13 or later:

```bash
pnpm install --frozen-lockfile
./docs/teardowns/claim-dedup/run.sh
```

The script reruns the PAWS, short-claim and whole-recall counts and compares them with
[`receipts.log`](receipts.log). It exits nonzero and prints the differing lines if any count
changes. Only the `git HEAD` line may differ. It needs no network after the install.

A change to recall can change the counts. Recapture the log in the same pull request.

To rebuild the VitaminC counts, download
[`test.jsonl`](https://huggingface.co/datasets/tals/vitaminc/resolve/be6febb761b0b2807687e61e0b5282e459df2fa0/test.jsonl)
(29 MB), then:

```bash
node --import tsx docs/teardowns/claim-dedup/bench.mts test.jsonl
```

The output must match [`vitaminc.receipts.log`](vitaminc.receipts.log). Its first line is the
SHA-256 of the file.

`paws-wiki-test.tsv.gz` is the PAWS-Wiki test split, repacked. The data comes from Google LLC,
which allows any use. To rebuild it, download
[`test-00000-of-00001.parquet`](https://huggingface.co/datasets/google-research-datasets/paws/resolve/161ece9501cf0a11f3e48bd356eaa82de46d6a09/labeled_final/test-00000-of-00001.parquet)
(SHA-256 `ae342ff12bb84b84b95f468abf5db6cb7c7bd578271299fe9c99be75b8132f4d`) and save this as
`pack.py`:

```python
import gzip
import sys
import pyarrow.parquet as pq

rows = pq.read_table(sys.argv[1]).to_pylist()
lines = "".join(f"{r['id']}\t{r['sentence1']}\t{r['sentence2']}\t{r['label']}\n" for r in rows)
sys.stdout.buffer.write(gzip.compress(lines.encode(), 9, mtime=0))
```

Then run:

```bash
uv run --no-project --with pyarrow==22.0.0 python pack.py test-00000-of-00001.parquet > paws-wiki-test.tsv.gz
```

The `paws sha256` line in the log is the hash of the unpacked text.
