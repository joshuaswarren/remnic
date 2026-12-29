# Teardown #2 — SelfForge-35B Gen-8.1 solves 41 of 42 unseen GPU kernels

> Published 2026-12-28 as a raw-receipt teardown (see [README.md](./README.md)).
> Every claim below carries a receipt: a verbatim measured number, a linked issue or PR,
> or a command anyone can re-run. Results the audit could *not* establish are recorded in
> [`honest_negative_results`](#honest_negative_results) instead of being dropped or spun.
>
> **Inbound leads:** target 1 per week; 0 from this teardown at publication.

## Claim

Merging two SelfForge-35B adapters that were each held back from release solved **41/42**
held-out GPU kernels in one run, against 30/42 for the released Gen-6 model in the same
campaign (exact McNemar b=11, c=0, p=0.000977). The standalone Q4_K_M file made from that
merge solved 39/42.

## Scope

SelfForge-35B is an open-weight mixture-of-experts (MoE) model tuned to write fast GPU
kernels. This teardown covers its Gen-8.1 release on OptBench-v5h: 42 tasks in seven kernel
families, none shared with the public OptBench-v5 split.

- Covered: the seven MoE arms run on 2026-12-25 (two parents, four merges, one Gen-6
  baseline) and the standalone Q4_K_M file that shipped.
- Context only: the 2026-12-24 run that held Gen-8.1 back, the dense-model merges, and the
  later Gen-8.2 score.
- Not covered: training the two parent adapters.

## Audit log (primary sources)

| Source | Kind | Link |
| --- | --- | --- |
| Release write-up, 2026-12-25 | post | [41 of 42 unseen GPU kernels](https://joshuawarren.com/blog/selfforge-35b-gen81-release-ties-gguf-mlx/) |
| Why Gen-8.1 was held, 2026-12-24 | post | [Unseen holdouts and two eval bugs](https://joshuawarren.com/blog/selfforge-gen81-held-back-unseen-holdout-eval-bugs/) |
| Scores and paired tests | JSON | [eval_receipt.json](./2026-12-28-selfforge-gen81-unseen-v5h.eval_receipt.json), byte-exact copy of the [published file](https://huggingface.co/joshuaswarren/SelfForge-35B/blob/6b908430f7390882fa17a858bb9ec9c6668eae41/gen8.1/eval_receipt.json) |
| Merge recipe and weight hash | JSON | [soup_receipt.json](./2026-12-28-selfforge-gen81-unseen-v5h.soup_receipt.json), byte-exact copy of the [published file](https://huggingface.co/joshuaswarren/SelfForge-35B/blob/6b908430f7390882fa17a858bb9ec9c6668eae41/gen8.1/soup_receipt.json) |
| Benchmark tasks and verifier | code | [optbench_v5h.py](https://github.com/joshuaswarren/SelfForge-Toolkit/blob/290fa751dea58133c9970f247ac71e4e9ce58217/scripts/optbench_v5h.py) |
| Benchmark scripts, byte-exact | sha256 | [toolkit-scripts.sha256](./2026-12-28-selfforge-gen81-unseen-v5h.toolkit-scripts.sha256) |
| Seven-arm score lines | log | [campaign.log](./2026-12-28-selfforge-gen81-unseen-v5h.campaign.log) |
| Shipped-file task results | JSONL | [q4-tasks.jsonl](./2026-12-28-selfforge-gen81-unseen-v5h.q4-tasks.jsonl) |
| Re-run entry point | script | `scripts/repro-teardown-2-selfforge-gen81-unseen-v5h.py` |

## Method

1. **Merge.** Combine the Gen-7 and raw Gen-8.1 adapters with TIES-Merging, which trims
   small changes, elects a sign per parameter, and averages only the updates that agree.
   The winner used weights 0.7/0.3 and density 0.35.
2. **Serve.** Run each arm once with `llama.cpp` at Q4_K_M on one A100 40GB. Gen-6 ran as a
   merged file. The other six ran as the base model plus an FP16 LoRA.
3. **Score.** Give each task one attempt at temperature 0. A kernel passes when it matches
   the reference on three input distributions and meets the task's minimum speedup on CUDA.
4. **Compare.** Pair each arm with Gen-6 task by task and compute an exact two-sided
   McNemar test.
5. **Ship and re-check.** Merge the winner into the base weights, export GGUF files, and
   score the Q4_K_M file on one RTX PRO 6000 96GB.

## Receipts

[Raw reproduction log](./2026-12-28-selfforge-gen81-unseen-v5h.receipts.log)

### All seven arms, same campaign

| Arm | OptBench-v5h | OptBench-v4 | Canary-50 | General-5 | All 157 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `moe_ties70_30_d35` | 41/42 | 48/60 | 50/50 | 4/5 | 143/157 |
| `moe_sftbase_ties80_20_d35` | 40/42 | 48/60 | 50/50 | 4/5 | 142/157 |
| `moe_ties85_15_d30` | 39/42 | 47/60 | 50/50 | 4/5 | 140/157 |
| `moe_ties80_20_d35` | 36/42 | 49/60 | 50/50 | 4/5 | 139/157 |
| `moe_gen81_raw` | 36/42 | 45/60 | 49/50 | 5/5 | 135/157 |
| `moe_gen7_ctrl` | 30/42 | 48/60 | 50/50 | 4/5 | 132/157 |
| `moe_gen6_ctrl` | 30/42 | 47/60 | 49/50 | 5/5 | 131/157 |

The digits in each merge name are its weights and density: `ties70_30_d35` is 70% Gen-7, 30%
Gen-8.1, density 0.35. `sftbase` used a different Gen-7 adapter as its first parent.

### The shipped Q4_K_M file, by kernel family

| Family | Solved |
| --- | ---: |
| `embed_lookup_scale` | 6/6 |
| `silu_and_mul_gate` | 6/6 |
| `paged_kv_gather` | 6/6 |
| `gdn_decay_gate` | 6/6 |
| `expert_offsets_cumsum` | 6/6 |
| `int8_per_channel_gemv` | 6/6 |
| `rotary_partial_apply` | 3/6 |

### Other receipts worth keeping

- Over all 157 tasks, the winner beat Gen-6 with b=15, c=3, p=0.007538
  ([eval receipt](https://huggingface.co/joshuaswarren/SelfForge-35B/blob/6b908430f7390882fa17a858bb9ec9c6668eae41/gen8.1/eval_receipt.json)).
- The winning adapter's SHA-256 is
  `8a1894e8669c109d1e262cb67c39d352d594712528aa4c0d9bd3d0f7c50211a5`, the same in the eval
  and merge receipts.

## honest_negative_results

1. **The winner was picked on the test set.** Four merges were scored on these 42 tasks and
   the best one shipped. A Bonferroni correction over the four gives p=0.0039. The split is
   no longer untouched for choosing between SelfForge models.
2. **The merge ratio is fragile.** Moving from 70/30 to 80/20 at the same density dropped
   the score from 41 to 36, the same as the raw Gen-8.1 parent. There is one run per arm, so
   this ablation cannot separate a real ratio effect from noise.
3. **The same model names scored differently a day earlier.** On an RTX PRO 6000 with other
   context and answer limits, raw Gen-8.1 scored 31/42 and Gen-7 scored 32/42
   ([held-back post](https://joshuawarren.com/blog/selfforge-gen81-held-back-unseen-holdout-eval-bugs/)).
   In this campaign they scored 36 and 30. Setup alone may move a score by several tasks.
4. **The baseline was served differently.** Gen-6 ran as a merged file and the winner ran as
   a base model plus LoRA. The merged winner scored 39/42, on a different GPU, so the
   11-task gap includes a serving difference that was not isolated.
5. **Downloads do not get 41/42.** The Q4_K_M file solved 39/42 and failed half of
   `rotary_partial_apply`: two shape errors and one wrong answer.
6. **One instruction check got worse.** General-5 fell from Gen-6's 5/5 to 4/5, because a
   summary ran past its word limit. All four merges scored 4/5.
7. **The recipe did not transfer to the dense model.** Three merges of SelfForge-30B-Dense
   scored 38, 36, and 33 out of 42 against 40/42 for the released Gen-7
   ([release post](https://joshuawarren.com/blog/selfforge-35b-gen81-release-ties-gguf-mlx/)).
   Dense stayed on Gen-7.
8. **The next generation did not hold the score.** Gen-8.2 of SelfForge-35B scored 38/42 on
   this split while improving the 60-task suite to 50/60
   ([Gen-8.2 post](https://joshuawarren.com/blog/selfforge-12b-dense-gen82/)). It ran in a
   different format, so this is not a matched comparison.
9. **Task rows for the 41/42 run are missing.** The campaign archive has only its score
   lines, so b=11, c=0 can be checked against the totals but not rebuilt task by task. This
   audit could not tell which kernel the winner missed.
10. **Most of the ablation cannot be re-run from public files.** The winning adapter and
    Gen-6 are public. The two parents and the other three merges are not. The campaign's
    merge and runner scripts (`ties_effective_delta_gpu`, `track_moe`) are not in the
    public toolkit either: a code search for either name over SelfForge-Toolkit on
    2026-12-29 finds nothing. Only the benchmark side is pinned byte for byte.

## Reproduce

[View the reproduce script](https://github.com/joshuaswarren/remnic/blob/main/scripts/repro-teardown-2-selfforge-gen81-unseen-v5h.py).
Run it from the root of a Remnic checkout. It needs Python 3.10 or newer and `git`:

```bash
./scripts/repro-teardown-2-selfforge-gen81-unseen-v5h.py
```

It checks both tables against the committed logs, recomputes the p-values, checks the scores
and paired counts against the committed receipt JSON, compares that JSON byte for byte with
Hugging Face, fetches the seven benchmark scripts at the pinned toolkit commit
(`290fa751dea58133c9970f247ac71e4e9ce58217`) and checks each against its committed SHA-256,
and verifies the hash of the 42-task manifest. The three network steps (Hugging Face,
benchmark scripts, task manifest) skip with a receipt when the network is down. They report
on stderr, so stdout repeats exactly; the committed log holds both streams. No GPU is
needed. The second output line names the commit and Python that ran; the committed log was
captured from a fresh clone of this branch. To check the scripts by hand, run
`sha256sum -c` on that file from the root of a toolkit checkout at the pinned commit.

To score the model yourself, use a CUDA machine with PyTorch and `llama.cpp`. The campaign
used `llama.cpp` commit `fb8774a79`. The live run executes code written by the model, so use
a disposable machine.

```bash
hf download joshuaswarren/SelfForge-35B SelfForge-35B-Gen8.1-F16-LoRA.gguf \
  --revision 6b908430f7390882fa17a858bb9ec9c6668eae41 --local-dir models
hf download unsloth/Qwen4-35B-A3B-GGUF --include "Q8_0/*" --local-dir models

llama-quantize --allow-requantize \
  models/Q8_0/Qwen4-35B-A3B-Q8_0-00001-of-00002.gguf models/qwen4-base-Q4_K_M.gguf Q4_K_M

llama-server -m models/qwen4-base-Q4_K_M.gguf \
  --lora models/SelfForge-35B-Gen8.1-F16-LoRA.gguf \
  -ngl 99 -c 4096 -fa on --jinja --reasoning off --parallel 1 --port 8080

# In a second terminal, from the Remnic checkout:
./scripts/repro-teardown-2-selfforge-gen81-unseen-v5h.py \
  --endpoint http://127.0.0.1:8080/v1 --out v5h-rows.jsonl
```

To score the shipped file, serve `SelfForge-35B-Gen8.1-Q4_K_M.gguf` without `--lora`. For the
baseline, serve `SelfForge-35B-Gen6-Q4_K_M.gguf`. Each is about 36 GB, from the same revision:

```bash
hf download joshuaswarren/SelfForge-35B \
  SelfForge-35B-Gen8.1-Q4_K_M.gguf SelfForge-35B-Gen6-Q4_K_M.gguf \
  --revision 6b908430f7390882fa17a858bb9ec9c6668eae41 --local-dir models
```

The script reports a live score and never
fails on it. It uses the public toolkit's verifier, which times the slow reference kernels a
little differently from the campaign's wrapper, so a task near its speedup limit can flip.
This live path has not been run on a GPU from this script.
