# Teardown #4: Sparse KV reuse and DFlash2 on Gemma 4

> 2026-12-30 · [Teardown index](../../../teardowns/README.md) · [NeuralSplice PR #625](https://github.com/joshuaswarren/neuralsplice/pull/625)

## Claim

With all 4,096 shared prompt tokens still cached, NeuralSplice ran Gemma 4 at
**2.89×** stock throughput and matched stock on 16 of 16 pairs. The cached prefix
earned that speed. DFlash2 drafting made decode slower in every Gemma run we have
a report for.

With half of a 512-token prefix evicted, the same path fell to **0.484×** stock and
accepted 0 of 8 drafts.

## Scope

"Sparse KV" here means reusing part of a cached prompt prefix. This teardown does
not test sparse attention.

It covers two sets of receipts:

- One small CPU run made for this teardown, with 50% of the prefix evicted.
- All five Gemma 4 runs from NeuralSplice CI that produced a report, with nothing
  evicted. Three of the five failed.

The two sets use different hardware, prompt lengths and generation budgets. So the
gap between 2.89× and 0.484× does not measure the cost of eviction.

## Audit log (primary sources)

- The eviction run uses NeuralSplice at `8f185a9407fb853336de9bfe979d9f3a5703e1d8`:
  [root restore and managed decode](https://github.com/joshuaswarren/neuralsplice/blob/8f185a9407fb853336de9bfe979d9f3a5703e1d8/layer-splice/native/splice-core/src/door.zig#L1164-L1322),
  [ABBA harness](https://github.com/joshuaswarren/neuralsplice/blob/8f185a9407fb853336de9bfe979d9f3a5703e1d8/benchmarks/aba_sparse_spec.py) and
  [prompt generator](https://github.com/joshuaswarren/neuralsplice/blob/8f185a9407fb853336de9bfe979d9f3a5703e1d8/benchmarks/aba_kv_reuse.py).
- The newest upstream run uses `3ac6111d5613ce655beae95d2377145aeb585d75`:
  [workflow](https://github.com/joshuaswarren/neuralsplice/blob/3ac6111d5613ce655beae95d2377145aeb585d75/.github/workflows/sparse-spec-bench.yaml) and
  [upstream receipt](https://github.com/joshuaswarren/neuralsplice/blob/3ac6111d5613ce655beae95d2377145aeb585d75/receipts/2026-12-29-g24-sparse-spec-cpu/README.md).
- Both arms use [llama.cpp `fb8774a`](https://github.com/ggml-org/llama.cpp/tree/fb8774a79f7138415cb6d48d5fc85c632bfcdc0f).
  Only the NeuralSplice worker is patched.

| GGUF | SHA-256 |
| --- | --- |
| `gemma-4-E2B-it-Q4_0.gguf` | `8e30dff3ac4c8434c49a7036fa15564bdbb6044e42bf04550bf1a096ad7e6a52` |
| `gemma-4-e2b-it-dflash2-Q8_0.gguf` | `6fee6aed5c650ee17289e63c30c79cdad8e7ac013eff64a5076d3f5110fd6e6b` |

## Method

1. Build two synthetic prompts with seed 0. Each has 512 shared tokens and 256
   private tokens. Ask for 32 greedy tokens. Warm each arm once and leave the
   warm-up out of the results.
2. Run A, B, B, A with both prompts each time. A is stock `llama-server` with
   `cache_prompt=false`. B restores the first 256 tokens, evaluates the other 512,
   then drafts with DFlash2 (`--managed-decode --spec-k 2`). Compare output token
   IDs, not text.
3. Restart without the drafter and run C with the same prompts, lease and budget.
   C ran after the ABBA, so it has no pairs and no interval.
4. Effective tok/s is input tokens plus output tokens, divided by request seconds.
   Speedup is the geometric mean of the paired B/A ratios. The interval comes from
   2,000 bootstrap resamples with seed 0.
5. For the upstream runs, download each CI artifact, check its digest against
   GitHub's, and keep `report.json` byte for byte. Those files hold totals, not
   individual requests, so their speedups are quoted. The script re-derives each
   decode ratio and verdict.

The upstream gate passes a combined run only if every output matches, at least one
draft is accepted, the speedup is 2× or more, and the lower bound of the interval is
above 1.8×.

## Receipts

[SHA256SUMS](SHA256SUMS) pins every file below, plus the script's own output in
[receipts.log](receipts.log).

### Fixed-budget ablation: half the prefix evicted

[receipt.json](receipt.json) holds both prompts, all twelve responses as token IDs,
and the timings for each request. The host was an AMD FX-8370 with six CPUs online
and 18 GiB of RAM. Each engine used four threads and no GPU.

| Arm | Input tokens | Evaluated prompt tokens | Generated | Identical to A | Effective tok/s |
| --- | ---: | ---: | ---: | ---: | ---: |
| A: stock | 3,072 | 3,072 | 128 | reference | 20.466 |
| B: half lease + DFlash2 | 3,072 | 2,048 | 128 | 4/4 | 9.881 |
| C: half lease only | 3,072 | 2,048 | 128 | 4/4 | 11.655 |

> **Honest negative result:** both lease arms skipped 1,024 prompt evaluations and
> still lost to stock. B ran at 0.484× (95% interval 0.445 to 0.527). Decode alone
> fell from 3.636 to 3.491 tok/s.

### Upstream CI: nothing evicted

Every run used a four-thread GitHub-hosted CPU and 16 pairs. "Decode" is the
combined arm's decode rate divided by stock's.

| Run | Prefix / generated | Verify width | Speedup (95% interval) | Identical | Drafts accepted | Decode | Gate |
| --- | --- | ---: | --- | ---: | ---: | ---: | --- |
| [52656198707](https://github.com/joshuaswarren/neuralsplice/actions/runs/52656198707) | 4,096 / 128 | 3 | 2.207× (2.189 to 2.225) | 14/16 | 2/84 | 0.946× | FAIL |
| [52664518945](https://github.com/joshuaswarren/neuralsplice/actions/runs/52664518945) | 4,096 / 64 | 3 | 2.891× (2.874 to 2.908) | 12/16 | 3/54 | 0.938× | FAIL |
| [52672308452](https://github.com/joshuaswarren/neuralsplice/actions/runs/52672308452) | 2,048 / 64 | 1 | 1.689× (1.677 to 1.702) | 16/16 | 0/64 | 0.956× | FAIL |
| [52677186447](https://github.com/joshuaswarren/neuralsplice/actions/runs/52677186447) | 4,096 / 64 | 1 | 2.896× (2.849 to 2.930) | 16/16 | 54/122 | 0.925× | PASS |
| [52682493668](https://github.com/joshuaswarren/neuralsplice/actions/runs/52682493668) | 4,096 / 64 | 1 | 2.886× (2.850 to 2.915) | 16/16 | 71/138 | 0.934× | PASS |

The first three runs used synthetic random-word prompts. The two that passed used
text from NeuralSplice's own `docs/BENCHMARKS.md`.

The last three runs also timed the lease with no drafter:

| Run | Prefix / generated | Speedup (95% interval) | Identical |
| --- | --- | --- | ---: |
| 52672308452 | 2,048 / 64 | 1.769× (1.763 to 1.774) | 16/16 |
| 52677186447 | 4,096 / 64 | 2.958× (2.946 to 2.970) | 16/16 |
| 52682493668 | 4,096 / 64 | 2.981× (2.971 to 2.989) | 16/16 |

The two 4,096-token rows used the same prompts as the two runs that changed
outputs. With no drafter attached, all 16 pairs matched. That points to the drafted
path, not the restored prefix. The lease-only runs used later commits.

Raw files are in [upstream/](upstream/).
[worker-lines.log](upstream/worker-lines.log) holds the verify width and drafter
lines from each combined run's `worker.log`.

## honest_negative_results

- DFlash2 did not pay for itself on these CPUs. Even with 71 of 138 drafts accepted,
  decode ran at 0.934× stock.
- No run isolates the parity fix. NeuralSplice capped the verify width at 1, and
  every combined run since has matched. The same change turned off the worker's rule
  that stops a losing drafter, and the prompts changed too. The prompts that failed
  have not been rerun with the drafter at width 1.
- The eviction run is small: two synthetic prompts on one shared machine. It cannot
  say why both lease arms lost, or how the loss changes with prefix length.
- No upstream run evicts anything. All five have `sparsity` 0.0.
- These receipts cover Gemma 4 only, on CPUs only. They say nothing about GPUs.
  Upstream reports that LFM3 still fails token parity.

## Reproduce

From the repository root, with Python 3.11 or newer and no packages:

```bash
./docs/teardowns/sparse-kv-dflash2/run.py
```

The script checks the SHA-256 pins, then recomputes the eviction run from its raw
rows. CI runs it twice and fails unless both outputs hash to the pinned
`receipts.log`. A zero exit means the evidence checks out, not that every
benchmark passed.

To replay one arm against stock:

```bash
./docs/teardowns/sparse-kv-dflash2/run.py --variant=dflash2
./docs/teardowns/sparse-kv-dflash2/run.py --variant=lease
```

To take a new measurement:

```bash
./docs/teardowns/sparse-kv-dflash2/run.py --live "$(mktemp -d)"
./docs/teardowns/sparse-kv-dflash2/run.py --live "$(mktemp -d)" --variant=lease
./docs/teardowns/sparse-kv-dflash2/run.py --live "$(mktemp -d)" --original
```

`--original` reruns the workload of 52656198707, the first run in the table. Live
mode builds NeuralSplice `8f185a9`, which predates the verify-width cap, so it cannot
reproduce the two passing runs. For those, use the upstream workflow linked above.

Live mode needs x86-64 Linux, Git, curl, Make, CMake, a C/C++ toolchain, OpenSSL
headers, Zig 0.17.1, `/dev/shm`, and free loopback ports 8080 and 18092. It downloads
about 3.2 GB of weights and writes everything to the directory you pass. It will not
overwrite an earlier measurement, and it never changes the pinned files. Timings and
output parity can vary between runs.
